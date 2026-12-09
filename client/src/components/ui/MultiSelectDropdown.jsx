import { useState, useRef, useEffect } from 'react'

/**
 * MultiSelectDropdown — checkbox-list popover with a count badge.
 *
 * Props:
 *   label    — placeholder shown when nothing is selected (e.g. "All Rigs")
 *   options  — string[] of selectable values
 *   selected — string[] currently-selected values ([] = none = "all")
 *   onChange — (nextSelected: string[]) => void
 *   search   — show an inline search box (default true when options > 8)
 */
export default function MultiSelectDropdown({ label = 'Select', options = [], selected = [], onChange, search }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const wrapRef = useRef(null)

  const showSearch = search ?? options.length > 8

  useEffect(() => {
    function onDoc(e) { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [])

  const toggle = v => {
    const set = new Set(selected)
    set.has(v) ? set.delete(v) : set.add(v)
    onChange([...set])
  }
  const selectAll = () => onChange([...options])
  const clear     = () => onChange([])

  const filtered = query
    ? options.filter(o => o.toLowerCase().includes(query.toLowerCase()))
    : options

  const count = selected.length
  const triggerText = count === 0 ? label : count === 1 ? selected[0] : `${count} selected`

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="input-field w-full flex items-center justify-between gap-2 text-left"
      >
        <span className={`truncate ${count === 0 ? 'text-gray-500 dark:text-gray-400' : ''}`}>{triggerText}</span>
        <span className="flex items-center gap-1.5 shrink-0">
          {count > 0 && (
            <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-jdil-green text-white text-[10px] font-bold">
              {count}
            </span>
          )}
          <svg className={`w-3.5 h-3.5 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
          </svg>
        </span>
      </button>

      {open && (
        <div className="absolute z-50 mt-1 w-full min-w-[220px] bg-white dark:bg-gray-900 rounded-lg shadow-2xl border border-gray-200 dark:border-gray-700 overflow-hidden">
          <div className="flex items-center justify-between px-3 py-2 border-b border-gray-100 dark:border-gray-800 text-[11px]">
            <button type="button" onClick={selectAll} className="font-medium text-jdil-green hover:underline">Select all</button>
            <button type="button" onClick={clear} className="font-medium text-gray-500 dark:text-gray-400 hover:underline">Clear</button>
          </div>

          {showSearch && (
            <div className="p-2 border-b border-gray-100 dark:border-gray-800">
              <input
                type="text"
                autoFocus
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Search…"
                className="input-field text-sm py-1.5"
              />
            </div>
          )}

          <div className="max-h-60 overflow-y-auto py-1">
            {filtered.length === 0 && (
              <p className="px-3 py-2 text-xs text-gray-400">No matches</p>
            )}
            {filtered.map(opt => {
              const checked = selected.includes(opt)
              return (
                <label
                  key={opt}
                  className="flex items-center gap-2.5 px-3 py-2 text-sm cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(opt)}
                    className="w-4 h-4 rounded border-gray-300 text-jdil-green focus:ring-jdil-green"
                  />
                  <span className={`truncate ${checked ? 'font-medium text-gray-900 dark:text-gray-100' : 'text-gray-600 dark:text-gray-300'}`}>
                    {opt}
                  </span>
                </label>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
