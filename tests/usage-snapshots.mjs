/**
 * Provider snapshot history self-test (usage-snapshots.mjs).
 *
 * Two layers are exercised:
 *   1) the pure shared module (`src/shared/usage/snapshots.ts`) — sanitising,
 *      5-minute throttle, 90-day retention, per-account cap, local-day grids,
 *      consumption across gaps/resets, multi-account sums, multi-currency
 *      balances and the percent average;
 *   2) the real main-process store (`src/main/usage/snapshots.ts`) against a
 *      temporary file — record / get / delete / reload, stable account ids and
 *      the "a failed write never throws" guarantee.
 *
 * Run: node tests/usage-snapshots.mjs  (must exit 0)
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

import {
  SNAPSHOT_MAX_PER_ACCOUNT,
  SNAPSHOT_MIN_INTERVAL_MS,
  SNAPSHOT_RETENTION_MS,
  deleteSnapshotAccount,
  fromMetrics,
  getBalanceSeries,
  getConsumedSeries,
  getDailySeries,
  getPercentSeries,
  getTodayConsume,
  recordSnapshot,
  sanitizeAccountSnapshot,
  sanitizeSnapshotStore,
  snapshotCutoffMs
} from '../src/shared/usage/snapshots.ts'

const require_ = createRequire(import.meta.url)
const { UsageSnapshotsStore, defaultUsageSnapshotsPath } = require_('./.usage-snapshots.cjs')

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

const MIN = 60_000
const DAY = 24 * 60 * MIN
/** Local timestamp; every day-grid assertion is in the local calendar. */
const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime()
const dayKey = (y, m, d) =>
  `${y}-${`${m}`.padStart(2, '0')}-${`${d}`.padStart(2, '0')}`

// ---- 1. fromMetrics ------------------------------------------------------------
console.log('fromMetrics:')
const metrics = [
  { kind: 'percent', percent: 42, used: 420, total: 1000 },
  { kind: 'percent', percent: 99, used: 990, total: 1000 },
  { kind: 'balance', remaining: 12.5, unit: ' CNY ' },
  { kind: 'balance', remaining: 3, unit: 'USD' },
  { kind: 'balance', remaining: 7, unit: '' },
  { kind: 'balance', remaining: Number.NaN, unit: 'EUR' }
]
const extracted = fromMetrics(metrics, 1000)
eq(
  extracted,
  { t: 1000, pct: 42, used: 420, total: 1000, balances: { CNY: 12.5, USD: 3 } },
  'first percent metric + every valid balance currency, trimmed'
)
eq(fromMetrics([], 5), { t: 5 }, 'no metrics still yields a timestamped observation')

// ---- 2. sanitizers -------------------------------------------------------------
console.log('sanitize:')
ok(sanitizeAccountSnapshot(null) === null, 'null snapshot dropped')
ok(sanitizeAccountSnapshot({ t: 'x' }) === null, 'non-finite timestamp dropped')
ok(sanitizeAccountSnapshot({ t: -1 }) === null, 'negative timestamp dropped')
eq(
  sanitizeAccountSnapshot({
    t: 10,
    pct: 50,
    used: 5,
    total: 10,
    balances: { CNY: 1, USD: Number.NaN, '': 2, ['X'.repeat(40)]: 3 }
  }),
  { t: 10, pct: 50, used: 5, total: 10, balances: { CNY: 1 } },
  'bad balance entries and over-long currency keys are dropped'
)
const corruptStore = sanitizeSnapshotStore({
  a: [{ t: 2, pct: 2 }, { t: 1, pct: 1 }, { t: 'bad' }],
  b: 'not-an-array',
  c: [{ t: 3 }],
  '': [{ t: 4 }],
  ['k'.repeat(200)]: [{ t: 5 }]
})
eq(Object.keys(corruptStore).sort(), ['a', 'c'], 'non-array / empty / over-long keys dropped')
eq(corruptStore.a.map((s) => s.t), [1, 2], 'entries sorted ascending so the later observation wins')
ok(sanitizeSnapshotStore([]) && Object.keys(sanitizeSnapshotStore([])).length === 0, 'a bare array is not a store')
const manyAccounts = Object.fromEntries(
  Array.from({ length: 505 }, (_, i) => [`id-${i}`, [{ t: 1 }]])
)
ok(Object.keys(sanitizeSnapshotStore(manyAccounts)).length === 500, 'account count is capped at 500')
const manyCurrencies = Object.fromEntries(
  Array.from({ length: 20 }, (_, i) => [`C${i}`, i])
)
eq(
  Object.keys(sanitizeAccountSnapshot({ t: 1, balances: manyCurrencies }).balances),
  Array.from({ length: 16 }, (_, i) => `C${i}`),
  'currency count is capped at 16'
)

// ---- 3. record: throttle, retention, cap --------------------------------------
console.log('recordSnapshot:')
const baseTime = at(2026, 1, 10)
const first = recordSnapshot({}, 'acct-a', metrics, baseTime)
eq(first['acct-a'].length, 1, 'first observation recorded')
ok(
  recordSnapshot(first, 'acct-a', metrics, baseTime + SNAPSHOT_MIN_INTERVAL_MS - 1) === first,
  'an observation inside the 5-minute window is skipped (same store identity)'
)
const second = recordSnapshot(first, 'acct-a', metrics, baseTime + SNAPSHOT_MIN_INTERVAL_MS)
eq(second['acct-a'].length, 2, 'the 5-minute boundary itself is recorded')
ok(recordSnapshot(second, 'acct-a', undefined, baseTime + 10 * MIN) === second, 'a non-array metric list records nothing')
ok(recordSnapshot(second, '  ', metrics, baseTime + 10 * MIN) === second, 'an empty key records nothing')

const oldTime = baseTime - SNAPSHOT_RETENTION_MS - DAY
const oldStore = { 'acct-a': [{ t: oldTime, used: 1 }, { t: baseTime - 10 * MIN, used: 2 }] }
const pruned = recordSnapshot(oldStore, 'acct-a', [{ kind: 'percent', percent: 1 }], baseTime)
eq(pruned['acct-a'].map((s) => s.t), [baseTime - 10 * MIN, baseTime], 'entries older than 90 days are pruned on write')

const many = Array.from({ length: SNAPSHOT_MAX_PER_ACCOUNT + 5 }, (_, i) => ({
  t: baseTime - (SNAPSHOT_MAX_PER_ACCOUNT + 5 - i) * SNAPSHOT_MIN_INTERVAL_MS,
  used: i
}))
const capped = recordSnapshot({ 'acct-a': many }, 'acct-a', [{ kind: 'percent', percent: 1 }], baseTime)
eq(capped['acct-a'].length, SNAPSHOT_MAX_PER_ACCOUNT, 'per-account cap trims the oldest observations')
eq(capped['acct-a'][capped['acct-a'].length - 1].t, baseTime, 'the newest observation survives the cap')

// ---- 4. daily grid + consumption ---------------------------------------------
console.log('getDailySeries / getConsumedSeries:')
const now = at(2026, 1, 10, 23, 30)
const aSnaps = [
  { t: at(2026, 1, 1), used: 100, pct: 10 },
  { t: at(2026, 1, 2), used: 130, pct: 20 },
  // day 3 has no observation
  { t: at(2026, 1, 4), used: 160, pct: 30 },
  { t: at(2026, 1, 5), used: 120, pct: 40 }, // reset: dropped
  { t: at(2026, 1, 6), used: 140, pct: 50 },
  { t: at(2026, 1, 7), used: 140, pct: 60 } // flat: 0, but observed
]
const daily = getDailySeries(aSnaps, 10, now)
eq(daily.map((p) => p.day), [
  dayKey(2026, 1, 1),
  dayKey(2026, 1, 2),
  dayKey(2026, 1, 3),
  dayKey(2026, 1, 4),
  dayKey(2026, 1, 5),
  dayKey(2026, 1, 6),
  dayKey(2026, 1, 7),
  dayKey(2026, 1, 8),
  dayKey(2026, 1, 9),
  dayKey(2026, 1, 10)
], 'local calendar grid, oldest first, ending today')
eq(daily.map((p) => p.used), [100, 130, null, 160, 120, 140, 140, null, null, null], 'last observation per day, gaps null')
eq(daily[0].label, '01-01', 'label is MM-DD')
eq(getDailySeries(aSnaps, 10, at(2026, 1, 10, 0, 30)).map((p) => p.day).at(-1), dayKey(2026, 1, 10), 'local day is used even when UTC is still yesterday')
eq(
  getDailySeries([
    { t: at(2026, 1, 2, 18), used: 200 },
    { t: at(2026, 1, 2, 9), used: 100 }
  ], 2, at(2026, 1, 2, 20)).find((p) => p.day === dayKey(2026, 1, 2)).used,
  200,
  'the later observation of a day wins even from an unsorted array'
)

const consumed = getConsumedSeries({ a: aSnaps }, ['a'], 10, now)
eq(consumed.map((p) => p.used), [null, 30, null, 30, null, 20, 0, null, null, null], 'first observation has no baseline; gaps compare with the last earlier reading; a reset day adds nothing (null when it is the only account); a flat observation is 0; missing days stay null')

const bSnaps = [
  { t: at(2026, 1, 2), used: 500, pct: 60 },
  { t: at(2026, 1, 3), used: 520, pct: 80 }
]
const multi = getConsumedSeries({ a: aSnaps, b: bSnaps }, ['a', 'b'], 10, now)
eq(multi[1].used, 30, 'day 2: b has no baseline yet, only a contributes')
eq(multi[2].used, 20, 'day 3: a has no observation, b contributes 20')
eq(multi[2].pct, 80, 'pct averages the accounts that have one that day')
eq(getConsumedSeries({}, ['a'], 5, now).map((p) => p.used), [null, null, null, null, null], 'an account with no history produces nulls, not zeros')
eq(getConsumedSeries({ a: aSnaps }, [], 5, now), [], 'no accounts -> no series')

const today = getTodayConsume(
  { a: [{ t: at(2026, 1, 9), used: 30 }, { t: at(2026, 1, 10), used: 50 }] },
  ['a'],
  now
)
eq(today, { today: 20, yesterday: null }, 'today/yesterday comparison reads the same consumption series')

// ---- 5. balances + percent ----------------------------------------------------
console.log('getBalanceSeries / getPercentSeries:')
const balA = [
  { t: at(2026, 1, 8), balances: { CNY: 10, USD: 5 }, pct: 40 },
  { t: at(2026, 1, 9), balances: { CNY: 12 }, pct: 70 }
]
const balB = [
  { t: at(2026, 1, 8), balances: { CNY: 20 }, pct: 60 }
  // no day-9 observation
]
const balances = getBalanceSeries({ a: balA, b: balB }, ['a', 'b'], 3, now)
eq(balances.map((s) => s.currency), ['CNY', 'USD'], 'currencies are separate series, sorted')
eq(balances[0].points.map((p) => p.value), [30, 12, null], 'same-currency accounts are summed only where each has data; missing days are null')
eq(balances[1].points.map((p) => p.value), [5, null, null], 'a currency never reported on a day stays null, never 0')
const pct = getPercentSeries({ a: balA, b: balB }, ['a', 'b'], 3, now)
eq(pct.map((p) => p.value), [50, 70, null], 'percent is the average over accounts with a value that day')

// ---- 6. delete pure helper ----------------------------------------------------
console.log('deleteSnapshotAccount:')
const storeBefore = { a: [{ t: 1 }], b: [{ t: 2 }] }
const storeAfter = deleteSnapshotAccount(storeBefore, 'a')
eq(Object.keys(storeAfter), ['b'], 'deleting one account keeps the others')
eq(Object.keys(storeBefore), ['a', 'b'], 'the input store is not mutated')
ok(deleteSnapshotAccount(storeBefore, 'ghost') === storeBefore, 'deleting an unknown key is a no-op')

// ---- 7. real main-process store ----------------------------------------------
console.log('UsageSnapshotsStore:')
const dir = mkdtempSync(join(tmpdir(), 'ot-usage-snapshots-'))
const file = defaultUsageSnapshotsPath(dir)
const nowMs = at(2026, 2, 1)
const fileStore = new UsageSnapshotsStore(file, () => nowMs)
ok(fileStore.get('id-a').length === 0, 'a missing file loads as empty history')

fileStore.record('id-a', metrics, nowMs)
fileStore.record('id-a', metrics, nowMs + MIN) // inside throttle -> ignored
eq(fileStore.get('id-a').map((s) => s.t), [nowMs], 'record throttles at 5 minutes')
fileStore.record('id-b', [{ kind: 'percent', percent: 10 }], nowMs)
eq(fileStore.get('id-b').map((s) => s.pct), [10], 'a second account is stored independently')

const raw = JSON.parse(readFileSync(file, 'utf8'))
eq(Object.keys(raw).sort(), ['id-a', 'id-b'], 'the file is keyed by the stable account id, not provider-index')
eq(raw['id-a'][0].balances, { CNY: 12.5, USD: 3 }, 'balances survive the round trip')
ok(!JSON.stringify(raw).includes('sk-'), 'no key-shaped secret is written')

const reloaded = new UsageSnapshotsStore(file, () => nowMs)
eq(reloaded.get('id-a').map((s) => s.t), [nowMs], 'a fresh store reloads the history')
reloaded.delete('id-a')
eq(reloaded.get('id-a'), [], 'delete removes the account history')
eq(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['id-b'], 'delete is persisted')
eq(reloaded.get('id-b').length, 1, 'another account is untouched by the delete')

// Stable identity: an id that is deleted never leaks its history to a new id.
const stable = new UsageSnapshotsStore(join(dir, 'stable.json'), () => nowMs)
stable.record('old-id', [{ kind: 'percent', percent: 90, used: 9 }], nowMs)
stable.delete('old-id')
stable.record('new-id', [{ kind: 'percent', percent: 1, used: 1 }], nowMs)
eq(stable.get('new-id').map((s) => s.pct), [1], 'a new account id starts with its own history')
eq(stable.get('old-id'), [], 'the deleted id stays empty')

// A write failure must not throw or drop the in-memory observation.
const badPathStore = new UsageSnapshotsStore(dir, () => nowMs) // `dir` is a directory
let threw = false
try {
  badPathStore.record('id-c', [{ kind: 'percent', percent: 5 }], nowMs)
} catch {
  threw = true
}
ok(!threw, 'a failed snapshot write is swallowed (never fails the refresh)')
eq(badPathStore.get('id-c').map((s) => s.pct), [5], 'the observation stays readable in memory after a failed write')

// Corrupt file -> empty history, then a valid file on the next write.
const corruptPath = join(dir, 'corrupt.json')
writeFileSync(corruptPath, '{ not json', 'utf8')
const corrupt = new UsageSnapshotsStore(corruptPath, () => nowMs)
eq(corrupt.get('x'), [], 'a corrupt file degrades to empty history')
corrupt.record('x', [{ kind: 'percent', percent: 2 }], nowMs)
eq(JSON.parse(readFileSync(corruptPath, 'utf8')).x[0].pct, 2, 'the next write replaces the corrupt file with valid JSON')

// ---- 8. cutoff helper ---------------------------------------------------------
console.log('snapshotCutoffMs:')
const cutoff = snapshotCutoffMs(7, at(2026, 3, 8, 12))
eq(new Date(cutoff).getDate(), 2, '7-day window starts on the local day 6 days back')
eq(new Date(cutoff).getHours(), 0, 'cutoff is local midnight')
eq(snapshotCutoffMs(999, now), snapshotCutoffMs(90, now), 'days clamp at 90')
eq(snapshotCutoffMs(0, now), snapshotCutoffMs(1, now), 'days clamp at 1')
eq(snapshotCutoffMs(Number.NaN, now), snapshotCutoffMs(1, now), 'non-finite days fall back to 1')

if (failed > 0) {
  console.error(`usage-snapshots: ${failed} check(s) failed`)
  process.exit(1)
}
console.log('usage-snapshots: all ok')
