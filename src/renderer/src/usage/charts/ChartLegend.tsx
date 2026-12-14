/** One legend entry; the swatch shape follows the mark it explains */
export interface LegendItem {
  /** Stable identity for React keys */
  id: string
  label: string
  /** A CSS colour reference (a var(--ot-*) token) */
  color: string
  /** 'square' for bars and stacks, 'dot' for lines (the default) */
  shape?: 'dot' | 'square'
  /** When set the entry becomes a toggle for that series */
  onClick?: () => void
  /** Toggle state; ignored when there is no onClick */
  active?: boolean
}

export interface ChartLegendProps {
  items: LegendItem[]
  className?: string
}

/**
 * Legend row drawn above a plot. Shared by every chart so a series always wears
 * the same swatch shape and type size. An entry with `onClick` doubles as the
 * series filter, which is why an off series dims instead of disappearing: the
 * entry has to stay reachable to switch it back on.
 */
export function ChartLegend({ items, className }: ChartLegendProps): React.JSX.Element | null {
  if (items.length === 0) return null

  return (
    <ul
      // Test hook: scopes a check to the legend of the chart on screen, which is
      // the only place the "no two drawn series share a colour" invariant can
      // be asserted (the model list below may repeat entries by design).
      data-chart-legend=""
      className={`usage-chart-legend${className ? ` ${className}` : ''}`}
    >
      {items.map((item) => {
        const off = item.onClick != null && item.active === false
        const swatch = (
          <span
            aria-hidden="true"
            // Test hook: the swatch is aria-hidden and its label is a sibling,
            // so this is the only way to tie a rendered colour back to its entry.
            data-swatch={item.id}
            className={`usage-chart-swatch${item.shape === 'square' ? ' is-square' : ' is-dot'}`}
            style={{ backgroundColor: item.color, opacity: off ? 0.3 : 1 }}
          />
        )
        const label = <span className="usage-chart-legend-label">{item.label}</span>

        return (
          <li key={item.id} className="usage-chart-legend-item">
            {item.onClick ? (
              <button
                type="button"
                aria-pressed={!off}
                onClick={item.onClick}
                className={`usage-chart-legend-button${off ? ' is-off' : ''}`}
              >
                {swatch}
                {label}
              </button>
            ) : (
              <span className="usage-chart-legend-static">
                {swatch}
                {label}
              </span>
            )}
          </li>
        )
      })}
    </ul>
  )
}
