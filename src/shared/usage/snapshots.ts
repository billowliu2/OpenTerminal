/**
 * Provider snapshot history: the durable, per-account series behind the
 * "trends" view when no local agent scan exists (P6). Every successful
 * `refreshAll` records one observation per account; daily consumption, balance
 * and window-percent series are derived from it.
 *
 * PURE module: no imports, no clock / storage / DOM access. The main process
 * owns persistence (`src/main/usage/snapshots.ts`), the renderer only reads the
 * shapes below through IPC. Keeping the maths here means the same code runs in
 * the main process (record) and in tests (Node's native type stripping).
 *
 * Storage identity is the caller's business: the production store keys entries
 * by the immutable `UsageAccount.id`, while IPC exposes the current public
 * `accountKey(providerId, index)` mapping. The transforms below are key-agnostic
 * on purpose — a rename only changes which bucket is read, never the shape of
 * a snapshot — which is what makes the stable-id design possible at all.
 */

/** Minimum gap between stored snapshots for one account (5 minutes). */
export const SNAPSHOT_MIN_INTERVAL_MS = 5 * 60_000

/** History retained per account: 90 days, the same window the trends page asks for. */
export const SNAPSHOT_RETENTION_DAYS = 90
export const SNAPSHOT_RETENTION_MS = SNAPSHOT_RETENTION_DAYS * 24 * 60 * 60_000

/** Hard cap per account. 90 days at one snapshot per 5 minutes is ~25 920, so
 *  the cap trims the oldest observations; ~100 B each keeps the file far below
 *  the store's 8 MB read limit for a realistic account count. */
export const SNAPSHOT_MAX_PER_ACCOUNT = 1_000

/** Guard rails for untrusted JSON / IPC input. */
export const SNAPSHOT_MAX_ACCOUNTS = 500
export const SNAPSHOT_KEY_MAX = 128
export const SNAPSHOT_MAX_CURRENCIES = 16
export const SNAPSHOT_CURRENCY_MAX = 16

/** Window length accepted by the series helpers and the IPC query. */
export const SNAPSHOT_DAYS_MIN = 1
export const SNAPSHOT_DAYS_MAX = 90

/** One observation of an account's primary quota/balance state. */
export interface AccountSnapshot {
  /** epoch ms */
  t: number
  /** Primary percent-metric progress (0-100) when the account has one */
  pct?: number
  /** Primary percent-metric used/total (token or call units) when exposed */
  used?: number
  total?: number
  /** Balance metrics keyed by currency code */
  balances?: Record<string, number>
}

/** Structural subset of `UsageMetric`, so callers need no cast. */
export interface SnapshotMetricLike {
  kind: 'percent' | 'balance' | 'expiry'
  percent?: number
  remaining?: number
  used?: number
  total?: number
  unit?: string
}

export type SnapshotStore = Record<string, AccountSnapshot[]>

/** One day of a derived series (oldest first). */
export interface DayPoint {
  /** Local calendar day key, YYYY-MM-DD */
  day: string
  label: string
  /** Last observed cumulative `used` on that day (null = no data) */
  used: number | null
  /** Last observed primary pct on that day */
  pct: number | null
}

/** One day of a single-value line (balance / percent). */
export interface DayValuePoint {
  day: string
  label: string
  /** null = no observation that day; never coerced to 0 */
  value: number | null
}

/** One currency's balance line. */
export interface BalanceSeries {
  currency: string
  points: DayValuePoint[]
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Clamp a requested window to the series range. Malformed -> one day. */
export function clampSnapshotDays(days: unknown): number {
  const n = typeof days === 'number' && Number.isFinite(days) ? Math.floor(days) : SNAPSHOT_DAYS_MIN
  return Math.max(SNAPSHOT_DAYS_MIN, Math.min(SNAPSHOT_DAYS_MAX, n))
}

/** Local calendar key YYYY-MM-DD for an epoch-ms timestamp. */
export function snapshotDayKey(t: number): string {
  const d = new Date(t)
  const m = `${d.getMonth() + 1}`.padStart(2, '0')
  const day = `${d.getDate()}`.padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/** First millisecond of the local day `days - 1` days before `now`. */
export function snapshotCutoffMs(days: number, now: number = Date.now()): number {
  const span = clampSnapshotDays(days)
  const current = new Date(now)
  return new Date(current.getFullYear(), current.getMonth(), current.getDate() - (span - 1)).getTime()
}

/** Sanitise one observation; null when it carries no usable timestamp. */
export function sanitizeAccountSnapshot(raw: unknown): AccountSnapshot | null {
  if (!isRecord(raw)) return null
  const t = finite(raw.t)
  if (t === undefined || t < 0) return null
  const snap: AccountSnapshot = { t }
  const pct = finite(raw.pct)
  if (pct !== undefined) snap.pct = pct
  const used = finite(raw.used)
  if (used !== undefined) snap.used = used
  const total = finite(raw.total)
  if (total !== undefined) snap.total = total
  if (isRecord(raw.balances)) {
    const balances: Record<string, number> = {}
    let count = 0
    for (const [key, value] of Object.entries(raw.balances)) {
      if (count >= SNAPSHOT_MAX_CURRENCIES) break
      const currency = key.trim()
      if (currency.length === 0 || currency.length > SNAPSHOT_CURRENCY_MAX) continue
      const amount = finite(value)
      if (amount === undefined) continue
      balances[currency] = amount
      count += 1
    }
    if (count > 0) snap.balances = balances
  }
  return snap
}

/**
 * Sanitise a whole store. Malformed entries are dropped rather than rejecting
 * the file: a single bad account must not erase every other account's history.
 * Entries are sorted ascending by time so "the latest observation wins" does
 * not depend on JSON member order, and — when `now` is given — pruned to the
 * retention window and the per-account cap.
 */
export function sanitizeSnapshotStore(raw: unknown, now?: number): SnapshotStore {
  if (!isRecord(raw)) return {}
  const out: SnapshotStore = {}
  const keys = Object.keys(raw)
  const cutoff =
    typeof now === 'number' && Number.isFinite(now) ? now - SNAPSHOT_RETENTION_MS : undefined
  let accounts = 0
  for (const rawKey of keys) {
    if (accounts >= SNAPSHOT_MAX_ACCOUNTS) break
    const key = rawKey.trim()
    if (key.length === 0 || key.length > SNAPSHOT_KEY_MAX) continue
    const list = raw[rawKey]
    if (!Array.isArray(list)) continue
    const snapshots: AccountSnapshot[] = []
    for (const item of list) {
      const snap = sanitizeAccountSnapshot(item)
      if (!snap) continue
      if (cutoff !== undefined && snap.t < cutoff) continue
      snapshots.push(snap)
    }
    if (snapshots.length === 0) continue
    snapshots.sort((a, b) => a.t - b.t)
    const trimmed = snapshots.slice(-SNAPSHOT_MAX_PER_ACCOUNT)
    const existing = out[key]
    if (existing) {
      const merged = existing.concat(trimmed)
      merged.sort((a, b) => a.t - b.t)
      out[key] = merged.slice(-SNAPSHOT_MAX_PER_ACCOUNT)
    } else {
      out[key] = trimmed
      accounts += 1
    }
  }
  return out
}

/** Extract the snapshot-worthy numbers from a metric list. */
export function fromMetrics(metrics: readonly SnapshotMetricLike[], t: number): AccountSnapshot {
  const snap: AccountSnapshot = { t }
  const pctMetric = metrics.find((m) => m.kind === 'percent')
  if (pctMetric) {
    const pct = finite(pctMetric.percent)
    if (pct !== undefined) snap.pct = pct
    const used = finite(pctMetric.used)
    if (used !== undefined) snap.used = used
    const total = finite(pctMetric.total)
    if (total !== undefined) snap.total = total
  }
  const balances: Record<string, number> = {}
  let count = 0
  for (const metric of metrics) {
    if (count >= SNAPSHOT_MAX_CURRENCIES) break
    if (metric.kind !== 'balance') continue
    const remaining = finite(metric.remaining)
    const unit = typeof metric.unit === 'string' ? metric.unit.trim() : ''
    if (remaining === undefined || unit.length === 0 || unit.length > SNAPSHOT_CURRENCY_MAX) continue
    balances[unit] = remaining
    count += 1
  }
  if (count > 0) snap.balances = balances
  return snap
}

/** Drop the account with the oldest last observation (account-count guard). */
function dropOldestAccount(store: SnapshotStore): SnapshotStore {
  let oldestKey: string | null = null
  let oldestT = Number.POSITIVE_INFINITY
  for (const [key, list] of Object.entries(store)) {
    const last = list[list.length - 1]
    if (last && last.t < oldestT) {
      oldestT = last.t
      oldestKey = key
    }
  }
  if (oldestKey === null) return store
  const next = { ...store }
  delete next[oldestKey]
  return next
}

/**
 * Record one observation for `accountKey`, returning a new store.
 *
 * Throttled to {@link SNAPSHOT_MIN_INTERVAL_MS} per account (a manual refresh
 * storm must not grow the file), pruned to the retention window and the
 * per-account cap. A metrics value that is not an array records nothing rather
 * than an empty observation — "the refresh failed" and "usage was zero" are
 * different facts.
 */
export function recordSnapshot(
  store: SnapshotStore,
  accountKey: string,
  metrics: readonly SnapshotMetricLike[] | undefined,
  at: number = Date.now()
): SnapshotStore {
  const key = typeof accountKey === 'string' ? accountKey.trim() : ''
  if (key.length === 0 || key.length > SNAPSHOT_KEY_MAX) return store
  const timestamp = finite(at)
  if (timestamp === undefined || timestamp < 0) return store
  if (!Array.isArray(metrics)) return store

  const base = sanitizeSnapshotStore(store, timestamp)
  const list = base[key] ?? []
  const last = list[list.length - 1]
  // A clock that moved backwards also counts as "too soon": appending would
  // put the new observation before the last one and break the ascending order.
  if (last && timestamp - last.t < SNAPSHOT_MIN_INTERVAL_MS) return store

  const snap = fromMetrics(metrics, timestamp)
  const cutoff = timestamp - SNAPSHOT_RETENTION_MS
  const nextList = list.concat(snap).filter((s) => s.t >= cutoff).slice(-SNAPSHOT_MAX_PER_ACCOUNT)

  let next: SnapshotStore = { ...base, [key]: nextList }
  const wasKnown = Object.prototype.hasOwnProperty.call(base, key)
  if (!wasKnown && Object.keys(base).length >= SNAPSHOT_MAX_ACCOUNTS) {
    next = dropOldestAccount({ ...base, [key]: nextList })
  }
  return next
}

/** Remove one account's history (account deletion). Returns a new store. */
export function deleteSnapshotAccount(store: SnapshotStore, accountKey: string): SnapshotStore {
  const key = typeof accountKey === 'string' ? accountKey.trim() : ''
  if (key.length === 0 || !Object.prototype.hasOwnProperty.call(store, key)) return store
  const next = { ...store }
  delete next[key]
  return next
}

/** Local calendar grid for the trailing `days` days, oldest first. */
function dayGrid(days: number, now: number): { day: string; label: string }[] {
  const span = clampSnapshotDays(days)
  const current = new Date(now)
  const out: { day: string; label: string }[] = []
  for (let i = span - 1; i >= 0; i--) {
    // Local-calendar arithmetic, NOT `now - i * 24h`: a DST transition would
    // otherwise shift the key by an hour and duplicate/drop a day.
    const d = new Date(current.getFullYear(), current.getMonth(), current.getDate() - i)
    out.push({
      day: snapshotDayKey(d.getTime()),
      label: `${`${d.getMonth() + 1}`.padStart(2, '0')}-${`${d.getDate()}`.padStart(2, '0')}`
    })
  }
  return out
}

/** Last observation per local day; later entries win. */
function latestByDay(snapshots: readonly AccountSnapshot[]): Map<string, AccountSnapshot> {
  const byDay = new Map<string, AccountSnapshot>()
  for (const snap of snapshots) {
    const key = snapshotDayKey(snap.t)
    const prev = byDay.get(key)
    // Compare timestamps rather than trusting array order: "the later
    // observation wins" must hold even for a caller that did not sanitise.
    if (!prev || snap.t >= prev.t) byDay.set(key, snap)
  }
  return byDay
}

/**
 * Per-day "last observed used/pct" over the trailing `days` local days
 * (oldest first). Cumulative-used per day is the robust trend primitive: daily
 * consumption is the difference between consecutive days, computed by the
 * caller so quota resets (used dropping) can be handled explicitly.
 */
export function getDailySeries(
  snapshots: readonly AccountSnapshot[],
  days: number,
  now: number = Date.now()
): DayPoint[] {
  const byDay = latestByDay(snapshots)
  return dayGrid(days, now).map(({ day, label }) => {
    const hit = byDay.get(day)
    return {
      day,
      label,
      used: hit?.used ?? null,
      pct: hit?.pct ?? null
    }
  })
}

/**
 * Sum of per-account consumption across `accountKeys` for the trailing `days`
 * local days, one point per day.
 *
 * A day's consumption is the rise in an account's `used` since its previous
 * reading — the day before, or the last earlier day that had one. A reading
 * taken after a gap carries the consumption of the whole gap; comparing with
 * the previous calendar day alone dropped it, and the longer the window the
 * more gaps it has. A drop in `used` (quota reset / data gap) contributes 0,
 * and so does the first reading of an account, which has nothing to compare.
 * A day with no observation at all is `null`, never a fabricated 0.
 */
export function getConsumedSeries(
  byAccount: Record<string, readonly AccountSnapshot[] | undefined>,
  accountKeys: readonly string[],
  days: number,
  now: number = Date.now()
): DayPoint[] {
  if (accountKeys.length === 0) return []
  const perAccount = accountKeys.map((key) => getDailySeries(byAccount[key] ?? [], days, now))
  const lastObserved: (number | null)[] = perAccount.map(() => null)
  const out: DayPoint[] = []
  const span = clampSnapshotDays(days)
  for (let i = 0; i < span; i++) {
    let used = 0
    let hasConsumed = false
    let pctSum = 0
    let pctCount = 0
    for (let a = 0; a < perAccount.length; a++) {
      const cur = perAccount[a]?.[i]
      if (!cur) continue
      if (cur.used != null) {
        const prev = lastObserved[a]
        if (prev != null && cur.used >= prev) {
          used += cur.used - prev
          hasConsumed = true
        }
        lastObserved[a] = cur.used
      }
      if (cur.pct != null) {
        pctSum += cur.pct
        pctCount += 1
      }
    }
    const head = perAccount[0]?.[i]
    out.push({
      day: head?.day ?? '',
      label: head?.label ?? '',
      used: hasConsumed ? used : null,
      pct: pctCount > 0 ? Math.round(pctSum / pctCount) : null
    })
  }
  return out
}

/** Today-vs-yesterday consumption comparison, or nulls when data is missing. */
export function getTodayConsume(
  byAccount: Record<string, readonly AccountSnapshot[] | undefined>,
  accountKeys: readonly string[],
  now: number = Date.now()
): { today: number | null; yesterday: number | null } {
  const series = getConsumedSeries(byAccount, accountKeys, 2, now)
  return {
    today: series[series.length - 1]?.used ?? null,
    yesterday: series[0]?.used ?? null
  }
}

/**
 * Average primary percent over the accounts that have one on each day.
 *
 * Missing days stay null: a gap is not 0 %. Accounts without a percent metric
 * simply do not contribute, so one balance-only provider does not drag the
 * average down.
 */
export function getPercentSeries(
  byAccount: Record<string, readonly AccountSnapshot[] | undefined>,
  accountKeys: readonly string[],
  days: number,
  now: number = Date.now()
): DayValuePoint[] {
  if (accountKeys.length === 0) return []
  const grids = accountKeys.map((key) => getDailySeries(byAccount[key] ?? [], days, now))
  return dayGrid(days, now).map(({ day, label }, i) => {
    let sum = 0
    let count = 0
    for (const grid of grids) {
      const value = grid[i]?.pct
      if (value != null) {
        sum += value
        count += 1
      }
    }
    return { day, label, value: count > 0 ? Math.round(sum / count) : null }
  })
}

/**
 * Balance per currency over the trailing window.
 *
 * Each day takes every account's last observation of that day. A currency's
 * line only sums accounts that actually reported that currency that day — the
 * figure is an available-data total, not a claim that every account holds it.
 * Currencies are never added together (no exchange rate exists), and a day
 * where no account reported the currency is null, never 0.
 */
export function getBalanceSeries(
  byAccount: Record<string, readonly AccountSnapshot[] | undefined>,
  accountKeys: readonly string[],
  days: number,
  now: number = Date.now()
): BalanceSeries[] {
  if (accountKeys.length === 0) return []
  const byDayPerAccount = accountKeys.map((key) => latestByDay(byAccount[key] ?? []))
  const grid = dayGrid(days, now)

  const totals = new Map<string, Map<string, number>>()
  for (const { day } of grid) {
    for (const byDay of byDayPerAccount) {
      const balances = byDay.get(day)?.balances
      if (!balances) continue
      for (const [currency, value] of Object.entries(balances)) {
        if (!Number.isFinite(value)) continue
        let row = totals.get(currency)
        if (!row) {
          row = new Map<string, number>()
          totals.set(currency, row)
        }
        row.set(day, (row.get(day) ?? 0) + value)
      }
    }
  }

  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, row]) => ({
      currency,
      points: grid.map(({ day, label }) => ({ day, label, value: row.get(day) ?? null }))
    }))
}
