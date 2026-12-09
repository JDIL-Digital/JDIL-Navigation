import { calcStatus } from './helpers'
import { RIG_ALIAS, LOGISTICS_LOCATION_GROUPS } from './constants'

// Shared PO filter state + logic used by the Dashboard and the
// Purchase / Logistics / Rig pages.
//
// Model (v2 — multi-select + period):
//   rigs      — [] = all; else PO_RIG_OPTIONS labels (mapped to DB rig_name via RIG_ALIAS)
//   locations — [] = all; else hub keys from LOGISTICS_LOCATION_GROUPS (BKC / Taloja / …)
//   period    — { mode: 'all'|'week'|'month'|'quarter'|'custom', from, to }
//   dateField — which date column the period window applies to
//   search / vendor / status / buyerCode — unchanged scalar filters

// Reverse map: logistics_team_code → hub label. Location filtering is by HUB
// (the buyer team's base), derived from the team code — there is no office
// column on po_orders.
const CODE_TO_HUB = {}
Object.entries(LOGISTICS_LOCATION_GROUPS).forEach(([hub, codes]) =>
  codes.forEach(c => { CODE_TO_HUB[c] = hub })
)

// The 4 selectable location hubs, in declaration order.
export const LOCATION_HUBS = Object.keys(LOGISTICS_LOCATION_GROUPS)

// Hub for one PO (or null if its team code maps to no hub).
export function hubOf(o) { return CODE_TO_HUB[o?.logistics_team_code] || null }

export function emptyPOFilters() {
  return {
    search:    '',
    rigs:      [],                                   // multi-select
    locations: [],                                   // multi-select (hubs)
    period:    { mode: 'all', from: '', to: '' },    // period selector
    dateField: 'po_date',   // 'po_date' | 'promised_ready_date' | 'delivered_to_rig_date' | 'updated_at'
    vendor:    '',
    status:    'all',
    buyerCode: 'all',
  }
}

// Resolves a period object into a concrete [from, to] Date window + a label.
// mode 'all' → no bounds. 'custom' → from/to pickers. week/month/quarter →
// rolling windows ending now.
export function resolvePeriod(period) {
  const mode = period?.mode || 'all'
  if (mode === 'all') return { from: null, to: null, label: 'All Time' }

  if (mode === 'custom') {
    return {
      from:  period.from ? new Date(period.from + 'T00:00:00') : null,
      to:    period.to   ? new Date(period.to   + 'T23:59:59') : null,
      label: `${period.from || '…'} to ${period.to || '…'}`,
    }
  }

  const to = new Date(); to.setHours(23, 59, 59, 999)
  const from = new Date(); from.setHours(0, 0, 0, 0)
  if (mode === 'week')    from.setDate(from.getDate() - 7)
  if (mode === 'month')   from.setMonth(from.getMonth() - 1)
  if (mode === 'quarter') from.setMonth(from.getMonth() - 3)
  const LABELS = { week: 'Last 7 Days', month: 'Last Month', quarter: 'Last Quarter' }
  return { from, to, label: LABELS[mode] || 'All Time' }
}

// Number of active (non-default) filters — drives the badge.
export function activeFilterCount(f) {
  let n = 0
  if (f.search?.trim())                          n++
  if (f.rigs?.length)                            n++
  if (f.locations?.length)                       n++
  if (f.period?.mode && f.period.mode !== 'all') n++
  if (f.vendor?.trim())                          n++
  if (f.status && f.status !== 'all')            n++
  if (f.buyerCode && f.buyerCode !== 'all')      n++
  return n
}

export function hasActivePOFilters(f) {
  return activeFilterCount(f) > 0
}

// Human-readable one-line summary of the active rig/location/period scope.
// Used in PDF report headers.
export function describeFilters(f) {
  const parts = []
  parts.push(f.rigs?.length      ? `Rigs: ${f.rigs.join(', ')}`           : 'Rigs: All')
  parts.push(f.locations?.length ? `Locations: ${f.locations.join(', ')}` : 'Locations: All')
  parts.push(`Period: ${resolvePeriod(f.period).label}`)
  return parts.join('     ·     ')
}

// Applies all filters with AND logic. Returns the filtered array.
export function applyPOFilters(orders, f) {
  let r = orders

  if (f.rigs?.length) {
    const wanted = new Set(f.rigs.map(x => RIG_ALIAS[x] ?? x))  // labels → canonical DB rig_name
    r = r.filter(o => wanted.has(o.rig_name))
  }

  if (f.locations?.length) {
    const hubs = new Set(f.locations)
    r = r.filter(o => hubs.has(CODE_TO_HUB[o.logistics_team_code]))
  }

  if (f.status && f.status !== 'all')       r = r.filter(o => calcStatus(o) === f.status)
  if (f.buyerCode && f.buyerCode !== 'all') r = r.filter(o => o.buyer_code === f.buyerCode)

  if (f.vendor && f.vendor.trim()) {
    const q = f.vendor.toLowerCase()
    r = r.filter(o => (o.vendor_name || '').toLowerCase().includes(q))
  }

  const { from, to } = resolvePeriod(f.period)
  if (from || to) {
    const field = f.dateField || 'po_date'
    r = r.filter(o => {
      const raw = o[field]
      if (!raw) return false
      const d = new Date(raw)
      if (isNaN(d)) return false
      if (from && d < from) return false
      if (to   && d > to)   return false
      return true
    })
  }

  if (f.search && f.search.trim()) {
    const q = f.search.toLowerCase()
    r = r.filter(o =>
      (o.po_number || '').toLowerCase().includes(q) ||
      (o.mr_number || '').toLowerCase().includes(q) ||
      (o.material_description || '').toLowerCase().includes(q) ||
      (o.material_description_2 || '').toLowerCase().includes(q) ||
      (o.vendor_name || '').toLowerCase().includes(q) ||
      (o.grn_number || '').toLowerCase().includes(q)
    )
  }

  return r
}
