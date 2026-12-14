/**
 * Trends view model: account options, the P6 local-scan seam and the snapshot
 * fallback conversion.
 *
 * Deliberately import-free: `tests/usage-trends.mjs` loads it directly with
 * Node's type stripping. The shapes below are structural subsets of
 * `src/shared/usage/trends.ts`, `snapshots.ts` and the renderer VMs, so passing
 * the real objects is assignable without a cast.
 *
 * Account numbering mirrors PlansView/P2 exactly: the ordinal counts EVERY
 * account of a provider (disabled or key-less ones included), so enabling or
 * disabling an account never renumbers the others. Only `enabled && hasKey`
 * accounts become selectable / produce snapshot cards, because only those
 * accounts are refreshed and therefore only those have history.
 */

export interface TrendProviderLike {
  id: string
  name: string
}

export interface TrendAccountLike {
  id: string
  providerId: string
  label?: string
  enabled: boolean
  hasKey: boolean
}

export interface TrendAccountOption {
  /** Current public `accountKey(providerId, index)` — the IPC query key. */
  key: string
  /** Immutable account id (the main process's snapshot storage key). */
  accountId: string
  providerId: string
  providerName: string
  /** 1-based position inside the provider, counting every account. */
  ordinal: number
  /** User label, or `${providerName} ${ordinal}` when unlabelled. */
  accountName: string
  label?: string
}

/** Same key format as `accountKey()` in shared/usage.ts. */
function accountKeyOf(providerId: string, index: number): string {
  return `${providerId}-${index}`
}

/**
 * Build the snapshot account options in provider registry order.
 *
 * Unknown providers are skipped exactly like `buildPlanCards` (it iterates the
 * provider registry, not the account list); accounts keep their incoming order.
 */
export function buildTrendAccountOptions(
  providers: readonly TrendProviderLike[],
  accounts: readonly TrendAccountLike[]
): TrendAccountOption[] {
  const counts = new Map<string, number>()
  const byProvider = new Map<string, { account: TrendAccountLike; ordinal: number }[]>()
  for (const account of accounts) {
    const index = counts.get(account.providerId) ?? 0
    counts.set(account.providerId, index + 1)
    if (!account.enabled || !account.hasKey) continue
    const bucket = byProvider.get(account.providerId)
    if (bucket) bucket.push({ account, ordinal: index + 1 })
    else byProvider.set(account.providerId, [{ account, ordinal: index + 1 }])
  }

  const out: TrendAccountOption[] = []
  const seen = new Set<string>()
  for (const provider of providers) {
    if (seen.has(provider.id)) continue
    seen.add(provider.id)
    const bucket = byProvider.get(provider.id)
    if (!bucket || bucket.length === 0) continue
    const providerName =
      typeof provider.name === 'string' && provider.name.trim().length > 0
        ? provider.name.trim()
        : provider.id
    for (const { account, ordinal } of bucket) {
      const label = typeof account.label === 'string' ? account.label.trim() : ''
      out.push({
        key: accountKeyOf(provider.id, ordinal - 1),
        accountId: account.id,
        providerId: provider.id,
        providerName,
        ordinal,
        accountName: label.length > 0 ? label : `${providerName} ${ordinal}`,
        ...(label.length > 0 ? { label } : {})
      })
    }
  }
  return out
}

/** The query keys for a set of options (deduped, stable order). */
export function snapshotKeysOf(options: readonly { key: string }[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const option of options) {
    if (seen.has(option.key)) continue
    seen.add(option.key)
    out.push(option.key)
  }
  return out
}

/** One point of the consumed series produced by shared/usage/snapshots.ts. */
export interface SnapshotPointLike {
  day: string
  label: string
  used: number | null
}

/**
 * Map a consumed series onto the fallback shape. Days with no observation are
 * skipped rather than turned into zeroes: the fallback densifier inserts the
 * calendar grid and a missing day is already a gap, not a measured zero.
 */
export function snapshotFallbackPoints(
  series: readonly SnapshotPointLike[]
): { day: string; label: string; value: number }[] {
  const out: { day: string; label: string; value: number }[] = []
  for (const point of series) {
    if (point.used == null) continue
    out.push({ day: point.day, label: point.label, value: point.used })
  }
  return out
}

/** Count of stored observations across the selected accounts. */
export function snapshotObservationCount(
  store: Readonly<Record<string, readonly { t: number }[] | undefined>>
): number {
  let count = 0
  for (const list of Object.values(store)) count += list?.length ?? 0
  return count
}

// ---- P6 seam: local agent scan data -------------------------------------

/** Structural subset of `DayPointVM` (shared/usage/trends.ts). */
export interface LocalTrendPoint {
  day?: string
  label: string
  value: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  activeTimeMs: number
  messages: number
  credits: number
}

/** Structural subset of `ModelDailySeriesVM`. */
export interface LocalTrendModel {
  model: string
  tokens: number
  input: number[]
  cacheRead: number[]
  output: number[]
  messages: number[]
  total: number[]
}

/** Structural subset of `AgentPeriodVM`. */
export interface LocalTrendPeriod {
  tokens: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUsd: number
  messages: number
  credits: number
}

/** Structural fallback point (daily archive). */
export interface LocalTrendFallback {
  label: string
  value: number
  day?: string
}

/**
 * Everything the trends page needs from the local agent scan (P6).
 *
 * P3 does not scan or synthesise any of this: the page renders provider
 * snapshots until P6 passes a real object here. `EMPTY_LOCAL_TREND` is the
 * stable no-data value (identity is kept so selectors/memos do not churn).
 */
export interface UsageLocalTrendData {
  dailySeries: LocalTrendPoint[]
  modelDaily: LocalTrendModel[]
  allTimeTotal: LocalTrendPeriod
  archive?: LocalTrendFallback[]
}

/**
 * Whether the local scan/archive can drive the trends page on its own.
 *
 * Mirrors `selectTrendSource`'s source order: the scan's daily series needs at
 * least two points, otherwise the local archive does. Model rows alone never
 * qualify — the chart needs a day series, and a scan that produced model rows
 * but fewer than two days still has nothing to plot. The view uses this one
 * predicate for the query skip and the snapshot-only UI gate, so the two cannot
 * drift apart.
 */
export function hasUsableLocalTrend(trend: {
  dailySeries: readonly unknown[]
  archive?: readonly unknown[]
}): boolean {
  return trend.dailySeries.length >= 2 || (trend.archive?.length ?? 0) >= 2
}

/** Stable empty local-trend value; never mutate. */
export const EMPTY_LOCAL_TREND: UsageLocalTrendData = Object.freeze({
  dailySeries: [],
  modelDaily: [],
  allTimeTotal: Object.freeze({
    tokens: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0,
    messages: 0,
    credits: 0
  }),
  archive: []
})
