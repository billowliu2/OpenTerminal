/**
 * Alert center contract + pure algorithms (P4).
 *
 * Alerts are derived from the last settled fetch results — there is no daemon.
 * Every derive round produces the full live set; the merge keeps
 * firstSeenAt/read stable for surviving rows, stamps lastSeenAt, and retires a
 * cleared condition as `resolved` history for {@link USAGE_ALERT_RESOLVED_RETENTION_MS}.
 *
 * PURE module: no imports, no storage, no clock of its own. `now` is always an
 * explicit input, so the same code runs in the main process (which persists the
 * result), in the renderer (display only) and in `tests/usage-alerts.mjs`
 * through Node's native type stripping.
 *
 * Storage identity mirrors the source project: alert ids are built from the
 * PUBLIC `accountKey(providerId, index)`, so an account that changes index
 * (a sibling above it was deleted) needs {@link computeAccountKeyRenames} +
 * {@link remapAlertItems} to move its alerts, results and plan order together.
 * Snapshot history does not: it is keyed by the immutable account id.
 */

export type UsageAlertLevel = 'danger' | 'warning' | 'info'

export type UsageAlertKind = 'window-reset' | 'high-usage' | 'low-balance' | 'window-restored'

/** One persisted alert row. Display strings are produced at read time (i18n). */
export interface UsageAlertItem {
  /**
   * Stable id: `<accountKey>:<kind>:<metricId>` (plus `:<resetsAt>` for
   * window-restored). Carries the account key, which is why a rename pass has
   * to rewrite it together with {@link accountKey}.
   */
  id: string
  level: UsageAlertLevel
  /** Source key: the public account key, or a subscription card key (P7). */
  accountKey: string
  /** Display name of the account at derive time (user label or provider + n). */
  agentName: string
  kind: UsageAlertKind
  /** The quota window (metric id) this alert is about. */
  metricId?: string
  /** Window display name in the locale the last derive ran under. */
  windowLabel?: string
  /** kind=window-reset: whole minutes until the window resets. */
  resetInMin?: number
  /** Window reset instant (epoch ms) for high-usage and window-restored rows. */
  resetsAt?: number
  /** kind=high-usage: used percent (rounded). */
  pct?: number
  used?: number
  total?: number
  /** kind=low-balance: remaining amount and the currency the source reported. */
  balance?: number
  currency?: string
  /**
   * True for retained history: the condition cleared but the row stays visible
   * (dimmed) for the retention window. Acting consumers — notification popups,
   * tray balloons, webhook push — must ignore resolved rows; the alert center
   * renders them as history and they never count toward the unread badge.
   */
  resolved?: boolean
  firstSeenAt: number
  /**
   * Last derive round in which this row was live. Retention of a resolved row
   * counts from here, not from firstSeenAt.
   */
  lastSeenAt: number
  read: boolean
}

export interface UsageAlertThresholds {
  /** A window resetting within this many minutes raises window-reset. */
  resetSoonMin: number
  /** Used percent at/above this raises high-usage. */
  highUsagePct: number
  /** Per-currency balance floor (remaining <= floor raises low-balance). */
  lowBalance: Record<string, number>
}

export interface UsageAlertSettings {
  /** Master switch: off = no derive, no popup, no push, history kept. */
  enabled: boolean
  /** In-app antd notification on new alerts. */
  desktopPopup: boolean
  /** Tray balloon on new alerts (win32, no visible window). */
  trayBalloon: boolean
  /** Webhook push (P4b). Off by default until a channel is configured. */
  pushEnabled: boolean
  thresholds: UsageAlertThresholds
}

/** What `usage:alerts:getState` returns — never carries `newAlerts`. */
export interface UsageAlertState {
  alerts: UsageAlertItem[]
  /** Live unread count (resolved history never counts). */
  unread: number
}

/** Payload of the `usage:alerts:changed` broadcast. */
export interface UsageAlertChangedEvent {
  alerts: UsageAlertItem[]
  /** Rows that became live this round; the popup/balloon/push trigger. */
  newAlerts: UsageAlertItem[]
}

/** One alert source outside the provider pipeline (subscription cards, P7). */
export interface AlertSource {
  key: string
  agentName: string
  metrics: readonly AlertMetricLike[]
}

/** Structural subset of `UsageMetric` (no cast needed at the call sites). */
export interface AlertMetricLike {
  id: string
  label: string
  kind: 'percent' | 'balance' | 'expiry'
  percent?: number
  remaining?: number
  used?: number
  total?: number
  unit?: string
  resetsAt?: number
}

export interface AlertResultLike {
  status: 'idle' | 'loading' | 'ok' | 'error' | 'unconfigured'
  metrics?: readonly AlertMetricLike[]
}

export interface AlertAccountLike {
  id: string
  providerId: string
  label?: string
  enabled: boolean
}

/** Factory defaults, identical to the source project's hardcoded rules. */
export const DEFAULT_USAGE_ALERT_THRESHOLDS: UsageAlertThresholds = {
  resetSoonMin: 60,
  highUsagePct: 90,
  lowBalance: { CNY: 5, USD: 1, HKD: 5, TWD: 30 }
}

export const DEFAULT_USAGE_ALERT_SETTINGS: UsageAlertSettings = {
  enabled: true,
  desktopPopup: true,
  trayBalloon: true,
  pushEnabled: false,
  thresholds: DEFAULT_USAGE_ALERT_THRESHOLDS
}

/** Threshold bounds: absurd values would either spam or silence the engine. */
export const USAGE_ALERT_RESET_SOON_MIN_RANGE = { min: 5, max: 720 } as const
export const USAGE_ALERT_HIGH_USAGE_PCT_RANGE = { min: 50, max: 100 } as const
export const USAGE_ALERT_LOW_BALANCE_MAX = 1_000_000

/** Balance floors are edited and matched per known currency code. */
export const USAGE_ALERT_LOW_BALANCE_CURRENCIES: readonly string[] = ['CNY', 'USD', 'HKD', 'TWD']

/** A cleared condition stays visible as history for this long after lastSeenAt. */
export const USAGE_ALERT_RESOLVED_RETENTION_MS = 48 * 60 * 60_000

/** Hard cap on stored rows (guards a runaway/corrupt file). */
export const USAGE_ALERT_MAX_ITEMS = 2_000

const ALERT_ID_MAX = 400
const ALERT_NAME_MAX = 160
const ALERT_LABEL_MAX = 160
const ALERT_CURRENCY_MAX = 16
const ALERT_METRIC_ID_MAX = 128

const LEVELS: ReadonlySet<string> = new Set(['danger', 'warning', 'info'])
const KINDS: ReadonlySet<string> = new Set([
  'window-reset',
  'high-usage',
  'low-balance',
  'window-restored'
])

/** Public result key: `providerId-index`, index = order within the provider. */
export function usageAlertAccountKey(providerId: string, index: number): string {
  return `${providerId}-${index}`
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback
  return Math.min(max, Math.max(min, n))
}

function clampAmount(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
  return Math.min(USAGE_ALERT_LOW_BALANCE_MAX, n)
}

/**
 * Validate raw (stored / IPC) thresholds into a safe shape. Unknown input falls
 * back per field, so one corrupt value cannot wipe the others. Balance floors
 * accept only the known currency codes (upper-cased); an unknown code is
 * ignored, not silently added to the table.
 */
export function resolveThresholds(raw: unknown): UsageAlertThresholds {
  const src = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const lowBalance: Record<string, number> = { ...DEFAULT_USAGE_ALERT_THRESHOLDS.lowBalance }
  const rawLow =
    src.lowBalance !== null && typeof src.lowBalance === 'object'
      ? (src.lowBalance as Record<string, unknown>)
      : {}
  // Hand-edited / legacy keys may arrive lower-cased ("usd"); normalize before
  // matching so a known currency is never silently ignored.
  const normalizedLow = new Map<string, unknown>()
  for (const [key, value] of Object.entries(rawLow)) {
    const code = key.trim().toUpperCase()
    if (code.length === 0 || normalizedLow.has(code)) continue
    normalizedLow.set(code, value)
  }
  for (const code of USAGE_ALERT_LOW_BALANCE_CURRENCIES) {
    if (!normalizedLow.has(code)) continue
    lowBalance[code] = clampAmount(normalizedLow.get(code), lowBalance[code] ?? 0)
  }
  return {
    resetSoonMin: clampInt(
      src.resetSoonMin,
      DEFAULT_USAGE_ALERT_THRESHOLDS.resetSoonMin,
      USAGE_ALERT_RESET_SOON_MIN_RANGE.min,
      USAGE_ALERT_RESET_SOON_MIN_RANGE.max
    ),
    highUsagePct: clampInt(
      src.highUsagePct,
      DEFAULT_USAGE_ALERT_THRESHOLDS.highUsagePct,
      USAGE_ALERT_HIGH_USAGE_PCT_RANGE.min,
      USAGE_ALERT_HIGH_USAGE_PCT_RANGE.max
    ),
    lowBalance
  }
}

/** Booleans only accept booleans: a stray `"false"` must not read as enabled. */
function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Sanitize the alert settings block. Per-field fallback: one bad key (say a
 * hand-edited `desktopPopup: "no"`) never resets another.
 */
export function sanitizeUsageAlertSettings(raw: unknown): UsageAlertSettings {
  const src = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    enabled: booleanOr(src.enabled, DEFAULT_USAGE_ALERT_SETTINGS.enabled),
    desktopPopup: booleanOr(src.desktopPopup, DEFAULT_USAGE_ALERT_SETTINGS.desktopPopup),
    trayBalloon: booleanOr(src.trayBalloon, DEFAULT_USAGE_ALERT_SETTINGS.trayBalloon),
    pushEnabled: booleanOr(src.pushEnabled, DEFAULT_USAGE_ALERT_SETTINGS.pushEnabled),
    thresholds: resolveThresholds(src.thresholds)
  }
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function sanitizeAlertItem(raw: unknown): UsageAlertItem | null {
  if (raw === null || typeof raw !== 'object') return null
  const src = raw as Record<string, unknown>
  const id = boundedText(src.id, ALERT_ID_MAX)
  if (id === undefined) return null
  if (typeof src.level !== 'string' || !LEVELS.has(src.level)) return null
  if (typeof src.kind !== 'string' || !KINDS.has(src.kind)) return null
  const accountKey = boundedText(src.accountKey, ALERT_ID_MAX)
  if (accountKey === undefined) return null
  const firstSeenAt = finiteNumber(src.firstSeenAt)
  if (firstSeenAt === undefined) return null
  // Legacy rows predate lastSeenAt: fall back to firstSeenAt so the retention
  // window keeps the meaning it had when the row was written.
  const lastSeenAt = finiteNumber(src.lastSeenAt) ?? firstSeenAt
  const item: UsageAlertItem = {
    id,
    level: src.level as UsageAlertLevel,
    accountKey,
    agentName: boundedText(src.agentName, ALERT_NAME_MAX) ?? accountKey,
    kind: src.kind as UsageAlertKind,
    firstSeenAt,
    lastSeenAt,
    read: src.read === true
  }
  const metricId = boundedText(src.metricId, ALERT_METRIC_ID_MAX)
  if (metricId !== undefined) item.metricId = metricId
  const windowLabel = boundedText(src.windowLabel, ALERT_LABEL_MAX)
  if (windowLabel !== undefined) item.windowLabel = windowLabel
  const resetInMin = finiteNumber(src.resetInMin)
  if (resetInMin !== undefined) item.resetInMin = resetInMin
  const resetsAt = finiteNumber(src.resetsAt)
  if (resetsAt !== undefined) item.resetsAt = resetsAt
  const pct = finiteNumber(src.pct)
  if (pct !== undefined) item.pct = pct
  const used = finiteNumber(src.used)
  if (used !== undefined) item.used = used
  const total = finiteNumber(src.total)
  if (total !== undefined) item.total = total
  const balance = finiteNumber(src.balance)
  if (balance !== undefined) item.balance = balance
  const currency = boundedText(src.currency, ALERT_CURRENCY_MAX)
  if (currency !== undefined) item.currency = currency
  if (src.resolved === true) item.resolved = true
  return item
}

/**
 * Sanitize untrusted disk / IPC input. Accepts either a bare array or the
 * `{ alerts: [...] }` store envelope; entries missing a core invariant (id,
 * level, kind, accountKey, firstSeenAt) are dropped so a corrupt file cannot
 * poison sorting (NaN timestamps) or the unread count.
 */
export function sanitizeAlertItems(raw: unknown): UsageAlertItem[] {
  const list = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === 'object' && Array.isArray((raw as { alerts?: unknown }).alerts)
      ? ((raw as { alerts: unknown[] }).alerts as unknown[])
      : []
  const out: UsageAlertItem[] = []
  const seen = new Set<string>()
  for (const entry of list) {
    if (out.length >= USAGE_ALERT_MAX_ITEMS) break
    const item = sanitizeAlertItem(entry)
    if (item === null || seen.has(item.id)) continue
    seen.add(item.id)
    out.push(item)
  }
  return out
}

export interface DeriveAlertsOptions {
  accounts: readonly AlertAccountLike[]
  /** provider id -> display name (brand name; not translated). */
  providerNames?: Record<string, string>
  results: Record<string, AlertResultLike | undefined>
  /** Existing stored rows (already sanitized); they seed firstSeenAt/read. */
  stored?: readonly UsageAlertItem[]
  thresholds: UsageAlertThresholds
  now: number
  /** Extra sources (subscription cards, P7). Never mutated. */
  extraSources?: readonly AlertSource[]
}

/** Currency symbols sometimes appear where a code is expected. */
function normalizeCurrency(unit: string): string {
  const u = unit.trim().toUpperCase()
  if (u === '¥' || u === 'RMB') return 'CNY'
  if (u === '$') return 'USD'
  if (u === 'HK$' || u === 'HKD$') return 'HKD'
  if (u === 'NT$') return 'TWD'
  return u
}

/**
 * Derive the live alert set from the current accounts/results (plus any extra
 * source), merged with the stored rows:
 *
 *  - surviving rows keep firstSeenAt/read and are re-stamped with `now`;
 *  - a row whose condition cleared is flagged `resolved` and kept for
 *    {@link USAGE_ALERT_RESOLVED_RETENTION_MS} from its lastSeenAt;
 *  - a row whose account is mid-fetch (`loading`) or failed (`error`) keeps its
 *    previous state — a transient failure is not evidence the condition cleared;
 *  - only `ok` results contribute fresh metrics.
 *
 * Pure: the caller persists the result. Sorted newest-first.
 */
export function deriveAlerts(options: DeriveAlertsOptions): UsageAlertItem[] {
  const { accounts, results, thresholds, now } = options
  const resetSoonMs = thresholds.resetSoonMin * 60_000
  const highUsagePct = thresholds.highUsagePct
  const lowBalance = thresholds.lowBalance
  const live = new Map<string, UsageAlertItem>()

  // Copied, never the caller's array.
  const sources: AlertSource[] = []
  const counts = new Map<string, number>()
  for (const account of accounts) {
    const index = counts.get(account.providerId) ?? 0
    counts.set(account.providerId, index + 1)
    if (!account.enabled) continue
    const key = usageAlertAccountKey(account.providerId, index)
    const result = results[key]
    if (!result || result.status !== 'ok' || !Array.isArray(result.metrics)) continue
    const label = typeof account.label === 'string' ? account.label.trim() : ''
    const providerName =
      (options.providerNames?.[account.providerId] ?? account.providerId).trim() ||
      account.providerId
    sources.push({
      key,
      agentName: label.length > 0 ? label : `${providerName} ${index + 1}`,
      metrics: result.metrics
    })
  }
  for (const extra of options.extraSources ?? []) sources.push(extra)

  for (const { key, agentName, metrics } of sources) {
    for (const m of metrics) {
      if (m.kind === 'percent' && m.percent != null) {
        // Stale-value guard: a reset point in the past means the window
        // semantics are dead (a dead subscription still reporting 100%) — the
        // percentage is no longer actionable for the window-reset family.
        const staleWindow = m.resetsAt != null && m.resetsAt <= now
        if (m.resetsAt != null) {
          const mins = Math.round((m.resetsAt - now) / 60_000)
          // An exhausted window is announced by the high-usage row below; a
          // second "resetting soon" row would only duplicate it.
          if (mins > 0 && m.resetsAt - now <= resetSoonMs && m.percent < 100) {
            const id = `${key}:window-reset:${m.id}`
            const item: UsageAlertItem = {
              id,
              level: 'info',
              accountKey: key,
              agentName,
              kind: 'window-reset',
              metricId: m.id,
              windowLabel: m.label,
              resetsAt: m.resetsAt,
              resetInMin: mins,
              firstSeenAt: now,
              lastSeenAt: now,
              read: false
            }
            live.set(id, item)
          }
        }
        if (m.percent >= highUsagePct && !staleWindow) {
          const id = `${key}:high-usage:${m.id}`
          const item: UsageAlertItem = {
            id,
            level: m.percent >= 100 ? 'danger' : 'warning',
            accountKey: key,
            agentName,
            kind: 'high-usage',
            metricId: m.id,
            windowLabel: m.label,
            pct: Math.round(m.percent),
            firstSeenAt: now,
            lastSeenAt: now,
            read: false
          }
          if (m.resetsAt !== undefined) item.resetsAt = m.resetsAt
          if (m.used !== undefined) item.used = m.used
          if (m.total !== undefined) item.total = m.total
          live.set(id, item)
        }
      }
      if (m.kind === 'balance' && m.remaining != null && m.unit) {
        const floor = lowBalance[normalizeCurrency(m.unit)]
        if (floor != null && m.remaining <= floor) {
          const id = `${key}:low-balance:${m.id}`
          live.set(id, {
            id,
            level: 'info',
            accountKey: key,
            agentName,
            kind: 'low-balance',
            metricId: m.id,
            balance: m.remaining,
            currency: m.unit,
            firstSeenAt: now,
            lastSeenAt: now,
            read: false
          })
        }
      }
    }
  }

  const stored = options.stored ?? []
  const merged: UsageAlertItem[] = []
  for (const item of live.values()) {
    const prev = stored.find((s) => s.id === item.id)
    merged.push(
      prev
        ? { ...item, firstSeenAt: prev.firstSeenAt, lastSeenAt: now, read: prev.read }
        : { ...item, lastSeenAt: now }
    )
  }
  for (const old of stored) {
    if (live.has(old.id)) continue
    // A card mid-fetch or failed carries no fresh metric: keep its previous
    // state until a settled result says otherwise, or a transient error would
    // resolve the whole set and flip it straight back (re-popping popups).
    const status = results[old.accountKey]?.status
    if (status === 'loading' || status === 'error') {
      merged.push(old)
      continue
    }
    const seenAt = typeof old.lastSeenAt === 'number' ? old.lastSeenAt : old.firstSeenAt
    if (now - seenAt > USAGE_ALERT_RESOLVED_RETENTION_MS) continue
    merged.push({ ...old, resolved: true })
  }
  merged.sort((a, b) => b.firstSeenAt - a.firstSeenAt || a.id.localeCompare(b.id))
  return merged
}

/**
 * Alerts worth a popup: ids the previous round did not know, and rows that
 * flipped from resolved history back to live. A resolved row is never new.
 */
export function newAlertsFor(
  previous: readonly UsageAlertItem[],
  current: readonly UsageAlertItem[]
): UsageAlertItem[] {
  const before = new Map<string, boolean>()
  for (const item of previous) before.set(item.id, item.resolved === true)
  return current.filter((alert) => {
    if (alert.resolved === true) return false
    const was = before.get(alert.id)
    if (was === undefined) return true
    return was === true
  })
}

/**
 * Id of the "window restored" announcement for one window and one reset point.
 * Carrying `resetsAt` makes every reset its own event: the same reset point is
 * announced once however often the timer is rebuilt, and a window that fills up
 * again announces the next reset separately.
 */
export function restoredAlertId(accountKey: string, metricId: string, resetsAt: number): string {
  return `${accountKey}:window-restored:${metricId}:${resetsAt}`
}

/** Live unread count; resolved history never inflates the badge. */
export function unreadCount(items: readonly UsageAlertItem[]): number {
  let count = 0
  for (const item of items) if (!item.read && item.resolved !== true) count += 1
  return count
}

export function markAllRead(items: readonly UsageAlertItem[]): UsageAlertItem[] {
  return items.map((a) => (a.read ? a : { ...a, read: true }))
}

export function markRead(items: readonly UsageAlertItem[], id: string): UsageAlertItem[] {
  return items.map((a) => (a.id === id && !a.read ? { ...a, read: true } : a))
}

/** Mark a batch of ids read in one pass (callers persist the result). */
export function markReadMany(items: readonly UsageAlertItem[], ids: readonly string[]): UsageAlertItem[] {
  const idSet = new Set(ids)
  return items.map((a) => (idSet.has(a.id) && !a.read ? { ...a, read: true } : a))
}

/** Order-preserving read/mark helper shared by the IPC handler and the store. */
export function applyMarkRead(
  items: readonly UsageAlertItem[],
  target: string | 'all'
): UsageAlertItem[] {
  return target === 'all' ? markAllRead(items) : markRead(items, target)
}

/** Account id -> public key, index numbered per provider (list order). */
function keyById(accounts: readonly AlertAccountLike[]): Map<string, string> {
  const counts = new Map<string, number>()
  const map = new Map<string, string>()
  for (const account of accounts) {
    const index = counts.get(account.providerId) ?? 0
    counts.set(account.providerId, index + 1)
    map.set(account.id, usageAlertAccountKey(account.providerId, index))
  }
  return map
}

/**
 * How the public account keys moved between two account lists. `renames` maps
 * an old key to the key the same stable account id occupies now; `removed`
 * lists the keys whose account disappeared.
 */
export interface UsageAccountKeyChange {
  renames: Record<string, string>
  removed: string[]
}

/**
 * Compare two account lists by their immutable ids and report key movement.
 * Deleting an account shifts every later sibling of the same provider down one
 * index; without this pass those siblings would inherit the deleted account's
 * cached result, alerts, read state and plan position.
 */
export function computeAccountKeyRenames(
  before: readonly AlertAccountLike[],
  after: readonly AlertAccountLike[]
): UsageAccountKeyChange {
  const beforeKeys = keyById(before)
  const afterKeys = keyById(after)
  const renames: Record<string, string> = {}
  const removed: string[] = []
  for (const [id, key] of beforeKeys) {
    const next = afterKeys.get(id)
    if (next === undefined) removed.push(key)
    else if (next !== key) renames[key] = next
  }
  return { renames, removed }
}

/**
 * Apply a key change to stored alert rows, in two stages so a key freed by a
 * deleted account cannot inherit its history:
 *
 *  1. rows owned by a removed key are dropped (the account is gone; its key is
 *     about to be reused by a survivor), everything else is rewritten to its
 *     new key;
 *  2. rows are de-duplicated by id, with rewritten (survivor) rows winning over
 *     untouched stale ones.
 */
export function remapAlertItems(
  items: readonly UsageAlertItem[],
  change: UsageAccountKeyChange
): UsageAlertItem[] {
  const removed = new Set(change.removed)
  const froms = Object.keys(change.renames)
  const ownerOf = (id: string): string | undefined =>
    froms.find((from) => id.startsWith(`${from}:`))
  const out = new Map<string, UsageAlertItem>()
  const survivors: UsageAlertItem[] = []

  for (const item of items) {
    const from = ownerOf(item.id)
    const oldKey = from ?? item.accountKey
    if (removed.has(oldKey)) continue
    if (from === undefined) {
      if (!out.has(item.id)) out.set(item.id, item)
      continue
    }
    const nextKey = change.renames[from]
    survivors.push({
      ...item,
      id: `${nextKey}:${item.id.slice(from.length + 1)}`,
      ...(item.accountKey === from ? { accountKey: nextKey } : {})
    })
  }
  for (const item of survivors) out.set(item.id, item)
  return [...out.values()].sort((a, b) => b.firstSeenAt - a.firstSeenAt || a.id.localeCompare(b.id))
}

/** Apply a key change to the cached result map (survivor values win). */
export function remapResults<T>(
  results: Record<string, T>,
  change: UsageAccountKeyChange
): Record<string, T> {
  const removed = new Set(change.removed)
  const out: Record<string, T> = {}
  for (const [key, value] of Object.entries(results)) {
    if (removed.has(key)) continue
    if (change.renames[key] !== undefined) continue
    out[key] = value
  }
  for (const [key, value] of Object.entries(results)) {
    const next = change.renames[key]
    if (next !== undefined) out[next] = value
  }
  return out
}

/** Apply a key change to the persisted plan order (dedupe keeps first slot). */
export function remapPlanOrder(order: readonly string[], change: UsageAccountKeyChange): string[] {
  const removed = new Set(change.removed)
  const out: string[] = []
  const seen = new Set<string>()
  for (const key of order) {
    if (removed.has(key)) continue
    const next = change.renames[key] ?? key
    if (seen.has(next)) continue
    seen.add(next)
    out.push(next)
  }
  return out
}
