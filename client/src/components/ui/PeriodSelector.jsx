/**
 * PeriodSelector — Week / Month / Quarter / Custom / All period picker.
 * Shared by the Dashboard filter bar and POFilterBar.
 *
 * Props:
 *   value    — { mode: 'all'|'week'|'month'|'quarter'|'custom', from, to }
 *   onChange — (nextPeriod) => void
 *   includeAll — show the "All Time" option (default true)
 */
const MODES = [
  { value: 'week',    label: 'Week' },
  { value: 'month',   label: 'Month' },
  { value: 'quarter', label: 'Quarter' },
  { value: 'custom',  label: 'Custom' },
  { value: 'all',     label: 'All' },
]

export default function PeriodSelector({ value, onChange, includeAll = true }) {
  const period = value || { mode: 'all', from: '', to: '' }
  const modes = includeAll ? MODES : MODES.filter(m => m.value !== 'all')
  const set = patch => onChange({ ...period, ...patch })

  return (
    <div className="flex flex-wrap items-center gap-2">
      <select
        className="input-field w-auto"
        value={period.mode}
        onChange={e => set({ mode: e.target.value })}
        title="Period"
      >
        {modes.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
      </select>

      {period.mode === 'custom' && (
        <div className="flex items-center gap-2">
          <input
            type="date"
            className="input-field"
            value={period.from || ''}
            onChange={e => set({ from: e.target.value })}
            title="From"
          />
          <span className="text-gray-400 text-sm">to</span>
          <input
            type="date"
            className="input-field"
            value={period.to || ''}
            onChange={e => set({ to: e.target.value })}
            title="To"
          />
        </div>
      )}
    </div>
  )
}
