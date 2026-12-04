/**
 * bcSyncService.js — shared BC → staging → po_orders logic.
 *
 * Extracted so the admin routes (manual) AND the cron scheduler use ONE
 * implementation instead of two copies that could drift. These are pure async
 * functions — no Express req/res. Behaviour is identical to the original
 * sync-to-staging / promote-to-po-orders route bodies.
 *
 *   stageRig()    — fetch one rig's BOs and write within-range POs (+ line
 *                   items) to bc_po_staging under an EXISTING run id. It does
 *                   NOT create or update the bc_sync_runs row (the caller owns
 *                   the run row), so a cron run can stage all 14 rigs under one
 *                   master run.
 *   promoteRun()  — promote a run's pending INSERT staging rows to po_orders.
 */

const { getBCAccessToken } = require('./bcAuth')
const { supabase } = require('./supabaseAdmin')
const { previewSync } = require('./bcSyncProcessor')
const {
  isWithinSyncRange, extractRigPrefix, lookupRigName, lookupBuyerCode,
  loadMappingCaches, transformStandaloneLPO, buildStandaloneLineItems,
} = require('./bcTransform')
const rateLimiter = require('./bcRateLimiter')
const { withRetry } = require('./bcRetry')

// How many blanket orders we request per rig in a single BC call ($top), how
// many pages we will walk before giving up ($skip loop), and the pause between
// pages so we stay gentle on BC / the rate limiter.
const BO_FETCH_TOP     = 100
const BO_MAX_PAGES     = 10         // safety cap → up to 1,000 BOs per rig
const BO_PAGE_DELAY_MS = 500        // delay between pages

// Phase 5 — standalone LPO fetch via the `purchaseorders` master (clean, one row
// per PO, FY-filterable). linkedOrders is used ONLY for per-PO enrichment.
const LPO_FETCH_TOP     = 100
const LPO_MAX_PAGES     = 80         // purchaseorders is unique per PO; FY-scoped ≈ a few pages/rig
const LPO_PAGE_DELAY_MS = 400

const sleep = ms => new Promise(r => setTimeout(r, ms))

// ── BC query helpers ──────────────────────────────────────────────────────────
function bcBase() {
  const { BC_TENANT_ID, BC_ENVIRONMENT, BC_COMPANY_ID } = process.env
  if (!BC_TENANT_ID || !BC_ENVIRONMENT || !BC_COMPANY_ID) {
    throw Object.assign(new Error('BC data-fetch not configured in .env'), {
      hint: 'Set BC_TENANT_ID, BC_ENVIRONMENT and BC_COMPANY_ID in server/.env, then restart.',
    })
  }
  return `https://api.businesscentral.dynamics.com/v2.0/${encodeURIComponent(BC_TENANT_ID)}/${encodeURIComponent(BC_ENVIRONMENT)}/api/TCPL/Procurement/v2.0/companies(${BC_COMPANY_ID})/blanketOrdersnew`
}

// Same filter logic the routes use: per-rig + fiscal-year, plain rig prefix,
// fiscal-year across ALL rigs, or none.
function buildFilter(rig_prefix, fiscal_years) {
  if (rig_prefix && fiscal_years.length) {
    return `&$filter=${fiscal_years.map(fy => `startswith(documentNo,'${rig_prefix}/BO/${fy}')`).join(' or ')}`
  }
  if (rig_prefix) return `&$filter=startswith(documentNo,'${rig_prefix}/')`
  // All-rigs (no prefix) but fiscal years given → STILL constrain by FY. Without
  // this the fetch runs completely unfiltered and, ordered by documentNo desc,
  // fills its 1000-BO page cap with old out-of-range BOs (TAWS/… FY2324 etc.) —
  // so every in-range BO is truncated away and 0 are staged (the all-rigs manual
  // sync bug). contains('/BO/<fy>/') matches that FY segment across every rig.
  // CAVEAT: the in-range set (~3300 BOs for 2627+2728) still exceeds the 1000-BO
  // safety cap (BO_MAX_PAGES × BO_FETCH_TOP), so a single all-rigs call remains
  // partially truncated. Run per-rig (as the cron does) for complete coverage;
  // this guard only prevents the pathological "all old BOs / 0 staged" outcome.
  if (fiscal_years.length) {
    return `&$filter=${fiscal_years.map(fy => `contains(documentNo,'/BO/${fy}/')`).join(' or ')}`
  }
  return ''
}

// NOTE: BC returns at most $top=100 BOs per call. A rig can have more than that,
// so we PAGINATE with $skip, walking pages until BC returns a short page (natural
// end) or we hit BO_MAX_PAGES (safety cap). likely_truncated is TRUE only when we
// stop at the safety cap — i.e. there may still be more BOs we never fetched.
// A full first page is NO LONGER truncation on its own; it just means "fetch the
// next page". (Oct 2026: RV1DD hits the 100-per-page ceiling and needs paging.)
async function fetchBlanketOrders({ rig_prefix, fiscal_years, label }) {
  const { access_token } = await getBCAccessToken()   // token stays UNWRAPPED (no limiter/retry)
  const expand = '$expand=blanketLines($expand=linkedOrders($expand=receiptHeaders($expand=receiptLines)))'
  const filter = buildFilter(rig_prefix, fiscal_years)
  const rigTag = rig_prefix || '(all)'

  console.log(`[bc-pagination] Starting pagination for rig ${rigTag}`)

  const all = []
  let page = 0
  let hitCap = false
  for (page = 1; page <= BO_MAX_PAGES; page++) {
    const skip = (page - 1) * BO_FETCH_TOP
    const url = `${bcBase()}?$top=${BO_FETCH_TOP}&$skip=${skip}&$orderby=documentNo desc&${expand}${filter}`
    console.log(`[bc-sync]${label ? ` ${label}` : ''} GET ${url}`)   // URL + status only — never the token

    // Wrap only the DATA fetch with rate limiter + retry (the sync-to-staging
    // endpoint and the cron scheduler both reach BC through here). The token
    // fetch above stays outside the limiter to avoid re-entrant deadlock.
    await rateLimiter.acquire()
    let r
    try {
      r = await withRetry(() => fetch(url, { headers: { Authorization: `Bearer ${access_token}`, Accept: 'application/json' } }), { maxAttempts: 3 })
    } finally {
      rateLimiter.release()
    }
    const text = await r.text()
    let data = null
    try { data = JSON.parse(text) } catch { /* non-JSON body */ }
    if (!r.ok) {
      throw Object.assign(new Error(data?.error?.message || `BC API returned HTTP ${r.status}`), {
        hint: 'Check BC_ENVIRONMENT, BC_COMPANY_ID and app permissions.',
      })
    }

    const pageValue = Array.isArray(data?.value) ? data.value : []
    all.push(...pageValue)

    console.log(`[bc-pagination] Rig ${rigTag} page ${page}: fetched ${pageValue.length} BOs (cumulative: ${all.length})`)

    if (pageValue.length < BO_FETCH_TOP) break          // short page → natural end
    if (page >= BO_MAX_PAGES) { hitCap = true; break }   // safety cap → maybe more exist
    await sleep(BO_PAGE_DELAY_MS)                         // be gentle between pages
  }

  const pages_fetched = page
  console.log(`[bc-pagination] Completed: ${pages_fetched} pages, ${all.length} total BOs${hitCap ? ' (SAFETY CAP HIT — may be truncated)' : ''}`)

  return {
    value: all,
    bo_count: all.length,
    pages_fetched,
    likely_truncated: hitCap,                            // only true at the safety cap
    truncation_reason: hitCap ? 'safety_cap' : null,
  }
}

// ── Stage one rig under an existing run ────────────────────────────────────────
/**
 * @param {{ rig_prefix: string, fiscal_years: string[], runId: string, label?: string }} opts
 * @returns {Promise<{ total_bos, total_pos, within, before, staging_rows, line_items, warnings_count, skipped_line_items }>}
 */
async function stageRig({ rig_prefix, fiscal_years, runId, label }) {
  const fetched = await fetchBlanketOrders({ rig_prefix, fiscal_years, label })
  if (fetched.likely_truncated) {
    console.warn(`[bc-truncation] Rig ${rig_prefix || '(all)'} hit the ${fetched.pages_fetched}-page safety cap (${fetched.bo_count} BOs). There may be more — raise BO_MAX_PAGES or add deeper paging.`)
  }
  const preview = await previewSync(fetched, supabase)

  // Build staging PO records (each with its line items) for within-range POs.
  const poRecords = []   // [{ row, lineItems }]
  let within = 0, before = 0, skippedLineItems = 0
  for (const bo of preview.blanket_orders) {
    for (const po of bo.pos_processed) {
      const td = po.transformed_data
      if (!isWithinSyncRange(td.mr_date)) { before++; continue }
      within++
      if (!td.po_number) continue   // po_number is NOT NULL in staging — skip if absent

      const qtyPending = po.quantities_pending_confirmation ?? !!(po.gran_data?.grn_number)

      const warnings = []
      if (!bo.rig_matched) warnings.push(`unknown rig: ${bo.rig_prefix || '(none)'}`)
      if (po.buyer_lookup?.needs_manual_review) {
        warnings.push(`buyer not assigned - needs manual review${po.buyer_lookup.bc_value ? ` (${po.buyer_lookup.bc_value})` : ' (empty)'}`)
      }
      if (qtyPending) warnings.push('⚠️ GRN received - rig team needs to confirm quantities')

      const row = {
        mr_number: td.mr_number, mr_description: td.mr_description, mr_date: td.mr_date,
        rig_name: td.rig_name, office_location: td.office_location,
        po_number: td.po_number, vendor_code: td.vendor_code, vendor_name: td.vendor_name,
        material_description_1: td.material_description_1, material_description_2: td.material_description_2,
        po_date: td.po_date, po_status: td.po_status, bc_po_status: td.bc_po_status,
        buyer_code: td.buyer_code, buyer_code_raw: td.buyer_code_raw,
        grn_number: po.gran_data?.grn_number ?? null, gran_date: po.gran_data?.gran_date ?? null,
        bc_blanket_order_id: td.bc_blanket_order_id, bc_linked_order_id: td.bc_linked_order_id,
        sync_run_id: runId,
        sync_action: po.action_needed || 'INSERT',
        promotion_status: 'pending',
        quantities_pending_confirmation: qtyPending,
        processed_warnings: warnings.length ? warnings : null,
      }
      // Skip line items lacking an item code or ordered qty.
      const lineItems = (po.line_items || []).filter(li => {
        const ok = li.item_code && li.qty_ordered != null
        if (!ok) skippedLineItems++
        return ok
      })
      poRecords.push({ row, lineItems })
    }
  }

  // Insert PO rows (capturing ids), then their line items. PostgREST returns
  // inserted rows in input order, so we zip by index within each chunk.
  let lineItemsStaged = 0
  for (let i = 0; i < poRecords.length; i += 500) {
    const chunk = poRecords.slice(i, i + 500)
    const { data: inserted, error: insErr } = await supabase
      .from('bc_po_staging').insert(chunk.map(rec => rec.row)).select('id')
    if (insErr) throw new Error(`Staging insert failed: ${insErr.message}`)

    const liRows = []
    inserted.forEach((ins, idx) => {
      const rec = chunk[idx]
      for (const li of rec.lineItems) {
        const n = Number(li.bc_line_no)
        liRows.push({
          bc_staging_id:      ins.id,
          po_number:          rec.row.po_number,
          bc_line_no:         Number.isFinite(n) ? n : null,
          item_code:          li.item_code,
          item_description:   li.item_description ?? null,
          qty_ordered:        li.qty_ordered ?? null,
          qty_received:       li.qty_received ?? 0,
          uom:                li.uom ?? null,
          bc_blanket_line_id: li.bc_blanket_line_id ?? null,
        })
      }
    })
    for (let j = 0; j < liRows.length; j += 500) {
      const { error: liErr } = await supabase.from('bc_po_line_items_staging').insert(liRows.slice(j, j + 500))
      if (liErr) throw new Error(`Line item insert failed: ${liErr.message}`)
    }
    lineItemsStaged += liRows.length
  }

  if (skippedLineItems) console.warn(`[bc-sync] run ${runId}${label ? ` ${label}` : ''}: skipped ${skippedLineItems} line item(s) missing item_code/qty_ordered`)

  return {
    total_bos: preview.total_bos, total_pos: preview.total_pos,
    within, before,
    staging_rows: poRecords.length, line_items: lineItemsStaged,
    warnings_count: poRecords.filter(rec => rec.row.processed_warnings).length,
    skipped_line_items: skippedLineItems,
    likely_truncated: fetched.likely_truncated, bo_count: fetched.bo_count,
    pages_fetched: fetched.pages_fetched, truncation_reason: fetched.truncation_reason,
  }
}

// ════════════════════════════════════════════════════════════════════════════
// Phase 5 — Standalone LPO fetch (purchaseorders discovery + linkedOrders enrich)
// ════════════════════════════════════════════════════════════════════════════

// companies(...) base for the Procurement API (shared by the LPO endpoints).
function coBase() {
  const { BC_TENANT_ID, BC_ENVIRONMENT, BC_COMPANY_ID } = process.env
  if (!BC_TENANT_ID || !BC_ENVIRONMENT || !BC_COMPANY_ID) {
    throw Object.assign(new Error('BC data-fetch not configured in .env'), {
      hint: 'Set BC_TENANT_ID, BC_ENVIRONMENT and BC_COMPANY_ID in server/.env, then restart.',
    })
  }
  return `https://api.businesscentral.dynamics.com/v2.0/${encodeURIComponent(BC_TENANT_ID)}/${encodeURIComponent(BC_ENVIRONMENT)}/api/TCPL/Procurement/v2.0/companies(${BC_COMPANY_ID})`
}

// Rate-limited + retried GET (same wrapping as fetchBlanketOrders). Never logs token.
async function rlFetchJson(url, access_token) {
  await rateLimiter.acquire()
  let r
  try {
    r = await withRetry(() => fetch(url, { headers: { Authorization: `Bearer ${access_token}`, Accept: 'application/json' } }), { maxAttempts: 3 })
  } finally {
    rateLimiter.release()
  }
  const text = await r.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  if (!r.ok) throw Object.assign(new Error(data?.error?.message || `BC API returned HTTP ${r.status}`), { hint: 'Check BC config / app permissions.' })
  return data
}

// Sanitize a rig prefix / fiscal year for safe inclusion in an OData literal.
const sanitizePrefix = p => String(p || '').trim().replace(/[^A-Za-z0-9]/g, '')
const sanitizeFy     = f => String(f || '').trim().replace(/[^0-9]/g, '')

/**
 * Fetch standalone LPO headers for a rig from the `purchaseorders` master,
 * filtered by fiscal year(s) on the poNumber prefix, expanding `grans` for GRN.
 * Returns deduped-by-poNumber header records (BC returns one row per PO already).
 * @param {{ rig_prefix:string, fiscal_years:string[] }} opts
 * @returns {Promise<{ value:Array, count:number, likely_truncated:boolean }>}
 */
async function fetchStandaloneLPOs({ rig_prefix, fiscal_years }) {
  const prefix = sanitizePrefix(rig_prefix)
  const fys = (fiscal_years || []).map(sanitizeFy).filter(Boolean)
  if (!prefix) return { value: [], count: 0, likely_truncated: false }
  const { access_token } = await getBCAccessToken()

  // One clause per fiscal year: startswith(poNumber,'<prefix>/LPO/<fy>')
  const clauses = (fys.length ? fys : ['']).map(fy =>
    fy ? `startswith(poNumber,'${prefix}/LPO/${fy}')` : `startswith(poNumber,'${prefix}/LPO/')`)
  const filter = `&$filter=${clauses.join(' or ')}`
  const expand = '$expand=grans'

  const byPo = new Map()
  let hitCap = false
  for (let page = 1; page <= LPO_MAX_PAGES; page++) {
    const skip = (page - 1) * LPO_FETCH_TOP
    const url = `${coBase()}/purchaseorders?$top=${LPO_FETCH_TOP}&$skip=${skip}&$orderby=poNumber&${expand}${filter}`
    const data = await rlFetchJson(url, access_token)
    const rows = Array.isArray(data?.value) ? data.value : []
    for (const r of rows) if (r.poNumber && !byPo.has(r.poNumber)) byPo.set(r.poNumber, r)
    if (rows.length < LPO_FETCH_TOP) break
    if (page >= LPO_MAX_PAGES) { hitCap = true; break }
    await new Promise(res => setTimeout(res, LPO_PAGE_DELAY_MS))
  }
  return { value: [...byPo.values()], count: byPo.size, likely_truncated: hitCap }
}

/**
 * Enrich ONE standalone LPO via linkedOrders: header fields (BuyerCode, vendorNo,
 * Desc1/2, poStatus) + Item-only receipt lines (with received quantities).
 * linkedOrders is link-duplicated, so we dedupe receiptLines by id across rows.
 * @param {string} poNumber
 * @param {string} access_token
 * @returns {Promise<{ found:boolean, BuyerCode, vendorNo, vendorName, Desc1, Desc2, poStatus, id, receiptLines:Array }>}
 */
async function enrichLpo(poNumber, access_token) {
  const url = `${coBase()}/linkedOrders?$filter=documentNo eq '${poNumber}'&$expand=receiptHeaders($expand=receiptLines)`
  const data = await rlFetchJson(url, access_token)
  const rows = Array.isArray(data?.value) ? data.value : []
  if (!rows.length) return { found: false, receiptLines: [] }
  const head = rows[0]
  const linesById = new Map()
  for (const row of rows) {
    for (const h of (Array.isArray(row.receiptHeaders) ? row.receiptHeaders : [])) {
      for (const l of (Array.isArray(h.receiptLines) ? h.receiptLines : [])) {
        const key = l.id || `${l.itemNo}|${l.lineNo}|${l.receivedQty}`
        if (!linesById.has(key)) linesById.set(key, l)
      }
    }
  }
  return {
    found:      true,
    BuyerCode:  head.BuyerCode ?? null,
    vendorNo:   head.vendorNo ?? null,
    vendorName: head.vendorName ?? null,
    Desc1:      head.Desc1 ?? null,
    Desc2:      head.Desc2 ?? null,
    poStatus:   head.poStatus ?? null,
    id:         head.id ?? null,
    receiptLines: [...linesById.values()],
  }
}

/**
 * Stage one rig's standalone LPOs under an existing run id. Runs AFTER the
 * BO-walk; dedupes against this run's staging AND existing po_orders, so only
 * genuinely-missing LPOs are staged. Bounded by timeBudgetMs (soft cap — stops
 * cleanly, the caller's per-rig Promise.race is the hard backstop).
 * @param {{ rig_prefix:string, fiscal_years:string[], runId:string, timeBudgetMs?:number, label?:string, cache?:object }} opts
 */
async function stageRigLpos({ rig_prefix, fiscal_years, runId, timeBudgetMs = 5 * 60_000, label, cache = null }) {
  const started = Date.now()
  const deadline = started + timeBudgetMs
  const tag = rig_prefix || '(none)'
  const { access_token } = await getBCAccessToken()
  const mappingCache = cache || await loadMappingCaches(supabase)

  // 1. Discover headers from purchaseorders.
  const { value: headers, count, likely_truncated } = await fetchStandaloneLPOs({ rig_prefix, fiscal_years })
  console.log(`[standalone-lpo] Fetched ${count} POs from purchaseorders for rig ${tag}${label ? ` (${label})` : ''}`)
  if (!count) return { discovered: 0, skipped_existing: 0, staged: 0, line_items: 0, enriched: 0, timed_out: false, likely_truncated }

  const poNumbers = headers.map(h => h.poNumber)

  // 2. Build the skip set: already in po_orders, or already staged this run.
  const skip = new Set()
  for (let i = 0; i < poNumbers.length; i += 300) {
    const chunk = poNumbers.slice(i, i + 300)
    const [{ data: inPo }, { data: inStaging }] = await Promise.all([
      supabase.from('po_orders').select('po_number').in('po_number', chunk),
      supabase.from('bc_po_staging').select('po_number').eq('sync_run_id', runId).in('po_number', chunk),
    ])
    for (const r of inPo || []) skip.add(r.po_number)
    for (const r of inStaging || []) skip.add(r.po_number)
  }
  const todo = headers.filter(h => !skip.has(h.poNumber))
  console.log(`[standalone-lpo] Skipped ${count - todo.length} POs already captured via BO-walk / existing for rig ${tag}`)

  // 3. Enrich + transform the genuinely-new LPOs (within the time budget).
  const poRecords = []
  let enriched = 0, timed_out = false, filteredNonItemTotal = 0
  for (const po of todo) {
    if (Date.now() > deadline) { timed_out = true; console.warn(`[standalone-lpo] Time budget reached for rig ${tag} — staged ${poRecords.length}/${todo.length} new POs`); break }

    let enrich = { found: false, receiptLines: [] }
    try {
      console.log(`[standalone-lpo] Enriching PO ${po.poNumber} with linkedOrders`)
      enrich = await enrichLpo(po.poNumber, access_token)
      if (enrich.found) enriched++
    } catch (e) {
      console.warn(`[standalone-lpo] Enrichment failed for PO ${po.poNumber}: ${e.message} — staging header-only`)
    }

    const rigPrefixVal = extractRigPrefix(po.poNumber)
    const rigLookup = await lookupRigName(rigPrefixVal, supabase, mappingCache)
    const buyerLookup = enrich.BuyerCode ? await lookupBuyerCode(enrich.BuyerCode, supabase, mappingCache) : { jdil_code: null, matched: false, needs_manual_review: true }

    const row = transformStandaloneLPO(po, enrich, { rigName: rigLookup.rig_name, buyerLookupResult: buyerLookup })

    const allLines = Array.isArray(enrich.receiptLines) ? enrich.receiptLines : []
    const lineItems = buildStandaloneLineItems(allLines)
    const nonItem = allLines.length - lineItems.length
    if (nonItem > 0) { filteredNonItemTotal += nonItem; console.log(`[standalone-lpo] Filtered ${nonItem} blank text/comment lines from PO ${po.poNumber}`) }

    const warnings = []
    if (!rigLookup.matched) warnings.push(`unknown rig: ${rigPrefixVal || '(none)'}`)
    if (buyerLookup.needs_manual_review) warnings.push(`buyer not assigned - needs manual review${buyerLookup.bc_value ? ` (${buyerLookup.bc_value})` : ''}`)

    // Build the staging row by EXPLICITLY whitelisting real bc_po_staging columns
    // (same pattern as stageRig's BO-walk row). Do NOT spread ...row: the transform
    // output also carries po_orders-only fields (bc_source, bc_last_synced) that have
    // no column on bc_po_staging and make PostgREST reject the whole insert.
    poRecords.push({
      row: {
        mr_number: row.mr_number, mr_description: row.mr_description, mr_date: row.mr_date,
        rig_name: row.rig_name, office_location: row.office_location,
        po_number: row.po_number, vendor_code: row.vendor_code, vendor_name: row.vendor_name,
        vendor_contact_person: row.vendor_contact_person, vendor_phone: row.vendor_phone,
        material_description_1: row.material_description_1,
        material_description_2: row.material_description_2,
        po_date: row.po_date, po_status: row.po_status, bc_po_status: row.bc_po_status,
        buyer_code: row.buyer_code, buyer_code_raw: row.buyer_code_raw,
        grn_number: row.grn_number, gran_date: row.gran_date,
        bc_blanket_order_id: row.bc_blanket_order_id, bc_linked_order_id: row.bc_linked_order_id,
        bc_fetch_source: row.bc_fetch_source,                              // 'standalone_lpo'
        quantities_pending_confirmation: row.quantities_pending_confirmation,
        sync_run_id: runId,
        sync_action: 'INSERT',
        promotion_status: 'pending',
        processed_warnings: warnings.length ? warnings : null,
      },
      lineItems,
    })
  }

  if (!poRecords.length) return { discovered: count, skipped_existing: count - todo.length, staged: 0, line_items: 0, enriched, timed_out, likely_truncated }

  // 4. Insert staging rows + their line items (same chunked pattern as stageRig).
  let lineItemsStaged = 0
  for (let i = 0; i < poRecords.length; i += 500) {
    const chunk = poRecords.slice(i, i + 500)
    const { data: inserted, error: insErr } = await supabase
      .from('bc_po_staging').insert(chunk.map(rec => rec.row)).select('id')
    if (insErr) throw new Error(`Standalone LPO staging insert failed: ${insErr.message}`)

    const liRows = []
    inserted.forEach((ins, idx) => {
      const rec = chunk[idx]
      for (const li of rec.lineItems) {
        liRows.push({
          bc_staging_id:      ins.id,
          po_number:          rec.row.po_number,
          bc_line_no:         li.bc_line_no,
          item_code:          li.item_code,
          item_description:   li.item_description ?? null,
          qty_ordered:        li.qty_ordered ?? null,
          qty_received:       li.qty_received ?? 0,
          uom:                li.uom ?? null,
          bc_blanket_line_id: li.bc_blanket_line_id ?? null,
        })
      }
    })
    for (let j = 0; j < liRows.length; j += 500) {
      const { error: liErr } = await supabase.from('bc_po_line_items_staging').insert(liRows.slice(j, j + 500))
      if (liErr) throw new Error(`Standalone LPO line item insert failed: ${liErr.message}`)
    }
    lineItemsStaged += liRows.length
  }

  console.log(`[standalone-lpo] Staged ${poRecords.length} new standalone POs for rig ${tag} (${lineItemsStaged} line items, ${enriched} enriched${timed_out ? ', TIME-LIMITED' : ''})`)
  return {
    discovered: count,
    skipped_existing: count - todo.length,
    staged: poRecords.length,
    line_items: lineItemsStaged,
    enriched,
    non_item_lines_filtered: filteredNonItemTotal,
    timed_out,
    likely_truncated,
  }
}

// ── Promote a run's pending INSERT staging rows into po_orders ──────────────────
/**
 * @param {{ sync_run_id: string, batch_size?: number, dry_run?: boolean, createdBy?: string|null }} opts
 * createdBy is the users(id) to stamp onto new po_orders rows; null for cron
 * (po_orders.created_by is nullable).
 */
async function promoteRun({ sync_run_id, batch_size = 10, dry_run = false, createdBy = null }) {
  const bs = Math.min(Math.max(parseInt(batch_size, 10) || 10, 1), 1000)
  const now = () => new Date().toISOString()
  const dateOrNull = v => (v ? String(v) : null)

  // ── Vendor master auto-linking (CREATE-only; NEVER updates an existing vendor) ──
  // Matches by name (vendors has no code column). Loaded once per promote call and
  // kept current in memory. Applies to BOTH the BO-walk and standalone paths since
  // both flow through here. contact_person/phone are only present for standalone
  // LPOs (carried on staging via v42); BO-walk vendors are created with name only.
  const normName = n => (n == null ? '' : String(n).trim().toLowerCase())
  let _vendorCache = null
  async function vendorMap() {
    if (_vendorCache) return _vendorCache
    _vendorCache = new Map()
    const { data } = await supabase.from('vendors').select('id, name')
    for (const v of data || []) { const k = normName(v.name); if (k && !_vendorCache.has(k)) _vendorCache.set(k, v.id) }
    return _vendorCache
  }
  async function resolveVendorId(name, contact, phone) {
    const key = normName(name)
    if (!key) return { id: null, created: false }
    const cache = await vendorMap()
    if (cache.has(key)) return { id: cache.get(key), created: false }   // link only — never touch existing data
    const { data, error } = await supabase.from('vendors')
      .insert({ name: String(name).trim(), contact_person: contact || null, phone: phone || null, is_active: true })
      .select('id').single()
    if (error) {
      const { data: again } = await supabase.from('vendors').select('id').ilike('name', String(name).trim()).limit(1)
      const id = again?.[0]?.id || null
      if (id) cache.set(key, id)
      return { id, created: false }
    }
    cache.set(key, data.id)
    return { id: data.id, created: true }
  }

  const { data: staging, error } = await supabase
    .from('bc_po_staging').select('*')
    .eq('sync_run_id', sync_run_id).eq('promotion_status', 'pending').eq('sync_action', 'INSERT')
    .order('created_at', { ascending: true })
    .limit(bs)
  if (error) throw new Error(error.message)

  // Pre-fetch line items for the batch.
  const liByStaging = new Map()
  const ids = staging.map(s => s.id)
  for (let i = 0; i < ids.length; i += 200) {
    const { data: lis } = await supabase.from('bc_po_line_items_staging').select('*').in('bc_staging_id', ids.slice(i, i + 200)).order('bc_line_no', { ascending: true })
    for (const li of lis || []) { const a = liByStaging.get(li.bc_staging_id) || []; a.push(li); liByStaging.set(li.bc_staging_id, a) }
  }

  const details = []
  let pos_promoted = 0, pos_failed = 0, pos_skipped = 0, line_items_promoted = 0
  // po_number -> existing/created po_id. Catches in-batch splits: one PO's line
  // items can arrive across several staging rows (e.g. one per blanket line), so
  // later rows for the same PO must ADD their missing line items, not be skipped.
  const seenPoIdByNumber = new Map()
  // po_id -> Set<item_name> already present. Seeded from DB on first use, then
  // kept current in memory as we insert within this batch.
  const existingItemsByPoId = new Map()
  let line_items_added_to_existing = 0   // extra observability (new behaviour)

  async function existingItemsFor(poId) {
    if (existingItemsByPoId.has(poId)) return existingItemsByPoId.get(poId)
    const { data: existing } = await supabase.from('po_line_items').select('item_name').eq('po_id', poId)
    const set = new Set((existing || []).map(r => r.item_name))
    existingItemsByPoId.set(poId, set)
    return set
  }

  for (const s of staging) {
    const stagingLis = (liByStaging.get(s.id) || []).filter(li => li.item_code)  // item_name NOT NULL

    // Resolve an existing po_id for this po_number: created earlier in this batch,
    // or already present in po_orders.
    let poId = seenPoIdByNumber.get(s.po_number) || null
    if (!poId) {
      const { data: dup } = await supabase.from('po_orders').select('id').eq('po_number', s.po_number).limit(1)
      if (dup && dup.length) { poId = dup[0].id; seenPoIdByNumber.set(s.po_number, poId) }
    }

    // ── CASE B: PO already exists → add only its MISSING line items ──────────────
    // Match key is (po_id, item_name) — po_line_items has no bc_line_no column.
    if (poId) {
      const existingSet = await existingItemsFor(poId)
      const newLis = []
      for (const li of stagingLis) {
        if (existingSet.has(li.item_code)) continue   // true duplicate line item
        existingSet.add(li.item_code)                 // also dedups within this row
        newLis.push(li)
      }
      const dupCount = stagingLis.length - newLis.length

      if (dry_run) {
        if (newLis.length) {
          pos_promoted++; line_items_promoted += newLis.length
          details.push({ po_number: s.po_number, status: 'would_promote', new_po_id: poId, line_items: newLis.length, existing_po: true, reason: `would add ${newLis.length} line item(s) to existing PO` })
        } else {
          pos_skipped++
          details.push({ po_number: s.po_number, status: 'would_skip', new_po_id: poId, reason: 'all_line_items_present' })
        }
        continue
      }

      // Existing PO (UPDATE case) — three safe, independent writes. Vendor, po_date
      // and logistics dates stay untouched; bc_source stays true throughout.
      {
        const { data: curRows } = await supabase.from('po_orders')
          .select('bc_source, status, grn_number, delivered_to_rig_date, other_remarks, material_description_1, material_description_2, vendor_id')
          .eq('id', poId).limit(1)
        const cur = curRows?.[0] || {}
        const isEmpty = v => v == null || String(v).trim() === ''

        // (a) FIX 3 — fill material_description_1/2 from BC ONLY where the PO's
        //     current value is empty. Never overwrite a manual edit or a prior
        //     sync. Also stamps bc_last_synced. (Unchanged behaviour.)
        const patch = { bc_last_synced: now() }
        for (const k of ['material_description_1', 'material_description_2']) {
          if (isEmpty(cur[k]) && !isEmpty(s[k])) patch[k] = s[k]
        }
        // Vendor master auto-link — only when the PO has no vendor_id yet (never
        // overwrites an existing link; never updates the vendor master row itself).
        if (isEmpty(cur.vendor_id) && !isEmpty(s.vendor_name)) {
          const vend = await resolveVendorId(s.vendor_name, s.vendor_contact_person, s.vendor_phone)
          if (vend.id) { patch.vendor_id = vend.id; console.log(`[vendor-link] Linked existing PO ${s.po_number} to vendor ${vend.id}${vend.created ? ' (created)' : ''}`) }
        }
        await supabase.from('po_orders').update(patch).eq('id', poId)

        // (b) GRN smart propagation — when staging carries a GRN (number + date):
        //     compare with the PO's current values. Same → skip. Different → write
        //     it through (BC wins) and mark 'Delivered to Rig'; if the PO already
        //     held a GRN/date (e.g. entered by the rig), APPEND an audit note to
        //     other_remarks preserving the old value before overwriting (never
        //     deletes existing remarks). Guarded by bc_source=true so the 235
        //     original manual POs are never touched.
        const stagedGrnDate = dateOrNull(s.gran_date)
        const hasStagingGrn = !isEmpty(s.grn_number) && !isEmpty(stagedGrnDate)
        if (hasStagingGrn && cur.bc_source === true) {
          const grnDiffers =
            cur.grn_number !== s.grn_number ||
            String(cur.delivered_to_rig_date || '') !== String(stagedGrnDate || '')
          if (!grnDiffers) {
            console.log(`[bc-promote] GRN already correct for PO ${s.po_number} - skipped`)
          } else {
            const oldGrn = cur.grn_number
            const oldDate = cur.delivered_to_rig_date
            const hadOld = !isEmpty(oldGrn) || !isEmpty(oldDate)
            const upd = {
              grn_number:            s.grn_number,
              delivered_to_rig_date: stagedGrnDate,
              status:                'Delivered to Rig',
              updated_at:            now(),
            }
            if (hadOld) {
              const today = now().slice(0, 10)   // YYYY-MM-DD
              const note = `GRN updated from BC on ${today}. Previous GRN entered by rig: ${oldGrn || 'none'}, Previous Date: ${oldDate || 'none'}`
              upd.other_remarks = isEmpty(cur.other_remarks) ? note : `${cur.other_remarks} | ${note}`
              console.log(`[bc-promote] GRN updated for PO ${s.po_number}: NEW=${s.grn_number}, OLD=${oldGrn || 'none'}, remark added`)
            } else {
              console.log(`[bc-promote] GRN set for PO ${s.po_number}: value=${s.grn_number} (previously empty)`)
            }
            await supabase.from('po_orders').update(upd).eq('id', poId).eq('bc_source', true)
          }
        } else if (hasStagingGrn && cur.bc_source !== true) {
          console.log(`[bc-promote] Skipped GRN update for PO ${s.po_number}: not BC source`)
        }

        // (c) Received-qty sync — propagate BC's receiptLine receivedQty onto the
        //     line items ALREADY on this PO, matched by item_name == BC itemNo.
        //     Raises quantity_delivered UP to BC's received qty; NEVER lowers it,
        //     and leaves quantity_ordered and line remarks untouched. BC-sourced
        //     POs only (the 235 original manual rows stay out). Covers EVERY
        //     existing line on the PO — not only ones compared against newLis — so
        //     a PO flipped to 'Delivered to Rig' by a GRN no longer keeps its
        //     lines stuck at delivered 0 / pending = ordered.
        if (cur.bc_source === true) {
          // Received qty per item code for this PO. extractLineItems already sums
          // receiptLines per code and stamps that total on each ordered line, so
          // take the MAX across staging rows (the per-PO received total) rather
          // than summing — summing would double-count a code on multiple lines.
          const recvByCode = new Map()
          for (const li of stagingLis) {
            const q = Number(li.qty_received) || 0
            if (li.item_code != null && q > 0) {
              recvByCode.set(li.item_code, Math.max(recvByCode.get(li.item_code) || 0, q))
            }
          }
          if (recvByCode.size) {
            const { data: existingRows } = await supabase.from('po_line_items')
              .select('id, item_name, quantity_delivered').eq('po_id', poId).in('item_name', [...recvByCode.keys()])
            for (const row of existingRows || []) {
              const staged = recvByCode.get(row.item_name)
              if (staged == null) continue
              const current = Number(row.quantity_delivered) || 0
              if (staged > current) {
                await supabase.from('po_line_items')
                  .update({ quantity_delivered: staged, updated_at: now() }).eq('id', row.id)
                console.log(`[bc-promote] Delivered qty for PO ${s.po_number} item ${row.item_name}: ${current} -> ${staged}`)
              }
            }
          }
        }
      }

      if (newLis.length === 0) {
        pos_skipped++
        await supabase.from('bc_po_staging')
          .update({ promotion_status: 'skipped', promoted_po_id: poId, promotion_notes: 'no new line items to add - all already present' })
          .eq('id', s.id)
        details.push({ po_number: s.po_number, status: 'skipped', new_po_id: poId, reason: 'all_line_items_present' })
        continue
      }

      const liRows = newLis.map(li => ({
        po_id: poId,
        item_name: li.item_code,
        material_description: li.item_description ?? null,
        unit: li.uom ?? null,
        quantity_ordered: li.qty_ordered ?? 0,
        quantity_delivered: li.qty_received ?? 0,
      }))
      const { data: insertedLis, error: liErr } = await supabase.from('po_line_items').insert(liRows).select('id')
      if (liErr) {
        // The PO pre-existed — never delete it. Just mark this staging row failed.
        pos_failed++
        await supabase.from('bc_po_staging').update({ promotion_status: 'failed', promotion_notes: `Line item insert (existing PO): ${liErr.message}` }).eq('id', s.id)
        details.push({ po_number: s.po_number, status: 'failed', new_po_id: poId, error: liErr.message })
        continue
      }
      line_items_promoted += insertedLis.length
      line_items_added_to_existing += insertedLis.length

      // Mark staged line items: newly inserted → promoted (link id by order);
      // the duplicates in this row → skipped.
      const newSet = new Set(newLis)
      for (const li of stagingLis) {
        if (!newSet.has(li)) {
          await supabase.from('bc_po_line_items_staging').update({ promotion_status: 'skipped', promotion_notes: 'already_in_po_line_items' }).eq('id', li.id)
        }
      }
      for (let k = 0; k < newLis.length; k++) {
        await supabase.from('bc_po_line_items_staging')
          .update({ promotion_status: 'promoted', promoted_at: now(), promoted_line_item_id: insertedLis[k]?.id ?? null })
          .eq('id', newLis[k].id)
      }

      // (bc_last_synced + any fill-if-empty material fields were already written
      // above for this existing PO — see FIX 3 block.)

      await supabase.from('bc_po_staging')
        .update({ promotion_status: 'promoted', promoted_at: now(), promoted_po_id: poId,
                  promotion_notes: `added ${insertedLis.length} new line items to existing PO${dupCount ? ` (${dupCount} existing items unchanged)` : ''}` })
        .eq('id', s.id)
      pos_promoted++
      details.push({ po_number: s.po_number, status: 'promoted', new_po_id: poId, line_items_added: insertedLis.length, duplicates: dupCount, existing_po: true })
      continue
    }

    // ── CASE A: brand-new PO → insert PO + ALL its line items (original flow) ─────
    if (dry_run) {
      details.push({ po_number: s.po_number, status: 'would_promote', new_po_id: null, line_items: stagingLis.length })
      pos_promoted++; line_items_promoted += stagingLis.length
      continue
    }

    // 1. Insert the PO. Auto-link the vendor (create if new; never update existing).
    const vend = await resolveVendorId(s.vendor_name, s.vendor_contact_person, s.vendor_phone)
    if (vend.id) console.log(vend.created
      ? `[vendor-link] Created new vendor from BC data for PO ${s.po_number} (id ${vend.id})`
      : `[vendor-link] Linked PO ${s.po_number} to existing vendor ${vend.id}`)
    const poRow = {
      mr_number: s.mr_number, po_number: s.po_number, mr_description: s.mr_description,
      mr_date: dateOrNull(s.mr_date), rig_name: s.rig_name, office_location: s.office_location,
      vendor_code: s.vendor_code, vendor_name: s.vendor_name, vendor_id: vend.id,
      material_description_1: s.material_description_1, material_description_2: s.material_description_2,
      po_date: dateOrNull(s.po_date), status: s.po_status, bc_po_status: s.bc_po_status, buyer_code: s.buyer_code,
      grn_number: s.grn_number, delivered_to_rig_date: dateOrNull(s.gran_date),
      quantities_pending_confirmation: s.quantities_pending_confirmation,
      bc_blanket_order_id: s.bc_blanket_order_id, bc_linked_order_id: s.bc_linked_order_id,
      bc_fetch_source: s.bc_fetch_source ?? null,
      bc_source: true, bc_last_synced: now(), created_by: createdBy, updated_at: now(),
    }
    const { data: newPo, error: poErr } = await supabase.from('po_orders').insert(poRow).select('id').single()
    if (poErr) {
      pos_failed++
      await supabase.from('bc_po_staging').update({ promotion_status: 'failed', promotion_notes: `PO insert: ${poErr.message}` }).eq('id', s.id)
      details.push({ po_number: s.po_number, status: 'failed', new_po_id: null, error: poErr.message })
      continue
    }
    const newPoId = newPo.id
    seenPoIdByNumber.set(s.po_number, newPoId)
    const seedSet = new Set()
    existingItemsByPoId.set(newPoId, seedSet)   // later rows for this PO add to it

    // 2. Insert line items (generated columns quantity_pending/item_status are skipped).
    if (stagingLis.length) {
      const liRows = stagingLis.map(li => ({
        po_id: newPoId,
        item_name: li.item_code,
        material_description: li.item_description ?? null,
        unit: li.uom ?? null,
        quantity_ordered: li.qty_ordered ?? 0,
        quantity_delivered: li.qty_received ?? 0,
      }))
      const { data: insertedLis, error: liErr } = await supabase.from('po_line_items').insert(liRows).select('id')
      if (liErr) {
        // Compensate: remove the PO just inserted (cascades any line items).
        await supabase.from('po_orders').delete().eq('id', newPoId)
        existingItemsByPoId.delete(newPoId)
        seenPoIdByNumber.delete(s.po_number)   // PO no longer exists
        pos_failed++
        await supabase.from('bc_po_staging').update({ promotion_status: 'failed', promotion_notes: `Line item insert: ${liErr.message}` }).eq('id', s.id)
        details.push({ po_number: s.po_number, status: 'failed', new_po_id: null, error: liErr.message })
        continue
      }
      line_items_promoted += insertedLis.length
      for (const li of stagingLis) seedSet.add(li.item_code)   // keep cache current for later rows
      // Mark staged line items promoted, linking to their new ids (by order).
      for (let k = 0; k < stagingLis.length; k++) {
        await supabase.from('bc_po_line_items_staging')
          .update({ promotion_status: 'promoted', promoted_at: now(), promoted_line_item_id: insertedLis[k]?.id ?? null })
          .eq('id', stagingLis[k].id)
      }
    }

    // 3. Mark the staging PO promoted.
    await supabase.from('bc_po_staging')
      .update({ promotion_status: 'promoted', promoted_at: now(), promoted_po_id: newPoId, promotion_notes: `promoted new PO with ${stagingLis.length} line items` })
      .eq('id', s.id)
    pos_promoted++
    details.push({ po_number: s.po_number, status: 'promoted', new_po_id: newPoId, line_items: stagingLis.length })
  }

  // Remaining pending INSERT rows for this run.
  const { count: remaining } = await supabase
    .from('bc_po_staging').select('id', { count: 'exact', head: true })
    .eq('sync_run_id', sync_run_id).eq('promotion_status', 'pending').eq('sync_action', 'INSERT')

  return {
    success: true,
    dry_run,
    batch_size_requested: bs,
    pos_promoted, pos_failed, pos_skipped, line_items_promoted,
    line_items_added_to_existing,
    details,
    remaining_pending: remaining ?? 0,
  }
}

module.exports = { stageRig, promoteRun, fetchStandaloneLPOs, enrichLpo, stageRigLpos }
