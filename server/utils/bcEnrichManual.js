/**
 * bcEnrichManual.js — enrich pre-BC MANUAL POs in place from Business Central.
 *
 * Context: 235 manual POs (bc_source=false) were hand-entered at launch and never
 * reconciled with BC. The standalone-LPO backfill SKIPS them on dedup (the
 * po_number already exists), and promoteRun()'s existing-PO path is guarded by
 * `bc_source === true`, so these manual rows are deliberately never touched by the
 * automatic flows. This module is the ADMIN-GATED, AUDITED exception that reconciles
 * the "DB-behind" subset — POs that BC reports as received (a GRN exists) but whose
 * DB row still has no grn_number.
 *
 * What it does per eligible PO:
 *   • status        -> 'Delivered to Rig'           (BC has a GRN)
 *   • grn_number    -> BC granNumber                (BC wins; DB was empty)
 *   • delivered_to_rig_date -> BC granDate          (no `gran_date` column exists)
 *   • bc_po_status  -> BC raw status
 *   • bc_source     -> true, bc_fetch_source -> 'manual_enrich'   (adopts into BC mgmt)
 *   • bc_last_synced/updated_at -> now
 *   • other_remarks += "Enriched from BC on YYYY-MM-DD"   (append; never overwrites)
 *   • ADD BC's real receipt lines to po_line_items (real item codes + received qty)
 *   • SUPERSEDE the manual placeholder line(s): quantity_delivered = quantity_ordered,
 *     remarks += "Superseded by BC line items on YYYY-MM-DD"
 *
 * Preserved untouched: created_by, remarks, vendor_*, mr_*, po_date, logistics dates.
 *
 * Idempotent: a second run adds no line items (deduped by item code), re-supersedes
 * nothing (skips lines already marked), and re-enriches nothing (flipped rows leave
 * the bc_source=false scope).
 *
 * Pure async — no Express req/res. dry_run=true writes NOTHING.
 */

const { supabase } = require('./supabaseAdmin')
const { fetchStandaloneLPOs, enrichLpo } = require('./bcSyncService')
const { buildStandaloneLineItems } = require('./bcTransform')
const { getBCAccessToken } = require('./bcAuth')

// App PO workflow order (mirror of client/src/utils/constants.js PO_STATUSES).
// 'Delivered to Rig' is terminal — heuristic (a) skips only a status PAST it.
const PO_STATUSES = [
  'MR Created', 'PO Released', 'Buyer Assigned', 'Vendor Confirmed',
  'At JDIL Location', 'Dispatched from JDIL', 'In Transit to JDIL',
  'In Transit to Rig', 'Delivered to Rig',
]
const DELIVERED_RANK = PO_STATUSES.indexOf('Delivered to Rig')

const now = () => new Date().toISOString()
const today = () => now().slice(0, 10)
const isEmpty = v => v == null || String(v).trim() === ''
const sanitizePrefix = s => String(s || '').trim().replace(/[^A-Za-z0-9]/g, '')
const sanitizeFy = s => String(s || '').trim().replace(/[^0-9]/g, '')

/**
 * Enrich manual POs for one rig from BC.
 * @param {{ rig_prefix:string, fiscal_years?:string[], dry_run?:boolean, limit?:number }} opts
 */
async function enrichManualPos({ rig_prefix, fiscal_years = ['2627', '2728'], dry_run = true, limit = 0 }) {
  const prefix = sanitizePrefix(rig_prefix)
  const fys = (fiscal_years || []).map(sanitizeFy).filter(Boolean)
  if (!prefix) throw Object.assign(new Error('rig_prefix is required for manual enrichment'), { hint: 'Pilot with a single rig, e.g. RD1.' })
  if (!fys.length) throw new Error('At least one fiscal year is required')

  // Make sure BC is reachable up front (clear error instead of per-PO failures).
  await getBCAccessToken()

  // ── 1. DB candidates: still-manual LPOs for this rig + fiscal years ──────────
  const { data: candAll, error: candErr } = await supabase
    .from('po_orders')
    .select('id, po_number, status, grn_number, delivered_to_rig_date, other_remarks, bc_source')
    .or('bc_source.is.null,bc_source.eq.false')
    .ilike('po_number', `${prefix}/LPO/%`)
    .order('po_number')
  if (candErr) throw new Error(`Candidate query failed: ${candErr.message}`)

  // Keep only the requested fiscal years (BC discovery is FY-scoped, so a non-FY
  // candidate would otherwise be a spurious 'not_in_bc').
  const fySet = new Set(fys)
  const candidates = (candAll || []).filter(c => {
    const m = String(c.po_number).match(/\/LPO\/(\d{4})\//)
    return m && fySet.has(m[1])
  })

  // ── 2. BC discovery (status + GRN via grans), one map for the whole rig ──────
  const { value: bcHeaders } = await fetchStandaloneLPOs({ rig_prefix: prefix, fiscal_years: fys })
  const bcMap = new Map()
  for (const h of bcHeaders) {
    const grans = Array.isArray(h.grans) ? h.grans : []
    bcMap.set(h.poNumber, {
      status: h.status ?? null,
      grn: grans.length ? (grans.map(g => g.granNumber).filter(Boolean).join('; ') || null) : null,
      granDate: grans.length ? (grans[0].granDate ?? null) : null,
    })
  }

  const { access_token } = await getBCAccessToken()

  const result = {
    dry_run, rig_filter: prefix, fiscal_years: fys,
    scanned: candidates.length,
    eligible: 0, enriched: 0, failed: 0,
    line_items_added: 0, placeholders_superseded: 0,
    skipped: { not_in_bc: 0, bc_no_grn: 0, already_has_grn: 0, status_past_delivered: 0, limit_reached: 0 },
    details: [],
  }

  // ── 3. Per-PO classify + (execute) write ────────────────────────────────────
  for (const c of candidates) {
    const po = c.po_number
    const bc = bcMap.get(po) || null

    // skip reasons (waterfall)
    if (!bc) { result.skipped.not_in_bc++; result.details.push({ po_number: po, action: 'skip', reason: 'not_in_bc', db_status: c.status }); continue }
    if (!bc.grn) { result.skipped.bc_no_grn++; result.details.push({ po_number: po, action: 'skip', reason: 'bc_no_grn', db_status: c.status, bc_status: bc.status }); continue }
    if (!isEmpty(c.grn_number)) { result.skipped.already_has_grn++; result.details.push({ po_number: po, action: 'skip', reason: 'already_has_grn', db_status: c.status, db_grn: c.grn_number }); continue }
    const rank = PO_STATUSES.indexOf(c.status)
    if (rank > DELIVERED_RANK) { result.skipped.status_past_delivered++; result.details.push({ po_number: po, action: 'skip', reason: 'status_past_delivered', db_status: c.status }); continue }

    // eligible → honour the optional cap (cap = number of POs we act on)
    result.eligible++
    if (limit > 0 && result.eligible > limit) {
      result.skipped.limit_reached++
      result.details.push({ po_number: po, action: 'skip', reason: 'limit_reached', db_status: c.status })
      continue
    }

    // compute line items from BC receipt lines
    let enr
    try {
      enr = await enrichLpo(po, access_token)
    } catch (e) {
      result.failed++
      result.details.push({ po_number: po, action: 'error', reason: `enrich fetch: ${e.message}`, db_status: c.status })
      continue
    }
    const bcLines = buildStandaloneLineItems(enr.receiptLines)   // real item lines only (blank text filtered)

    // existing line items on this PO (placeholders, or prior-run BC lines)
    const { data: existingLis, error: liErr } = await supabase
      .from('po_line_items')
      .select('id, item_name, quantity_ordered, quantity_delivered, remarks')
      .eq('po_id', c.id)
    if (liErr) {
      result.failed++
      result.details.push({ po_number: po, action: 'error', reason: `line-item read: ${liErr.message}`, db_status: c.status })
      continue
    }
    const existing = existingLis || []
    const existingNames = new Set(existing.map(l => l.item_name))
    const bcCodes = new Set(bcLines.map(l => l.item_code))

    // lines to ADD: BC item codes not already present (idempotent)
    const toAdd = bcLines.filter(l => !existingNames.has(l.item_code))
    // placeholders to SUPERSEDE: pre-existing lines that are NOT BC codes and not
    // already superseded.
    const toSupersede = existing.filter(l =>
      !bcCodes.has(l.item_name) &&
      !(l.remarks && /Superseded by BC/i.test(l.remarks)))

    const proposedRecv = bcLines.reduce((s, l) => s + (Number(l.qty_received) || 0), 0)

    const detail = {
      po_number: po, action: dry_run ? 'would_enrich' : 'enrich',
      db_status: c.status, bc_status: bc.status,
      new_grn: bc.grn, new_delivered_date: bc.granDate,
      line_items_to_add: toAdd.length, placeholders_to_supersede: toSupersede.length,
      bc_received_qty: proposedRecv,
    }

    if (dry_run) {
      result.line_items_added += toAdd.length
      result.placeholders_superseded += toSupersede.length
      result.enriched++
      result.details.push(detail)
      continue
    }

    // ── EXECUTE writes (per-PO, isolated) ─────────────────────────────────────
    try {
      // (1) add new BC line items
      if (toAdd.length) {
        const rows = toAdd.map(l => ({
          po_id: c.id,
          item_name: l.item_code,
          material_description: l.item_description ?? null,
          unit: l.uom ?? null,
          quantity_ordered: l.qty_ordered ?? 0,
          quantity_delivered: l.qty_received ?? 0,
        }))
        const { error } = await supabase.from('po_line_items').insert(rows)
        if (error) throw new Error(`line-item insert: ${error.message}`)
        result.line_items_added += rows.length
      }

      // (2) supersede manual placeholder lines
      for (const l of toSupersede) {
        const note = `Superseded by BC line items on ${today()}`
        const remarks = isEmpty(l.remarks) ? note : `${l.remarks} | ${note}`
        const { error } = await supabase.from('po_line_items')
          .update({ quantity_delivered: l.quantity_ordered ?? 0, remarks, updated_at: now() })
          .eq('id', l.id)
        if (error) throw new Error(`placeholder supersede: ${error.message}`)
        result.placeholders_superseded++
      }

      // (3) enrich the PO header + audit remark + flip bc_source. Guarded so a
      //     concurrent flip can't double-apply.
      const auditNote = `Enriched from BC on ${today()}`
      const other_remarks = isEmpty(c.other_remarks) ? auditNote : `${c.other_remarks} | ${auditNote}`
      const patch = {
        status: 'Delivered to Rig',
        grn_number: bc.grn,
        delivered_to_rig_date: bc.granDate,
        bc_po_status: bc.status,
        bc_source: true,
        bc_fetch_source: 'manual_enrich',
        bc_last_synced: now(),
        updated_at: now(),
        other_remarks,
      }
      const { error: upErr } = await supabase.from('po_orders')
        .update(patch).eq('id', c.id).or('bc_source.is.null,bc_source.eq.false')
      if (upErr) throw new Error(`po_orders update: ${upErr.message}`)

      result.enriched++
      result.details.push(detail)
      console.log(`[enrich-manual] ${po}: GRN ${bc.grn}, +${toAdd.length} lines, superseded ${toSupersede.length}, status -> Delivered to Rig`)
    } catch (e) {
      result.failed++
      result.details.push({ po_number: po, action: 'error', reason: e.message, db_status: c.status })
      console.error(`[enrich-manual] ${po} FAILED: ${e.message}`)
    }
  }

  return result
}

module.exports = { enrichManualPos }
