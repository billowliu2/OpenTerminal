/**
 * Official subscription cards (P7a): registry, settings contract and the
 * snapshot shape every probe/card agrees on.
 *
 * PURE module: no Node, no Electron, no imports at all. It is loaded directly by
 * `tests/usage-subscription-cards.mjs` through Node's native type stripping, and
 * by both the main process (probes, store) and the renderer (P7b cards).
 *
 * The card list mirrors the source project order on purpose: it is the natural
 * order of the management list, and the user's own drag order lives in
 * `SubscriptionSettings.order`.
 */

/** How a card gets its data — drives the manage-drawer grouping. */
export type SubscriptionCardGroup = 'plan' | 'console' | 'local'

export interface SubscriptionCardDef {
  /** Stable key used by settings, drag order and the snapshot slots */
  key: string
  /** Brand name, not translated */
  name: string
  /** Which drawer section the card lists under */
  group: SubscriptionCardGroup
  /**
   * Not enabled by default: these need a manually pasted credential or are
   * still being validated against a live account.
   */
  experimental?: boolean
  /** One-line hint about where the card's data comes from (manage drawer). */
  source?: string
}

/**
 * The three Antigravity clients. They share one allowance, so a machine signed
 * into one account shows the same figures on all three; only the login location
 * and the "still installed" verdict differ.
 */
export type AntigravityFlavour = 'ide' | 'app' | 'cli'

export interface AntigravityFlavourDef {
  /** Card key = snapshot slot for this flavour */
  key: string
  /** Brand name shown on the card; not translated */
  name: string
  /** Directory under the platform app-data root, as Antigravity itself names it */
  dir: string
}

export const ANTIGRAVITY_FLAVOURS: Record<AntigravityFlavour, AntigravityFlavourDef> = {
  ide: { key: 'antigravity-ide', name: 'Antigravity IDE', dir: 'Antigravity IDE' },
  app: { key: 'antigravity', name: 'Antigravity App', dir: 'Antigravity' },
  cli: { key: 'antigravity-cli', name: 'Antigravity CLI', dir: 'Antigravity CLI' }
}

/** Narrow an untrusted value to a flavour; anything else is not one. */
export function isAntigravityFlavour(value: unknown): value is AntigravityFlavour {
  return value === 'ide' || value === 'app' || value === 'cli'
}

export const SUBSCRIPTION_CARDS: readonly SubscriptionCardDef[] = [
  { key: 'codex', name: 'Codex', group: 'plan', source: '~/.codex/auth.json' },
  { key: 'claude', name: 'Claude Code', group: 'plan', source: '~/.claude/.credentials.json' },
  { key: 'gemini', name: 'Gemini CLI', group: 'plan', source: '~/.gemini/oauth_creds.json' },
  { key: 'grok', name: 'Grok', group: 'plan', source: '~/.grok/auth.json' },
  { key: 'trae', name: 'Trae CN', group: 'plan', source: 'Trae CN IDE storage' },
  { key: 'trae-intl', name: 'Trae Intl', group: 'plan', source: 'Trae Intl IDE storage' },
  { key: 'kimi', name: 'Kimi Code', group: 'plan', source: '~/.kimi-code' },
  { key: ANTIGRAVITY_FLAVOURS.ide.key, name: ANTIGRAVITY_FLAVOURS.ide.name, group: 'plan' },
  { key: ANTIGRAVITY_FLAVOURS.app.key, name: ANTIGRAVITY_FLAVOURS.app.name, group: 'plan' },
  { key: ANTIGRAVITY_FLAVOURS.cli.key, name: ANTIGRAVITY_FLAVOURS.cli.name, group: 'plan' },
  { key: 'cursor', name: 'Cursor', group: 'plan', source: 'Cursor IDE / CLI login' },
  { key: 'copilot', name: 'GitHub Copilot', group: 'plan', source: 'github-copilot hosts.json' },
  { key: 'qoder', name: 'Qoder', group: 'plan', source: 'Qoder IDE login' },
  { key: 'cline', name: 'Cline Pass', group: 'plan', source: '~/.cline' },
  { key: 'jetbrains', name: 'JetBrains AI', group: 'local', source: 'IDE quota XML / log' },
  { key: 'windsurf', name: 'Windsurf', group: 'local', source: 'IDE state.vscdb cache' },
  { key: 'kiro', name: 'Kiro', group: 'plan', source: 'kiro-cli data.sqlite3' },
  { key: 'kilo', name: 'Kilo', group: 'plan', source: 'kilo auth.json / KILO_API_KEY' },
  { key: 'factory', name: 'Factory Droid', group: 'plan', source: 'FACTORY_API_KEY / ~/.factory' },
  { key: 'devin', name: 'Devin', group: 'plan', source: 'devin credentials.toml' },
  { key: 'amp', name: 'Amp', group: 'plan', source: 'amp usage CLI' },
  // Manual credential: a pasted console cookie. The endpoint is undocumented,
  // so the card stays opt-in until verified against a live account.
  { key: 'opendesign', name: 'OpenDesign', group: 'plan', experimental: true, source: 'pasted cookie' },
  { key: 'alibaba', name: 'Alibaba Cloud Coding Plan', group: 'console', experimental: true, source: 'pasted cURL' },
  { key: 'qwen', name: 'Qwen Cloud', group: 'console', experimental: true, source: 'pasted cURL' },
  { key: 'alitoken', name: 'Alibaba Token Plan', group: 'console', experimental: true, source: 'pasted cURL' }
]

/** Cards that read a manually pasted credential instead of a local login. */
export type ManualCredentialCard = 'opendesign' | 'alibaba' | 'qwen' | 'alitoken'

export const MANUAL_CREDENTIAL_CARDS: readonly ManualCredentialCard[] = [
  'opendesign',
  'alibaba',
  'qwen',
  'alitoken'
]

/** Every card key, in registry order. */
export const SUBSCRIPTION_CARD_KEYS: readonly string[] = SUBSCRIPTION_CARDS.map((card) => card.key)

/** The card key union, kept separate so call sites can narrow without casts. */
export type SubscriptionCardKey =
  | 'codex'
  | 'claude'
  | 'gemini'
  | 'grok'
  | 'trae'
  | 'trae-intl'
  | 'kimi'
  | 'antigravity-ide'
  | 'antigravity'
  | 'antigravity-cli'
  | 'cursor'
  | 'copilot'
  | 'qoder'
  | 'cline'
  | 'jetbrains'
  | 'windsurf'
  | 'kiro'
  | 'kilo'
  | 'factory'
  | 'devin'
  | 'amp'
  | 'opendesign'
  | 'alibaba'
  | 'qwen'
  | 'alitoken'

/**
 * What an existing install gets when it upgrades into this feature: every card
 * that is not behind a manual credential, which is exactly the non-experimental
 * set. A fresh install starts with none, because "add a card" is the point.
 */
export const DEFAULT_ENABLED_SUBSCRIPTIONS: readonly string[] = SUBSCRIPTION_CARDS.filter(
  (card) => card.experimental !== true
).map((card) => card.key)

export function isKnownSubscriptionKey(key: unknown): key is SubscriptionCardKey {
  return typeof key === 'string' && SUBSCRIPTION_CARD_KEYS.includes(key)
}

export function isManualCredentialCard(key: unknown): key is ManualCredentialCard {
  return typeof key === 'string' && (MANUAL_CREDENTIAL_CARDS as readonly string[]).includes(key)
}

export function subscriptionCardName(key: string): string {
  return SUBSCRIPTION_CARDS.find((card) => card.key === key)?.name ?? key
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * The persisted card settings. `credentials` is a presence map only — the
 * credential itself lives encrypted in the main process and never appears in a
 * public shape.
 */
export interface SubscriptionSettings {
  /** Enabled card keys (registry keys only) */
  enabled: string[]
  /** User drag order; unknown keys are ignored by readers */
  order: string[]
  /** Presence flags for the manually pasted credentials */
  credentials: Partial<Record<ManualCredentialCard, boolean>>
}

export const SUBSCRIPTION_ORDER_MAX = 64
export const SUBSCRIPTION_KEY_MAX = 64

function pushUnique(out: string[], seen: Set<string>, raw: unknown): void {
  if (typeof raw !== 'string') return
  const key = raw.trim()
  if (key.length === 0 || key.length > SUBSCRIPTION_KEY_MAX) return
  if (!isKnownSubscriptionKey(key) || seen.has(key)) return
  seen.add(key)
  out.push(key)
}

/** An `enabled`/`order` list, filtered to known keys, deduped, bounded. */
export function sanitizeSubscriptionKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of raw) {
    if (out.length >= SUBSCRIPTION_ORDER_MAX) break
    pushUnique(out, seen, value)
  }
  return out
}

function sanitizeCredentials(raw: unknown): Partial<Record<ManualCredentialCard, boolean>> {
  const out: Partial<Record<ManualCredentialCard, boolean>> = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const card of MANUAL_CREDENTIAL_CARDS) {
    if ((raw as Record<string, unknown>)[card] === true) out[card] = true
  }
  return out
}

/**
 * Sanitize untrusted settings input (disk or IPC). A missing `enabled` falls
 * back to the default set — that is the upgrade path — while an explicit empty
 * array is honoured (a user who turned every card off must not get them back).
 */
export function sanitizeSubscriptionSettings(raw: unknown): SubscriptionSettings {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const enabled =
    source.enabled === undefined ? [...DEFAULT_ENABLED_SUBSCRIPTIONS] : sanitizeSubscriptionKeys(source.enabled)
  return {
    enabled,
    order: sanitizeSubscriptionKeys(source.order),
    credentials: sanitizeCredentials(source.credentials)
  }
}

/**
 * Registry order with the user's saved order applied: saved keys first in their
 * saved order, every remaining card appended in registry order. Unknown or
 * duplicate saved keys are dropped by the sanitizer.
 */
export function applySubscriptionOrder(order: readonly string[]): string[] {
  const saved = sanitizeSubscriptionKeys(order)
  const seen = new Set(saved)
  return [...saved, ...SUBSCRIPTION_CARD_KEYS.filter((key) => !seen.has(key))]
}

/**
 * Write a reordered VISIBLE list back into a full order array without moving
 * hidden cards: only slots previously occupied by a visible key are rewritten.
 * Unknown/duplicate visible keys are ignored, and a short list never drops
 * slots (the extra saved slots simply stay put).
 */
export function mergeSubscriptionOrder(visible: readonly string[], order: readonly string[]): string[] {
  const full = applySubscriptionOrder(order)
  const incoming = sanitizeSubscriptionKeys(visible)
  if (incoming.length === 0) return full
  const visibleSet = new Set(incoming)
  const slots: number[] = []
  for (let index = 0; index < full.length; index++) {
    if (visibleSet.has(full[index] as string)) slots.push(index)
  }
  const next = [...full]
  for (let i = 0; i < slots.length && i < incoming.length; i++) {
    next[slots[i] as number] = incoming[i] as string
  }
  // A visible key that had no saved slot (a newly enabled card) appends after
  // the last visible slot, preserving the user's intent for it.
  const placed = new Set(incoming.slice(0, slots.length))
  const missing = incoming.filter((key) => !placed.has(key))
  if (missing.length > 0) {
    const after = slots.length > 0 ? (slots[slots.length - 1] as number) + 1 : next.length
    next.splice(after, 0, ...missing)
  }
  return sanitizeSubscriptionKeys(next)
}

// ---------------------------------------------------------------------------
// Probe outcome + snapshot
// ---------------------------------------------------------------------------

/**
 * One probe result. `body` is the NORMALIZED payload the summarizers parse —
 * every probe narrows the vendor response before returning it, so this value can
 * be persisted verbatim and never carries a credential or account identifier.
 */
export interface QuotaOutcome {
  available: boolean
  body?: string
  /** Stable failure reason (`no-auth-file`, `http-401`, `timeout`, …) */
  reason?: string
  /** Short diagnostic: counts and flag names only, never a value */
  detail?: string
  /**
   * Whether the client this card belongs to is still installed. `false` is
   * reported only when the probe established that it is gone; `null` means
   * "present or unknown". Not persisted.
   */
  installed?: boolean | null
}

export interface QuotaSnapshotEntry {
  /** Epoch ms of the fetch that produced this result */
  at: number
  result: QuotaOutcome
}

export type QuotaSnapshot = Record<string, QuotaSnapshotEntry>

/** Why a probe could not produce a reading, in the order probes report them. */
export const QUOTA_REASONS: readonly string[] = [
  'no-auth-file',
  'no-auth',
  'no-auth-token',
  'not-signed-in',
  'no-login',
  'no-data',
  'no-plan',
  'no-oauth-token',
  'token-expired',
  'reauth',
  'unsupported-platform',
  'decrypt-failed',
  'sealed-token',
  'refresh-failed',
  'malformed-body',
  'parse-failed',
  'bad-response',
  'timeout',
  'network',
  'probe-failed',
  'no-cli'
]
