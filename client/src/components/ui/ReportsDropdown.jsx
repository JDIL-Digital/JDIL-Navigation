/**
 * ReportsDropdown — Dashboard "Reports" button for admin & csuite.
 *
 * Period-driven: one "Generate PDF" action whose window is chosen by the Period
 * selector (Week / Month / Quarter / Custom / All). The report inherits the
 * Dashboard's active rig + location filters (passed via `filters`), so the PDF
 * is scoped to whatever the user is looking at. Data is fetched fresh on every
 * click. Reports default to Month (the Dashboard itself defaults to All).
 */

import { useState, useRef, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import { fetchAllRows } from '../../utils/supabaseHelpers'
import { useAuth } from '../../context/AuthContext'
import { emptyPOFilters, applyPOFilters, describeFilters, resolvePeriod } from '../../utils/poFilters'
import { generateReport, reportRowsForPeriod } from '../../utils/pdfReports'
import { exportReportToExcel } from '../../utils/loadXlsx'
import { calcStatus, daysElapsed } from '../../utils/helpers'
import PeriodSelector from './PeriodSelector'

// Excel columns — mirror the PDF's all-orders table (Promise Date dropped too).
// PO/GRAN dates are REAL Date cells (sortable); Days is a real number.
const reportMaterialOf = o => o.material_description_2 || o._lineItemMaterial || o.material_description || ''
const EXCEL_COLUMNS = [
  { header: 'PO Number',            get: o => o.po_number || '' },
  { header: 'MR Number',            get: o => o.mr_number || '' },
  { header: 'Rig',                  get: o => o.rig_name || '' },
  { header: 'Vendor',              get: o => o.vendor_name || '' },
  { header: 'Material Description', get: o => reportMaterialOf(o) },
  { header: 'Status',              get: o => calcStatus(o) },
  { header: 'PO Date',             get: o => o.po_date ? new Date(o.po_date) : '' },
  { header: 'Days Open',           get: o => o.po_date ? daysElapsed(o.po_date) : '' },
  { header: 'GRAN Date',           get: o => o.delivered_to_rig_date ? new Date(o.delivered_to_rig_date) : '' },
]

export default function ReportsDropdown({ filters }) {
  const { profile } = useAuth()
  const [open, setOpen]       = useState(false)
  const [busy, setBusy]       = useState(false)
  const [error, setError]     = useState('')
  // Reports default to Month (scoped), independent of the Dashboard's period.
  const [period, setPeriod]   = useState({ mode: 'month', from: '', to: '' })
  const [format, setFormat]   = useState('pdf')   // 'pdf' | 'excel'
  const wrapperRef = useRef(null)

  // Only admin and csuite can generate reports
  if (!['admin', 'csuite'].includes(profile?.role)) return null

  // Close dropdown on outside click
  useEffect(() => {
    function handleClickOutside(e) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // Rig/location inherited from the Dashboard filter bar (period comes from here).
  const rigs      = filters?.rigs      || []
  const locations = filters?.locations || []

  async function handleGenerate() {
    setBusy(true)
    setError('')
    setOpen(false)
    try {
      // Always fetch a FRESH, complete dataset — never cached. Line items are
      // fetched too so reports can fall back to a line item's material.
      const [ordersRes, itemsRes] = await Promise.allSettled([
        fetchAllRows(supabase.from('po_orders').select('*').order('po_date', { ascending: false })),
        fetchAllRows(supabase.from('po_line_items').select('po_id, material_description, created_at').order('created_at', { ascending: true })),
      ])
      if (ordersRes.status === 'rejected') throw ordersRes.reason
      const orders = ordersRes.value
      if (itemsRes.status === 'rejected') console.warn('Report line-items fetch failed (non-critical):', itemsRes.reason?.message)
      const items = itemsRes.status === 'fulfilled' ? itemsRes.value : []

      const firstMaterialByPo = new Map()
      for (const it of (items || [])) {
        if (!firstMaterialByPo.has(it.po_id) && it.material_description) {
          firstMaterialByPo.set(it.po_id, it.material_description)
        }
      }
      const decorated = (orders || []).map(o => ({ ...o, _lineItemMaterial: firstMaterialByPo.get(o.id) || '' }))

      // Scope by the inherited rig + location filters (period handled below).
      const scoped = applyPOFilters(decorated, { ...emptyPOFilters(), rigs, locations })

      // Summary that reflects rig/location + the chosen period.
      const filterSummary = describeFilters({ ...emptyPOFilters(), rigs, locations, period })
      const periodLabel = resolvePeriod(period).label

      if (format === 'excel') {
        // Same rows the PDF would show, as a sortable/filterable workbook.
        const rows = reportRowsForPeriod(scoped, period.mode, period.from, period.to)
        await exportReportToExcel({
          rows,
          filename:  `JDIL_Navigation_Report_${new Date().toISOString().slice(0, 10)}.xlsx`,
          sheetName: 'Report',
          titleLines: [
            `JDIL Navigation — ${periodLabel} Report`,
            filterSummary,
            `Generated: ${new Date().toLocaleString('en-IN')}   ·   ${rows.length} POs`,
          ],
          columns: EXCEL_COLUMNS,
        })
      } else {
        await generateReport(scoped, {
          periodMode:  period.mode,
          from:        period.from,
          to:          period.to,
          periodLabel,
          filterSummary,
        })
      }
    } catch (e) {
      console.error('Report generation error:', e)
      setError(`Failed to generate report: ${e.message}`)
    }
    setBusy(false)
  }

  const scopeBits = []
  if (rigs.length)      scopeBits.push(`${rigs.length} rig${rigs.length !== 1 ? 's' : ''}`)
  if (locations.length) scopeBits.push(`${locations.length} hub${locations.length !== 1 ? 's' : ''}`)
  const scopeText = scopeBits.length ? scopeBits.join(' · ') : 'All rigs & hubs'

  return (
    <div ref={wrapperRef} className="relative">
      {/* Trigger button */}
      <button
        onClick={() => { if (!busy) setOpen(o => !o) }}
        disabled={busy}
        className="btn-primary flex items-center gap-2 text-sm py-2 shrink-0 disabled:opacity-70"
      >
        {busy ? (
          <>
            <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
            Generating…
          </>
        ) : (
          <>
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            Reports
            <svg className={`w-3 h-3 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
            </svg>
          </>
        )}
      </button>

      {/* Error toast */}
      {error && (
        <div className="absolute right-0 mt-1 w-72 bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-700 text-red-700 dark:text-red-400 text-xs rounded-lg px-3 py-2 z-50 shadow-lg">
          {error}
          <button onClick={() => setError('')} className="ml-2 font-medium underline">dismiss</button>
        </div>
      )}

      {/* Dropdown panel */}
      {open && !busy && (
        <div className="absolute right-0 mt-2 w-80 bg-white dark:bg-gray-900 rounded-xl shadow-2xl border border-gray-200 dark:border-gray-700 z-50 overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100 dark:border-gray-800">
            <p className="text-xs font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-wider">Generate Report</p>
            <p className="text-[11px] text-gray-400 dark:text-gray-500 mt-0.5">PDF opens in a new tab · Excel downloads</p>
          </div>

          <div className="px-4 py-3 space-y-3">
            {/* Period */}
            <div>
              <label className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1.5">Period</label>
              <PeriodSelector value={period} onChange={setPeriod} />
            </div>

            {/* Format toggle */}
            <div>
              <label className="block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-1.5">Format</label>
              <div className="inline-flex rounded-lg border border-gray-200 dark:border-gray-700 overflow-hidden text-sm">
                {['pdf', 'excel'].map(f => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setFormat(f)}
                    className={`px-4 py-1.5 font-medium transition-colors ${
                      format === f
                        ? 'bg-jdil-green text-white'
                        : 'bg-white dark:bg-gray-900 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800'
                    }`}
                  >
                    {f === 'pdf' ? 'PDF' : 'Excel'}
                  </button>
                ))}
              </div>
            </div>

            {/* Inherited scope */}
            <div className="text-[11px] text-gray-500 dark:text-gray-400 bg-gray-50 dark:bg-gray-800/50 rounded-lg px-3 py-2">
              <span className="font-medium text-gray-600 dark:text-gray-300">Scope (from Dashboard filters):</span> {scopeText}
            </div>

            <button
              onClick={handleGenerate}
              className="btn-primary w-full justify-center text-sm py-2 flex items-center gap-2"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              Generate {format === 'excel' ? 'Excel' : 'PDF'}
            </button>
          </div>

          <div className="px-4 py-2.5 border-t border-gray-100 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/50">
            <p className="text-[10px] text-gray-400 dark:text-gray-500 flex items-center gap-1.5">
              <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              Data is fetched fresh each time. Single-PO reports are available from the PO detail panel.
            </p>
          </div>
        </div>
      )}
    </div>
  )
}
