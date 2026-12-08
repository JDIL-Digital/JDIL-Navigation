/**
 * escalationService.js — NEW 4-stage overdue-PO escalation engine.
 *
 * Replaces the old staleChecker.js checkStaleOrders() flow. Called twice daily
 * by escalationCron.js (9am + 6pm IST).
 *
 * Trigger:   po_date ≥ 45 days old, not Delivered to Rig, not escalation_paused.
 * Stages:    based on days since escalation_first_sent_at (NOT since po_date):
 *              Stage 1  day 0–1   → TO buyer
 *              Stage 2  day 2–3   → TO buyer · CC Pinto
 *              Stage 3  day 4–5   → TO buyer + Pinto · CC Rig Manager
 *              Stage 4  day 6+    → TO buyer + Pinto + Rig Manager · CC Ops Manager
 * Grouping:  one email per (buyer, rig, stage) per run.
 *
 * Safety:    in-memory single-flight guard; respects email.js 10/min throttle
 *            (never bypassed); every attempt is written to po_escalation_log.
 */

const { supabase } = require('./supabaseAdmin')
const { sendEmail, emailBase } = require('./email')
const { PINTO, PROCUREMENT_COMMON, MINNU_ANAND, getRigManagerEmail, getOpsCategory, getOpsManagerForCategory } = require('./constants')

const MS_DAY = 86_400_000
const IST_SHIFT_MS = 330 * 60_000   // IST = UTC+5:30, no DST

// ── IST calendar-day helpers ────────────────────────────────────────────────
// Day number since epoch in IST wall-clock — differencing two gives a stable
// calendar-day gap regardless of the time-of-day each timestamp carries.
function istDayNumber(d) {
  return Math.floor((new Date(d).getTime() + IST_SHIFT_MS) / MS_DAY)
}
function daysSinceIST(from, to = Date.now()) {
  if (!from) return 0
  return Math.max(0, istDayNumber(to) - istDayNumber(from))
}
// Today-minus-N as an IST YYYY-MM-DD date string (for po_date DATE comparisons).
function istDateMinus(days) {
  return new Date(Date.now() + IST_SHIFT_MS - days * MS_DAY).toISOString().slice(0, 10)
}
function fmtDate(d) {
  if (!d) return '-'
  try {
    return new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  } catch { return String(d) }
}
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))

// ─────────────────────────────────────────────────────────────────────────────
// 1. getEscalationCandidates — all POs that meet the trigger (paginated).
// ─────────────────────────────────────────────────────────────────────────────
async function getEscalationCandidates() {
  const cutoff = istDateMinus(45)   // po_date strictly before (today − 45d)
  const cols = 'id, po_number, mr_number, vendor_name, material_description_1, material_description_2, material_description, po_date, buyer_code, rig_name, bc_source, escalation_first_sent_at'
  const PAGE = 1000
  const out = []
  // PostgREST caps a response at 1000 rows — paginate or we silently drop POs.
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('po_orders')
      .select(cols)
      .not('po_date', 'is', null)
      .lt('po_date', cutoff)
      .neq('status', 'Delivered to Rig')
      .is('delivered_to_rig_date', null)
      .neq('escalation_paused', true)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw new Error(`getEscalationCandidates: ${error.message}`)
    out.push(...(data || []))
    if (!data || data.length < PAGE) break
  }
  return out
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. calculateStage — 1..4 from days since the first escalation email.
// ─────────────────────────────────────────────────────────────────────────────
function calculateStage(escalation_first_sent_at) {
  if (!escalation_first_sent_at) return 1   // fresh — never escalated
  const d = daysSinceIST(escalation_first_sent_at)
  if (d <= 1) return 1   // day 0–1
  if (d <= 3) return 2   // day 2–3
  if (d <= 5) return 3   // day 4–5
  return 4               // day 6+
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. resolveBuyerEmail — buyer_code → email (+ fallback metadata).
// ─────────────────────────────────────────────────────────────────────────────
async function resolveBuyerEmail(buyer_code) {
  if (!buyer_code) {
    return { email: PROCUREMENT_COMMON, isMapped: false, buyerName: 'Unknown' }
  }
  const { data, error } = await supabase
    .from('bc_buyer_mapping')
    .select('full_name, email')
    .eq('jdil_buyer_code', buyer_code)
    .limit(1)
    .maybeSingle()
  if (error) {
    // Fail safe: route to the common procurement address rather than drop the PO.
    console.error(`[escalation] resolveBuyerEmail(${buyer_code}) query error: ${error.message}`)
    return { email: PROCUREMENT_COMMON, isMapped: false, buyerName: buyer_code }
  }
  if (data && data.email) {
    return { email: data.email, isMapped: true, buyerName: data.full_name || buyer_code }
  }
  return { email: PROCUREMENT_COMMON, isMapped: false, buyerName: (data && data.full_name) || buyer_code }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. resolveRigManager — rig_name → manager email (+ fallback flag).
// ─────────────────────────────────────────────────────────────────────────────
function resolveRigManager(rig_name) {
  const email = getRigManagerEmail(rig_name)
  return { email, isFallback: email === MINNU_ANAND }
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. groupByBuyerAndStage — Map keyed by "buyer::stage" (Stages 1–3) or
//    "buyer::4::opsCategory" (Stage 4). Stage 4 splits per Ops category so a
//    buyer with mixed-category rigs gets a separate Stage-4 email per category
//    (each CC'ing that category's Ops Manager). Stages 1–3 are one email/buyer.
// ─────────────────────────────────────────────────────────────────────────────
function groupByBuyerAndStage(pos) {
  const groups = new Map()
  for (const po of pos) {
    const stage = calculateStage(po.escalation_first_sent_at)
    const buyerKey = po.buyer_code || '∅'
    const key = stage === 4
      ? `${buyerKey}::4::${getOpsCategory(po.rig_name)}`
      : `${buyerKey}::${stage}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(po)
  }
  return groups
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. buildEmailHtml — branded HTML for one (buyer, stage) email. Lists ALL of
//    the buyer's overdue POs across every rig; the table carries a per-row Rig
//    column. rigInfos is the deduped array of unique rig managers for the group.
// ─────────────────────────────────────────────────────────────────────────────
function buildEmailHtml(buyer, pos, stage, rigInfos) {
  const uniqueRigs = [...new Set(pos.map(p => p.rig_name).filter(Boolean))]

  const notes = []
  if (!buyer.isMapped) {
    notes.push(`&#9888;&#65039; Buyer code '${esc(buyer.buyerName)}' is not mapped to a specific buyer email. Sending to the common purchase address (${esc(PROCUREMENT_COMMON)}).`)
  }
  // Collect the rig names whose manager fell back to Minnu Anand.
  const fallbackRigs = [...new Set((rigInfos || [])
    .filter(r => r.isFallback)
    .flatMap(r => [...(r.rigNames || [])]))]
  if (fallbackRigs.length) {
    notes.push(`&#9888;&#65039; Rig Manager${fallbackRigs.length > 1 ? 's' : ''} for ${fallbackRigs.map(r => `'${esc(r)}'`).join(', ')} ${fallbackRigs.length > 1 ? 'are' : 'is'} not specifically mapped. Minnu Anand is CC'd as fallback — please coordinate.`)
  }
  const notesHtml = notes.length
    ? `<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin-bottom:18px">
         ${notes.map(n => `<p style="margin:0 0 4px;font-size:12px;color:#92400e;line-height:1.5">${n}</p>`).join('')}
       </div>`
    : ''

  const rows = pos
    .map(po => ({
      po,
      material: po.material_description_1 || po.material_description_2 || po.material_description || '-',
      daysOverdue: daysSinceIST(po.po_date),
    }))
    .sort((a, b) => b.daysOverdue - a.daysOverdue)
    .map(({ po, material, daysOverdue }) => `<tr>
      <td style="padding:9px 12px;border-bottom:1px solid #fee2e2;font-size:12px;font-weight:600;color:#111827;white-space:nowrap">${esc(po.po_number) || '-'}</td>
      <td style="padding:9px 12px;border-bottom:1px solid #fee2e2;font-size:12px;color:#374151;white-space:nowrap">${esc(po.mr_number) || '-'}</td>
      <td style="padding:9px 12px;border-bottom:1px solid #fee2e2;font-size:12px;color:#374151">${esc(po.vendor_name) || '-'}</td>
      <td style="padding:9px 12px;border-bottom:1px solid #fee2e2;font-size:12px;color:#374151;white-space:nowrap">${esc(po.rig_name) || '-'}</td>
      <td style="padding:9px 12px;border-bottom:1px solid #fee2e2;font-size:12px;color:#374151">${esc(material)}</td>
      <td style="padding:9px 12px;border-bottom:1px solid #fee2e2;font-size:12px;color:#374151;white-space:nowrap">${fmtDate(po.po_date)}</td>
      <td style="padding:9px 12px;border-bottom:1px solid #fee2e2;font-size:12px;font-weight:700;color:#dc2626;text-align:center">${daysOverdue}d</td>
    </tr>`).join('')

  const body = `
    <p style="margin:0 0 4px;font-size:16px;font-weight:700;color:#111827">Overdue POs &mdash; Stage ${stage} &mdash; Buyer: ${esc(buyer.buyerName)}</p>
    <p style="margin:0 0 18px;font-size:13px;color:#6b7280">${pos.length} overdue PO${pos.length !== 1 ? 's' : ''} across ${uniqueRigs.length} rig${uniqueRigs.length !== 1 ? 's' : ''} require${pos.length === 1 ? 's' : ''} action.</p>

    ${notesHtml}

    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #fecaca;border-radius:8px;overflow:hidden;border-collapse:collapse">
      <thead>
        <tr style="background:#fee2e2">
          <th style="padding:9px 12px;text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:0.5px;color:#7f1d1d;font-weight:600">PO No</th>
          <th style="padding:9px 12px;text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:0.5px;color:#7f1d1d;font-weight:600">MR No</th>
          <th style="padding:9px 12px;text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:0.5px;color:#7f1d1d;font-weight:600">Vendor</th>
          <th style="padding:9px 12px;text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:0.5px;color:#7f1d1d;font-weight:600">Rig</th>
          <th style="padding:9px 12px;text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:0.5px;color:#7f1d1d;font-weight:600">Material</th>
          <th style="padding:9px 12px;text-align:left;font-size:10px;text-transform:uppercase;letter-spacing:0.5px;color:#7f1d1d;font-weight:600">PO Date</th>
          <th style="padding:9px 12px;text-align:center;font-size:10px;text-transform:uppercase;letter-spacing:0.5px;color:#7f1d1d;font-weight:600">Days Overdue</th>
        </tr>
      </thead>
      <tbody style="background:#ffffff">${rows}</tbody>
    </table>

    <div style="margin-top:22px;padding:14px 18px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px">
      <p style="margin:0;font-size:13px;color:#374151;line-height:1.6">
        <strong>These emails will not stop until ERP/BC is updated.</strong>
        If you find any issue related to logistics, please escalate to the logistics team
        with respect to the designated Rig Manager.
      </p>
    </div>
  `
  return emailBase(`Escalation &mdash; Stage ${stage}`, body)
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. buildRecipients — TO/CC lists by stage. rigInfos is the deduped array of
//    unique rig managers for the group. Stage 1 is buyer-only for EVERYONE
//    (no Pinto CC, even for unmapped buyers — supersedes the earlier Rule 4).
//    Stage 4 CCs the Ops Manager for opsCategory (MAIN→Shekhar, DD/MLU→Umesh
//    Thakur, GEN→none).
// ─────────────────────────────────────────────────────────────────────────────
function buildRecipients(buyer, stage, rigInfos, opsCategory) {
  const rigEmails = [...new Set((rigInfos || []).map(r => r.email).filter(Boolean))]
  let to, cc
  switch (stage) {
    case 1: to = [buyer.email];                      cc = []; break
    case 2: to = [buyer.email];                      cc = [PINTO]; break
    case 3: to = [buyer.email, PINTO];               cc = [...rigEmails]; break
    case 4: {
      to = [buyer.email, PINTO, ...rigEmails]
      const opsEmail = getOpsManagerForCategory(opsCategory)
      cc = opsEmail ? [opsEmail] : []   // GEN → null → no Ops CC
      break
    }
    default: to = [buyer.email];                     cc = []
  }
  // De-dupe and ensure no address is in both TO and CC (TO wins).
  to = [...new Set(to.filter(Boolean))]
  cc = [...new Set(cc.filter(Boolean))].filter(a => !to.includes(a))
  return { to, cc }
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. logEscalation — one audit row in po_escalation_log.
// ─────────────────────────────────────────────────────────────────────────────
async function logEscalation(poId, stage, to, cc, buyerCode, rigName, days, subject, status, errorMessage) {
  const { error } = await supabase.from('po_escalation_log').insert({
    po_order_id: poId,
    escalation_stage: stage,
    sent_to: to || [],
    sent_cc: cc || [],
    buyer_code: buyerCode || null,
    rig_name: rigName || null,
    days_since_first_email: Number.isFinite(days) ? days : null,
    email_subject: subject || null,
    delivery_status: status,
    error_message: errorMessage || null,
  })
  if (error) console.error(`[escalation] logEscalation(PO ${poId}) failed: ${error.message}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. sendEscalationEmails — the orchestrator (called by cron).
// ─────────────────────────────────────────────────────────────────────────────
let _running = false   // single-flight guard against overlapping cron fires
const EMAIL_SPACING_MS = 7000   // ~7s between sends keeps a heavily-CC'd recipient (e.g. Pinto) under email.js's 10/min cap

async function sendEscalationEmails() {
  if (_running) {
    console.warn('[escalation] a run is already in progress — skipping this trigger')
    return { skipped: true, reason: 'already_running' }
  }
  _running = true
  const startedAt = Date.now()
  const summary = { emailsAttempted: 0, emailsSent: 0, emailsFailed: 0, posTouched: 0 }

  try {
    const candidates = await getEscalationCandidates()
    console.log(`[escalation] ${candidates.length} candidate PO(s) at ${new Date().toISOString()}`)
    if (!candidates.length) return summary

    const groups = groupByBuyerAndStage(candidates)
    const groupList = [...groups]
    console.log(`[escalation] Processing ${groupList.length} buyer+stage groups with 7s spacing (est. runtime: ~${groupList.length * 7}s)`)

    // Memoize buyer lookups (≈12 distinct buyers across many groups).
    const buyerCache = new Map()
    const resolveBuyerCached = async code => {
      const k = code || '∅'
      if (!buyerCache.has(k)) buyerCache.set(k, await resolveBuyerEmail(code))
      return buyerCache.get(k)
    }

    for (let gi = 0; gi < groupList.length; gi++) {
      const [key, pos] = groupList[gi]
      // Key is "buyer::stage" (Stages 1–3) or "buyer::4::opsCategory" (Stage 4).
      const keyParts = key.split('::')
      const stage = Number(keyParts[1])
      const opsCategory = stage === 4 ? keyParts[2] : null
      const buyer = await resolveBuyerCached(pos[0].buyer_code)

      // Deduped array of this buyer's unique rig managers across all their POs,
      // each carrying the rig name(s) it covers (for the fallback note).
      const rigManagerMap = new Map()   // email -> { email, isFallback, rigNames: Set }
      for (const po of pos) {
        const ri = resolveRigManager(po.rig_name)
        if (!rigManagerMap.has(ri.email)) rigManagerMap.set(ri.email, { email: ri.email, isFallback: ri.isFallback, rigNames: new Set() })
        if (po.rig_name) rigManagerMap.get(ri.email).rigNames.add(po.rig_name)
      }
      const rigInfos = [...rigManagerMap.values()]

      const { to, cc } = buildRecipients(buyer, stage, rigInfos, opsCategory)
      const subject = `Overdue POs — Stage ${stage} — ${buyer.buyerName}`
      const html = buildEmailHtml(buyer, pos, stage, rigInfos)

      summary.emailsAttempted++

      // Capture per-PO "days since first email" BEFORE we stamp fresh ones.
      const perPoDays = new Map(pos.map(p => [p.id, daysSinceIST(p.escalation_first_sent_at)]))

      let status = 'sent'
      let errorMessage = null
      try {
        const info = await sendEmail({ to, cc, subject, html })
        // email.js returns null when every recipient was throttled/empty.
        if (info === null) { status = 'skipped'; errorMessage = 'No recipients sent (throttled or empty)' }
      } catch (e) {
        status = 'failed'
        errorMessage = e.message
      }

      if (status === 'sent') summary.emailsSent++
      else if (status === 'failed') summary.emailsFailed++

      // Audit every PO in the group with the outcome.
      await Promise.all(pos.map(po =>
        logEscalation(po.id, stage, to, cc, po.buyer_code, po.rig_name, perPoDays.get(po.id), subject, status, errorMessage)))

      // Stamp escalation_first_sent_at only on a real send, only where still NULL.
      if (status === 'sent') {
        const toStamp = pos.filter(p => !p.escalation_first_sent_at).map(p => p.id)
        if (toStamp.length) {
          const { error } = await supabase.from('po_orders')
            .update({ escalation_first_sent_at: new Date().toISOString() })
            .in('id', toStamp)
            .is('escalation_first_sent_at', null)
          if (error) console.error(`[escalation] first-sent stamp failed for ${toStamp.length} PO(s): ${error.message}`)
        }
        summary.posTouched += pos.length
      }

      // Throttle protection: space sends ~7s apart (after DB logging, which is
      // immediate) so a heavily-CC'd recipient stays under email.js's 10/min
      // cap. No wait after the final group.
      if (gi < groupList.length - 1) {
        await new Promise(resolve => setTimeout(resolve, EMAIL_SPACING_MS))
      }
    }

    console.log(`[escalation] done in ${((Date.now() - startedAt) / 1000).toFixed(1)}s — ` +
      `${summary.emailsSent} sent, ${summary.emailsFailed} failed, ${summary.emailsAttempted} attempted, ${summary.posTouched} POs stamped`)
    return summary
  } catch (e) {
    console.error('[escalation] run error:', e.message)
    return { ...summary, error: e.message }
  } finally {
    _running = false
  }
}

module.exports = {
  getEscalationCandidates,
  calculateStage,
  resolveBuyerEmail,
  resolveRigManager,
  groupByBuyerAndStage,
  buildEmailHtml,
  buildRecipients,
  sendEscalationEmails,
  logEscalation,
}
