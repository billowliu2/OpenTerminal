/**
 * Accounts view model: grouping, result summaries and relative time.
 *
 * Deliberately import-free: `tests/usage-accounts-view.mjs` loads this file
 * directly with Node's type stripping, so no runtime or type-only import is
 * allowed (a `.ts` import would force the test through the esbuild bundles).
 * The shapes below are structural subsets of `src/shared/usage.ts`; passing
 * the real `UsageProviderMeta` / `UsageAccount` / `UsageResult` objects is
 * assignable without a cast.
 */

export interface AccountLike {
  id: string
  providerId: string
  label?: string
  enabled: boolean
  hasKey: boolean
}

export interface ProviderLike {
  id: string
  name: string
  /** Brand mark slug (logos.tsx PROVIDER_ICONS); absent falls back to the letter tile. */
  logo?: string
}

export interface MetricLike {
  label: string
  kind: 'percent' | 'balance' | 'expiry'
  percent?: number
  remaining?: number
  used?: number
  total?: number
  unit?: string
  expiresAt?: number
}

export interface ResultLike {
  status: 'idle' | 'loading' | 'ok' | 'error' | 'unconfigured'
  metrics?: MetricLike[]
  error?: string
  fetchedAt?: number
}

/** Which text to render for the account name. `default` carries the 1-based
 *  position inside its provider group so the UI can translate the fallback. */
export type DisplayName =
  | { kind: 'label'; value: string }
  | { kind: 'default'; ordinal: number }

export interface AccountGroupEntry<A extends AccountLike = AccountLike> {
  account: A
  /** 0-based position among this provider's accounts (drives resultKey). */
  index: number
  /** 1-based position, used for the "Account N" fallback. */
  ordinal: number
  resultKey: string
  displayName: DisplayName
}

export interface AccountGroup<A extends AccountLike = AccountLike> {
  provider: ProviderLike
  accounts: AccountGroupEntry<A>[]
}

/** Same key as `accountKey()` in `src/shared/usage.ts`; duplicated here only
 *  because this module must stay import-free. */
function resultKeyOf(providerId: string, index: number): string {
  return `${providerId}-${index}`
}

function providerNameCompare(a: ProviderLike, b: ProviderLike): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
}

/**
 * Group accounts by provider, keeping only providers that actually have
 * accounts. Groups are sorted by display name; accounts keep their incoming
 * order, which is also the order the main process numbers them in.
 *
 * An account whose provider is not in `providers` still gets a group (named by
 * its id) instead of silently disappearing from the list.
 */
export function groupAccounts<A extends AccountLike>(
  providers: readonly ProviderLike[],
  accounts: readonly A[]
): AccountGroup<A>[] {
  const providerById = new Map<string, ProviderLike>()
  for (const provider of providers) providerById.set(provider.id, provider)

  const groups = new Map<string, AccountGroup<A>>()
  const counters = new Map<string, number>()

  for (const account of accounts) {
    const index = counters.get(account.providerId) ?? 0
    counters.set(account.providerId, index + 1)

    let group = groups.get(account.providerId)
    if (!group) {
      const provider = providerById.get(account.providerId) ?? {
        id: account.providerId,
        name: account.providerId
      }
      group = { provider, accounts: [] }
      groups.set(account.providerId, group)
    }

    const label = typeof account.label === 'string' ? account.label.trim() : ''
    group.accounts.push({
      account,
      index,
      ordinal: index + 1,
      resultKey: resultKeyOf(account.providerId, index),
      displayName:
        label.length > 0
          ? { kind: 'label', value: label }
          : { kind: 'default', ordinal: index + 1 }
    })
  }

  return [...groups.values()].sort((a, b) => providerNameCompare(a.provider, b.provider))
}

export interface MetricSummary {
  label: string
  /** Ready-to-display value; never localized (numbers + unit only). */
  value: string
}

export type ResultSummary =
  | { kind: 'idle'; textKey: 'usage.accounts.result.idle' }
  | { kind: 'loading'; textKey: 'usage.accounts.result.loading' }
  | { kind: 'unconfigured'; textKey: 'usage.accounts.result.unconfigured' }
  | { kind: 'error'; textKey: 'usage.accounts.result.error'; errorText?: string }
  | { kind: 'ok'; textKey: 'usage.accounts.result.ok'; metric?: MetricSummary }

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function compactNumber(value: number): string {
  if (Number.isInteger(value)) return String(value)
  return value.toFixed(2).replace(/\.?0+$/, '')
}

function metricSummary(metric: MetricLike): MetricSummary | undefined {
  const label = typeof metric.label === 'string' ? metric.label.trim() : ''
  if (label.length === 0) return undefined
  if (metric.kind === 'percent') {
    const percent = finiteNumber(metric.percent)
    if (percent === undefined) return undefined
    return { label, value: `${compactNumber(percent)}%` }
  }
  if (metric.kind === 'balance') {
    const remaining = finiteNumber(metric.remaining)
    if (remaining === undefined) return undefined
    const unit = typeof metric.unit === 'string' ? metric.unit.trim() : ''
    const suffix = unit.length > 0 ? ` ${unit}` : ''
    const total = finiteNumber(metric.total)
    const value =
      total === undefined
        ? `${compactNumber(remaining)}${suffix}`
        : `${compactNumber(remaining)} / ${compactNumber(total)}${suffix}`
    return { label, value }
  }
  const expiresAt = finiteNumber(metric.expiresAt)
  if (expiresAt === undefined) return undefined
  return { label, value: new Date(expiresAt).toISOString().slice(0, 10) }
}

/**
 * Collapse a `UsageResult` into a stable structure the UI can render without
 * re-deriving status rules. Text stays as i18n keys (or the provider's raw
 * error message); translation happens in the component.
 */
export function formatResultSummary(result?: ResultLike | null): ResultSummary {
  if (!result) return { kind: 'idle', textKey: 'usage.accounts.result.idle' }
  if (result.status === 'loading') {
    return { kind: 'loading', textKey: 'usage.accounts.result.loading' }
  }
  if (result.status === 'unconfigured') {
    return { kind: 'unconfigured', textKey: 'usage.accounts.result.unconfigured' }
  }
  if (result.status === 'error') {
    const errorText = typeof result.error === 'string' ? result.error.trim() : ''
    return {
      kind: 'error',
      textKey: 'usage.accounts.result.error',
      ...(errorText.length > 0 ? { errorText } : {})
    }
  }
  if (result.status === 'ok') {
    const metric = Array.isArray(result.metrics)
      ? result.metrics.map(metricSummary).find((item) => item !== undefined)
      : undefined
    return { kind: 'ok', textKey: 'usage.accounts.result.ok', ...(metric ? { metric } : {}) }
  }
  return { kind: 'idle', textKey: 'usage.accounts.result.idle' }
}

export type RelativeTimeUnit = 'now' | 'minute' | 'hour' | 'day'

export interface RelativeTime {
  unit: RelativeTimeUnit
  /** 0 for `now`; otherwise the whole number of the unit. */
  value: number
}

/**
 * Relative age of a timestamp. Anything under a minute reads as "just now";
 * the next units are whole minutes / hours / days. Non-finite input (a missing
 * or corrupt `fetchedAt`) returns null so the caller can show "never" instead
 * of "NaN ago". A timestamp slightly in the future (clock skew) also reads as
 * just now rather than negative time.
 */
export function formatAgo(
  fetchedAt: number | undefined | null,
  now: number
): RelativeTime | null {
  if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt)) return null
  if (typeof now !== 'number' || !Number.isFinite(now)) return null
  const seconds = Math.floor(Math.max(0, now - fetchedAt) / 1000)
  if (seconds < 60) return { unit: 'now', value: 0 }
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return { unit: 'minute', value: minutes }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return { unit: 'hour', value: hours }
  return { unit: 'day', value: Math.floor(hours / 24) }
}
