/**
 * Plans view model: account -> plan card extraction, drag ordering and the
 * countdown/expiry/amount formatters.
 *
 * Deliberately import-free: `tests/usage-plans.mjs` loads this file directly
 * with Node's type stripping. The shapes below are structural subsets of
 * `src/shared/usage.ts`, so passing the real provider/account/result objects is
 * assignable without a cast. Keep it free of Electron/React/antd imports.
 *
 * Behaviour mirrors the source project's `buildPlanCards` (Coding-Usage
 * `src/lib/overview.ts`), `plan-order.ts`, `sections.ts` and the formatting
 * half of `format.ts`:
 *
 * - only enabled accounts with a stored key produce a card;
 * - the account index counts EVERY account of that provider (disabled or
 *   key-less ones included), so re-enabling an account cannot renumber the
 *   others — this is the same numbering as AccountsView's `groupAccounts`;
 * - a missing result degrades to `unconfigured`; non-ok results never invent
 *   windows, balances or expiry dates;
 * - `attention` is true when any usage window is at/over the threshold
 *   (default 90, matching the source's high-usage alert default).
 */

export const PLAN_ATTENTION_PCT = 90

/** Same token as `UNLIMITED_KEY` in shared/usage.ts; duplicated to stay import-free. */
const UNLIMITED_KEY = 'unlimited'

/** Same key format as `accountKey()` in shared/usage.ts. */
function accountKeyOf(providerId: string, index: number): string {
  return `${providerId}-${index}`
}

export interface PlanProviderLike {
  id: string
  name: string
  taglineKey?: string
  logo?: string
}

export interface PlanAccountLike {
  id: string
  providerId: string
  label?: string
  enabled: boolean
  hasKey: boolean
}

export interface PlanMetricLike {
  id: string
  label: string
  kind: 'percent' | 'balance' | 'expiry'
  percent?: number
  remaining?: number
  used?: number
  total?: number
  detail?: { label: string; value: number }[]
  unit?: string
  resetsAt?: number
  expiresAt?: number
}

export type PlanStatus = 'idle' | 'loading' | 'ok' | 'error' | 'unconfigured'

export interface PlanResultLike {
  status: PlanStatus
  metrics?: PlanMetricLike[]
  error?: string
  fetchedAt?: number
}

export interface PlanWindow {
  id: string
  label: string
  /** Raw percent as reported; the UI clamps only the bar geometry. */
  pct: number
  resetsAt: number | null
  used: number | null
  total: number | null
  unlimited: boolean
}

export interface PlanBalanceDetail {
  label: string
  value: number
}

export interface PlanBalance {
  amount: number
  currency: string
  details: PlanBalanceDetail[]
}

export interface PlanCard {
  /** `accountKey(providerId, index)`; stable across refreshes. */
  key: string
  providerId: string
  providerName: string
  /** Provider tagline i18n key, used as filler on a balance-only card. */
  taglineKey?: string
  /** Brand mark slug (logos.tsx PROVIDER_ICONS); absent falls back to the letter tile. */
  providerLogo?: string
  /** Trimmed user label, absent when the account has none. */
  label?: string
  /** 1-based position inside the provider, for the fallback account name. */
  ordinal: number
  /** Label, or `${providerName} ${ordinal}` when unlabelled (source parity). */
  accountName: string
  status: PlanStatus
  windows: PlanWindow[]
  balance: PlanBalance | null
  expiresAt: number | null
  /** Any window at/over the attention threshold. */
  attention: boolean
  error?: string
  fetchedAt?: number
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeStatus(value: unknown): PlanStatus {
  return value === 'idle' ||
    value === 'loading' ||
    value === 'ok' ||
    value === 'error' ||
    value === 'unconfigured'
    ? value
    : 'unconfigured'
}

function detailRows(raw: unknown): PlanBalanceDetail[] {
  if (!Array.isArray(raw)) return []
  const out: PlanBalanceDetail[] = []
  for (const row of raw) {
    if (row === null || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const value = finiteNumber(r.value)
    if (typeof r.label !== 'string' || value === undefined) continue
    out.push({ label: r.label, value })
    if (out.length >= 50) break
  }
  return out
}

function percentWindows(metrics: readonly PlanMetricLike[]): PlanWindow[] {
  const windows: PlanWindow[] = []
  metrics.forEach((metric, index) => {
    if (metric.kind !== 'percent') return
    const pct = finiteNumber(metric.percent)
    if (pct === undefined) return
    windows.push({
      id: typeof metric.id === 'string' && metric.id.length > 0 ? metric.id : `window-${index}`,
      label: typeof metric.label === 'string' ? metric.label : '',
      pct,
      resetsAt: finiteNumber(metric.resetsAt) ?? null,
      used: finiteNumber(metric.used) ?? null,
      total: finiteNumber(metric.total) ?? null,
      unlimited: metric.unit === UNLIMITED_KEY
    })
  })
  return windows
}

/**
 * Build one card per enabled, key-configured account.
 *
 * Provider order is the caller's order (the main-process registry order in the
 * app); accounts keep their incoming order, so the natural order never changes
 * across refreshes. Unknown providers are skipped, exactly like the source's
 * `buildSections` (it iterates the provider registry, not the account list).
 */
export function buildPlanCards(
  providers: readonly PlanProviderLike[],
  accounts: readonly PlanAccountLike[],
  results: Record<string, PlanResultLike> | undefined,
  attentionPct: number = PLAN_ATTENTION_PCT
): PlanCard[] {
  const threshold = Number.isFinite(attentionPct) ? attentionPct : PLAN_ATTENTION_PCT
  const counts = new Map<string, number>()
  const byProvider = new Map<string, { account: PlanAccountLike; ordinal: number }[]>()

  for (const account of accounts) {
    const index = counts.get(account.providerId) ?? 0
    counts.set(account.providerId, index + 1)
    if (!account.enabled || !account.hasKey) continue
    const bucket = byProvider.get(account.providerId)
    if (bucket) bucket.push({ account, ordinal: index + 1 })
    else byProvider.set(account.providerId, [{ account, ordinal: index + 1 }])
  }

  const cards: PlanCard[] = []
  const seenProviders = new Set<string>()
  for (const provider of providers) {
    if (seenProviders.has(provider.id)) continue
    seenProviders.add(provider.id)
    const bucket = byProvider.get(provider.id)
    if (!bucket || bucket.length === 0) continue

    for (const { account, ordinal } of bucket) {
      const key = accountKeyOf(provider.id, ordinal - 1)
      const result = results?.[key]
      const status = normalizeStatus(result?.status)
      const metrics = status === 'ok' && Array.isArray(result?.metrics) ? result.metrics : []
      const windows = status === 'ok' ? percentWindows(metrics) : []

      const balanceMetric =
        status === 'ok'
          ? metrics.find((metric) => {
              if (metric.kind !== 'balance') return false
              if (finiteNumber(metric.remaining) === undefined) return false
              if (typeof metric.unit !== 'string' || metric.unit.trim().length === 0) return false
              return metric.unit !== UNLIMITED_KEY
            })
          : undefined
      const remaining = finiteNumber(balanceMetric?.remaining)
      const currency = balanceMetric?.unit?.trim() ?? ''
      const balance: PlanBalance | null =
        remaining !== undefined && currency.length > 0
          ? { amount: remaining, currency, details: detailRows(balanceMetric?.detail) }
          : null

      const expiryMetric =
        status === 'ok'
          ? metrics.find((metric) => metric.kind === 'expiry' && finiteNumber(metric.expiresAt) !== undefined)
          : undefined
      const expiresAt = finiteNumber(expiryMetric?.expiresAt) ?? null

      const label = typeof account.label === 'string' ? account.label.trim() : ''
      const providerName =
        typeof provider.name === 'string' && provider.name.trim().length > 0
          ? provider.name.trim()
          : provider.id
      const card: PlanCard = {
        key,
        providerId: provider.id,
        providerName,
        ordinal,
        accountName: label.length > 0 ? label : `${providerName} ${ordinal}`,
        status,
        windows,
        balance,
        expiresAt,
        attention: windows.some((window) => window.pct >= threshold)
      }
      if (label.length > 0) card.label = label
      if (typeof provider.taglineKey === 'string' && provider.taglineKey.length > 0) {
        card.taglineKey = provider.taglineKey
      }
      if (typeof provider.logo === 'string' && provider.logo.length > 0) {
        card.providerLogo = provider.logo
      }
      if (typeof result?.error === 'string' && result.error.trim().length > 0) {
        card.error = result.error.trim()
      }
      const fetchedAt = finiteNumber(result?.fetchedAt)
      if (fetchedAt !== undefined) card.fetchedAt = fetchedAt
      cards.push(card)
    }
  }
  return cards
}

/**
 * Saved order first; cards the order has never seen keep their natural place
 * at the end. A stable sort leaves unknown keys in their incoming order.
 */
export function applyPlanOrder<T extends { key: string }>(
  cards: readonly T[],
  order: readonly string[]
): T[] {
  if (order.length === 0) return [...cards]
  const rank = new Map<string, number>()
  order.forEach((key, index) => {
    // A duplicated persisted key has no meaningful rank; the last one wins
    // deterministically (Map#set overwrites).
    rank.set(key, index)
  })
  return [...cards].sort((a, b) => {
    const ra = rank.get(a.key)
    const rb = rank.get(b.key)
    if (ra === undefined && rb === undefined) return 0
    if (ra === undefined) return 1
    if (rb === undefined) return -1
    return ra - rb
  })
}

/**
 * Re-insert a drag result into the full order.
 *
 * A filtered grid only shows part of the cards; dragging must reorder those
 * among themselves without disturbing the hidden ones, so the visible keys take
 * back the slots that visible keys occupied before. Unknown / duplicate keys in
 * `visibleOrder` are ignored so malformed input cannot shift real cards; a
 * short `visibleOrder` leaves the remaining slots untouched.
 */
export function mergeVisibleOrder(fullOrder: readonly string[], visibleOrder: readonly string[]): string[] {
  const fullSet = new Set(fullOrder)
  const seen = new Set<string>()
  const visible: string[] = []
  for (const key of visibleOrder) {
    if (!fullSet.has(key) || seen.has(key)) continue
    seen.add(key)
    visible.push(key)
  }
  const visibleSet = new Set(visible)
  let cursor = 0
  return fullOrder.map((key) => {
    if (!visibleSet.has(key)) return key
    return visible[cursor++] ?? key
  })
}

/** Move one key to another index; returns a new array (no-op stays identical). */
export function moveKey(order: readonly string[], from: number, to: number): string[] {
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from === to ||
    from < 0 ||
    to < 0 ||
    from >= order.length ||
    to >= order.length
  ) {
    return [...order]
  }
  const next = [...order]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

export type PlanCountdown =
  | { kind: 'none' }
  | { kind: 'resetting' }
  | { kind: 'withinMinute' }
  | { kind: 'minutes'; minutes: number }
  | { kind: 'hoursMinutes'; hours: number; minutes: number }
  | { kind: 'daysHours'; days: number; hours: number }

/**
 * Coarse reset countdown (source thresholds): resetting / under a minute /
 * minutes / hours+minutes / days+hours. Missing, zero or non-finite timestamps
 * degrade to `none`; a past timestamp never renders a negative number.
 */
export function formatCountdown(
  resetsAt: number | null | undefined,
  now: number
): PlanCountdown {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt === 0) {
    return { kind: 'none' }
  }
  if (typeof now !== 'number' || !Number.isFinite(now)) return { kind: 'none' }
  const diffMs = resetsAt - now
  if (diffMs <= 0) return { kind: 'resetting' }
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return { kind: 'withinMinute' }
  if (minutes < 60) return { kind: 'minutes', minutes }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return { kind: 'hoursMinutes', hours, minutes: minutes % 60 }
  const days = Math.floor(hours / 24)
  return { kind: 'daysHours', days, hours: hours % 24 }
}

export type ExpiryTone = 'foreground' | 'warning' | 'danger'

export type PlanExpiry =
  | { kind: 'none' }
  | { kind: 'inDays'; days: number; tone: Exclude<ExpiryTone, 'danger'> }
  | { kind: 'today'; tone: 'warning' }
  | { kind: 'overdue'; days: number; tone: 'danger' }

/**
 * Relative expiry state (source `formatDaysFromNow`): >7 days neutral, the last
 * week warning, today warning, anything past danger. Non-finite input -> none.
 */
export function formatExpiry(
  expiresAt: number | null | undefined,
  now: number
): PlanExpiry {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return { kind: 'none' }
  if (typeof now !== 'number' || !Number.isFinite(now)) return { kind: 'none' }
  const days = Math.ceil((expiresAt - now) / (1000 * 60 * 60 * 24))
  if (days > 7) return { kind: 'inDays', days, tone: 'foreground' }
  if (days > 0) return { kind: 'inDays', days, tone: 'warning' }
  if (days === 0) return { kind: 'today', tone: 'warning' }
  return { kind: 'overdue', days: Math.abs(days), tone: 'danger' }
}

/** Up to two decimals with thousands separators; non-finite input -> ''. */
export function formatAmount(value: number): string {
  if (!Number.isFinite(value)) return ''
  const rounded = Math.round(value * 100) / 100
  const negative = rounded < 0
  const fixed = Math.abs(rounded).toFixed(2)
  const [integer, fraction] = fixed.split('.')
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const trimmedFraction = fraction.replace(/0+$/, '')
  const body = trimmedFraction.length > 0 ? `${grouped}.${trimmedFraction}` : grouped
  return negative ? `-${body}` : body
}

/** Currency symbol for the common display currencies; unknown codes render as-is. */
export function currencySymbol(code: string): string {
  const trimmed = typeof code === 'string' ? code.trim() : ''
  switch (trimmed.toUpperCase()) {
    case 'CNY':
      return '¥'
    case 'USD':
      return '$'
    case 'HKD':
      return 'HK$'
    case 'TWD':
      return 'NT$'
    case 'CREDITS':
      return ''
    default:
      return `${trimmed} `
  }
}

function trimZeros(fixed: string): string {
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed
}

/** Compact number for used/total figures (source `formatCompactValue`). */
export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return ''
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${trimZeros((value / 1e9).toFixed(2))}B`
  if (abs >= 1e6) return `${trimZeros((value / 1e6).toFixed(2))}M`
  if (abs >= 1e3) return `${Math.round(value / 1e3)}K`
  return `${Math.round(value)}`
}
