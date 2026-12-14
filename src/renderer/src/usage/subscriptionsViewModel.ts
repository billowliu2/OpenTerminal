/**
 * Subscription-card view model (P7b): visible order, drag/keyboard reordering,
 * i18n keys for every window/balance/reason the summarizers emit, and the card
 * status derivation.
 *
 * Loaded directly by `tests/usage-subscriptions-view.mjs` through Node's type
 * stripping, so the only import is the shared registry (which is itself
 * import-free). The view shapes below are structural mirrors of
 * `src/shared/usage/subscriptionSummarizers.ts`: passing the real objects is
 * assignable without a cast, and this module stays free of React/antd/Electron.
 *
 * Nothing here fabricates a reading: a missing snapshot is `unavailable`, and an
 * available-but-empty view is still `ok` (the payload said so).
 */

// The explicit `.ts` extension is deliberate: the test loads this file through
// Node's type stripping, whose ESM resolver does not add extensions.
// @ts-expect-error TS5097 — the extension is for Node's resolver, see above
// prettier-ignore
import { SUBSCRIPTION_CARDS, applySubscriptionOrder, mergeSubscriptionOrder } from '../../../shared/usage/subscriptionCards.ts'
// Type-only imports do not hit TS5097 (they are erased).
import type { SubscriptionCardDef } from '../../../shared/usage/subscriptionCards.ts'

export interface SubscriptionSettingsLike {
  enabled: readonly string[]
  order: readonly string[]
}

export interface SubscriptionWindowLike {
  id: string
  labelKey: string
  labelValue?: number
  labelText?: string
  percent: number
  resetsAt: number | null
  remaining?: boolean
  groupId?: string
}

export interface SubscriptionBalanceLike {
  id: string
  kind: 'credits' | 'wallet' | 'spend-limit'
  labelKey: string
  amount: number | null
  currency: string | null
  unlimited?: boolean
  reached?: boolean
}

export interface SubscriptionCardViewLike {
  available: boolean
  reason: string | null
  plan: string | null
  windows: readonly SubscriptionWindowLike[]
  balances: readonly SubscriptionBalanceLike[]
  resetCredits: { count: number; expiresAt: number | null } | null
  expiresAt: number | null
  detail: string | null
  installed: boolean | null
  stale: boolean
}

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

/** Enabled cards in the user's saved order (unknown keys already dropped). */
export function visibleSubscriptionCards(
  settings: SubscriptionSettingsLike
): SubscriptionCardDef[] {
  const enabled = new Set(settings.enabled)
  const byKey = new Map(SUBSCRIPTION_CARDS.map((card) => [card.key, card]))
  const out: SubscriptionCardDef[] = []
  for (const key of applySubscriptionOrder(settings.order)) {
    if (!enabled.has(key)) continue
    const card = byKey.get(key)
    if (card) out.push(card)
  }
  return out
}

/**
 * Write a reordered VISIBLE key list back into the full order, leaving hidden
 * cards in their slots (`mergeSubscriptionOrder`). Returns the new `order`.
 */
export function applyVisibleSubscriptionOrder(
  settings: SubscriptionSettingsLike,
  visibleKeys: readonly string[]
): string[] {
  return mergeSubscriptionOrder(visibleKeys, settings.order)
}

/**
 * Drag result: move `fromKey` to the slot `toKey` occupies among the visible
 * cards, then merge back. Unknown keys or equal positions return the current
 * order unchanged (a copy, so callers can compare identity).
 */
export function reorderSubscriptionCard(
  settings: SubscriptionSettingsLike,
  fromKey: string,
  toKey: string
): string[] {
  const keys = visibleSubscriptionCards(settings).map((card) => card.key)
  const from = keys.indexOf(fromKey)
  const to = keys.indexOf(toKey)
  if (from < 0 || to < 0 || from === to) return [...settings.order]
  const [moved] = keys.splice(from, 1)
  keys.splice(to, 0, moved)
  return applyVisibleSubscriptionOrder(settings, keys)
}

/** Keyboard move: swap with the neighbour `delta` slots away, bounded. */
export function moveSubscriptionCard(
  settings: SubscriptionSettingsLike,
  key: string,
  delta: number
): string[] {
  if (!Number.isInteger(delta) || delta === 0) return [...settings.order]
  const keys = visibleSubscriptionCards(settings).map((card) => card.key)
  const from = keys.indexOf(key)
  const to = from + delta
  if (from < 0 || to < 0 || to >= keys.length) return [...settings.order]
  const [moved] = keys.splice(from, 1)
  keys.splice(to, 0, moved)
  return applyVisibleSubscriptionOrder(settings, keys)
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export interface SubscriptionLabel {
  key: string
  vars?: Record<string, string | number>
}

/**
 * Every `labelKey` the summarizers can put on a window. Kept as the literal
 * list (not derived from the registry) so a new vendor window fails the
 * dictionary-coverage test instead of silently rendering its key.
 */
export const SUBSCRIPTION_WINDOW_LABEL_KEYS: readonly string[] = [
  // Codex windows (window length is mapped to a label)
  'rolling',
  'weekly',
  'monthly',
  'generic',
  'hoursLabel',
  'daysLabel',
  // Claude / Kimi / Antigravity / OpenDesign
  'fiveHour',
  'sevenDay',
  'sevenDayOpus',
  'sevenDaySonnet',
  'scoped',
  'monthTotal',
  'monthCode',
  'other',
  // Gemini
  'geminiPro',
  'geminiFlash',
  'geminiFlashLite',
  // Grok / Trae billing period
  'billing',
  // Cursor / Copilot
  'cursorTotal',
  'cursorAuto',
  'cursorApi',
  'copilotPremium',
  'copilotChat',
  // Session-shaped cards
  'clineFiveHour',
  'clineWeekly',
  'clineMonthly',
  'jetbrainsMonthly',
  'windsurfDaily',
  'windsurfWeekly',
  'windsurfMessages',
  'windsurfFlow',
  'kiroMonthly',
  'kiloCredits',
  'kiloPass',
  'ali5h',
  'aliWeekly',
  'aliMonthly',
  // Qoder
  'credits',
  // Factory / Devin / Amp
  'factoryFiveHour',
  'factoryWeekly',
  'factoryMonthly',
  'factoryCoreFiveHour',
  'factoryCoreWeekly',
  'factoryCoreMonthly',
  'factoryStandard',
  'factoryPremium',
  'devinDaily',
  'devinWeekly',
  'ampFree',
  'ampSubscriptionOther',
  'ampSubscriptionOrb'
]

export const SUBSCRIPTION_BALANCE_LABEL_KEYS: readonly string[] = [
  'credits',
  'spendLimit',
  'creditsUsed',
  'wallet',
  'creditGrant',
  'topUpCredits',
  'individualCredits',
  'workspaceCredits'
]

/** Vendor-supplied window name (Claude scoped limits); the only key with `{name}`. */
export const SUBSCRIPTION_NAMED_WINDOW_KEY = 'usage.subscriptions.window.named'

const WINDOW_KEYS = new Set(SUBSCRIPTION_WINDOW_LABEL_KEYS)
const BALANCE_KEYS = new Set(SUBSCRIPTION_BALANCE_LABEL_KEYS)

/**
 * Window label: raw vendor text wins (it is a product name, not a window
 * length), then a known label key, then `other`. `labelValue` rides as `{n}`.
 */
export function subscriptionWindowLabel(window: SubscriptionWindowLike): SubscriptionLabel {
  const text = typeof window.labelText === 'string' ? window.labelText.trim() : ''
  if (text.length > 0) return { key: SUBSCRIPTION_NAMED_WINDOW_KEY, vars: { name: text } }
  const raw = typeof window.labelKey === 'string' ? window.labelKey : ''
  const key = WINDOW_KEYS.has(raw) ? `usage.subscriptions.window.${raw}` : 'usage.subscriptions.window.other'
  if (typeof window.labelValue === 'number' && Number.isFinite(window.labelValue)) {
    return { key, vars: { n: Math.round(window.labelValue) } }
  }
  return { key }
}

export function subscriptionBalanceLabel(balance: SubscriptionBalanceLike): string {
  const raw = typeof balance.labelKey === 'string' ? balance.labelKey : ''
  return BALANCE_KEYS.has(raw)
    ? `usage.subscriptions.balance.${raw}`
    : 'usage.subscriptions.balance.other'
}

/**
 * Probe failure reasons. Slugs double as dictionary keys
 * (`usage.subscriptions.reason.<slug>`); `http` takes `{status}` and `unknown`
 * echoes the raw reason so an unmapped failure is still readable.
 */
export const SUBSCRIPTION_REASON_KEYS: readonly string[] = [
  'no-auth-file',
  'no-auth',
  'no-auth-token',
  'no-chatgpt-auth',
  'no-refresh-token',
  'not-signed-in',
  'no-login',
  'need-login',
  'no-data',
  'no-plan',
  'no-quota',
  'no-oauth-token',
  'no-url',
  'token-expired',
  'reauth',
  'unsupported-platform',
  'decrypt-failed',
  'sealed-token',
  'refresh-failed',
  'malformed-body',
  'malformed-response',
  'parse-failed',
  'bad-response',
  'bad-url',
  'bad-json',
  'bad-payload',
  'empty-body',
  'no-groups',
  'no-buckets',
  'no-windows',
  'no-window',
  'timeout',
  'network',
  'probe-failed',
  'no-cli',
  'invalid',
  'invalid-credential',
  'wrong-console',
  'unknown-console',
  'unexpected-token',
  'not-https',
  'no-cookie',
  'host-not-allowed',
  'no-keystore',
  'write-failed',
  'invalid-card',
  'unknown-card',
  'unavailable'
]

const REASON_KEYS = new Set(SUBSCRIPTION_REASON_KEYS)

/** Normalize a reason to its dictionary slug (lowercase, dashes kept). */
export function subscriptionReasonSlug(reason: unknown): string | null {
  if (typeof reason !== 'string') return null
  const trimmed = reason.trim().toLowerCase()
  if (trimmed === '') return null
  const http = /^http-(\d{3})$/.exec(trimmed)
  if (http) return 'http'
  return REASON_KEYS.has(trimmed) ? trimmed : null
}

export function subscriptionReasonLabel(reason: unknown): SubscriptionLabel {
  if (typeof reason === 'string') {
    const http = /^\s*http-(\d{3})\s*$/.exec(reason)
    if (http) return { key: 'usage.subscriptions.reason.http', vars: { status: http[1] as string } }
  }
  const slug = subscriptionReasonSlug(reason)
  if (slug) return { key: `usage.subscriptions.reason.${slug}` }
  const raw = typeof reason === 'string' ? reason.trim() : ''
  return raw.length > 0
    ? { key: 'usage.subscriptions.reason.unknown', vars: { reason: raw } }
    : { key: 'usage.subscriptions.reason.unavailable' }
}

/**
 * Probe diagnostics are short slugs (`wrong-console`) or counters. Only a slug
 * the dictionary knows is translated; anything else is shown verbatim, so a
 * diagnostic never turns into a misleading sentence.
 */
export function subscriptionDetailLabel(detail: unknown): SubscriptionLabel | null {
  const slug = subscriptionReasonSlug(detail)
  return slug === null ? null : { key: `usage.subscriptions.reason.${slug}` }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/** A snapshot older than this is "possibly outdated" (same bound as alerts). */
export const SUBSCRIPTION_SNAPSHOT_STALE_MS = 24 * 60 * 60_000

/** Used percent at/over this is worth attention; mirrors the plans page. */
export const SUBSCRIPTION_ATTENTION_PCT = 80
/** Remaining percent at/below this is worth attention (Antigravity). */
export const SUBSCRIPTION_ATTENTION_EXHAUSTED_PCT = 20

export type SubscriptionCardStatus = 'ok' | 'warning' | 'danger' | 'unavailable' | 'probing'

export interface SubscriptionCardStatusView {
  status: SubscriptionCardStatus
  /** High usage or a nearly spent remaining allowance. */
  attention: boolean
  /** Snapshot age exceeded `SUBSCRIPTION_SNAPSHOT_STALE_MS`. */
  stale: boolean
  /** Snapshot age in ms; null when there is no usable timestamp. */
  ageMs: number | null
}

/**
 * Card badge. `probing` wins (the user is watching a refresh), then a missing
 * or unavailable view is `unavailable` — never a fabricated 0%. Exhaustion
 * (100% used / 0% remaining) is `danger`; the attention bands are `warning`.
 */
export function subscriptionCardStatus(
  view: SubscriptionCardViewLike | null | undefined,
  snapshotAt: number | null | undefined,
  probing: boolean,
  now: number
): SubscriptionCardStatusView {
  const validNow = typeof now === 'number' && Number.isFinite(now)
  const ageMs =
    validNow && typeof snapshotAt === 'number' && Number.isFinite(snapshotAt)
      ? Math.max(0, now - snapshotAt)
      : null
  const stale = ageMs !== null && ageMs > SUBSCRIPTION_SNAPSHOT_STALE_MS

  let attention = false
  let exhausted = false
  if (view && view.available) {
    for (const window of view.windows) {
      const pct = typeof window.percent === 'number' && Number.isFinite(window.percent) ? window.percent : 0
      if (window.remaining === true) {
        if (pct <= 0) exhausted = true
        if (pct <= SUBSCRIPTION_ATTENTION_EXHAUSTED_PCT) attention = true
      } else {
        if (pct >= 100) exhausted = true
        if (pct >= SUBSCRIPTION_ATTENTION_PCT) attention = true
      }
    }
    for (const balance of view.balances) {
      if (balance.reached === true) exhausted = true
    }
  }

  let status: SubscriptionCardStatus
  if (probing) status = 'probing'
  else if (!view || !view.available) status = 'unavailable'
  else if (exhausted) status = 'danger'
  else if (attention) status = 'warning'
  else status = 'ok'

  return { status, attention, stale, ageMs }
}

/** A card that needs a manually pasted credential and has none stored. */
export function needsCredential(
  cardKey: string,
  credentials: Partial<Record<string, boolean>> | undefined
): boolean {
  if (!isManualCard(cardKey)) return false
  return credentials?.[cardKey] !== true
}

const MANUAL_CARD_KEYS = new Set(['opendesign', 'alibaba', 'qwen', 'alitoken'])

export function isManualCard(cardKey: unknown): boolean {
  return typeof cardKey === 'string' && MANUAL_CARD_KEYS.has(cardKey)
}

/** Which paste format a manual card expects (`cookie` vs `curl`). */
export function manualCredentialKind(cardKey: string): 'cookie' | 'curl' | null {
  if (cardKey === 'opendesign') return 'cookie'
  return isManualCard(cardKey) ? 'curl' : null
}
