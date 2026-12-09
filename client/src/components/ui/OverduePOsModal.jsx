import { useEffect, useMemo } from 'react'
import { calcStatus, getDisplayStatus, daysElapsed, formatDate } from '../../utils/helpers'
import { exportToExcel } from '../../utils/loadXlsx'
import { StatusPill } from './StatusPill'

// Material fallback used across the app for overdue listings.
const materialOf = o =>
  o.material_description_1 || o.material_description_2 || o.material_description || '-'

/**
 * Modal listing the overdue POs for one Dashboard group (a logistics hub or a
 * rig). Rows are sorted most-overdue-first. Closes on X, backdrop click, or ESC.
 *
 * Props:
 *   title       — heading, e.g. "Overdue POs — Discovery 1"
 *   pos         — the overdue PO objects for this group (already filtered)
 *   onClose     — dismiss the modal
 *   onRowClick(po) — open the PO detail panel for a row
 */
export default function OverduePOsModal({ title, pos = [], onClose, onRowClick }) {
  // Most overdue first (days since po_date, descending).
  const rows = useMemo(
    () => [...pos].sort((a, b) => daysElapsed(b.po_date) - daysElapsed(a.po_date)),
    [pos]
  )

  // ESC closes.
  useEffect(() => {
    const onKey = e => { if (e.key === 'Escape') onClose?.() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function handleExport() {
    try {
      const data = rows.map(o => ({
        'PO No': o.po_number || '',
        'MR No': o.mr_number || '',
        'Vendor': o.vendor_name || '',
        'Rig': o.rig_name || '',
        'Material': materialOf(o),
        'PO Date': formatDate(o.po_date),
        'Days Overdue': daysElapsed(o.po_date),
        'Status': calcStatus(o),
      }))
      const today = new Date().toISOString().slice(0, 10)
      const safe = title.replace(/[^\w]+/g, '_')
      await exportToExcel(data, `JDIL_${safe}_${today}.xlsx`, 'Overdue')
    } catch (e) {
      console.error('Overdue export error:', e)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 px-4"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-gray-900 rounded-2xl shadow-2xl border border-gray-200 dark:border-gray-700 w-full max-w-4xl max-h-[85vh] flex flex-col"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-gray-800">
          <div>
            <h3 className="font-semibold text-gray-900 dark:text-gray-100">{title}</h3>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {rows.length} overdue PO{rows.length !== 1 ? 's' : ''} · sorted by days overdue
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-500"
            aria-label="Close"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Table (horizontal scroll on small screens) */}
        <div className="flex-1 overflow-auto px-5 py-4">
          <table className="w-full min-w-[720px]">
            <thead>
              <tr className="border-b border-gray-200 dark:border-gray-800">
                <th className="table-header">PO No</th>
                <th className="table-header">MR No</th>
                <th className="table-header hidden sm:table-cell">Vendor</th>
                <th className="table-header">Rig</th>
                <th className="table-header hidden md:table-cell">Material</th>
                <th className="table-header hidden sm:table-cell">PO Date</th>
                <th className="table-header">Days Overdue</th>
                <th className="table-header">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="text-center py-10 text-sm text-gray-400 dark:text-gray-500">
                    No overdue purchase orders
                  </td>
                </tr>
              ) : (
                rows.map(po => (
                  <tr
                    key={po.id}
                    onClick={() => onRowClick?.(po)}
                    className="cursor-pointer transition-colors hover:bg-gray-50 dark:hover:bg-gray-800/50"
                  >
                    <td className="table-cell">
                      <span className="font-medium text-gray-900 dark:text-gray-100 text-xs">{po.po_number || '—'}</span>
                    </td>
                    <td className="table-cell text-xs">{po.mr_number || '—'}</td>
                    <td className="table-cell hidden sm:table-cell">
                      <span className="text-xs truncate max-w-[160px] block">{po.vendor_name || '—'}</span>
                    </td>
                    <td className="table-cell text-xs">{po.rig_name || '—'}</td>
                    <td className="table-cell hidden md:table-cell">
                      <span className="text-xs truncate max-w-[200px] block">{materialOf(po)}</span>
                    </td>
                    <td className="table-cell text-xs hidden sm:table-cell">{formatDate(po.po_date)}</td>
                    <td className="table-cell">
                      <span className="text-xs font-semibold text-red-600 dark:text-red-400">{daysElapsed(po.po_date)}d</span>
                    </td>
                    <td className="table-cell">
                      <StatusPill status={calcStatus(po)} label={getDisplayStatus(po)} />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Footer */}
        <div className="px-5 py-4 border-t border-gray-200 dark:border-gray-800 flex items-center justify-between gap-3">
          <p className="text-xs text-gray-500 dark:text-gray-400 hidden sm:block">Click a row to open the PO.</p>
          <div className="flex gap-3 w-full sm:w-auto">
            <button onClick={onClose} className="btn-secondary flex-1 sm:flex-none">Close</button>
            <button
              onClick={handleExport}
              disabled={rows.length === 0}
              className="btn-primary flex-1 sm:flex-none flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
              </svg>
              Export to Excel
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
