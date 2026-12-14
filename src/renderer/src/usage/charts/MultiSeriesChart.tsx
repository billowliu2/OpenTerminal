import { useEffect, useMemo, useRef, useState } from 'react'

import { CHART_W, labelIndexes, niceTicks, r2, smoothPath, type PlotCoord } from './chartMath'
import { useChartKeyboard } from './useChartKeyboard'
import { ChartLegend, type LegendItem } from './ChartLegend'
import { ChartTooltip, tooltipAnchor, type TooltipRow } from './ChartTooltip'
import { formatCompactValue } from './format'

/**
 * Multi-series line chart: one smoothed curve per series (models, currencies,
 * percent windows).
 *
 * `number | null` values are first-class: null means "not measured" and is
 * drawn as a gap, never as 0. A balance that no account reported that day, or
 * a speed with no usable clock, must not put the curve on the floor.
 *
 * No animation — the chart is meant to be read, and the workspace avoids adding
 * motion dependencies. Hover inspection still glides via CSS transitions on the
 * crosshair and marker positions where cheap; the geometry itself is static.
 */

export interface MultiSeries {
  /** Stable unique identity for React keys (truncated labels can collide) */
  id: string
  /** Legend / tooltip label */
  name: string
  /** Colour (a CSS custom property reference, resolved by the browser) */
  color: string
  /** Value per x label; null = missing (line breaks, never 0) */
  values: (number | null)[]
  /** Toggle state when the caller makes the legend interactive */
  active?: boolean
}

export interface MultiSeriesChartProps {
  labels: string[]
  series: MultiSeries[]
  height?: number
  /** Formatter for axis ticks */
  formatValue?: (n: number) => string
  /** Formatter for tooltip/announcement values (defaults to formatValue) */
  formatTooltip?: (n: number) => string
  /** Tooltip heading/unit, e.g. "输出 tokens" */
  valueLabel: string
  /** Force the axis top (e.g. 100 for percentages) */
  axisMax?: number
  /** Makes the legend entries toggle their series (the caller owns the state) */
  onToggleSeries?: (id: string) => void
  ariaLabel?: string
  /** Appended to the accessible name (the frame is focusable). */
  keyboardHint?: string
  /** Announced when the hovered column has no value in any series. */
  missingLabel?: string
  className?: string
}

const W = CHART_W
const PAD = { left: 44, right: 16, top: 12, bottom: 26 } as const
const MARKER_LIMIT = 8

export function MultiSeriesChart({
  labels,
  series,
  height = 260,
  formatValue,
  formatTooltip,
  valueLabel,
  axisMax,
  onToggleSeries,
  ariaLabel,
  keyboardHint,
  missingLabel,
  className
}: MultiSeriesChartProps): React.JSX.Element {
  const fmt = formatValue ?? formatCompactValue
  const fmtTooltip = formatTooltip ?? fmt
  const [hover, setHover] = useState<number | null>(null)
  // Hover arrives at pointer rate; the chart only needs one state update per
  // frame. Coalesce to rAF and keep the latest index if the frame lands after
  // the event.
  const pendingHover = useRef<number | null>(null)
  const hoverRaf = useRef(0)
  const cancelHoverRaf = (): void => {
    if (hoverRaf.current) cancelAnimationFrame(hoverRaf.current)
    hoverRaf.current = 0
  }
  useEffect(() => cancelHoverRaf, [])
  // Before the empty-state return below: hooks may not sit behind an early exit
  const { keyboard, frameProps } = useChartKeyboard(labels.length, hover, setHover)
  // Keyed on a content signature rather than on array identities: callers
  // rebuild `labels` on every render, and depending on it cleared the hover each
  // time — the tooltip never survived a frame.
  const signature = `${labels.join('\u0000')}\u0001${series.map((s) => s.id).join('\u0000')}`
  useEffect(() => {
    setHover(null)
  }, [signature])

  const max = useMemo(() => {
    let m = 0
    for (const s of series) {
      for (const v of s.values) if (v != null && v > m) m = v
    }
    if (axisMax !== undefined && Number.isFinite(axisMax) && axisMax > m) m = axisMax
    return m
  }, [series, axisMax])

  const H = height
  const innerW = W - PAD.left - PAD.right
  const innerH = H - PAD.top - PAD.bottom
  const baselineY = PAD.top + innerH

  const ticks = niceTicks(max)
  const maxTick = ticks[ticks.length - 1] || 1
  const xAt = (i: number): number =>
    labels.length === 1 ? PAD.left + innerW / 2 : PAD.left + (i / (labels.length - 1)) * innerW
  const yAt = (v: number): number => baselineY - (v / maxTick) * innerH

  const onMove = (e: React.MouseEvent<SVGSVGElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect()
    const vbX = ((e.clientX - rect.left) / rect.width) * W
    let best = 0
    let bestDist = Infinity
    for (let i = 0; i < labels.length; i++) {
      const d = Math.abs(xAt(i) - vbX)
      if (d < bestDist) {
        bestDist = d
        best = i
      }
    }
    pendingHover.current = best
    if (hoverRaf.current === 0) {
      hoverRaf.current = requestAnimationFrame(() => {
        hoverRaf.current = 0
        setHover(pendingHover.current)
      })
    }
  }
  const clearHover = (): void => {
    cancelHoverRaf()
    pendingHover.current = null
    setHover(null)
  }

  if (labels.length === 0 || series.length === 0) {
    return (
      <div role="img" aria-label={ariaLabel} className={`usage-chart-empty${className ? ` ${className}` : ''}`}>
        <span aria-hidden="true">—</span>
      </div>
    )
  }

  const legendItems: LegendItem[] = series.map((s) => ({
    id: s.id,
    label: s.name,
    color: s.color,
    shape: 'dot',
    onClick: onToggleSeries ? () => onToggleSeries(s.id) : undefined,
    active: s.active
  }))

  // Rank rows at the hovered index (largest first), keeping nulls out: a wall
  // of zeros or "missing" rows hides the real mix. Ranked once and rendered
  // twice: the bubble needs the short name, the announcement needs the full id.
  const activeRanked =
    hover == null
      ? []
      : series
          .map((s) => ({ id: s.id, name: s.name, color: s.color, value: s.values[hover] ?? null }))
          .filter((r): r is { id: string; name: string; color: string; value: number } => r.value != null)
          .sort((a, b) => b.value - a.value)
          .slice(0, MARKER_LIMIT)

  const activeRows: TooltipRow[] = activeRanked.map((r) => ({
    label: r.name,
    color: r.color,
    value: fmtTooltip(r.value),
    shape: 'dot' as const
  }))

  // The crosshair marks the point a bubble describes. With nothing to show —
  // every series missing that day — it would point at empty space.
  const shown = hover != null && activeRows.length > 0 ? hover : null
  const crossX = shown == null ? PAD.left : xAt(shown)

  const announcement =
    keyboard && hover != null
      ? [
          labels[hover],
          valueLabel,
          ...(activeRanked.length > 0
            ? activeRanked.map((r) => `${r.id} ${fmtTooltip(r.value)}`)
            : [missingLabel ?? '—'])
        ]
          .filter(Boolean)
          .join(' · ')
      : ''

  return (
    <div className={`usage-chart${className ? ` ${className}` : ''}`}>
      <ChartLegend items={legendItems} className="usage-chart-legend-top" />

      <div
        role="group"
        aria-label={[ariaLabel, keyboardHint].filter(Boolean).join(' · ') || undefined}
        {...frameProps}
        className="usage-chart-frame"
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          width="100%"
          aria-hidden="true"
          className="usage-chart-svg"
          onMouseMove={onMove}
          onMouseLeave={clearHover}
        >
          {ticks.map((t, i) => {
            const y = r2(yAt(t))
            return (
              <g key={t}>
                <line
                  x1={PAD.left}
                  x2={W - PAD.right}
                  y1={y}
                  y2={y}
                  stroke="var(--ot-border, rgba(255, 255, 255, 0.16))"
                  strokeOpacity={i === 0 ? 1 : 0.6}
                />
                <text
                  x={PAD.left - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  fontSize={10}
                  fill="var(--ot-text-muted, #8a8a8a)"
                >
                  {fmt(t)}
                </text>
              </g>
            )
          })}

          {/* One path per contiguous run of known values. A null in the middle
              of a series leaves the gap empty instead of connecting across it. */}
          {series.map((s) => {
            const runs = contiguousRunsOf(s.values.map((v) => (v == null ? null : v)))
            return (
              <g key={s.id} opacity={s.active === false ? 0.25 : 1}>
                {runs.map((run, ri) => {
                  const coords: PlotCoord[] = run.map(({ index, value }) => ({
                    x: xAt(index),
                    y: yAt(value)
                  }))
                  return run.length === 1 ? (
                    <circle
                      key={`p-${s.id}-${ri}`}
                      cx={r2(coords[0]!.x)}
                      cy={r2(coords[0]!.y)}
                      r={2.5}
                      fill={s.color}
                    />
                  ) : (
                    <path
                      key={`p-${s.id}-${ri}`}
                      d={smoothPath(coords)}
                      fill="none"
                      stroke={s.color}
                      strokeWidth={2}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                  )
                })}
              </g>
            )
          })}

          {shown != null && (
            <>
              <line
                y1={PAD.top}
                y2={baselineY}
                x1={r2(crossX)}
                x2={r2(crossX)}
                stroke="var(--ot-text, #cccccc)"
                strokeOpacity={0.25}
                strokeDasharray="4 3"
              />
              {series.map((s) => {
                const value = s.values[shown]
                if (value == null) return null
                return (
                  <g key={`d-${s.id}`}>
                    <circle cx={r2(crossX)} cy={r2(yAt(value))} r={10} fill={s.color} opacity={0.18} />
                    <circle
                      cx={r2(crossX)}
                      cy={r2(yAt(value))}
                      r={3.5}
                      fill={s.color}
                      stroke="var(--ot-surface, rgba(255, 255, 255, 0.05))"
                      strokeWidth={2}
                    />
                  </g>
                )
              })}
            </>
          )}

          {labelIndexes(labels.length).map((i) => (
            <text
              key={`x-${i}`}
              x={r2(xAt(i))}
              y={H - 9}
              textAnchor={i === 0 ? 'start' : i === labels.length - 1 ? 'end' : 'middle'}
              fontSize={10}
              fill="var(--ot-text-muted, #8a8a8a)"
            >
              {labels[i]}
            </text>
          ))}
        </svg>

        {shown != null && (
          <ChartTooltip
            title={labels[shown]!}
            rows={activeRows}
            note={activeRows.length === 1 ? valueLabel : undefined}
            {...tooltipAnchor(xAt(shown) / W, '6px')}
          />
        )}

        {/* Inside the frame on purpose. `sr-only` is absolutely positioned, so
            outside a positioned ancestor it resolves against the document and
            escapes the scrolling container. */}
        <div aria-live="polite" className="usage-chart-live">
          {announcement}
        </div>
      </div>
    </div>
  )
}

/** Local typed wrapper so the chart file needs no generic gymnastics. */
function contiguousRunsOf<T>(items: readonly (T | null | undefined)[]): Array<Array<{ index: number; value: T }>> {
  const runs: Array<Array<{ index: number; value: T }>> = []
  let current: Array<{ index: number; value: T }> | null = null
  for (let i = 0; i < items.length; i++) {
    const value = items[i]
    if (value == null) {
      current = null
      continue
    }
    if (current === null) {
      current = []
      runs.push(current)
    }
    current.push({ index: i, value })
  }
  return runs
}
