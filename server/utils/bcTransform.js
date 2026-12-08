/**
 * bcTransform.js — Business Central → JDIL data transformation.
 *
 * Pure, side-effect-free helpers. The two lookup functions take a Supabase
 * client as a parameter and perform READ-ONLY queries against the bc_* mapping
 * tables — nothing here writes to the database. Not wired into index.js yet.
 */

const SYNC_CUTOFF_DATE = '2026-04-01'

// ─────────────────────────────────────────────────────────────────────────────
// 1. extractRigPrefix
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Extract the rig prefix from a BC documentNo — always the FIRST '/'-segment.
 *   "RD1/BO/2627/00105"  → "RD1"
 *   "RD1DD/BO/2627/..."  → "RD1DD"
 *   "RIG/BO/2627/..."    → "RIG"   (maps to Taloja via bc_rig_mapping)
 *   "TAWS/BO/..."        → "TAWS"
 *   "" / null            → null
 * NOTE: the old "RIG" special case returned `RIG/<2nd-segment>` (e.g. "RIG/BO"),
 * but the 2nd segment is the document TYPE ("BO"), not a rig — so every RIG/*
 * document resolved to the unmapped prefix "RIG/BO". "RIG" alone maps to Taloja.
 * @param {string|null|undefined} documentNo
 * @returns {string|null}
 */
function extractRigPrefix(documentNo) {
  if (!documentNo) return null
  const parts = String(documentNo).split('/')
  return parts[0] || null
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. lookupRigName  (READ-ONLY DB lookup)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Resolve a BC rig prefix to a JDIL rig name via bc_rig_mapping.
 * Matches the exact (already-extracted) prefix among active rows, longest first.
 * @param {string|null} bcPrefix
 * @param {import('@supabase/supabase-js').SupabaseClient} supabaseAdmin
 * @returns {Promise<{ rig_name: string|null, matched: boolean, unknown_prefix?: string|null }>}
 */
async function lookupRigName(bcPrefix, supabaseAdmin, cache = null) {
  if (!bcPrefix) return { rig_name: null, matched: false, unknown_prefix: bcPrefix || null }

  // Fast path: resolve from the in-memory cache (loaded once per sync run via
  // loadMappingCaches). Mirrors the DB query — exact prefix match among active
  // rows, longest prefix_length first.
  if (cache && Array.isArray(cache.rigs)) {
    const match = cache.rigs
      .filter(r => r.bc_prefix === bcPrefix && r.active !== false)
      .sort((a, b) => (b.prefix_length || 0) - (a.prefix_length || 0))[0]
    if (!match) return { rig_name: null, matched: false, unknown_prefix: bcPrefix }
    return { rig_name: match.jdil_rig_name, matched: true }
  }

  // Fallback: per-call DB query (backward compatible — no cache supplied).
  const { data, error } = await supabaseAdmin
    .from('bc_rig_mapping')
    .select('jdil_rig_name')
    .eq('bc_prefix', bcPrefix)
    .eq('active', true)
    .order('prefix_length', { ascending: false })  // longest prefix first (RD1DD before RD1)
    .limit(1)
  if (error || !data || !data.length) {
    return { rig_name: null, matched: false, unknown_prefix: bcPrefix }
  }
  return { rig_name: data[0].jdil_rig_name, matched: true }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. lookupBuyerCode  (READ-ONLY DB lookup)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Normalize a buyer code to a canonical form for case-/format-insensitive
 * comparison. Uppercases and strips ALL whitespace and periods, so every
 * variation collapses to the same key (e.g. "Dharma C.", "DHARMA.C",
 * "dharma c" all → "DHARMAC").
 * @param {string|null} code
 * @returns {string|null}
 */
function normalizeBuyerCode(code) {
  if (!code) return null
  return String(code)
    .trim()
    .toUpperCase()
    .replace(/[\s.]+/g, '')   // remove ALL whitespace and periods
}

/**
 * Resolve a BC buyer code (e.g. "DHARMA.C") to a JDIL buyer code (e.g. "DC-22").
 * Case-/format-insensitive: compares normalized forms against the mapping table,
 * then the alias table. No fuzzy matching.
 * @param {string|null} bcBuyerCode
 * @param {import('@supabase/supabase-js').SupabaseClient} supabaseAdmin
 * Unmatched and empty buyers are LEFT UNASSIGNED (jdil_code = null) and flagged
 * for manual review — they are NOT auto-assigned to the ACCOUNTS team. A blank
 * buyer_code lets admins clearly see which POs still need a buyer.
 * @returns {Promise<object>} one of:
 *   { jdil_code:null, full_name:null, matched:false, is_empty:true, needs_manual_review:true }
 *   { jdil_code, full_name, matched:true, confidence:100 }
 *   { jdil_code, full_name, matched:true, confidence:100, via_alias:true }
 *   { jdil_code:null, full_name:null, matched:false, needs_manual_review:true, bc_value:<bcBuyerCode> }
 */
async function lookupBuyerCode(bcBuyerCode, supabaseAdmin, cache = null) {
  const normInput = normalizeBuyerCode(bcBuyerCode)
  if (!normInput) return { jdil_code: null, full_name: null, matched: false, is_empty: true, needs_manual_review: true }

  // Compare against all active buyer mappings on their normalized forms.
  // Source rows from the in-memory cache (loaded once per sync run) when
  // available, else fall back to a per-call DB read (backward compatible).
  const buyers = (cache && Array.isArray(cache.buyers))
    ? cache.buyers.filter(b => b.active !== false)
    : (await supabaseAdmin
        .from('bc_buyer_mapping')
        .select('bc_buyer_code, jdil_buyer_code, full_name')
        .eq('active', true)).data
  for (const b of buyers || []) {
    if (normalizeBuyerCode(b.bc_buyer_code) === normInput) {
      return { jdil_code: b.jdil_buyer_code, full_name: b.full_name, matched: true, confidence: 100 }
    }
  }

  // Alias fallback (normalized), resolving the canonical code to a JDIL code.
  const aliases = (cache && Array.isArray(cache.aliases))
    ? cache.aliases
    : (await supabaseAdmin
        .from('bc_buyer_aliases')
        .select('alias, canonical_bc_code')).data
  for (const a of aliases || []) {
    if (normalizeBuyerCode(a.alias) === normInput) {
      const b = (buyers || []).find(x => x.bc_buyer_code === a.canonical_bc_code)
      if (b) return { jdil_code: b.jdil_buyer_code, full_name: b.full_name, matched: true, confidence: 100, via_alias: true }
    }
  }

  // No match anywhere → leave buyer unassigned (null) and flag for manual review.
  // (An explicit ACCOUNTS mapping still matches above; only the fallback changed.)
  return { jdil_code: null, full_name: null, matched: false, needs_manual_review: true, bc_value: bcBuyerCode }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. transformBlanketOrder  (pure)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Transform a Level-1 BC Blanket Order header into JDIL MR shape.
 * PO-level fields are left null — they come from linkedOrders (Level 3).
 * @param {object} bcData  one BO from the BC response
 * @param {{ rigName: string|null }} lookups
 * @returns {object}
 */
function transformBlanketOrder(bcData, lookups = {}) {
  return {
    mr_number:       bcData.documentNo,
    mr_description:  bcData.MRDesc || null,
    mr_date:         parseDate(bcData.MRReleasedDate),
    rig_name:        lookups.rigName ?? null,
    office_location: bcData.PurchaseLocation ? String(bcData.PurchaseLocation).trim() || null : null,
    bc_blanket_order_id: bcData.id,
    bc_source:       true,
    bc_last_synced:  new Date().toISOString(),

    // Populated later from linkedOrders (Level 3):
    po_number:   null,
    vendor_code: null,
    vendor_name: null,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. transformLinkedOrder  (pure)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Transform a Level-3 Linked Order (actual PO) into po_orders shape,
 * inheriting MR fields from the parent Blanket Order.
 * Logistics fields are intentionally omitted (JDIL users fill those).
 * @param {object} linkedOrder  one PO from blanketLines[].linkedOrders[]
 * @param {object} parentBO     the parent Level-1 Blanket Order
 * @param {{ rigName: string|null, buyerCode?: string, buyerLookupResult: object }} lookups
 * @returns {object}
 */
function transformLinkedOrder(linkedOrder, parentBO, lookups = {}) {
  const buyerLookup = lookups.buyerLookupResult || {}
  return {
    // MR fields (inherited from the parent Blanket Order)
    mr_number:       parentBO.documentNo,
    mr_description:  parentBO.MRDesc || null,
    mr_date:         parseDate(parentBO.MRReleasedDate),
    rig_name:        lookups.rigName ?? null,
    office_location: parentBO.PurchaseLocation ? String(parentBO.PurchaseLocation).trim() || null : null,

    // PO fields (from the linked order)
    po_number:              linkedOrder.documentNo,
    vendor_code:            linkedOrder.vendorNo,
    vendor_name:            linkedOrder.vendorName,
    // "Material Description 1" (material_description_1 column) ← BC Desc1  (read-only)
    // "Material Description 2" (material_description_2 column) ← BC Desc2
    // Legacy material_description is no longer written from BC (Phase 2 flag): its
    // existing values are preserved and readers fall back to the two columns above.
    material_description_1: linkedOrder.Desc1 || null,
    material_description_2: linkedOrder.Desc2 || null,
    po_date:                parseDate(linkedOrder.POReleasedDate),
    po_status:              mapPOStatus(linkedOrder.poStatus),
    // Raw BC PO status (read-only display), separate from the mapped JDIL status
    // above. BC XML-encodes spaces as "_x0020_" — decoded in decodeBcStatus.
    bc_po_status:           decodeBcStatus(linkedOrder.poStatus),

    // Buyer handling
    buyer_code:     buyerLookup.jdil_code ?? null,
    buyer_code_raw: linkedOrder.BuyerCode,   // original BC value, for debugging

    // BC tracking
    bc_blanket_order_id: parentBO.id,
    bc_linked_order_id:  linkedOrder.id,
    bc_source:           true,
    bc_last_synced:      new Date().toISOString(),

    // Logistics fields intentionally NOT set (dispatch_date, material_received_date,
    // delivered_to_rig_date, grn_number, etc.) — owned by JDIL users.
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. mapPOStatus  (pure)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Map a BC poStatus to a JDIL status value.
 * @param {string|null|undefined} bcStatus
 * @returns {string}
 */
function mapPOStatus(bcStatus) {
  if (bcStatus == null || String(bcStatus).trim() === '') return 'MR Created'
  const map = {
    'Released':         'PO Released',
    'Open':             'PO Released',
    'Pending Approval': 'MR Created',
    'Closed':           'Delivered to Rig',
    'Cancelled':        'Cancelled',
  }
  const key = String(bcStatus).trim()
  return map[key] !== undefined ? map[key] : bcStatus   // unknown → original value
}

/**
 * Decode a raw BC poStatus for read-only display, replacing XML-encoded spaces
 * ("_x0020_") with real spaces. e.g. "Pending_x0020_Approval" → "Pending Approval".
 * Empty/blank → null.
 * @param {string|null|undefined} bcStatus
 * @returns {string|null}
 */
function decodeBcStatus(bcStatus) {
  if (bcStatus == null) return null
  const s = String(bcStatus).replace(/_x0020_/g, ' ').trim()
  return s || null
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. parseDate  (pure)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Parse a BC date string into JDIL's YYYY-MM-DD text format (or null).
 * Accepts a leading YYYY-MM-DD (ignoring any time component); invalid → null.
 * @param {string|null|undefined} bcDateString
 * @returns {string|null}
 */
function parseDate(bcDateString) {
  if (bcDateString == null) return null
  const s = String(bcDateString).trim()
  if (!s) return null
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) { console.warn(`[bcTransform] parseDate: unrecognized date "${bcDateString}" → null`); return null }
  const [, y, mo, d] = m
  // BC returns "0001-01-01" as an empty-date placeholder. Reject any year before
  // 1900 so the placeholder is stored as NULL rather than a real-looking date
  // (which would otherwise falsely trigger overdue/escalation logic).
  if (Number(y) < 1900) {
    console.warn(`[bcTransform] parseDate: placeholder/pre-1900 date "${bcDateString}" → null`)
    return null
  }
  const month = Number(mo), day = Number(d)
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    console.warn(`[bcTransform] parseDate: out-of-range date "${bcDateString}" → null`)
    return null
  }
  return `${y}-${mo}-${d}`
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. isWithinSyncRange  (pure)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * True if an MR date is on/after the sync cutoff (2026-04-01). Null → false.
 * YYYY-MM-DD strings sort lexicographically == chronologically.
 * @param {string|null} mrDate
 * @returns {boolean}
 */
function isWithinSyncRange(mrDate) {
  if (!mrDate) return false
  return mrDate >= SYNC_CUTOFF_DATE
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. processReceiptHeaders  (pure)
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Extract GRAN info from a Level-4 receiptHeaders array.
 * @param {Array|null|undefined} receiptHeaders
 * @returns {{ grn_number: string|null, gran_date: string|null, all_grans: Array }}
 */
function processReceiptHeaders(receiptHeaders) {
  if (!Array.isArray(receiptHeaders) || receiptHeaders.length === 0) {
    return { grn_number: null, gran_date: null, all_grans: [] }
  }
  const getNo   = h => h.receiptNo ?? h.documentNo ?? h.no ?? null   // BC field: receiptNo
  const rawDate = h => h.postingDate ?? h.PostingDate ?? h.postingDateTime ?? null

  // Sort by posting date DESC (ISO strings sort correctly; blanks sink to the end).
  const sorted = [...receiptHeaders].sort((a, b) =>
    String(rawDate(b) || '').localeCompare(String(rawDate(a) || '')))

  const latest = sorted[0]
  return {
    grn_number: getNo(latest),
    gran_date:  parseDate(rawDate(latest)),
    all_grans:  sorted.map(h => ({
      grn_number:    getNo(h),
      gran_date:     parseDate(rawDate(h)),
      receipt_lines: Array.isArray(h.receiptLines) ? h.receiptLines : [],
    })),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Mapping cache loader — load the 3 small mapping tables ONCE per sync run so the
// per-PO lookups above read from memory instead of re-querying (and re-scanning)
// the tables for every PO. Pass the returned object as the `cache` arg to
// lookupRigName / lookupBuyerCode. Shape: { rigs:[], buyers:[], aliases:[] }.
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// 10. transformStandaloneLPO  (pure)  — Phase 5: standalone LPO fetch
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Transform a standalone LPO into bc_po_staging shape.
 *   - Header + GRN come from the `purchaseorders` record (`po`).
 *   - Buyer code, material descriptions and poStatus come from the per-PO
 *     `linkedOrders` enrichment (`enrich`) — purchaseorders.buyerCode is numeric
 *     and does NOT match the name-based bc_buyer_mapping, so we map the enriched
 *     (name-based) BuyerCode instead.
 *   - GRN number/date come from `po.grans` (latest by granDate).
 *   - rig_name is resolved from the PO-number PREFIX (lookups.rigName), NOT
 *     locationCode (which has no mapping table and points at warehouses).
 * Standalone LPOs have no parent Blanket Order / MR, so mr_number falls back to
 * the PO number and mr_date to the PO date (best-available proxies).
 * @param {object} po       one record from the `purchaseorders` endpoint (+grans)
 * @param {object} enrich   { BuyerCode, vendorNo, vendorName, Desc1, Desc2, poStatus, id }
 * @param {{ rigName: string|null, buyerLookupResult: object }} lookups
 * @returns {object} a bc_po_staging row (minus run/promotion bookkeeping)
 */
function transformStandaloneLPO(po, enrich = {}, lookups = {}) {
  const buyerLookup = lookups.buyerLookupResult || {}
  const grans = Array.isArray(po.grans) ? po.grans : []
  const latestGran = grans.length
    ? [...grans].sort((a, b) => String(b.granDate || '').localeCompare(String(a.granDate || '')))[0]
    : null
  const grnNumber = latestGran?.granNumber || null
  const grnDate   = parseDate(latestGran?.granDate)
  const hasGrn    = !!(grnNumber && grnDate)
  const rawStatus = enrich.poStatus ?? po.status ?? null

  return {
    // MR fields — standalone LPOs have no parent BO/MR.
    mr_number:       po.poNumber,                 // no MR exists → use the PO number
    mr_description:  null,
    mr_date:         parseDate(po.poDate),        // best-available date proxy
    rig_name:        lookups.rigName ?? null,     // from PO-number prefix
    office_location: po.locationCode ? String(po.locationCode).trim() || null : null,

    // PO fields
    po_number:              po.poNumber,
    vendor_code:            po.vendorCode ?? enrich.vendorNo ?? null,
    vendor_name:            po.vendorName ?? enrich.vendorName ?? null,
    vendor_contact_person:  po.vendorContactPerson ?? null,   // staging col (v42)
    vendor_phone:           po.vendorPhone ?? null,           // staging col (v42)
    material_description_1: enrich.Desc1 ?? null,
    material_description_2: enrich.Desc2 ?? null,
    po_date:                parseDate(po.poDate),
    po_status:              hasGrn ? 'Delivered to Rig' : mapPOStatus(rawStatus),
    bc_po_status:           decodeBcStatus(rawStatus),

    // Buyer (from the name-based enrichment code)
    buyer_code:     buyerLookup.jdil_code ?? null,
    buyer_code_raw: enrich.BuyerCode ?? null,

    // GRN (from purchaseorders.grans)
    grn_number: grnNumber,
    gran_date:  grnDate,

    // BC tracking
    bc_blanket_order_id: null,                    // no parent BO
    bc_linked_order_id:  enrich.id ?? null,
    bc_source:           true,
    bc_last_synced:      new Date().toISOString(),
    bc_fetch_source:     'standalone_lpo',        // staging col (v42)
    quantities_pending_confirmation: false,       // ordered == received for these
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 11. buildStandaloneLineItems  (pure)  — Phase 5
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Build staging line items from a standalone LPO's receiptLines (Level-5).
 * FILTERS to lineType === 'Item' only — BC also returns non-item lines
 * (terms/conditions) whose lineType is the XML-encoded blank "_x0020_".
 * Ordered qty is not available for standalone orders, so ordered := received.
 * @param {Array|null|undefined} receiptLines  deduped receiptLines for the PO
 * @returns {Array<{item_code,item_description,qty_ordered,qty_received,uom,bc_line_no,bc_blanket_line_id}>}
 */
function buildStandaloneLineItems(receiptLines) {
  const lines = Array.isArray(receiptLines) ? receiptLines : []
  // BC encodes lineType names as XML element names: '_x0020_' = space, '_x002F_' = '/'.
  // e.g. 'G_x002F_L_x0020_Account' -> 'G/L Account', '_x0020_' -> ' '.
  const decodeBcName = (v) =>
    String(v ?? '').replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  // Keep every receipt line EXCEPT the blank text/comment lines (lineType decodes to
  // empty/whitespace, raw '_x0020_'). Those are description-only filler with receivedQty 0.
  // This keeps real lines of ANY type — 'Item', 'G/L Account', and any future type —
  // rather than whitelisting a single type.
  return lines
    .filter(l => l && decodeBcName(l.lineType).trim() !== '')
    .map(l => {
      const rq = Number(l.receivedQty ?? 0) || 0
      const ln = Number(l.lineNo)
      return {
        item_code:          l.itemNo ?? null,
        item_description:   l.description ?? null,
        qty_ordered:        rq,          // ordered := received (no ordered qty in BC)
        qty_received:       rq,
        uom:                l.uom ?? null,
        bc_line_no:         Number.isFinite(ln) ? ln : null,
        bc_blanket_line_id: null,
      }
    })
    .filter(li => li.item_code)   // item_code is required by staging
}

async function loadMappingCaches(supabaseAdmin) {
  const [rigs, buyers, aliases] = await Promise.all([
    supabaseAdmin.from('bc_rig_mapping').select('*').eq('active', true),
    supabaseAdmin.from('bc_buyer_mapping').select('*').eq('active', true),
    supabaseAdmin.from('bc_buyer_aliases').select('*'),
  ])
  return {
    rigs:    rigs.data    || [],
    buyers:  buyers.data  || [],
    aliases: aliases.data || [],
  }
}

module.exports = {
  extractRigPrefix,
  lookupRigName,
  normalizeBuyerCode,
  lookupBuyerCode,
  loadMappingCaches,
  transformBlanketOrder,
  transformLinkedOrder,
  transformStandaloneLPO,
  buildStandaloneLineItems,
  mapPOStatus,
  decodeBcStatus,
  parseDate,
  isWithinSyncRange,
  processReceiptHeaders,
  SYNC_CUTOFF_DATE,
}
