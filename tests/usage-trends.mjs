/**
 * Trend analysis + chart geometry self-test (usage-trends.mjs).
 *
 * Ports the representative coverage of the source project's
 * `trend-analysis.test.ts` (Coding-Usage) and adds:
 *   - a 30-day provider-snapshot fixture proving the snapshot fallback feeds
 *     the same densify/bucket pipeline;
 *   - the P6 seam and account-option view model (stable keys / numbering);
 *   - chartMath primitives (nice ticks, label thinning, gap runs, monotone
 *     smoothing, bar paths);
 *   - a model-filter consistency assertion: KPI, buckets and model rows must
 *     describe the same selection.
 *
 * Direct `.ts` imports rely on Node ≥ 22.18 native type stripping.
 * Run: node tests/usage-trends.mjs  (must exit 0)
 */
import {
  RANGE_DAYS,
  bucketize,
  bucketWidthDays,
  buildCumulative,
  buildModelRows,
  computeTotals,
  densifySeries,
  displayDayTokens,
  displayTokens,
  distinctSlots,
  fallbackPointsFromConsumed,
  filterByModels,
  groupModelDaily,
  modelBasename,
  modelColor,
  modelLabel,
  modelSlots,
  selectTrendSource,
  shortModelName,
  sliceRange,
  todayKey
} from '../src/shared/usage/trends.ts'
import { getBalanceSeries, getConsumedSeries, getPercentSeries } from '../src/shared/usage/snapshots.ts'
import {
  EMPTY_LOCAL_TREND,
  buildTrendAccountOptions,
  hasUsableLocalTrend,
  snapshotFallbackPoints,
  snapshotKeysOf,
  snapshotObservationCount
} from '../src/renderer/src/usage/trendsViewModel.ts'
import {
  barPath,
  contiguousRuns,
  labelIndexes,
  niceTicks,
  smoothPath
} from '../src/renderer/src/usage/charts/chartMath.ts'

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const eq = (actual, expected, msg) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  ok(a === e, `${msg}${a === e ? '' : ` — got ${a}, want ${e}`}`)
}
const close = (actual, expected, msg, epsilon = 0.0001) => {
  ok(Math.abs(actual - expected) <= epsilon, `${msg} (got ${actual}, want ${expected})`)
}

const DAY_MS = 86_400_000
function addDays(day, delta) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10)
}
function day(dayKey, output = 1) {
  return {
    day: dayKey,
    label: dayKey.slice(5),
    value: output,
    input: 0,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    activeTimeMs: 1000,
    messages: 1,
    credits: 0
  }
}
function denseSeries(from, days, output = 1) {
  return Array.from({ length: days }, (_, i) => day(addDays(from, i), output))
}
function modelRow(model, output, messages, total, input, cacheRead) {
  const resolvedInput = input ?? total.map((v, i) => Math.max(0, v - (output[i] ?? 0)))
  return {
    model,
    tokens: total.reduce((s, v) => s + v, 0),
    input: resolvedInput,
    cacheRead: cacheRead ?? total.map((v, i) => Math.max(0, v - (resolvedInput[i] ?? 0) - (output[i] ?? 0))),
    output,
    messages,
    total
  }
}
function scanSource(scan, models, today) {
  return selectTrendSource({ scan, models, archive: [], snapshots: [], today })
}

// ---- 1. densifySeries ---------------------------------------------------------
console.log('densifySeries:')
{
  const sparse = [day('2026-01-01', 10), day('2026-01-05', 20)]
  const models = [modelRow('glm', [1, 2], [1, 1], [10, 20], [3, 6], [5, 11])]
  const dense = densifySeries(sparse, models, '2026-01-05')
  eq(dense.points.map((p) => p.day), ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05'], 'inserts zero rows for missing days')
  eq(dense.points.map((p) => p.value), [10, 0, 0, 0, 20], 'zero rows carry no usage')
  eq(dense.models[0].total, [10, 0, 0, 0, 20], 'model rows are expanded by the same insertion map')
  eq(dense.models[0].output, [1, 0, 0, 0, 2], 'per-model output stays aligned')
  eq(dense.models[0].input, [3, 0, 0, 0, 6], 'per-model input stays aligned')
  eq(dense.models[0].cacheRead, [5, 0, 0, 0, 11], 'per-model cache reads stay aligned')
}
{
  const sparse = [day('2026-01-01', 10), day('2026-01-03', 20)]
  const dense = densifySeries(sparse, [modelRow('glm', [1, 2], [1, 1], [10, 20])], '2026-01-08')
  eq(dense.points.map((p) => p.day), ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'], 'the grid runs up to today')
  eq(dense.points.map((p) => p.value), [10, 0, 20, 0, 0, 0, 0, 0], 'idle tail days are zero rows')
  eq(densifySeries(denseSeries('2026-01-01', 3), [], '2026-01-04').points.map((p) => p.value), [1, 1, 1, 0], 'a grid ending on the last record gains exactly one day')
}
{
  const ahead = [day('2026-01-01'), day('2026-01-10')]
  const dense = densifySeries(ahead, [], '2026-01-05')
  ok(dense.points.length === 10 && dense.points.at(-1).day === '2026-01-10', 'a series reaching past today is neither truncated nor padded')
}
{
  const legacy = [
    { label: '01-01', value: 1, input: 1, output: 0, cacheRead: 0, cacheWrite: 0, activeTimeMs: 0, messages: 0, credits: 0 },
    { label: '01-09', value: 2, input: 2, output: 0, cacheRead: 0, cacheWrite: 0, activeTimeMs: 0, messages: 0, credits: 0 }
  ]
  ok(densifySeries(legacy, [], '2026-01-09').points.length === 2, 'day-less legacy points are left untouched')
}
{
  const dense = denseSeries('2026-01-01', 5)
  ok(densifySeries(dense, [], '2026-01-05').points[0] === dense[0], 'an already-dense series keeps point identity')
}
{
  const outOfOrder = [day('2026-01-01'), day('2026-01-10'), day('2026-01-05')]
  eq(densifySeries(outOfOrder, [], '2026-01-10').points.map((p) => p.day), ['2026-01-01', '2026-01-10', '2026-01-05'], 'a non-ascending series is refused')
}
{
  const bogus = [day('2026-02-28', 5), day('2026-02-30', 9)]
  const points = densifySeries(bogus, [], '2026-02-28').points
  eq(points.map((p) => p.day), ['2026-02-28', '2026-02-30'], 'a calendar-invalid day is refused instead of Date.parse normalising it')
  eq(points.reduce((s, p) => s + p.value, 0), 14, 'the invalid-day contribution is not lost or duplicated')
}
{
  const absurd = [day('2026-01-01', 5), day('9999-12-31', 7)]
  ok(densifySeries(absurd, [], '2026-01-01').points.length === 2, 'a span beyond the grid budget is refused')
  const old = [day('1996-06-01', 5), day('1996-06-03', 7)]
  ok(densifySeries(old, [], '2026-11-23').points.length === 2, 'a tail-to-today span beyond the budget is refused too')
}
{
  const leap = densifySeries([day('2028-02-27', 1), day('2028-03-02', 1)], [], '2028-03-02')
  eq(leap.points.map((p) => p.day), ['2028-02-27', '2028-02-28', '2028-02-29', '2028-03-01', '2028-03-02'], 'leap day is a normal grid step')
  const year = densifySeries([day('2025-12-30', 1), day('2026-01-02', 1)], [], '2026-01-02')
  eq(year.points.map((p) => p.day), ['2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02'], 'year boundary is crossed without drift')
}
{
  const sparse = [day('2026-01-01'), day('2026-01-03')]
  const models = [modelRow('glm', [1, 1], [1, 1], [1, 1])]
  densifySeries(sparse, models, '2026-01-03')
  ok(sparse.length === 2 && models[0].total.length === 2, 'the caller rows and arrays are not mutated')
}

// ---- 2. range semantics -------------------------------------------------------
console.log('range semantics:')
{
  const sparse = Array.from({ length: 20 }, (_, i) => day(addDays('2026-01-01', i * 10), 100))
  const lastDay = addDays('2026-01-01', 190)
  const source = scanSource(sparse, [], lastDay)
  const windowed = sliceRange(source.points, 30)
  ok(windowed.length === 30 && windowed[0].day === addDays('2026-01-01', 161), '“last 30 days” means 30 calendar days')
  eq(windowed.reduce((s, p) => s + p.value, 0), 300, 'the idle days inside the window are counted as zeros')
  const stopped = scanSource(sparse, [], addDays(lastDay, 5))
  const week = sliceRange(stopped.points, 7)
  eq(week.at(-1).day, addDays(lastDay, 5), 'idle days after the last record are part of the window')
  eq(week.map((p) => p.value), [0, 100, 0, 0, 0, 0, 0], 'the record five days back is inside the week')
  const buckets = bucketize(source.points)
  ok(buckets.length <= 30, 'bucket count stays within the readable limit')
  eq(bucketWidthDays(source.points.length), 7, '191 days use weekly columns')
  eq(buckets[0].label, '01-01', 'weekly bucket starts on its first day')
  eq(buckets[1].label, addDays('2026-01-01', 7).slice(5), 'the next bucket starts seven days later')
  eq(RANGE_DAYS, [7, 14, 30, 90, null], 'range list matches the page control')
}

// ---- 3. bucketWidthDays / bucketize ------------------------------------------
console.log('bucketWidthDays / bucketize:')
eq([bucketWidthDays(7), bucketWidthDays(30), bucketWidthDays(31), bucketWidthDays(90), bucketWidthDays(388), bucketWidthDays(4000)], [1, 1, 7, 7, 14, 180], 'finest width that keeps column count readable')
{
  const buckets = bucketize(denseSeries('2026-01-01', 30))
  ok(buckets.length === 30 && buckets[0].rangeLabel === '01-01', '30-day window keeps daily columns')
}
{
  const buckets = bucketize(denseSeries('2026-01-01', 90))
  ok(buckets.length === 13, 'a quarter uses 13 weekly columns')
  eq(buckets[0].rangeLabel, '01-01–01-07', 'weekly range label quotes both dates')
  eq(buckets[1].label, '01-08', 'next weekly column starts a week later')
}
{
  const buckets = bucketize(denseSeries('2025-01-01', 388))
  eq(buckets.length, Math.ceil(388 / 14), 'a multi-year span uses fortnight columns')
  eq(buckets[1].label, addDays('2025-01-01', 14).slice(5), 'fortnight labels step by 14 days')
}
{
  const buckets = bucketize(denseSeries('2026-01-01', 10, 3))
  eq(buckets.length, 10, 'daily buckets are not merged')
  eq(buckets.reduce((s, b) => s + b.total, 0), 30, 'trailing partial bucket is not dropped')
}
{
  const buckets = bucketize(denseSeries('2026-01-01', 36))
  ok(buckets.length === 6 && buckets[5].rangeLabel === buckets[5].label, 'a single-day trailing bucket does not quote a range')
  ok(buckets.slice(0, 5).every((b) => !b.partial) && buckets[5].partial, 'a short trailing bucket is partial')
  const even = bucketize(denseSeries('2026-01-01', 91))
  ok(even.length === 13 && even.every((b) => !b.partial), 'an evenly divisible span has no partial bucket')
  const daily = bucketize(denseSeries('2026-01-01', 3), '2026-01-03')
  eq(daily.map((b) => b.partial), [false, false, true], 'the bucket holding today is partial')
  const weekly = bucketize(denseSeries('2026-01-01', 35), '2026-02-04')
  eq(weekly.map((b) => b.partial), [false, false, false, false, true], 'the weekly bucket holding today is partial')
  const old = bucketize(denseSeries('2026-01-01', 3), '2026-02-01')
  ok(old.every((b) => !b.partial), 'a window ending before today is not marked partial')
}

// ---- 4. computeTotals ---------------------------------------------------------
console.log('computeTotals:')
{
  const points = denseSeries('2026-01-01', 3).map((p) => ({
    ...p,
    input: 10,
    output: 5,
    cacheRead: 20,
    cacheWrite: 7,
    value: 42
  }))
  const buckets = bucketize(points)
  const all = computeTotals(buckets, 'all')
  const noCache = computeTotals(buckets, 'no-cache')
  eq([all.tokens, noCache.tokens], [126, 45], 'the token headline follows the display mode')
  close(all.hitRatePct, (60 / 90) * 100, 'hit rate is cacheRead / (cacheRead + input)')
  close(noCache.hitRatePct, (60 / 90) * 100, 'hit rate does not follow the display mode')
  eq(all.cacheWrite, 21, 'cache writes are reported separately')
  eq(all.cacheRead + all.cacheWrite + all.input + all.output, all.tokens, 'the breakdown adds up to the headline')
}

// ---- 5. filterByModels -------------------------------------------------------
console.log('filterByModels:')
{
  const points = denseSeries('2026-01-01', 3)
  const models = [
    modelRow('a', [1, 2, 3], [1, 1, 1], [10, 20, 30], [5, 10, 15], [2, 4, 6]),
    modelRow('b', [4, 5, 6], [2, 2, 2], [40, 50, 60], [20, 25, 30], [10, 15, 20])
  ]
  const only = filterByModels(points, models, ['b'])
  eq(only.map((p) => p.output), [4, 5, 6], 'filtered output')
  eq(only.map((p) => p.input), [20, 25, 30], 'filtered input')
  eq(only.map((p) => p.cacheRead), [10, 15, 20], 'filtered cache reads')
  eq(only.map((p) => p.cacheWrite), [6, 5, 4], 'cache writes are the remainder of the row total')
  eq(only.map((p) => p.value), [40, 50, 60], 'filtered total')
  eq(only.map((p) => p.messages), [2, 2, 2], 'filtered calls')
  eq(only.map((p) => p.day), points.map((p) => p.day), 'day identity survives the recomputation')

  const buckets = bucketize(only)
  eq([computeTotals(buckets, 'all').tokens, computeTotals(buckets, 'no-cache').tokens], [150, 90], 'filtered series reads correctly in both modes')
  close(computeTotals(buckets, 'no-cache').hitRatePct, (45 / 120) * 100, 'filtered hit rate keeps the split')

  const both = filterByModels(points, models, ['a', 'b'])
  eq(both.map((p) => p.input), [25, 35, 45], 'picked models sum their input')
  eq(both.map((p) => p.cacheRead), [12, 19, 26], 'picked models sum their cache reads')
  eq(both.map((p) => p.cacheWrite), [8, 9, 10], 'picked models sum their cache writes')
  eq(both.map((p) => p.value), [50, 70, 90], 'picked models sum their totals')
  eq(filterByModels(points, [], []), points, 'no selection leaves the series untouched')
  eq(filterByModels(points, [], ['ghost']), [], 'a selection matching no model returns nothing')
}
{
  const points = denseSeries('2026-01-01', 3)
  const models = [
    modelRow('a', [1, 2, 3], [1, 1, 1], [10, 20, 30], [5, 10, 15], [2, 4, 6]),
    modelRow('b', [4, 5, 6], [2, 2, 2], [40, 50, 60], [20, 25, 30], [10, 15, 20])
  ]
  const timed = points.map((p) => ({ ...p, activeTimeMs: 3000, messages: 3 }))
  const only = filterByModels(timed, models, ['b'])
  eq(only.map((p) => p.activeTimeMs), [2000, 2000, 2000], 'a picked model gets its call-count share of session time')
  const kpi = computeTotals(bucketize(only), 'all').weightedTokPerSec
  const row = buildModelRows(models.filter((m) => m.model === 'b'), 3, timed.map((p) => p.activeTimeMs), timed.map((p) => p.messages), new Map(), 'all')[0]
  close(kpi, row.tokPerSec, 'filtered KPI speed matches the comparison row')
  const silent = timed.map((p, i) => (i === 1 ? { ...p, messages: 0 } : p))
  eq(filterByModels(silent, models, ['b']).map((p) => p.activeTimeMs), [2000, 0, 2000], 'a day with time but no calls hands out no share')
}
{
  const points = denseSeries('2026-01-01', 3)
  const models = [
    modelRow('a', [1, 2, 3], [1, 1, 1], [10, 20, 30], [5, 10, 15], [2, 4, 6]),
    modelRow('b', [4, 5, 6], [2, 2, 2], [40, 50, 60], [20, 25, 30], [10, 15, 20])
  ]
  const stuck = points.map((p, i) => (i === 1 ? { ...p, activeTimeMs: 31.5 * 3_600_000, messages: 61 } : p))
  const only = bucketize(filterByModels(stuck, models, ['b']))
  ok(only[1].activeTimeMs === 0 && only[1].tokPerSec === null, 'a stuck-session day stays out of the rate after filtering')
  ok(only[0].tokPerSec !== null, 'the sane days keep their rate')
}

// ---- 6. buildModelRows -------------------------------------------------------
console.log('buildModelRows:')
{
  const points = denseSeries('2026-01-01', 3)
  points[2] = { ...points[2], activeTimeMs: 10_000, messages: 2 }
  const models = [modelRow('a', [0, 0, 100], [0, 0, 1], [0, 0, 1]), modelRow('b', [0, 0, 50], [0, 0, 1], [0, 0, 1])]
  const rows = buildModelRows(models, points.length, points.map((p) => p.activeTimeMs), points.map((p) => p.messages), new Map(), 'all')
  const a = rows.find((r) => r.model === 'a')
  eq(a.activeTimeMs, 5000, 'active time is attributed by each model’s share of calls')
  eq(a.tokPerSec, 20, 'estimated speed uses the attributed time')
}
{
  const models = [modelRow('a', [10, 10], [1, 1], [100, 100], [30, 30])]
  const rows = (mode) => buildModelRows(models, 2, [1000, 1000], [1, 1], new Map(), mode)[0]
  eq([rows('all').tokens, rows('no-cache').tokens], [200, 80], 'comparison rows follow the display mode')
}
{
  const scan = [day('2026-01-01', 5), day('2026-01-31', 7)]
  const models = [modelRow('glm', [1, 2], [1, 1], [5, 7])]
  const source = scanSource(scan, models, '2026-01-31')
  ok(source.points.length === 31, 'a sparse scan densifies to 31 days')
  for (const row of source.models) {
    ok(
      row.total.length === 31 && row.output.length === 31 && row.cacheRead.length === 31 && row.messages.length === 31,
      'every model row is exactly as long as the day series'
    )
  }
  eq([source.models[0].total[0], source.models[0].total[30]], [5, 7], 'model values land on their real dates')
}
{
  const models = [modelRow('paid', [0, 0], [3, 4], [0, 0]), modelRow('empty', [0, 0], [0, 0], [0, 0])]
  const rows = buildModelRows(models, 2, [1000, 1000], [3, 4], new Map(), 'all')
  eq(rows.map((r) => r.model), ['paid'], 'a credits-billed model with calls but no tokens stays')
  eq(rows[0].messages, 7, 'its call count is kept')
  eq(rows[0].tokens, 0, 'its token count is honestly zero')
  eq(rows[0].activeTimeMs, 2000, 'it still gets a share of the time')
  eq(rows[0].tokPerSec, null, 'no output means no speed, not a measured 0.0')
}

// ---- 7. selectTrendSource ----------------------------------------------------
console.log('selectTrendSource:')
{
  const models = [modelRow('glm', [1, 2], [1, 1], [5, 7])]
  const source = scanSource([day('2026-01-01', 5), day('2026-01-04', 7)], models, '2026-01-04')
  eq([source.kind, source.hasModelDetail, source.points.length], ['scan', true, 4], 'scan wins and claims model detail')
  eq(source.models[0].total, [5, 0, 0, 7], 'model rows are densified alongside')
  const carried = scanSource([day('2026-01-01', 5), day('2026-01-04', 7)], models, '2026-01-06')
  eq(carried.points.map((p) => p.value), [5, 0, 0, 7, 0, 0], 'the scan grid is carried to today')
}
{
  const scan = [day('2026-10-10')]
  const archive = Array.from({ length: 90 }, (_, i) => ({ label: `d${i}`, value: 1 }))
  const source = selectTrendSource({ scan, models: [modelRow('glm', [1], [1], [1])], archive, snapshots: [], today: '2026-10-10' })
  eq([source.kind, source.hasModelDetail, source.models.length, source.points.length], ['archive', false, 0, 90], 'archive fallback never claims model detail')
}
{
  const snapshots = [{ label: '10-01', value: 3 }, { label: '10-02', value: 4 }]
  eq(selectTrendSource({ scan: [], archive: [], snapshots, today: '2026-10-02' }).kind, 'snapshots', 'snapshots are the last usable source')
  eq(selectTrendSource({ scan: [], archive: [], snapshots: [], today: '2026-10-02' }).kind, 'none', 'nothing usable -> none')
  const dated = selectTrendSource({
    scan: [],
    archive: [
      { label: '10-01', value: 3, day: '2026-10-01' },
      { label: '10-04', value: 4, day: '2026-10-04' }
    ],
    snapshots: [],
    today: '2026-10-04'
  })
  eq(dated.points.map((p) => p.day), ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'], 'an archive with real dates is densified')
}
{
  const scan = [day('2026-01-01', 5), day('2026-01-04', 7)]
  const short = scanSource(scan, [modelRow('glm', [1], [1], [5])], '2026-01-04')
  ok(!short.hasModelDetail && short.models.length === 0, 'model rows shorter than the series are dropped')
  const long = scanSource(scan, [modelRow('glm', [1, 1, 1], [1, 1, 1], [5, 7, 9])], '2026-01-04')
  ok(!long.hasModelDetail && long.models.length === 0, 'model rows longer than the series are dropped')
}

// ---- 8. slots / grouping / labels -------------------------------------------
console.log('slots / grouping / labels:')
{
  const ranked = Array.from({ length: 12 }, (_, i) => ({ model: `m${i}` }))
  const drawn = ranked.slice(8)
  const slots = modelSlots(ranked, drawn)
  eq(new Set(drawn.map((d) => slots.get(d.model))).size, drawn.length, 'every drawn model gets its own slot')
}
{
  const base = new Map([['m0', 0], ['m1', 1], ['m8', 0], ['m9', 1]])
  eq(distinctSlots(base, ['m8']), base, 'a single pick keeps its slot')
  eq(distinctSlots(base, []), base, 'no picks keep the stable slots')
  const out = distinctSlots(base, ['m0', 'm8'])
  eq([out.get('m0'), out.get('m8'), out.get('m1'), out.get('m9')], [0, 1, 1, 1], 'only the later of two colliding picks moves')
  const nine = Array.from({ length: 9 }, (_, i) => `m${i}`)
  const full = distinctSlots(new Map(nine.map((m) => [m, 0])), nine, 8)
  eq(new Set(nine.map((m) => full.get(m))).size, 8, 'past the palette size the repeat is unavoidable')
  const reserved = distinctSlots(new Map([['m0', 0], ['m8', 0], ['m9', 1]]), ['m0', 'm8', 'm9'])
  eq([reserved.get('m0'), reserved.get('m8'), reserved.get('m9')], [0, 2, 1], 'a free slot is reserved for a later pick')
}
{
  const rows = [
    modelRow('prov-a/glm', [1, 0], [1, 0], [10, 0], [3, 0], [5, 0]),
    modelRow('prov-b/glm', [2, 1], [3, 1], [20, 5], [8, 2], [7, 3])
  ]
  const grouped = groupModelDaily(rows)
  eq(grouped.length, 1, 'provider-qualified rows of one model merge')
  eq([grouped[0].model, grouped[0].tokens], ['glm', 35], 'the merged row uses the provider-free name and summed tokens')
  eq(grouped[0].input, [11, 2], 'merged input arrays')
  eq(grouped[0].cacheRead, [12, 3], 'merged cache arrays')
  eq(grouped[0].output, [3, 1], 'merged output arrays')
  eq(grouped[0].messages, [4, 1], 'merged call arrays')
  eq(grouped[0].total, [30, 5], 'merged total arrays')
  eq(rows[0].total, [10, 0], 'the caller rows stay untouched')
  const decoded = groupModelDaily([
    modelRow('%e6%99%ba%e8%b0%b1/small', [1], [1], [1]),
    modelRow('plain/big', [1], [1], [50])
  ])
  eq(decoded.map((m) => m.model), ['big', 'small'], 'percent-encoded ids are decoded and ranked by tokens')
}
eq([modelLabel('%e6%99%ba%e8%b0%b1/x'), modelBasename('p%2Fq/glm'), shortModelName('prov/very-long-model-name-here', 10)], ['智谱/x', 'glm', 'very-long…'], 'label decode / basename / truncation')
ok(modelColor(0).includes('var(--ot-chart-1') && modelColor(0).includes('#818cf8'), 'modelColor emits a semantic variable with a dark fallback')
ok(!modelColor(0).includes('--color-chart'), 'modelColor does not reference the source project’s variable names')
ok(modelColor(7).includes('--ot-chart-8') && modelColor(8).includes('--ot-chart-1'), 'palette wraps after eight entries')

// ---- 9. buildCumulative -----------------------------------------------------
console.log('buildCumulative:')
{
  const points = denseSeries('2026-01-01', 5)
  points[2] = { ...points[2], value: 0, output: 0, messages: 0 }
  points[4] = { ...points[4], value: 0, output: 0, messages: 0 }
  const vm = buildCumulative(points, [], 1234, 'all')
  eq([vm.activeDays, vm.span, vm.tokens, vm.rows.length, vm.rowSum], [3, { from: '2026-01-01', to: '2026-01-05' }, 1234, 0, 0], 'active days and span describe the charted series; headline is the caller figure')
}
{
  const points = denseSeries('2026-01-01', 2)
  const models = [
    modelRow('a', [1, 1], [1, 1], [30, 20]),
    modelRow('b', [1, 1], [1, 1], [20, 10]),
    modelRow('c', [1, 1], [1, 1], [15, 5])
  ]
  const vm = buildCumulative(points, models, 999, 'all')
  eq(vm.rows.map((r) => r.model), ['a', 'b', 'c'], 'models are ranked by cumulative tokens')
  eq([vm.rowSum, vm.rows.map((r) => r.sharePct)], [100, [50, 30, 20]], 'shares are computed against the row total')
  eq([vm.rows[0].output, vm.rows[0].messages], [2, 2], 'row output and calls are reported')
  eq(buildCumulative(points, [modelRow('a', [1, 1], [1, 1], [40, 40])], 100, 'all').rowSum, 80, 'headline and row sum are deliberately separate')
  const empty = buildCumulative([], [modelRow('a', [0], [0], [0]), modelRow('b', [1], [1], [5])], 5, 'all')
  eq([empty.rows.map((r) => r.model), empty.span, empty.activeDays], [['b'], null, 0], 'empty series -> no span and no empty rows')
  const messageOnly = buildCumulative(points, [modelRow('paid', [0, 0], [3, 4], [0, 0])], 10, 'all')
  eq([messageOnly.rows.map((r) => r.model), messageOnly.rows[0].sharePct, messageOnly.rowSum], [['paid'], 0, 0], 'a message-only model is kept')
  const noCache = buildCumulative(points, [modelRow('a', [10, 10], [1, 1], [100, 100], [30, 30])], 80, 'no-cache')
  eq([noCache.rows[0].tokens, noCache.rows[0].sharePct], [80, 100], 'no-cache rows use input + output')
  const breakdownOnly = denseSeries('2026-01-01', 2).map((p) => ({ ...p, value: 0, output: 0, messages: 0 }))
  breakdownOnly[1] = { ...breakdownOnly[1], cacheRead: 7 }
  eq(buildCumulative(breakdownOnly, [], 0, 'all').activeDays, 1, 'a day visible only in the breakdown is active')
}

// ---- 10. measurable active time ---------------------------------------------
console.log('measurable active time:')
{
  const points = denseSeries('2026-01-01', 3, 100)
  points[1] = { ...points[1], activeTimeMs: 2471 * 3_600_000, messages: 6 }
  const buckets = bucketize(points)
  eq(buckets.reduce((s, b) => s + b.total, 0), 300, 'a stuck day still counts its tokens')
  eq([buckets[1].activeTimeMs, buckets[1].measuredOutput, buckets[1].tokPerSec], [0, 0, null], 'but contributes neither time nor rate numerator')
  eq([buckets[0].activeTimeMs, buckets[2].activeTimeMs], [1000, 1000], 'sane days keep their own second')
}
{
  const points = denseSeries('2026-01-01', 3, 100)
  points[1] = { ...points[1], activeTimeMs: 29.4 * 3_600_000, messages: 4458 }
  const bucket = bucketize(points)[1]
  ok(bucket.activeTimeMs === 29.4 * 3_600_000, 'a heavy day with overlapping sessions past 24 h is kept')
  close(bucket.tokPerSec, 100 / (29.4 * 3600), 'its rate uses its own time')
}
{
  const half = 30 * 3_600_000
  const points = denseSeries('2026-01-01', 4, 100)
  points[0] = { ...points[0], activeTimeMs: half, messages: 4000 }
  points[1] = { ...points[1], activeTimeMs: half, messages: 61 }
  points[2] = { ...points[2], activeTimeMs: half, messages: 0 }
  points[3] = { ...points[3], activeTimeMs: DAY_MS, messages: 0 }
  const buckets = bucketize(points)
  ok(buckets[0].tokPerSec !== null, '30 h over 4000 calls is a plausible busy day')
  ok(buckets[1].tokPerSec === null, '30 h over 61 calls is a stuck session')
  ok(buckets[2].tokPerSec === null, 'past 24 h with no call at all has no rate')
  ok(buckets[3].tokPerSec !== null, 'exactly 24 h is taken as recorded')
}
{
  const points = denseSeries('2026-01-01', 2, 60)
  points[1] = { ...points[1], activeTimeMs: 100 * 3_600_000 }
  const totals = computeTotals(bucketize(points), 'all')
  eq(totals.output, 120, 'all output is still reported')
  close(totals.weightedTokPerSec, 60, 'only the timed day’s output is divided by its own second')
  const models = [modelRow('a', [10, 10], [1, 1], [10, 10])]
  const rows = buildModelRows(models, 2, points.map((p) => p.activeTimeMs), points.map((p) => p.messages), new Map(), 'all')
  eq([rows[0].activeTimeMs, rows[0].tokPerSec], [1000, 10], 'an impossible day is not attributed to any model')
}

// ---- 11. credits -------------------------------------------------------------
console.log('credits:')
{
  const points = denseSeries('2026-01-01', 90).map((p, i) => ({ ...p, credits: i % 7 === 3 ? 12 : 0 }))
  points[40] = { ...points[40], credits: 7.5 }
  const buckets = bucketize(points)
  const bucketCredits = buckets.reduce((s, b) => s + b.credits, 0)
  const pointCredits = points.reduce((s, p) => s + p.credits, 0)
  eq(bucketCredits, pointCredits, 'every credit survives bucketing')
  eq(pointCredits, 156 + 7.5, 'fixture credits are exact')
  const totals = computeTotals(buckets, 'all')
  eq(totals.credits, pointCredits, 'credits are conserved into the KPI row')
  eq(totals.tokens, computeTotals(bucketize(denseSeries('2026-01-01', 90)), 'all').tokens, 'credits never disturb the token headline')
  eq(computeTotals(bucketize(withoutCredits(points)), 'all').credits, 0, 'a pre-credits cache contributes 0, never NaN')
}
function withoutCredits(points) {
  return points.map(({ credits: _drop, ...rest }) => rest)
}
{
  const sparse = [day('2026-01-01', 0), day('2026-01-09', 0)]
  sparse[0].credits = 30
  sparse[1].credits = 5
  const dense = densifySeries(sparse, [], '2026-01-09').points
  eq(dense.length, 9, 'densified fixture spans nine days')
  eq(dense.reduce((s, p) => s + p.credits, 0), 35, 'inserted zero rows do not invent credits')
}

// ---- 12. snapshot fixture: 30 days -> source -> buckets ----------------------
console.log('snapshot fixture:')
{
  const now = new Date(2026, 3, 15, 12).getTime()
  const snapshots = { 'acct-a': [], 'acct-b': [] }
  for (let i = 29; i >= 0; i--) {
    const t = new Date(2026, 3, 15 - i, 9).getTime()
    // Account A reports every day; account B every third day.
    snapshots['acct-a'].push({ t, used: 1000 + (29 - i) * 40 - (i === 12 ? 300 : 0), pct: 20 + (29 - i) })
    if (i % 3 === 0) snapshots['acct-b'].push({ t, used: 500 + (29 - i) * 10, pct: 10 })
  }
  const consumed = getConsumedSeries(snapshots, ['acct-a', 'acct-b'], 30, now)
  const points = fallbackPointsFromConsumed(consumed)
  ok(points.length >= 2, '30-day fixture produces fallback points')
  const source = selectTrendSource({ scan: [], models: [], archive: [], snapshots: points, today: '2026-04-15' })
  eq([source.kind, source.hasModelDetail, source.models.length], ['snapshots', false, 0], 'snapshot fallback never claims model detail')
  // The first day of a window has no earlier reading inside the grid, so it
  // has no consumption baseline; the densified grid therefore starts on day 2.
  ok(source.points.length === 29, 'the snapshot grid carries every day after the first baseline-less day')
  eq(source.points[0].day, '2026-03-18', 'the grid starts on the second day of the fixture')
  eq(source.points.at(-1).day, '2026-04-15', 'the grid ends today')
  const range = sliceRange(source.points, 7)
  eq(range.length, 7, 'range slicing narrows the snapshot grid')
  const buckets = bucketize(range, '2026-04-15')
  eq(buckets.length, 7, 'a 7-day snapshot range keeps daily buckets')
  eq(buckets.at(-1).partial, true, 'the bucket holding today is partial')
  const totals = computeTotals(buckets, 'all')
  ok(totals.tokens > 0, 'observed daily consumption reaches the KPI total')
  const balances = getBalanceSeries(snapshots, ['acct-a', 'acct-b'], 30, now)
  eq(balances, [], 'fixture snapshots carry no balances')
  const pct = getPercentSeries(snapshots, ['acct-a', 'acct-b'], 30, now)
  ok(pct.length === 30 && pct.every((p) => p.value != null), 'percent series has one value per observed day')
  ok(pct[0].value === 20, 'day 1 averages only the account that reported that day')
  ok(pct[2].value === 16, 'a day with both accounts averages them')
}

// ---- 13. view model: options / keys / seam ----------------------------------
console.log('trends view model:')
{
  const providers = [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }, { id: 'a', name: 'Alpha dup' }]
  const accounts = [
    { id: 'a1', providerId: 'a', label: 'Work', enabled: true, hasKey: true },
    { id: 'a2', providerId: 'a', enabled: false, hasKey: true },
    { id: 'a3', providerId: 'a', enabled: true, hasKey: false },
    { id: 'b1', providerId: 'b', enabled: true, hasKey: true },
    { id: 'b2', providerId: 'b', enabled: true, hasKey: true },
    { id: 'x1', providerId: 'unknown', enabled: true, hasKey: true }
  ]
  const options = buildTrendAccountOptions(providers, accounts)
  eq(options.map((o) => o.key), ['a-0', 'b-0', 'b-1'], 'only enabled + keyed accounts are options, provider order preserved')
  eq(options.map((o) => o.accountName), ['Work', 'Beta 1', 'Beta 2'], 'label falls back to provider + ordinal')
  eq(options.map((o) => o.accountId), ['a1', 'b1', 'b2'], 'options carry the stable account id')
  eq(options[1].ordinal, 1, 'ordinal is 1-based')
  eq(snapshotKeysOf([...options, ...options]), ['a-0', 'b-0', 'b-1'], 'query keys are deduped in order')
}
{
  eq(snapshotFallbackPoints([{ day: '2026-01-01', label: '01-01', used: 3 }, { day: '2026-01-02', label: '01-02', used: null }]), [{ day: '2026-01-01', label: '01-01', value: 3 }], 'null consumption days are skipped, not turned into zero')
  eq(snapshotObservationCount({ a: [{ t: 1 }, { t: 2 }], b: [{ t: 3 }] }), 3, 'observation count sums every account')
  eq(snapshotObservationCount({}), 0, 'no accounts -> 0 observations')
  ok(EMPTY_LOCAL_TREND.dailySeries.length === 0 && EMPTY_LOCAL_TREND.modelDaily.length === 0, 'the P6 seam starts empty')
  eq(EMPTY_LOCAL_TREND.allTimeTotal.tokens, 0, 'no fabricated all-time total')
  ok(Object.isFrozen(EMPTY_LOCAL_TREND), 'the empty seam is stable/frozen')
}
{
  const archive = [{ label: '01-01', value: 1 }, { label: '01-02', value: 2 }]
  eq(hasUsableLocalTrend(EMPTY_LOCAL_TREND), false, 'EMPTY_LOCAL_TREND has no usable local series')
  eq(hasUsableLocalTrend({ dailySeries: [day('2026-01-01'), day('2026-01-02')] }), true, 'two scan days are usable')
  eq(
    hasUsableLocalTrend({ dailySeries: [day('2026-01-01')], archive }),
    true,
    'a short scan falls back to two archive points'
  )
  eq(
    hasUsableLocalTrend({ dailySeries: [day('2026-01-01')], archive: archive.slice(0, 1) }),
    false,
    'one scan day and one archive point are not usable'
  )
  eq(hasUsableLocalTrend({ dailySeries: [day('2026-01-01')] }), false, 'a single scan day without archive is not usable')
  eq(hasUsableLocalTrend({ dailySeries: [] }), false, 'no scan and no archive is not usable')
  eq(
    hasUsableLocalTrend({
      dailySeries: [day('2026-01-01')],
      modelDaily: [modelRow('glm', [1], [1], [1])]
    }),
    false,
    'model rows never qualify a series that has fewer than two days'
  )
}
eq(displayTokens({ tokens: 100, input: 30, output: 20, cacheRead: 50, cacheWrite: 0, costUsd: 0, messages: 1, credits: 0 }, 'all'), 100, 'displayTokens all')
eq(displayTokens({ tokens: 100, input: 30, output: 20, cacheRead: 50, cacheWrite: 0, costUsd: 0, messages: 1, credits: 0 }, 'no-cache'), 50, 'displayTokens no-cache')
eq(displayDayTokens({ input: 3, output: 4, cacheRead: 5 }, 'all'), 12, 'displayDayTokens all')
eq(displayDayTokens({ input: 3, output: 4 }, 'no-cache'), 7, 'displayDayTokens no-cache')
eq(todayKey(new Date(2026, 0, 5, 0, 30)), '2026-01-05', 'todayKey uses the local calendar')

// ---- 14. model filter consistency -------------------------------------------
console.log('model filter consistency:')
{
  const points = denseSeries('2026-01-01', 3).map((p) => ({ ...p, activeTimeMs: 6000, messages: 3 }))
  const models = [
    modelRow('a', [1, 2, 3], [1, 1, 1], [10, 20, 30], [4, 8, 12], [2, 4, 6]),
    modelRow('b', [4, 5, 6], [2, 2, 2], [40, 50, 60], [20, 25, 30], [10, 15, 20])
  ]
  const source = scanSource(points, models, '2026-01-03')
  for (const mode of ['all', 'no-cache']) {
    const filtered = filterByModels(source.points, source.models, ['b'])
    const buckets = bucketize(filtered, '2026-01-03')
    const totals = computeTotals(buckets, mode)
    const rows = buildModelRows(
      source.models.filter((m) => m.model === 'b'),
      buckets.length,
      source.points.map((p) => p.activeTimeMs),
      source.points.map((p) => p.messages),
      new Map([['b', 0]]),
      mode
    )
    const row = rows[0]
    eq([totals.tokens, row.tokens], [mode === 'all' ? 150 : 90, mode === 'all' ? 150 : 90], `${mode}: KPI tokens equal the selected model row`)
    eq([totals.output, row.output], [15, 15], `${mode}: output agrees`)
    eq([totals.messages, row.messages], [6, 6], `${mode}: call count agrees`)
    eq(
      buckets.reduce((s, b) => s + (mode === 'all' ? b.total : b.input + b.output), 0),
      mode === 'all' ? 150 : 90,
      `${mode}: bucket totals equal the KPI total`
    )
    close(totals.weightedTokPerSec, row.tokPerSec, `${mode}: speed agrees between KPI and comparison`)
  }
}

// ---- 15. chartMath ----------------------------------------------------------
console.log('chartMath:')
eq(niceTicks(0), [0, 0.5, 1], 'a non-positive max still yields a usable axis')
eq(niceTicks(Number.POSITIVE_INFINITY), [0, 0.5, 1], 'a non-finite max falls back to 1')
eq(niceTicks(100), [0, 50, 100], 'nice ticks use 1/2/5 steps')
eq(niceTicks(1), [0, 0.5, 1], 'small maxima keep a positive step')
eq(labelIndexes(0), [], 'no labels for an empty axis')
eq(labelIndexes(5, 7), [0, 1, 2, 3, 4], 'a short axis keeps every label')
eq(labelIndexes(10, 7), [0, 2, 3, 5, 6, 8, 9], 'a dense axis keeps the first/last and thins evenly')
ok(labelIndexes(100).length <= 7, 'thinning never exceeds the maximum')
eq(contiguousRuns([1, null, 2, 3, undefined, 4]), [[{ index: 0, value: 1 }], [{ index: 2, value: 2 }, { index: 3, value: 3 }], [{ index: 5, value: 4 }]], 'gaps split the series into runs')
eq(contiguousRuns([null, null]), [], 'an all-missing series has no runs')
eq(contiguousRuns([0, 0]), [[{ index: 0, value: 0 }, { index: 1, value: 0 }]], 'zero is a known value, not a gap')
{
  const d = smoothPath([{ x: 0, y: 5 }, { x: 10, y: 0 }, { x: 20, y: 5 }])
  ok(d.startsWith('M0 5') && d.includes(' C'), 'smoothPath emits cubic segments')
  const numbers = [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]))
  ok(numbers.every((n) => n >= 0), 'monotone interpolation never overshoots below the baseline')
  eq(smoothPath([{ x: 0, y: 3 }]), 'M0 3', 'a single point is a move command')
  eq(smoothPath([{ x: 0, y: 3 }, { x: 10, y: 4 }]), 'M0 3 L10 4', 'two points fall back to a straight line')
  eq(smoothPath([]), '', 'no points -> empty path')
}
eq(barPath(0, 0, 10, 0), '', 'a zero-height bar draws nothing')
{
  const path = barPath(2, 4, 10, 20, 3)
  ok(path.startsWith('M') && path.endsWith('Z') && path.includes('Q'), 'barPath rounds only the value end')
  const numbers = [...path.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]))
  ok(numbers.every((n) => n >= 0), 'bar geometry stays non-negative')
}

if (failed > 0) {
  console.error(`usage-trends: ${failed} check(s) failed`)
  process.exit(1)
}
console.log('usage-trends: all ok')
