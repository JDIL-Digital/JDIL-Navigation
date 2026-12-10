// Lazily loads SheetJS (xlsx) from its CDN the first time a bulk upload happens.
// Avoids bundling a large parser into the main app for a rarely-used admin feature.
// Handles both .xlsx/.xls and .csv files.

const CDN_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js'

let loadPromise = null

export function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX)
  if (loadPromise) return loadPromise

  loadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = CDN_URL
    script.async = true
    script.onload = () => {
      if (window.XLSX) resolve(window.XLSX)
      else reject(new Error('SheetJS failed to initialise'))
    }
    script.onerror = () => {
      loadPromise = null
      reject(new Error('Could not load the spreadsheet parser (check your internet connection)'))
    }
    document.head.appendChild(script)
  })
  return loadPromise
}

/**
 * Writes an array of row objects to an .xlsx file and triggers a download.
 * @param {object[]} rows      — array of plain objects (keys become column headers)
 * @param {string}   filename  — e.g. "JDIL_Navigation_Purchase_2026-06-09.xlsx"
 * @param {string}   sheetName — worksheet tab name (default "Sheet1")
 */
export async function exportToExcel(rows, filename, sheetName = 'Sheet1') {
  const XLSX = await loadXlsx()
  const ws = XLSX.utils.json_to_sheet(rows)
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31))  // Excel caps sheet names at 31 chars
  XLSX.writeFile(wb, filename)
}

/**
 * Writes a styled report workbook: a few title/summary rows, a blank row, a
 * header row, then data — with real Date cells (sortable/filterable) and
 * auto-fit column widths. Built on aoa_to_sheet so the preamble can precede the
 * table.
 *
 * @param {object}   opts
 * @param {object[]} opts.rows        — data rows
 * @param {string}   opts.filename
 * @param {string}   opts.sheetName
 * @param {string[]} opts.titleLines  — lines printed above the table (title, filter summary, timestamp)
 * @param {Array<{header:string, get:(row)=>any}>} opts.columns
 *        get() may return a Date (→ real date cell), number, or string.
 */
export async function exportReportToExcel({ rows, filename, sheetName = 'Report', titleLines = [], columns }) {
  const XLSX = await loadXlsx()

  const aoa = []
  titleLines.forEach(line => aoa.push([line]))
  if (titleLines.length) aoa.push([])            // blank spacer row
  aoa.push(columns.map(c => c.header))           // header row
  rows.forEach(r => aoa.push(columns.map(c => {
    const v = c.get(r)
    return v == null ? '' : v                    // Date | number | string | ''
  })))

  const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true, dateNF: 'dd-mm-yyyy' })

  // Auto-fit: width = longest cell in the column (dates count as 10 chars),
  // clamped to a sensible range.
  ws['!cols'] = columns.map(c => {
    let max = String(c.header).length
    for (const r of rows) {
      const v = c.get(r)
      const len = v instanceof Date ? 10 : String(v ?? '').length
      if (len > max) max = len
    }
    return { wch: Math.min(Math.max(max + 2, 8), 60) }
  })

  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31))
  XLSX.writeFile(wb, filename)
}

/**
 * Parses an Excel/CSV File into an array of row objects keyed by header.
 * @param {File} file
 * @returns {Promise<object[]>}
 */
export async function parseSpreadsheet(file) {
  const XLSX = await loadXlsx()
  const buf  = await file.arrayBuffer()
  const wb   = XLSX.read(buf, { type: 'array' })
  const sheet = wb.Sheets[wb.SheetNames[0]]
  if (!sheet) return []
  // defval:'' ensures empty cells become '' not undefined
  return XLSX.utils.sheet_to_json(sheet, { defval: '' })
}
