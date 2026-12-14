import type { ModelCompareRow } from '@shared/usage/trends'
import { formatCompactValue } from './format'

/**
 * Per-model comparison as a ranked list of horizontal bars.
 *
 * A vertical bar chart is the wrong shape for this data: the scan reports
 * dozens of models with long ids, so category labels had to be rotated and
 * truncated until they overlapped, and the handful of models that actually
 * carry the usage were buried under a long tail of near-zero columns. Read
 * sideways, each model id gets a column of its own, every row stays legible at
 * any count, and the ranking — the thing this chart exists to show — becomes
 * the axis.
 *
 * The bar length carries one measure (tokens or call count) and the output
 * speed rides alongside as a plain figure. Two measures sharing one axis would
 * leave the reader no way to tell which line belongs to which scale.
 */

export interface ModelCompareChartProps {
  rows: ModelCompareRow[]
  /** Which measure the bar length carries (tokens by default) */
  barMetric?: 'tokens' | 'calls'
  labels: {
    tokens: string
    calls: string
    speed: string
    /** Footnote for the per-model speed figure */
    estimated: string
    /** Caption over the model-name column */
    model: string
    /** Shown when a speed is not measurable */
    unavailable: string
  }
  /** Models currently in the filter (the rest recede) */
  selected: string[]
  /** Click handler; the caller decides whether it is additive or exclusive */
  onToggleModel: (model: string) => void
  ariaLabel?: string
  className?: string
}

export function ModelCompareChart({
  rows,
  barMetric = 'tokens',
  labels,
  selected,
  onToggleModel,
  ariaLabel,
  className
}: ModelCompareChartProps): React.JSX.Element {
  if (rows.length === 0) {
    return (
      <div aria-label={ariaLabel} className={`usage-chart-empty${className ? ` ${className}` : ''}`}>
        <span aria-hidden="true">—</span>
      </div>
    )
  }

  const isTokens = barMetric === 'tokens'
  const barLabel = isTokens ? labels.tokens : labels.calls
  const max = Math.max(...rows.map((r) => (isTokens ? r.tokens : r.messages)), 0) || 1
  const hasSpeed = rows.some((r) => r.tokPerSec != null)

  return (
    <div className={`usage-compare${className ? ` ${className}` : ''}`}>
      {/* The two right-hand figures are different measures, so they are named
          rather than left to be inferred from position. */}
      <div className="usage-compare-head" aria-hidden="true">
        <span className="usage-compare-swatch-space" />
        <span className="usage-compare-name">{labels.model}</span>
        <span className="usage-compare-bar-space" />
        <span className="usage-compare-value">{barLabel}</span>
        {hasSpeed && <span className="usage-compare-value">{labels.speed}</span>}
      </div>

      <ul aria-label={ariaLabel} className="usage-compare-rows">
        {rows.map((row) => {
          const value = isTokens ? row.tokens : row.messages
          // An empty filter means "everything shown"; a non-empty one recedes
          // everything outside it without removing it from the ranking.
          const on = selected.length === 0 || selected.includes(row.model)
          // Carried on the row rather than derived from its position: these rows
          // re-sort when the metric changes, and a positional colour would
          // repaint every bar on a toggle and disagree with the chart above.
          const color = row.color
          return (
            <li key={row.model}>
              <button
                type="button"
                aria-pressed={on}
                onClick={() => onToggleModel(row.model)}
                className={`usage-compare-row${on ? '' : ' is-receded'}`}
              >
                <span
                  aria-hidden="true"
                  data-swatch={row.model}
                  className="usage-chart-swatch is-square"
                  style={{ backgroundColor: color }}
                />
                {/* Full id (provider included) truncated by the column, so two
                    providers serving the same model stay distinguishable */}
                <span className="usage-compare-name" title={row.model}>
                  {row.model}
                </span>
                <span className="usage-compare-bar-space">
                  <span
                    className="usage-compare-bar"
                    // A non-zero figure that rounds to under a pixel still has
                    // to read as "some", not as "none"
                    style={{
                      width: `${(value / max) * 100}%`,
                      minWidth: value > 0 ? 2 : 0,
                      backgroundColor: color
                    }}
                  />
                </span>
                <span className="usage-compare-value is-foreground">
                  {isTokens ? formatCompactValue(row.tokens) : String(row.messages)}
                </span>
                {hasSpeed && (
                  <span className="usage-compare-value">
                    {row.tokPerSec != null ? `${row.tokPerSec.toFixed(1)} tok/s` : labels.unavailable}
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>

      {hasSpeed && <p className="usage-compare-note">{labels.estimated}</p>}
    </div>
  )
}
