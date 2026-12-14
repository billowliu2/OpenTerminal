import { useEffect, useId, useState } from 'react'

import type { TrendBucket } from '@shared/usage/trends'
import { CHART_W, barPath, contiguousRuns, labelIndexes, niceTicks, r2, smoothPath } from './chartMath'
import { useChartKeyboard } from './useChartKeyboard'
import { ChartLegend, type LegendItem } from './ChartLegend'
import { ChartTooltip, tooltipAnchor, type TooltipRow } from './ChartTooltip'
import { formatCompactValue } from './format'

/**
 * Stacked-bar + dual-axis line chart for the aggregate usage trend.
 *
 * Left axis: token/consumption volume, split into cache-read / input / output
 * segments (cache writes ride in the cache-read segment). Right axis: weighted
 * output speed (tok/s) as a smoothed curve, broken wherever a bucket has no
 * usable clock (see `contiguousRuns`).
 *
 * The stack is drawn as a single-hue ramp so the column reads as one quantity
 * with a breakdown rather than three competing categories. Follows the same
 * fixed-viewBox conventions as the other charts, so every chart scales with its
 * card. No animation: hover dimming is instantaneous on purpose (the index
 * changes on every mouse move, so a fade would trail the pointer).
 */

export interface StackedBarLineChartProps {
  buckets: TrendBucket[]
  /** viewBox height; drives the aspect ratio */
  height?: number
  /** Leave the cache segment out of the stack (the no-cache accounting mode). */
  dropCache?: boolean
  /** Hide the output segment (snapshot consumption has no input/output split). */
  showOutput?: boolean
  /** Formatter for the value axis */
  formatTokens?: (n: number) => string
  /** Legend / tooltip labels for the stack segments and the speed curve */
  labels: { cacheRead: string; cacheWrite: string; input: string; output: string; speed: string }
  ariaLabel?: string
  /** Appended to the accessible name; the frame is focusable for keyboard reading. */
  keyboardHint?: string
  /** Appended to a bucket that covers less than a full period. */
  partialSuffix?: string
  className?: string
}

const W = CHART_W
const PAD = { left: 46, right: 46, top: 14, bottom: 28 } as const

const CACHE_COLOR = 'var(--ot-stack-cache, #3d4189)'
const INPUT_COLOR = 'var(--ot-stack-input, #767ae4)'
const OUTPUT_COLOR = 'var(--ot-stack-output, #b0b3ff)'
/** Output speed wears this colour in every chart that plots it */
const SPEED_COLOR = 'var(--ot-chart-4, #f472b6)'

export function StackedBarLineChart({
  buckets,
  height = 260,
  dropCache = false,
  showOutput = true,
  formatTokens,
  labels,
  ariaLabel,
  keyboardHint,
  partialSuffix,
  className
}: StackedBarLineChartProps): React.JSX.Element {
  const rawId = useId()
  const speedGradient = `speed-grad-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const fmt = formatTokens ?? formatCompactValue
  const [hover, setHover] = useState<number | null>(null)
  // Before the empty-state return below: hooks may not sit behind an early exit
  const { keyboard, frameProps } = useChartKeyboard(buckets.length, hover, setHover)
  // An auto-refresh swaps the svg subtree mid-hover and mouseleave never fires
  // on the detached node.
  useEffect(() => {
    setHover(null)
  }, [buckets])

  // A bucket with no usable clock has NO speed — `tokPerSec` is null there.
  // Plotting it as 0 put the curve on the floor under the tallest bar.
  const speeds = buckets.map((b) => b.tokPerSec)
  const hasSpeed = speeds.some((s) => s != null && s > 0)

  if (buckets.length === 0) {
    return (
      <div role="img" aria-label={ariaLabel} className={`usage-chart-empty${className ? ` ${className}` : ''}`}>
        <span aria-hidden="true">—</span>
      </div>
    )
  }

  const H = height
  const innerW = W - PAD.left - PAD.right
  const innerH = H - PAD.top - PAD.bottom
  const baselineY = PAD.top + innerH

  /**
   * Stack segments for a column, top-down order fixed so a colour never moves.
   * Reads and writes share the cache colour: writes are a fraction of a percent
   * of the reads on every real scan, far too thin for a lightness step of their
   * own, and leaving them out made each bar shorter than the headline above it.
   * The tooltip lists the two apart.
   */
  const segmentsOf = (b: TrendBucket): { v: number; color: string }[] =>
    [
      ...(dropCache ? [] : [{ v: b.cacheRead + b.cacheWrite, color: CACHE_COLOR }]),
      { v: b.input, color: INPUT_COLOR },
      ...(showOutput ? [{ v: b.output, color: OUTPUT_COLOR }] : [])
    ].filter((s) => s.v > 0)

  // The axis follows the COUNTED total, never the drawn stack: in no-cache mode
  // the stack drops the cache segment that the headline of the other mode
  // carries. Deriving the axis from the stack would let bars grow past the top.
  const axisValue = buckets.reduce(
    (m, b) => Math.max(m, dropCache ? b.input + (showOutput ? b.output : 0) : b.total),
    0
  )
  const tokenTicks = niceTicks(axisValue)
  const maxTokenTick = tokenTicks[tokenTicks.length - 1] || 1
  const speedTicks = hasSpeed
    ? niceTicks(Math.max(...speeds.filter((s): s is number => s != null), 0))
    : []
  const maxSpeedTick = speedTicks.length > 0 ? speedTicks[speedTicks.length - 1]! : 1

  const step = innerW / buckets.length
  // Cap the bar width so a 3-bucket chart does not render as three slabs
  const barW = Math.min(step * 0.6, 28)
  const centerAt = (i: number): number => PAD.left + step * (i + 0.5)
  const barX = (i: number): number => centerAt(i) - barW / 2
  const yToken = (v: number): number => baselineY - (v / maxTokenTick) * innerH
  const ySpeed = (v: number): number => baselineY - (v / maxSpeedTick) * innerH

  // One run of known speeds per path; the gaps between runs stay empty
  const speedRuns = contiguousRuns(speeds).map((run) =>
    run.map(({ index, value }) => ({ x: centerAt(index), y: ySpeed(value) }))
  )

  const legendItems: LegendItem[] = [
    ...(dropCache
      ? []
      : [{ id: 'cacheRead', label: labels.cacheRead, color: CACHE_COLOR, shape: 'square' as const }]),
    { id: 'input', label: labels.input, color: INPUT_COLOR, shape: 'square' as const },
    ...(showOutput
      ? [{ id: 'output', label: labels.output, color: OUTPUT_COLOR, shape: 'square' as const }]
      : []),
    ...(hasSpeed
      ? [{ id: 'speed', label: labels.speed, color: SPEED_COLOR, shape: 'dot' as const }]
      : [])
  ]

  const onMove = (e: React.MouseEvent<SVGSVGElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect()
    const vbX = ((e.clientX - rect.left) / rect.width) * W
    const idx = Math.floor((vbX - PAD.left) / step)
    setHover(idx >= 0 && idx < buckets.length ? idx : null)
  }

  const active = hover != null && hover < buckets.length ? buckets[hover]! : null
  // The dimming follows the same guard: a hover index left over from a longer
  // dataset would otherwise match no bar and dim every one of them.
  const dimmed = hover != null && hover < buckets.length ? hover : null
  const activeX = hover != null ? centerAt(hover) : 0
  const hoveredSpeed = hover != null && hasSpeed && speeds[hover] != null ? ySpeed(speeds[hover]!) : undefined

  const tooltipRows: TooltipRow[] = active
    ? [
        ...(dropCache
          ? []
          : [
              {
                label: labels.cacheRead,
                value: fmt(active.cacheRead),
                color: CACHE_COLOR,
                shape: 'square' as const
              },
              // Itemised only when there is something to itemise
              ...(active.cacheWrite > 0
                ? [
                    {
                      label: labels.cacheWrite,
                      value: fmt(active.cacheWrite),
                      color: CACHE_COLOR,
                      shape: 'square' as const
                    }
                  ]
                : [])
            ]),
        { label: labels.input, value: fmt(active.input), color: INPUT_COLOR, shape: 'square' as const },
        ...(showOutput
          ? [
              {
                label: labels.output,
                value: fmt(active.output),
                color: OUTPUT_COLOR,
                shape: 'square' as const
              }
            ]
          : []),
        ...(active.tokPerSec != null
          ? [
              {
                label: labels.speed,
                value: `${active.tokPerSec.toFixed(1)} tok/s`,
                color: SPEED_COLOR,
                shape: 'dot' as const
              }
            ]
          : [])
      ]
    : []

  const announcement =
    keyboard && active
      ? [
          active.partial && partialSuffix ? `${active.rangeLabel} · ${partialSuffix}` : active.rangeLabel,
          ...tooltipRows.map((r) => `${r.label} ${r.value}`)
        ].join(' · ')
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
          onMouseLeave={() => setHover(null)}
        >
          <defs>
            <linearGradient id={speedGradient} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={SPEED_COLOR} stopOpacity={0.18} />
              <stop offset="100%" stopColor={SPEED_COLOR} stopOpacity={0} />
            </linearGradient>
          </defs>

          {/* Left axis (value) grid + labels. Solid hairlines only: dashed grid
              under dashed crosshairs under a curve is three line textures too
              many, and the bars are what the eye should be reading. */}
          {tokenTicks.map((t, i) => {
            const y = r2(yToken(t))
            return (
              <g key={`t-${t}`}>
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

          {/* Right axis (tok/s) labels only — the shared grid above serves both. */}
          {hasSpeed &&
            speedTicks.map((t) => (
              <text
                key={`s-${t}`}
                x={W - PAD.right + 8}
                y={r2(ySpeed(t)) + 3.5}
                textAnchor="start"
                fontSize={10}
                fill={SPEED_COLOR}
                fillOpacity={0.85}
              >
                {formatCompactValue(t)}
              </text>
            ))}

          {/* Weighted-speed wash, drawn BEFORE the bars so the columns keep
              their exact colour — a translucent area over them tinted the cache
              slab differently in every column. An isolated point has no area. */}
          {hasSpeed &&
            speedRuns
              .filter((run) => run.length > 1)
              .map((run, i) => (
                <path
                  key={`wash-${i}`}
                  d={`${smoothPath(run)} L${r2(run[run.length - 1]!.x)} ${r2(baselineY)} L${r2(
                    run[0]!.x
                  )} ${r2(baselineY)} Z`}
                  fill={`url(#${speedGradient})`}
                />
              ))}

          {/* Stacked bars. Segments butt directly against each other — the
              lightness steps already separate them, and a gap would break the
              column into floating pieces. Only the value end is rounded. */}
          {buckets.map((b, i) => {
            const segs = segmentsOf(b)
            const topIndex = segs.length - 1
            let cursor = baselineY
            return (
              <g key={`b-${i}`} opacity={dimmed == null || dimmed === i ? 1 : 0.4}>
                {segs.map((s, si) => {
                  const h = (s.v / maxTokenTick) * innerH
                  cursor -= h
                  return (
                    <path
                      key={si}
                      d={barPath(barX(i), cursor, barW, h, si === topIndex ? 3 : 0)}
                      fill={s.color}
                    />
                  )
                })}
              </g>
            )
          })}

          {/* Speed curve over the bars so it stays readable across a tall
              column. One path per run of known speeds — a bucket without a
              usable clock is a gap — and a dot for a run of one. */}
          {hasSpeed &&
            speedRuns.map((run, i) =>
              run.length === 1 ? (
                <circle
                  key={`speed-dot-${i}`}
                  cx={r2(run[0]!.x)}
                  cy={r2(run[0]!.y)}
                  r={2.5}
                  fill={SPEED_COLOR}
                />
              ) : (
                <path
                  key={`speed-${i}`}
                  d={smoothPath(run)}
                  fill="none"
                  stroke={SPEED_COLOR}
                  strokeWidth={2}
                  strokeLinejoin="round"
                />
              )
            )}
          {hoveredSpeed != null && (
            <circle
              cx={r2(activeX)}
              cy={r2(hoveredSpeed)}
              r={3.5}
              fill={SPEED_COLOR}
              stroke="var(--ot-surface, rgba(255, 255, 255, 0.05))"
              strokeWidth={2}
            />
          )}

          {/* Hover crosshair */}
          {active && (
            <line
              x1={r2(activeX)}
              x2={r2(activeX)}
              y1={PAD.top}
              y2={baselineY}
              stroke="var(--ot-text, #cccccc)"
              strokeOpacity={0.25}
              strokeDasharray="4 3"
            />
          )}

          {/* X labels, edge-anchored inward so they never bleed past the viewBox */}
          {labelIndexes(buckets.length).map((i) => (
            <text
              key={`x-${i}`}
              x={r2(centerAt(i))}
              y={H - 9}
              textAnchor={i === 0 ? 'start' : i === buckets.length - 1 ? 'end' : 'middle'}
              fontSize={10}
              fill="var(--ot-text-muted, #8a8a8a)"
            >
              {buckets[i]!.label}
            </text>
          ))}
        </svg>

        {/* HTML tooltip (fixed font size, independent of SVG scaling) */}
        {active && (
          <ChartTooltip
            title={
              active.partial && partialSuffix
                ? `${active.rangeLabel} · ${partialSuffix}`
                : active.rangeLabel
            }
            rows={tooltipRows}
            {...tooltipAnchor(activeX / W, `${(PAD.top / H) * 100}%`)}
          />
        )}

        {/* Inside the frame on purpose: an `sr-only` node outside a positioned
            ancestor escapes the scrolling container. */}
        <div aria-live="polite" className="usage-chart-live">
          {announcement}
        </div>
      </div>
    </div>
  )
}
