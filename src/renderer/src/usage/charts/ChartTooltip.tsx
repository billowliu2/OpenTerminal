import type { CSSProperties } from 'react'

/** One value row of a hover bubble */
export interface TooltipRow {
  label: string
  value: string
  /** A CSS colour reference; omit for rows not tied to a plotted series */
  color?: string
  /** Must match the series' legend swatch */
  shape?: 'dot' | 'square'
}

export interface ChartTooltipProps {
  title: string
  rows: TooltipRow[]
  /** Optional footnote (e.g. "this figure is estimated") */
  note?: string
  className?: string
  style?: CSSProperties
}

/** Fraction of the plot width inside which a bubble pins to the nearer edge */
const EDGE = 0.15

/**
 * Hover bubble shared by every chart.
 *
 * Rendered as HTML rather than SVG text so the type stays at a fixed size while
 * the SVG scales with the card. The chart that owns the hover state positions
 * it; the bubble only decides what a row looks like, which is what keeps the
 * tooltips of different charts identical.
 */
export function ChartTooltip({
  title,
  rows,
  note,
  className,
  style
}: ChartTooltipProps): React.JSX.Element {
  return (
    <div className={`usage-chart-tooltip${className ? ` ${className}` : ''}`} style={style}>
      <div className="usage-chart-tooltip-title">{title}</div>
      {rows.length > 0 && (
        <div className="usage-chart-tooltip-rows">
          {rows.map((row) => (
            <div key={row.label} className="usage-chart-tooltip-row">
              <span className="usage-chart-tooltip-label">
                {/* The swatch is only drawn for rows tied to a plotted series. */}
                {row.color !== undefined && (
                  <span
                    aria-hidden="true"
                    className={`usage-chart-swatch${row.shape === 'square' ? ' is-square' : ' is-dot'}`}
                    style={{ backgroundColor: row.color }}
                  />
                )}
                <span className="usage-chart-tooltip-label-text">{row.label}</span>
              </span>
              <span className="usage-chart-tooltip-value">{row.value}</span>
            </div>
          ))}
        </div>
      )}
      {note && <div className="usage-chart-tooltip-note">{note}</div>}
    </div>
  )
}

/**
 * Placement for a hover bubble anchored at `anchorX` (a 0..1 fraction of the
 * plot width). Near either edge the bubble pins to that side instead of
 * centring, so it can never overflow the card; `top` is passed through as given
 * because each chart anchors to a different line.
 */
export function tooltipAnchor(
  anchorX: number,
  top: string,
  offsetY = 6
): { className: string; style: CSSProperties } {
  if (anchorX < EDGE) {
    return { className: 'is-left', style: { top, transform: `translateY(${offsetY}px)` } }
  }
  if (anchorX > 1 - EDGE) {
    return { className: 'is-right', style: { top, transform: `translateY(${offsetY}px)` } }
  }
  return {
    className: '',
    style: { top, left: `${anchorX * 100}%`, transform: `translate(-50%, ${offsetY}px)` }
  }
}
