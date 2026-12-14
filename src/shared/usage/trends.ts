/**
 * Trend analysis helpers for the usage workspace's "trends" section.
 *
 * PURE module: no runtime imports, no DOM access. Tests load it directly with
 * Node's native type stripping, so the shapes below are declared locally as
 * structural subsets of the renderer VMs.
 *
 * Data granularity constraint: the local agent scan (P6) reports ONE entry per
 * calendar day with a day-level `activeTimeMs`, and days without usage are
 * absent from the payload. The series is therefore sparse, and `densifySeries`
 * restores the calendar grid (up to today) before anything windows or buckets
 * it. There are no per-call timestamps, so sub-day buckets cannot be built
 * without inventing data — the range selector only ever narrows the day
 * window, it never subdivides it.
 *
 * The token display mode (`'all'` counts cache reads, `'no-cache'` counts
 * input + output) reaches every token figure on the page: `filterByModels`
 * keeps the per-model split, so a filtered series can still be read in either
 * mode, and `buildModelRows` / `computeTotals` take the mode as a parameter.
 */

/** One day of the scan's daily series. */
export interface DayPointVM {
  /** Local calendar day key, YYYY-MM-DD — absent on legacy archived points */
  day?: string
  label: string
  /** input + output + cacheRead + cacheWrite */
  value: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** Session-active milliseconds attributed to this day (tok/s denominator) */
  activeTimeMs: number
  /** Message (call) count recorded for this day */
  messages: number
  /**
   * Credits billed this day by a gateway that reports no tokens (Qoder global).
   * A series of its own on the trends page — a separate unit: no public
   * exchange rate, so it is never converted, and zero token counters mean it
   * must not be folded into `value`. Fallback series have none.
   */
  credits: number
}

/** One model's own daily output series, for the per-model split view. */
export interface ModelDailySeriesVM {
  model: string
  /** Total tokens across the whole span, used for ranking */
  tokens: number
  /** Input tokens per day, aligned with `dailySeries`. */
  input: number[]
  /** Cache-read tokens per day, aligned with `dailySeries`. */
  cacheRead: number[]
  /** Output tokens per day, aligned with `dailySeries` */
  output: number[]
  /** Message count per day, aligned with `dailySeries` */
  messages: number[]
  /** Tokens per day (all kinds), aligned with `dailySeries` */
  total: number[]
}

/** One period's aggregate counters (the source's AgentPeriodVM subset). */
export interface AgentPeriodVM {
  tokens: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUsd: number
  messages: number
  credits: number
}

/** Mode-aware total for a period: every kind, or input + output without cache. */
export function displayTokens(p: AgentPeriodVM, mode: 'all' | 'no-cache'): number {
  return mode === 'no-cache' ? p.input + p.output : p.tokens
}

/** Mode-aware day total matching displayTokens semantics. */
export function displayDayTokens(
  p: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
  mode: 'all' | 'no-cache'
): number {
  return mode === 'no-cache'
    ? p.input + p.output
    : p.input + p.output + (p.cacheRead ?? 0) + (p.cacheWrite ?? 0)
}

/** Local calendar day as `YYYY-MM-DD` — the key the scan's `date` uses. */
export function todayKey(now: Date = new Date()): string {
  const m = `${now.getMonth() + 1}`.padStart(2, '0')
  const d = `${now.getDate()}`.padStart(2, '0')
  return `${now.getFullYear()}-${m}-${d}`
}

/** Selectable look-back windows, in days (null = the entire scanned span) */
export const RANGE_DAYS = [7, 14, 30, 90, null] as const
export type TrendRange = (typeof RANGE_DAYS)[number]

/** Narrow a daily series to its trailing `days` entries (null = unchanged). */
export function sliceRange(points: DayPointVM[], range: TrendRange): DayPointVM[] {
  if (range === null || points.length <= range) return points
  return points.slice(-range)
}

/** One calendar day — the grid step for `densifySeries` */
const DAY_MS = 86_400_000

/**
 * Longest session time one call can plausibly account for on a day whose total
 * runs past 24 hours. `activeTimeMs` is a SUM of session spans; past a day it
 * can only be overlapping sessions, and overlapping sessions call often — so a
 * day reporting more than this much time per call is not a duration but a
 * stuck session filed under it. The cut is empirical: real heavy days ran
 * 19–43 s per call, stuck-session days 1 431 s or more.
 */
const MAX_ACTIVE_MS_PER_CALL_PAST_DAY = 5 * 60_000

/**
 * Session-active milliseconds that may be used as a duration, given the day's
 * call count. A stuck session's span is not elapsed time and must not be used
 * as one; token and call totals keep every day, only the rates drop these.
 */
function measurableActiveMs(ms: number, calls: number): number {
  if (ms <= 0) return 0
  if (ms <= DAY_MS) return ms
  return ms / Math.max(1, calls) <= MAX_ACTIVE_MS_PER_CALL_PAST_DAY ? ms : 0
}

/** Convenience over `measurableActiveMs` for a day point */
function measurableActiveMsOf(p: DayPointVM): number {
  return measurableActiveMs(p.activeTimeMs, p.messages)
}

/** The only shape a fallback source can produce: a total, nothing else */
export interface FallbackPoint {
  label: string
  value: number
  /** Present when the producer knows the real date; absent on legacy points */
  day?: string
}

/**
 * Expand a sparse day series onto a contiguous calendar grid that runs up to
 * `today` (a local `YYYY-MM-DD`, see `todayKey`). Missing days become zero rows
 * (a day with no usage), so the x axis carries every day in the window.
 *
 * Only points carrying a `day` key can be placed on the grid — a series
 * without them (legacy archived points) is returned untouched, because
 * inventing dates is worse than the coarse window it already has.
 *
 * `models` are index-aligned with `points` by construction, so every row is
 * expanded by the same insertion map.
 */
export function densifySeries(
  points: readonly DayPointVM[],
  models: readonly ModelDailySeriesVM[],
  today: string
): { points: DayPointVM[]; models: ModelDailySeriesVM[] } {
  const unchanged = { points: [...points], models: [...models] }
  if (points.length < 2) return unchanged

  const days: string[] = []
  const dayMs: number[] = []
  for (const p of points) {
    if (typeof p.day !== 'string') return unchanged
    const ms = Date.parse(`${p.day}T00:00:00Z`)
    // Reject anything that is not exactly a valid calendar day. A shape check
    // alone lets "2026-02-30" through, and Date.parse normalises that to
    // 2026-03-02 — the original point would never land on the grid while a
    // ghost day appeared in its place.
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== p.day) return unchanged
    days.push(p.day)
    dayMs.push(ms)
  }
  // Strictly ascending: an out-of-order or repeated day would make the grid
  // overwrite one contribution with another instead of placing both.
  for (let i = 1; i < days.length; i++) if (days[i]! <= days[i - 1]!) return unchanged

  const firstMs = dayMs[0]!
  const lastMs = dayMs[dayMs.length - 1]!
  // The grid ends today, unless the series already reaches past it.
  const todayMs = Date.parse(`${today}T00:00:00Z`)
  const endMs = Number.isFinite(todayMs) && todayMs > lastMs ? todayMs : lastMs
  const total = Math.round((endMs - firstMs) / DAY_MS) + 1
  if (total <= points.length) return unchanged
  // A bogus far-future date would otherwise allocate one row per day up to it,
  // times every model row, synchronously during render.
  if (total > MAX_GRID_DAYS) return unchanged

  const at = new Map<string, number>()
  for (let i = 0; i < days.length; i++) at.set(days[i]!, i)

  const grid: DayPointVM[] = []
  const modelGrid = models.map((m) => ({
    model: m.model,
    tokens: m.tokens,
    input: [] as number[],
    cacheRead: [] as number[],
    output: [] as number[],
    messages: [] as number[],
    total: [] as number[]
  }))
  for (let k = 0; k < total; k++) {
    const day = new Date(firstMs + k * DAY_MS).toISOString().slice(0, 10)
    const src = at.get(day)
    if (src === undefined) {
      grid.push({
        day,
        label: day.slice(5),
        value: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        activeTimeMs: 0,
        messages: 0,
        credits: 0
      })
      for (const row of modelGrid) {
        row.input.push(0)
        row.cacheRead.push(0)
        row.output.push(0)
        row.messages.push(0)
        row.total.push(0)
      }
      continue
    }
    grid.push(points[src]!)
    for (let mi = 0; mi < models.length; mi++) {
      const row = modelGrid[mi]!
      row.input.push(models[mi]!.input[src] ?? 0)
      row.cacheRead.push(models[mi]!.cacheRead[src] ?? 0)
      row.output.push(models[mi]!.output[src] ?? 0)
      row.messages.push(models[mi]!.messages[src] ?? 0)
      row.total.push(models[mi]!.total[src] ?? 0)
    }
  }
  return { points: grid, models: modelGrid }
}

/** What the trends page is charting, and whether model detail describes it */
export interface TrendSource {
  kind: 'scan' | 'archive' | 'snapshots' | 'none'
  /** Charted day series, oldest first */
  points: DayPointVM[]
  /** Per-model rows aligned with `points`; empty unless `kind === 'scan'` */
  models: ModelDailySeriesVM[]
  /** True only when `models` describes `points`. */
  hasModelDetail: boolean
}

/** Fallback points carry a total only; the split dimensions are genuinely absent */
function fallbackPoint(p: FallbackPoint): DayPointVM {
  return {
    day: p.day,
    label: p.label,
    value: p.value,
    input: p.value,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    activeTimeMs: 0,
    messages: 0,
    credits: 0
  }
}

/**
 * True when the per-model rows can be placed on the day grid. `summarizeScan`
 * always builds them at the series' full length, so a short row means the two
 * came from different series — the exact mismatch that plotted a model's first
 * day under the window's last label. Such rows are dropped rather than
 * zero-padded into a shape they never had.
 */
function modelsDescribePoints(
  points: readonly DayPointVM[],
  models: readonly ModelDailySeriesVM[]
): boolean {
  return (
    models.length > 0 &&
    models.every(
      (m) =>
        m.input.length === points.length &&
        m.output.length === points.length &&
        m.messages.length === points.length &&
        m.total.length === points.length
    )
  )
}

/**
 * Pick the series the page charts, in the order it always used: the scan's own
 * daily series, then the local archive, then provider snapshots. Returning the
 * choice as data lets `hasModelDetail` be structural: the model rows belong to
 * the scan, and no fallback can accidentally claim them.
 */
export function selectTrendSource(input: {
  scan: readonly DayPointVM[]
  models?: readonly ModelDailySeriesVM[]
  archive: readonly FallbackPoint[]
  snapshots: readonly FallbackPoint[]
  /** Local calendar day the grid is carried up to; defaults to today */
  today?: string
}): TrendSource {
  const today = input.today ?? todayKey()
  if (input.scan.length >= 2) {
    const models = input.models ?? []
    const dense = densifySeries(input.scan, modelsDescribePoints(input.scan, models) ? models : [], today)
    return {
      kind: 'scan',
      points: dense.points,
      models: dense.models,
      hasModelDetail: dense.models.length > 0
    }
  }
  if (input.archive.length >= 2) {
    const dense = densifySeries(input.archive.map(fallbackPoint), [], today)
    return { kind: 'archive', points: dense.points, models: [], hasModelDetail: false }
  }
  if (input.snapshots.length >= 2) {
    const dense = densifySeries(input.snapshots.map(fallbackPoint), [], today)
    return { kind: 'snapshots', points: dense.points, models: [], hasModelDetail: false }
  }
  return { kind: 'none', points: [], models: [], hasModelDetail: false }
}

/** Map a consumed daily series onto the fallback shape (skip missing days). */
export function fallbackPointsFromConsumed(
  series: readonly { day: string; label: string; used: number | null }[]
): FallbackPoint[] {
  const out: FallbackPoint[] = []
  for (const point of series) {
    if (point.used == null) continue
    out.push({ day: point.day, label: point.label, value: point.used })
  }
  return out
}

/**
 * Recompute the day series from a model selection.
 *
 * A day is kept when ANY picked model was active on it; the day's totals are
 * then recomputed from those models alone, split included, so the KPI row, the
 * stacked bars, the comparison chart and the hit rate all describe the same
 * selection in either display mode.
 *
 * Session time is recorded per day, never per model, so the picked models get
 * their share of a day's time by call count — the same estimate
 * `buildModelRows` makes for its rows. Cache writes are what the picked rows'
 * total has left once reads, input and output are taken out.
 */
export function filterByModels(
  points: readonly DayPointVM[],
  models: readonly ModelDailySeriesVM[],
  picked: readonly string[]
): DayPointVM[] {
  if (picked.length === 0) return [...points]
  const pickedSet = new Set(picked)
  const rows = models.filter((m) => pickedSet.has(m.model))
  if (rows.length === 0) return []
  return points.map((day, i) => {
    let input = 0
    let cacheRead = 0
    let output = 0
    let messages = 0
    let total = 0
    for (const r of rows) {
      input += r.input[i] ?? 0
      cacheRead += r.cacheRead[i] ?? 0
      output += r.output[i] ?? 0
      messages += r.messages[i] ?? 0
      total += r.total[i] ?? 0
    }
    return {
      ...day,
      input,
      cacheRead,
      // The clamp only guards a row whose parts drift past its own total
      cacheWrite: Math.max(0, total - input - output - cacheRead),
      output,
      value: total,
      messages,
      // Measured at the day level first, then shared: a stuck session's day is
      // out for every model. Judging the share instead let such a day back in
      // whenever the share fell under 24 h.
      activeTimeMs:
        day.messages > 0
          ? measurableActiveMs(day.activeTimeMs, day.messages) * (messages / day.messages)
          : 0
    }
  })
}

/** One model's all-time cumulative row */
export interface CumulativeModelRow {
  model: string
  /** Mode-aware total: every kind of token, or `input + output` for no-cache. */
  tokens: number
  output: number
  messages: number
  /** Share of `CumulativeVM.rowSum`, in percent */
  sharePct: number
}

/** The all-time block on the trends page, independent of the range selector */
export interface CumulativeVM {
  tokens: number
  /** Charted calendar days that carry any usage */
  activeDays: number
  span: { from: string; to: string } | null
  rows: CumulativeModelRow[]
  /** Sum of `rows`, which is what the table's own total row shows. */
  rowSum: number
}

/**
 * Fold the charted series and the per-model rows into the all-time block.
 * `points` and `models` must come from the same source; a fallback series has
 * no model rows, and the caller passes none.
 */
export function buildCumulative(
  points: readonly DayPointVM[],
  models: readonly ModelDailySeriesVM[],
  headlineTokens: number,
  mode: 'all' | 'no-cache'
): CumulativeVM {
  let activeDays = 0
  for (const p of points) {
    if (p.value > 0 || p.messages > 0 || p.input + p.output + p.cacheRead + p.cacheWrite > 0) {
      activeDays += 1
    }
  }

  const first = points[0]
  const last = points[points.length - 1]
  const span = first && last ? { from: first.day ?? first.label, to: last.day ?? last.label } : null

  const rows: CumulativeModelRow[] = models
    .map((m) => {
      const output = m.output.reduce((s, v) => s + v, 0)
      const messages = m.messages.reduce((s, v) => s + v, 0)
      const tokens =
        mode === 'no-cache' ? m.input.reduce((s, v) => s + v, 0) + output : m.tokens
      return { model: m.model, tokens, output, messages, sharePct: 0 }
    })
    // A credits-billed agent reports zero token counters but real calls, and
    // the rest of the app still lists it; dropping it here would silently
    // remove usage. Only a row with no signal at all is noise.
    .filter((r) => r.tokens > 0 || r.messages > 0)
    .sort((a, b) => b.tokens - a.tokens)

  const rowSum = rows.reduce((s, r) => s + r.tokens, 0)
  for (const r of rows) r.sharePct = rowSum > 0 ? (r.tokens / rowSum) * 100 : 0

  return { tokens: headlineTokens, activeDays, span, rows, rowSum }
}

/** One bucketed column of the aggregate chart */
export interface TrendBucket {
  label: string
  rangeLabel: string
  cacheRead: number
  cacheWrite: number
  input: number
  output: number
  total: number
  activeTimeMs: number
  measuredOutput: number
  messages: number
  credits: number
  tokPerSec: number | null
  partial: boolean
}

/** Widest column count the chart stays readable at */
const MAX_BUCKET_COLUMNS = 30

/** Candidate column widths, in calendar days, finest first */
const BUCKET_WIDTHS = [1, 7, 14, 30, 90, 180, 365] as const

/** Longest span the calendar grid will expand to (derived from the budget). */
const MAX_GRID_DAYS = MAX_BUCKET_COLUMNS * BUCKET_WIDTHS[BUCKET_WIDTHS.length - 1]!

/** Finest column width whose column count stays within `MAX_BUCKET_COLUMNS`. */
export function bucketWidthDays(dayCount: number): number {
  for (const width of BUCKET_WIDTHS) {
    if (Math.ceil(dayCount / width) <= MAX_BUCKET_COLUMNS) return width
  }
  return BUCKET_WIDTHS[BUCKET_WIDTHS.length - 1]!
}

/**
 * Bucket a dense day series into chart columns. The trailing bucket is often
 * shorter than the others and is reported as-is rather than padded with zeros
 * that would fake a drop-off; `partial` marks it so the UI can say so. When
 * `today` is supplied, the bucket that holds it is partial for the same reason.
 */
export function bucketize(points: DayPointVM[], today?: string): TrendBucket[] {
  const width = bucketWidthDays(points.length)
  const out: TrendBucket[] = []
  for (let i = 0; i < points.length; i += width) {
    const chunk = points.slice(i, i + width)
    const first = chunk[0]!
    const last = chunk[chunk.length - 1]!
    const cacheRead = chunk.reduce((s, p) => s + p.cacheRead, 0)
    const input = chunk.reduce((s, p) => s + p.input, 0)
    const output = chunk.reduce((s, p) => s + p.output, 0)
    const cacheWrite = chunk.reduce((s, p) => s + p.cacheWrite, 0)
    const messages = chunk.reduce((s, p) => s + p.messages, 0)
    // `?? 0` because points can come from a persisted cache written before the
    // credits field existed; the structurally valid VM does not re-add it.
    const credits = chunk.reduce((s, p) => s + (p.credits ?? 0), 0)
    const activeTimeMs = chunk.reduce((s, p) => s + measurableActiveMsOf(p), 0)
    const measuredOutput = chunk.reduce((s, p) => s + (measurableActiveMsOf(p) > 0 ? p.output : 0), 0)
    out.push({
      label: first.label,
      rangeLabel: width === 1 || chunk.length === 1 ? first.label : `${first.label}–${last.label}`,
      cacheRead,
      cacheWrite,
      input,
      output,
      total: input + output + cacheRead + cacheWrite,
      activeTimeMs,
      measuredOutput,
      messages,
      credits,
      tokPerSec: activeTimeMs > 0 ? measuredOutput / (activeTimeMs / 1000) : null,
      partial: chunk.length < width || (today !== undefined && last.day === today)
    })
  }
  return out
}

/** Headline numbers shown above the trend chart */
export interface TrendTotals {
  tokens: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  messages: number
  credits: number
  hitRatePct: number
  weightedTokPerSec: number | null
}

/** Fold bucketed columns into the KPI row (mode controls the headline token count) */
export function computeTotals(buckets: TrendBucket[], mode: 'all' | 'no-cache'): TrendTotals {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let messages = 0
  let credits = 0
  let activeTimeMs = 0
  let measuredOutput = 0
  for (const b of buckets) {
    input += b.input
    output += b.output
    cacheRead += b.cacheRead
    cacheWrite += b.cacheWrite
    messages += b.messages
    credits += b.credits
    activeTimeMs += b.activeTimeMs
    measuredOutput += b.measuredOutput
  }
  const promptSide = cacheRead + input
  return {
    tokens: mode === 'no-cache' ? input + output : buckets.reduce((s, b) => s + b.total, 0),
    input,
    output,
    cacheRead,
    cacheWrite,
    messages,
    credits,
    hitRatePct: promptSide > 0 ? (cacheRead / promptSide) * 100 : 0,
    weightedTokPerSec: activeTimeMs > 0 ? measuredOutput / (activeTimeMs / 1000) : null
  }
}

/** One model row of the comparison chart */
export interface ModelCompareRow {
  model: string
  color: string
  tokens: number
  output: number
  messages: number
  activeTimeMs: number
  tokPerSec: number | null
}

/**
 * Collapse the scan's provider-qualified model rows into one row per model.
 * tokscale keys a model by the endpoint that served it, so the same model used
 * through three providers arrives as three rows. Everything is read per model,
 * so the rows are summed by their provider-stripped name before anything else
 * touches them. The merged row keeps index alignment by adding the per-day
 * arrays index by index.
 */
export function groupModelDaily(models: ModelDailySeriesVM[]): ModelDailySeriesVM[] {
  const byName = new Map<string, ModelDailySeriesVM>()
  for (const m of models) {
    const name = modelBasename(m.model)
    const merged = byName.get(name)
    if (!merged) {
      // Copy the arrays: the caller's rows stay referenced by the raw scan data
      byName.set(name, {
        model: name,
        tokens: m.tokens,
        input: [...m.input],
        cacheRead: [...m.cacheRead],
        output: [...m.output],
        messages: [...m.messages],
        total: [...m.total]
      })
      continue
    }
    merged.tokens += m.tokens
    for (let i = 0; i < merged.total.length; i++) {
      merged.input[i] = (merged.input[i] ?? 0) + (m.input[i] ?? 0)
      merged.cacheRead[i] = (merged.cacheRead[i] ?? 0) + (m.cacheRead[i] ?? 0)
      merged.output[i] = (merged.output[i] ?? 0) + (m.output[i] ?? 0)
      merged.messages[i] = (merged.messages[i] ?? 0) + (m.messages[i] ?? 0)
      merged.total[i] = (merged.total[i] ?? 0) + (m.total[i] ?? 0)
    }
  }
  return [...byName.values()].sort((a, b) => b.tokens - a.tokens)
}

/**
 * Per-model comparison rows over a day window. Active time is the one figure
 * the scan does not break down per model, so it is attributed pro-rata by each
 * model's share of that day's CALL COUNT — an estimate, labelled as such.
 */
export function buildModelRows(
  models: ModelDailySeriesVM[],
  dayCount: number,
  activeTimePerDay: number[],
  dayMessages: number[],
  slots: Map<string, number>,
  mode: 'all' | 'no-cache'
): ModelCompareRow[] {
  const from = Math.max(0, activeTimePerDay.length - dayCount)
  return models
    .map((m) => {
      let tokens = 0
      let output = 0
      let messages = 0
      let activeTimeMs = 0
      let measuredOutput = 0
      const start = Math.max(0, m.output.length - dayCount)
      for (let i = start; i < m.output.length; i++) {
        const dayCalls = m.messages[i] ?? 0
        const dayInput = m.input[i] ?? 0
        const dayOutput = m.output[i] ?? 0
        tokens += mode === 'no-cache' ? dayInput + dayOutput : (m.total[i] ?? 0)
        output += dayOutput
        messages += dayCalls
        const dayIndex = from + (i - start)
        const dayActive = measurableActiveMs(activeTimePerDay[dayIndex] ?? 0, dayMessages[dayIndex] ?? 0)
        const totalDayCalls = dayMessages[dayIndex] ?? 0
        // Only attribute time when both sides are known; a day with active
        // time but no recorded calls contributes nothing (rather than the
        // whole day) so one model cannot absorb an entire session's time.
        if (dayCalls > 0 && totalDayCalls > 0) {
          activeTimeMs += dayActive * (dayCalls / totalDayCalls)
          if (dayActive > 0) measuredOutput += m.output[i] ?? 0
        }
      }
      return {
        model: m.model,
        color: modelColor(slots.get(m.model) ?? 0),
        tokens,
        output,
        messages,
        activeTimeMs,
        // No output on the timed days is no speed to report: a credits-billed
        // model has calls and a share of the time, and 0.0 read as measured
        tokPerSec: measuredOutput > 0 ? measuredOutput / (activeTimeMs / 1000) : null
      }
    })
    // A credits-billed model reports calls but no token counters; it stays so
    // it can still be picked under the call metric. Only a row with no signal
    // at all is noise.
    .filter((r) => r.tokens > 0 || r.messages > 0)
    .sort((a, b) => b.tokens - a.tokens)
}

/**
 * Fixed categorical palette for model series. Each entry references the
 * semantic chart variable, with the historical dark anchor as the pre-JS
 * fallback. Slot assignment comes from `modelSlots`, never from a model's
 * position in the list currently being rendered.
 */
const MODEL_PALETTE = [
  'var(--ot-chart-1, #818cf8)',
  'var(--ot-chart-2, #2dd4bf)',
  'var(--ot-chart-3, #fbbf24)',
  'var(--ot-chart-4, #f472b6)',
  'var(--ot-chart-5, #a78bfa)',
  'var(--ot-chart-6, #38bdf8)',
  'var(--ot-chart-7, #a3e635)',
  'var(--ot-chart-8, #fb923c)'
] as const

/**
 * Palette slot per model, for every list on the page. The models the plot
 * actually draws are placed first, in canonical order, so the at-most-eight
 * curves on that chart are eight different colours. Everyone else keeps their
 * canonical rank modulo the palette. `drawn` must be the same list whichever
 * models the filter picks.
 */
export function modelSlots(
  ranked: readonly { model: string }[],
  drawn: readonly { model: string }[],
  paletteSize = MODEL_PALETTE.length
): Map<string, number> {
  const canonical = new Map<string, number>()
  for (const m of ranked) if (!canonical.has(m.model)) canonical.set(m.model, canonical.size)

  const slots = new Map<string, number>()
  const drawnOrdered = [...new Set(drawn.map((m) => m.model))].sort(
    (a, b) => (canonical.get(a) ?? 0) - (canonical.get(b) ?? 0)
  )
  for (const model of drawnOrdered) {
    if (slots.size >= paletteSize) break
    slots.set(model, slots.size)
  }
  for (const [model, rank] of canonical) {
    if (!slots.has(model)) slots.set(model, rank % paletteSize)
  }
  return slots
}

/** Palette entry for a slot; wraps past the end. */
export function modelColor(slot: number): string {
  const size = MODEL_PALETTE.length
  return MODEL_PALETTE[((slot % size) + size) % size]!
}

/**
 * The stable slots, with the picked models moved off each other's colour. In
 * `picked` order each model keeps its slot unless an earlier pick already
 * holds it; a collision moves to the first slot that no pick holds or needs.
 * A single pick is returned untouched, so a model never changes colour just by
 * being selected.
 */
export function distinctSlots(
  slots: ReadonlyMap<string, number>,
  picked: readonly string[],
  paletteSize = MODEL_PALETTE.length
): Map<string, number> {
  if (picked.length < 2) return new Map(slots)
  const out = new Map(slots)
  const claimed = new Set(picked.map((model) => out.get(model) ?? 0))
  const taken = new Set<number>()
  for (const model of picked) {
    let slot = out.get(model) ?? 0
    if (taken.has(slot)) {
      const free = Array.from({ length: paletteSize }, (_, i) => i).find(
        (i) => !taken.has(i) && !claimed.has(i)
      )
      if (free !== undefined) slot = free
      else slot = Array.from({ length: paletteSize }, (_, i) => i).find((i) => !taken.has(i)) ?? slot
    }
    taken.add(slot)
    out.set(model, slot)
  }
  return out
}

/** Human-readable model label (percent-decodes ids; keeps the provider prefix). */
export function modelLabel(model: string): string {
  let decoded = model
  if (model.includes('%')) {
    try {
      decoded = decodeURIComponent(model)
    } catch {
      // A malformed escape is not worth losing the label over
      decoded = model
    }
  }
  return decoded
}

/** Provider-stripped model name. */
export function modelBasename(model: string): string {
  const full = modelLabel(model)
  return full.includes('/') ? full.slice(full.lastIndexOf('/') + 1) : full
}

/** Legend/filter label: the provider-stripped tail, truncated. */
export function shortModelName(model: string, max = 18): string {
  const tail = modelBasename(model)
  return tail.length > max ? `${tail.slice(0, max - 1)}…` : tail
}
