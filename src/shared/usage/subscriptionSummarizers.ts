/**
 * Subscription-card summarizers (P7a): one pure decoder per vendor payload,
 * plus the canonical view every card renders and the alert normalizer reads.
 *
 * PURE module: no Node, no Electron, no imports — including no i18n dict. Window
 * names travel as stable keys (`fiveHour`, `weekly`, `factoryCoreWeekly`, …) and
 * the renderer resolves them through its own dictionary; a server-provided name
 * (Claude's scoped-limit label, a Cursor plan name) rides along as raw text.
 * That keeps one parser for the card and the alert engine, and makes a locale
 * switch a render concern instead of a re-probe.
 *
 * Every summarizer is total: malformed input yields an unavailable view, never a
 * thrown error and never a fabricated 0%.
 */

/** A window's display name: a key the renderer translates, or raw vendor text. */
export interface SubscriptionWindowView {
  /** Stable id inside its card (`fiveHour`, `primary`, `cursorTotal`, …) */
  id: string
  /** i18n key inside the card's dictionary section (e.g. `fiveHour`) */
  labelKey: string
  /** Numeric parameter for `hoursLabel` / `daysLabel` style keys */
  labelValue?: number
  /** Raw label when the vendor supplied it (Claude scoped limits) */
  labelText?: string
  /** Used percentage 0-100 */
  percent: number
  /** Epoch ms when the window resets, null when the payload omits it */
  resetsAt: number | null
  /** True when the source reports a REMAINING share (Antigravity) */
  remaining?: boolean
  /** Antigravity only: which pool the bucket belongs to */
  groupId?: string
}

export interface SubscriptionBalanceView {
  id: string
  kind: 'credits' | 'wallet' | 'spend-limit'
  labelKey: string
  /** Amount in `currency` (or credits when currency is null) */
  amount: number | null
  currency: string | null
  unlimited?: boolean
  reached?: boolean
}

/** The canonical card view: everything a card paints, no locale bound. */
export interface SubscriptionCardView {
  available: boolean
  reason: string | null
  /** Plan/tier label as the vendor names it; null when absent */
  plan: string | null
  windows: SubscriptionWindowView[]
  balances: SubscriptionBalanceView[]
  /** Banked reset credits (Codex, Grok) */
  resetCredits: { count: number; expiresAt: number | null } | null
  /** Subscription expiry the payload reported */
  expiresAt: number | null
  /** Probe diagnostic (counts / flag names only) */
  detail: string | null
  /** Antigravity: `false` proves the client is installed no more */
  installed: boolean | null
  /** Windsurf: the reading comes from a cache that only moves on IDE launch */
  stale: boolean
}

function emptyView(reason: string | null = null): SubscriptionCardView {
  return {
    available: false,
    reason,
    plan: null,
    windows: [],
    balances: [],
    resetCredits: null,
    expiresAt: null,
    detail: null,
    installed: null,
    stale: false
  }
}

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value))
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function intOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  return null
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function objOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Epoch seconds, epoch ms or an ISO stamp → epoch ms; null when unusable. */
function toEpochMs(value: unknown): number | null {
  if (typeof value === 'string' && !/^\s*\d+(\.\d+)?\s*$/.test(value)) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  const n = num(value)
  if (n == null) return null
  return n < 1e12 ? n * 1000 : n
}

function isoToMs(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null
  if (/^\d+$/.test(value.trim())) {
    const ms = Number(value.trim())
    return Number.isFinite(ms) ? ms : null
  }
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

interface RawOutcome {
  available: boolean
  body?: string
  reason?: string
  detail?: string
  installed?: boolean | null
}

/** Parse `body` into an object; null when absent/unparsable/not an object. */
function parseBody(raw: RawOutcome): Record<string, unknown> | null {
  if (!raw.available || typeof raw.body !== 'string' || raw.body === '') return null
  try {
    return objOf(JSON.parse(raw.body))
  } catch {
    return null
  }
}

// ===== Codex =====

export interface CodexWindowVM {
  windowSeconds: number
  percent: number
  resetsAt: number | null
}

export interface CodexCreditsVM {
  unlimited: boolean
  balance: number | null
}

export interface CodexSpendLimitVM {
  percent: number | null
  reached: boolean
}

export interface CodexQuotaVM {
  available: boolean
  reason: string | null
  primary: CodexWindowVM | null
  secondary: CodexWindowVM | null
  plan: string | null
  credits: CodexCreditsVM | null
  resetCredits: number | null
  resetCreditsExpiry: number | null
  individualLimit: CodexSpendLimitVM | null
}

/** Map the endpoint's window length to a label key (the renderer translates). */
export function codexWindowKey(seconds: number): { key: string; value?: number } {
  if (seconds === 18000) return { key: 'rolling' }
  if (seconds === 604800) return { key: 'weekly' }
  if (seconds === 2592000) return { key: 'monthly' }
  if (seconds <= 0) return { key: 'generic' }
  const hours = Math.round(seconds / 3600)
  if (hours < 48) return { key: 'hoursLabel', value: hours }
  return { key: 'daysLabel', value: Math.round(seconds / 86400) }
}

function parseCodexWindow(raw: unknown): CodexWindowVM | null {
  const w = objOf(raw)
  if (!w) return null
  const percent = num(w.used_percent) ?? num(w.usedPercent)
  if (percent == null) return null
  const seconds = num(w.limit_window_seconds) ?? num(w.limitWindowSeconds) ?? 0
  return {
    windowSeconds: seconds,
    percent,
    resetsAt: toEpochMs(w.reset_at ?? w.resetAt ?? w.resets_at)
  }
}

function parseCodexCredits(raw: unknown): CodexCreditsVM | null {
  const c = objOf(raw)
  if (!c) return null
  const unlimited = c.unlimited === true
  const balance = num(c.balance)
  if (!unlimited && balance == null) return null
  return { unlimited, balance }
}

function parseCodexSpendLimit(raw: unknown, parentReached: unknown): CodexSpendLimitVM | null {
  const limit = objOf(raw)
  if (!limit) return null
  const percent = num(limit.used_percent) ?? num(limit.percent)
  const reached = limit.reached === true || parentReached === true
  if (percent == null && !reached) return null
  return { percent, reached }
}

export function summarizeCodexQuota(raw: RawOutcome): CodexQuotaVM {
  const empty: CodexQuotaVM = {
    available: false,
    reason: raw.reason ?? null,
    primary: null,
    secondary: null,
    plan: null,
    credits: null,
    resetCredits: null,
    resetCreditsExpiry: null,
    individualLimit: null
  }
  const parsed = parseBody(raw)
  if (!parsed) return { ...empty, reason: raw.available ? 'malformed-body' : empty.reason }
  const rateLimit = objOf(parsed.rate_limit)
  const primary = parseCodexWindow(rateLimit?.primary_window)
  const secondary = parseCodexWindow(rateLimit?.secondary_window)
  const resetRaw = objOf(parsed.rate_limit_reset_credits)
  const resetCount = intOf(resetRaw?.available_count)
  const spend = objOf(parsed.spend_control)
  const available = primary != null || secondary != null
  return {
    available,
    reason: available ? null : 'malformed-body',
    primary,
    secondary,
    plan: str(parsed.plan_type),
    credits: parseCodexCredits(parsed.credits),
    resetCredits: resetCount != null && resetCount > 0 ? resetCount : null,
    resetCreditsExpiry: toEpochMs(resetRaw?.expiresAtMs),
    individualLimit: parseCodexSpendLimit(spend?.individual_limit, spend?.reached)
  }
}

// ===== Claude =====

export type ClaudeWindowId = 'fiveHour' | 'sevenDay' | 'sevenDayOpus' | 'sevenDaySonnet'

export interface ClaudeWindowVM {
  id: ClaudeWindowId
  percent: number
  resetsAt: number | null
}

export interface ClaudeScopedWindowVM {
  label: string
  percent: number
  resetsAt: number | null
}

export interface ClaudeQuotaVM {
  available: boolean
  reason: string | null
  windows: ClaudeWindowVM[]
  scoped: ClaudeScopedWindowVM[]
}

const CLAUDE_WINDOWS: ReadonlyArray<{ key: string; id: ClaudeWindowId }> = [
  { key: 'five_hour', id: 'fiveHour' },
  { key: 'seven_day', id: 'sevenDay' },
  { key: 'seven_day_opus', id: 'sevenDayOpus' },
  { key: 'seven_day_sonnet', id: 'sevenDaySonnet' }
]

function parseClaudeWindow(raw: unknown): { percent: number; resetsAt: number | null } | null {
  const w = objOf(raw)
  if (!w) return null
  const utilization = num(w.utilization)
  if (utilization == null) return null
  return {
    percent: utilization,
    resetsAt: typeof w.resets_at === 'string' ? isoToMs(w.resets_at) : toEpochMs(w.resets_at)
  }
}

function parseClaudeScoped(raw: unknown): ClaudeScopedWindowVM | null {
  const limit = objOf(raw)
  if (!limit) return null
  const percent = num(limit.percent) ?? num(limit.utilization)
  if (percent == null) return null
  const model = objOf(objOf(limit.scope)?.model)
  const label = str(model?.display_name) ?? str(model?.displayName) ?? str(limit.kind)
  if (label == null) return null
  return {
    label,
    percent,
    resetsAt: typeof limit.resets_at === 'string' ? isoToMs(limit.resets_at) : toEpochMs(limit.resets_at)
  }
}

export function summarizeClaudeQuota(raw: RawOutcome): ClaudeQuotaVM {
  const empty: ClaudeQuotaVM = { available: false, reason: raw.reason ?? null, windows: [], scoped: [] }
  const parsed = parseBody(raw)
  if (!parsed) return { ...empty, reason: raw.available ? 'malformed-body' : empty.reason }
  const windows: ClaudeWindowVM[] = []
  for (const { key, id } of CLAUDE_WINDOWS) {
    const view = parseClaudeWindow(parsed[key])
    if (view) windows.push({ id, ...view })
  }
  // One row per model, keeping the tightest reading when the payload repeats it.
  const byLabel = new Map<string, ClaudeScopedWindowVM>()
  for (const item of Array.isArray(parsed.limits) ? parsed.limits : []) {
    const scoped = parseClaudeScoped(item)
    if (!scoped) continue
    const previous = byLabel.get(scoped.label)
    if (!previous || scoped.percent > previous.percent) byLabel.set(scoped.label, scoped)
  }
  const scoped = [...byLabel.values()]
  const available = windows.length > 0 || scoped.length > 0
  return { available, reason: available ? null : 'malformed-body', windows, scoped }
}

// ===== Gemini =====

export type GeminiGroupId = 'pro' | 'flash' | 'flashLite'

export interface GeminiGroupVM {
  id: GeminiGroupId
  percent: number
  resetsAt: number | null
}

export interface GeminiQuotaVM {
  available: boolean
  reason: string | null
  groups: GeminiGroupVM[]
}

function classifyGeminiModel(modelId: unknown): GeminiGroupId | null {
  if (typeof modelId !== 'string') return null
  if (modelId.includes('flash-lite')) return 'flashLite'
  if (modelId.includes('flash')) return 'flash'
  if (modelId.includes('pro')) return 'pro'
  return null
}

const GEMINI_ORDER: ReadonlyArray<GeminiGroupId> = ['pro', 'flash', 'flashLite']

export function summarizeGeminiQuota(raw: RawOutcome): GeminiQuotaVM {
  const empty: GeminiQuotaVM = { available: false, reason: raw.reason ?? null, groups: [] }
  const parsed = parseBody(raw)
  if (!parsed) return { ...empty, reason: raw.available ? 'malformed-body' : empty.reason }
  const worst = new Map<GeminiGroupId, { fraction: number; resetsAt: number | null }>()
  for (const item of Array.isArray(parsed.buckets) ? parsed.buckets : []) {
    const bucket = objOf(item)
    if (!bucket) continue
    const group = classifyGeminiModel(bucket.modelId)
    const fraction = num(bucket.remainingFraction)
    if (!group || fraction == null) continue
    const clamped = Math.min(1, Math.max(0, fraction))
    const current = worst.get(group)
    if (!current || clamped < current.fraction) {
      worst.set(group, {
        fraction: clamped,
        resetsAt: typeof bucket.resetTime === 'string' ? isoToMs(bucket.resetTime) : toEpochMs(bucket.resetTime)
      })
    }
  }
  const groups: GeminiGroupVM[] = [...worst.entries()]
    .map(([id, d]) => ({ id, percent: (1 - d.fraction) * 100, resetsAt: d.resetsAt }))
    .sort((a, b) => GEMINI_ORDER.indexOf(a.id) - GEMINI_ORDER.indexOf(b.id))
  return { available: groups.length > 0, reason: groups.length > 0 ? null : 'malformed-body', groups }
}

// ===== Grok =====

export interface GrokQuotaVM {
  available: boolean
  reason: string | null
  percent: number
  resetsAt: number | null
  plan: string | null
  remainingResets: number | null
  resetsExpireAt: number | null
}

export function summarizeGrokQuota(raw: RawOutcome): GrokQuotaVM {
  const empty: GrokQuotaVM = {
    available: false,
    reason: raw.reason ?? null,
    percent: 0,
    resetsAt: null,
    plan: null,
    remainingResets: null,
    resetsExpireAt: null
  }
  const parsed = parseBody(raw)
  if (!parsed) return { ...empty, reason: raw.available ? 'malformed-body' : empty.reason }
  const percent = num(parsed.percent)
  if (percent == null) return { ...empty, reason: 'malformed-body' }
  return {
    available: true,
    reason: null,
    percent: clampPct(percent),
    resetsAt: toEpochMs(parsed.resetsAt),
    plan: str(parsed.plan),
    remainingResets: num(parsed.remainingResets),
    resetsExpireAt: toEpochMs(parsed.resetsExpireAt)
  }
}

// ===== Trae (CN + Intl share one shape) =====

export interface TraePackVM {
  name: string
  credits: number | null
  resetsAt: number | null
}

export interface TraeQuotaVM {
  available: boolean
  reason: string | null
  percent: number
  consumed: number
  total: number
  resetsAt: number | null
  plan: string | null
  packs: TraePackVM[]
  /** Unit the numbers are denominated in (`credits` / `USD`) */
  unit: string
}

export function summarizeTraeQuota(raw: RawOutcome): TraeQuotaVM {
  const empty = (reason: string | null): TraeQuotaVM => ({
    available: false,
    reason,
    percent: 0,
    consumed: 0,
    total: 0,
    resetsAt: null,
    plan: null,
    packs: [],
    unit: 'credits'
  })
  const parsed = parseBody(raw)
  if (!parsed) return empty(raw.available ? 'malformed-body' : (raw.reason ?? 'unavailable'))
  const percent = num(parsed.percent)
  const consumed = num(parsed.consumed)
  const total = num(parsed.total)
  if (percent == null || consumed == null || total == null) return empty('malformed-body')
  const packs: TraePackVM[] = []
  for (const item of Array.isArray(parsed.packs) ? parsed.packs : []) {
    const pack = objOf(item)
    if (!pack) continue
    const name = str(pack.name)
    if (name == null) continue
    packs.push({ name, credits: num(pack.credits), resetsAt: toEpochMs(pack.resetsAt) })
  }
  return {
    available: true,
    reason: null,
    percent: clampPct(percent),
    consumed,
    total,
    resetsAt: toEpochMs(parsed.resetsAt),
    plan: str(parsed.plan),
    packs,
    unit: str(parsed.unit) ?? 'credits'
  }
}

// ===== Kimi =====

export type KimiWindowId = 'fiveHour' | 'weekly' | 'monthTotal' | 'monthCode' | 'other'

const KIMI_IDS: readonly KimiWindowId[] = ['fiveHour', 'weekly', 'monthTotal', 'monthCode', 'other']
const KIMI_ORDER: Record<KimiWindowId, number> = {
  fiveHour: 0,
  weekly: 1,
  monthTotal: 2,
  monthCode: 3,
  other: 4
}

export interface KimiWindowVM {
  id: KimiWindowId
  percent: number
  resetsAt: number | null
}

export interface KimiWalletVM {
  remaining: number | null
  total: number | null
  used: number | null
  currency: string | null
}

export interface KimiQuotaVM {
  available: boolean
  reason: string | null
  windows: KimiWindowVM[]
  wallet: KimiWalletVM | null
}

function parseKimiWindow(raw: unknown): KimiWindowVM | null {
  const w = objOf(raw)
  if (!w) return null
  const percent = num(w.percent)
  if (percent == null) return null
  const id = typeof w.id === 'string' && (KIMI_IDS as readonly string[]).includes(w.id) ? (w.id as KimiWindowId) : 'other'
  return { id, percent: clampPct(percent), resetsAt: toEpochMs(w.resetsAt) }
}

function parseKimiWallet(raw: unknown): KimiWalletVM | null {
  const w = objOf(raw)
  if (!w) return null
  const wallet: KimiWalletVM = {
    remaining: num(w.remaining),
    total: num(w.total),
    used: num(w.used),
    currency: str(w.currency)
  }
  if (wallet.remaining == null && wallet.total == null && wallet.used == null) return null
  return wallet
}

export function summarizeKimiQuota(raw: RawOutcome): KimiQuotaVM {
  const empty = (reason: string | null): KimiQuotaVM => ({ available: false, reason, windows: [], wallet: null })
  const parsed = parseBody(raw)
  if (!parsed) return empty(raw.available ? 'malformed-body' : (raw.reason ?? null))
  if (!Array.isArray(parsed.windows)) return empty('malformed-body')
  const windows: KimiWindowVM[] = []
  for (const item of parsed.windows) {
    const w = parseKimiWindow(item)
    if (w) windows.push(w)
  }
  if (windows.length === 0) return empty('malformed-body')
  windows.sort((a, b) => KIMI_ORDER[a.id] - KIMI_ORDER[b.id])
  return { available: true, reason: null, windows, wallet: parseKimiWallet(parsed.wallet) }
}

// ===== Antigravity (three flavours, one payload shape) =====

export type AntigravityWindowId = 'weekly' | 'fiveHour' | 'other'
export type AntigravityGroupId = 'gemini' | 'thirdParty' | 'other'

export interface AntigravityBucketVM {
  id: string
  window: AntigravityWindowId
  /** Remaining allowance 0-100 (the service reports remaining, not used) */
  remainingPct: number
  resetsAt: number | null
  note: string | null
}

export interface AntigravityGroupVM {
  id: AntigravityGroupId
  serverName: string
  buckets: AntigravityBucketVM[]
}

export interface AntigravityQuotaVM {
  available: boolean
  reason: string | null
  groups: AntigravityGroupVM[]
  installed: boolean | null
}

function antigravityWindowId(raw: unknown): AntigravityWindowId {
  const value = typeof raw === 'string' ? raw.toLowerCase() : ''
  if (value === 'weekly' || value.includes('week') || value.includes('7d')) return 'weekly'
  if (value === '5h' || value.includes('5h') || value.includes('five')) return 'fiveHour'
  return 'other'
}

function antigravityGroupId(serverName: string, buckets: unknown[]): AntigravityGroupId {
  const ids = buckets
    .map((b) => (objOf(b)?.bucketId as string | undefined)?.toLowerCase() ?? '')
    .join(' ')
  if (ids.includes('gemini')) return 'gemini'
  if (ids.includes('3p') || ids.includes('third')) return 'thirdParty'
  const name = serverName.toLowerCase()
  if (name.includes('gemini')) return 'gemini'
  if (name.includes('claude') || name.includes('gpt')) return 'thirdParty'
  return 'other'
}

function readAntigravityBucket(raw: unknown): AntigravityBucketVM | null {
  const bucket = objOf(raw)
  if (!bucket) return null
  if (bucket.disabled === true) return null
  // The service omits remainingFraction once the allowance is exhausted, so a
  // missing fraction reads as 0% left, not "no data".
  const fraction = num(bucket.remainingFraction) ?? 0
  return {
    id: str(bucket.bucketId) ?? 'bucket',
    window: antigravityWindowId(bucket.window),
    remainingPct: Math.max(0, Math.min(100, fraction * 100)),
    resetsAt: typeof bucket.resetTime === 'string' ? isoToMs(bucket.resetTime) : toEpochMs(bucket.resetTime),
    note: str(bucket.description)
  }
}

function readAntigravityGroup(raw: unknown): AntigravityGroupVM | null {
  const group = objOf(raw)
  if (!group) return null
  const serverName = typeof group.displayName === 'string' ? group.displayName : ''
  const rawBuckets = Array.isArray(group.buckets) ? group.buckets : []
  const buckets: AntigravityBucketVM[] = []
  for (const item of rawBuckets) {
    const bucket = readAntigravityBucket(item)
    if (bucket) buckets.push(bucket)
  }
  if (buckets.length === 0) return null
  return { id: antigravityGroupId(serverName, rawBuckets), serverName, buckets }
}

/** Pull the groups array out of the envelope's known nesting locations. */
function extractAntigravityGroups(root: unknown): unknown[] | null {
  const obj = objOf(root)
  if (!obj) return null
  if (Array.isArray(obj.groups)) return obj.groups
  for (const key of ['response', 'summary']) {
    const inner = objOf(obj[key])
    if (inner && Array.isArray(inner.groups)) return inner.groups
  }
  return null
}

/** Only an explicit `false` claims the client is gone. */
function readInstalled(raw: unknown): boolean | null {
  return raw === false ? false : raw === true ? true : null
}

export function summarizeAntigravityQuota(raw: RawOutcome): AntigravityQuotaVM {
  const installed = readInstalled(raw.installed)
  const empty = (reason: string | null): AntigravityQuotaVM => ({
    available: false,
    reason,
    groups: [],
    installed
  })
  if (!raw.available) return empty(raw.reason ?? 'unavailable')
  if (typeof raw.body !== 'string' || raw.body === '') return empty('empty-body')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.body)
  } catch {
    return empty('bad-json')
  }
  const rawGroups = extractAntigravityGroups(parsed)
  if (rawGroups == null) return empty('no-groups')
  const groups: AntigravityGroupVM[] = []
  for (const item of rawGroups) {
    const group = readAntigravityGroup(item)
    if (group) groups.push(group)
  }
  if (groups.length === 0) return empty('no-buckets')
  return { available: true, reason: null, groups, installed }
}

// ===== Local plans (Cursor / Copilot) =====

export type LocalPlanWindowId =
  | 'cursorTotal'
  | 'cursorAuto'
  | 'cursorApi'
  | 'copilotPremium'
  | 'copilotChat'

export interface LocalPlanWindowVM {
  id: string
  percent: number
  resetsAt: number | null
}

export interface LocalPlanQuotaVM {
  available: boolean
  plan: string | null
  reason: string | null
  windows: LocalPlanWindowVM[]
  topUpCredits?: number | null
  creditBalance?: { remainingUsd: number; expiresAt: number | null } | null
  stale?: boolean
  detail?: string | null
}

function localPlanUnavailable(reason: string | null): LocalPlanQuotaVM {
  return { available: false, plan: null, reason, windows: [] }
}

export function summarizeCursorQuota(raw: RawOutcome): LocalPlanQuotaVM {
  const parsed = parseBody(raw)
  if (!parsed) return localPlanUnavailable(raw.available ? 'malformed-body' : (raw.reason ?? null))
  const resetsAt = isoToMs(parsed.billingCycleEnd ?? parsed.billing_cycle_end)
  const snake = objOf(objOf(parsed.individual_usage)?.plan)
  const camel = objOf(objOf(parsed.individualUsage)?.plan)
  const period = objOf(parsed.planUsage)

  let rows: Array<[string, unknown]>
  const periodTotal = period ? num(period.totalPercentUsed) : null
  const periodAuto = period ? num(period.autoPercentUsed) : null
  if (periodTotal != null || periodAuto != null) {
    rows = []
    if (periodTotal != null) rows.push(['cursorTotal', periodTotal])
    if (periodAuto != null && periodAuto !== periodTotal) rows.push(['cursorAuto', periodAuto])
  } else {
    rows = [
      ['cursorTotal', camel?.totalPercentUsed ?? snake?.total_percent_used],
      ['cursorAuto', camel?.autoPercentUsed ?? snake?.auto_percent_used],
      ['cursorApi', camel?.apiPercentUsed ?? snake?.api_percent_used]
    ]
  }
  const unlimited = parsed.isUnlimited === true || parsed.is_unlimited === true
  const windows: LocalPlanWindowVM[] = []
  for (const [id, value] of rows) {
    const used = num(value)
    if (used == null) continue
    windows.push({ id, percent: unlimited ? 0 : clampPct(used), resetsAt })
  }
  if (windows.length === 0) return localPlanUnavailable('no-windows')
  const grant = Array.isArray(parsed.creditGrants)
    ? parsed.creditGrants
        .map((item) => objOf(item))
        .find((item): item is Record<string, unknown> => item != null && num(item.remainingUsd) != null)
    : undefined
  const creditBalance = grant
    ? { remainingUsd: num(grant.remainingUsd) as number, expiresAt: toEpochMs(grant.expiresAt) }
    : null
  return {
    available: true,
    plan: str(parsed.cursorPlanName),
    reason: null,
    windows,
    creditBalance
  }
}

export function summarizeCopilotQuota(raw: RawOutcome): LocalPlanQuotaVM {
  const parsed = parseBody(raw)
  if (!parsed) return localPlanUnavailable(raw.available ? 'malformed-body' : (raw.reason ?? null))
  const resetsAt = isoToMs(parsed.quota_reset_date)
  const snapshots = objOf(parsed.quota_snapshots)
  const rows: Array<[string, unknown]> = [
    ['copilotPremium', objOf(snapshots?.premium_interactions)?.percent_remaining],
    ['copilotChat', objOf(snapshots?.chat)?.percent_remaining]
  ]
  const windows: LocalPlanWindowVM[] = []
  for (const [id, value] of rows) {
    const left = num(value)
    if (left == null) continue
    windows.push({ id, percent: clampPct(100 - left), resetsAt })
  }
  if (windows.length === 0) return localPlanUnavailable('no-windows')
  return { available: true, plan: str(parsed.copilot_plan), reason: null, windows }
}

// ===== Session-shaped cards (Cline / JetBrains / Windsurf / Kiro / Kilo / Ali) =====

const SESSION_WINDOW_IDS = new Set<string>([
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
  'aliMonthly'
])

export function summarizeSessionQuota(raw: RawOutcome): LocalPlanQuotaVM {
  const detail = raw.detail ?? null
  const parsed = parseBody(raw)
  if (!parsed) {
    return { ...localPlanUnavailable(raw.available ? 'parse-failed' : (raw.reason ?? null)), detail }
  }
  const plan = typeof parsed.plan === 'string' && parsed.plan.trim() !== '' ? parsed.plan.trim().slice(0, 80) : null
  const windows: LocalPlanWindowVM[] = []
  for (const item of Array.isArray(parsed.windows) ? parsed.windows : []) {
    const w = objOf(item)
    if (!w) continue
    const id = w.id
    if (typeof id !== 'string' || !SESSION_WINDOW_IDS.has(id)) continue
    const percent = num(w.percent)
    if (percent == null) continue
    windows.push({ id, percent: clampPct(percent), resetsAt: toEpochMs(w.resetsAt) })
  }
  const topUp = num(parsed.topUpCredits)
  const topUpCredits = topUp != null && topUp >= 0 ? topUp : null
  if (windows.length === 0 && topUpCredits == null) return { ...localPlanUnavailable('parse-failed'), detail }
  return {
    available: true,
    plan,
    reason: null,
    windows,
    topUpCredits,
    stale: parsed.stale === true,
    detail
  }
}

// ===== Qoder =====

export interface QoderQuotaVM {
  available: boolean
  reason: string | null
  used: number | null
  total: number | null
  remaining: number | null
  percent: number
  exhausted: boolean
  userType: string | null
  unit: string
}

export function summarizeQoderQuota(raw: RawOutcome): QoderQuotaVM {
  const base: QoderQuotaVM = {
    available: false,
    reason: raw.reason ?? null,
    used: null,
    total: null,
    remaining: null,
    percent: 0,
    exhausted: false,
    userType: null,
    unit: 'credits'
  }
  const parsed = parseBody(raw)
  if (!parsed) return { ...base, reason: raw.available ? 'malformed-body' : base.reason }
  const percent = num(parsed.percent)
  return {
    available: true,
    reason: null,
    percent: percent == null ? 0 : clampPct(percent),
    used: num(parsed.used),
    total: num(parsed.total),
    remaining: num(parsed.remaining),
    exhausted: parsed.isQuotaExceeded === true,
    userType: str(parsed.userType),
    unit: str(parsed.unit) ?? 'credits'
  }
}

// ===== Factory =====

const FACTORY_IDS: readonly string[] = [
  'factoryFiveHour',
  'factoryWeekly',
  'factoryMonthly',
  'factoryCoreFiveHour',
  'factoryCoreWeekly',
  'factoryCoreMonthly',
  'factoryStandard',
  'factoryPremium'
]

export interface FactoryWindowVM {
  id: string
  percent: number
  resetsAt: number | null
}

export interface FactoryQuotaVM {
  available: boolean
  reason: string | null
  plan: string | null
  windows: FactoryWindowVM[]
  topUpCredits: number | null
}

export function summarizeFactoryQuota(raw: RawOutcome): FactoryQuotaVM {
  const parsed = parseBody(raw)
  if (!parsed) {
    return {
      available: false,
      reason: raw.available ? 'malformed-body' : (raw.reason ?? null),
      plan: null,
      windows: [],
      topUpCredits: null
    }
  }
  const windows: FactoryWindowVM[] = []
  for (const item of Array.isArray(parsed.windows) ? parsed.windows : []) {
    const w = objOf(item)
    if (!w) continue
    const percent = num(w.percent)
    if (percent == null) continue
    windows.push({
      id: typeof w.id === 'string' && FACTORY_IDS.includes(w.id) ? w.id : 'other',
      percent: clampPct(percent),
      resetsAt: toEpochMs(w.resetsAt)
    })
  }
  if (windows.length === 0) {
    return {
      available: false,
      reason: 'malformed-body',
      plan: null,
      windows: [],
      topUpCredits: null
    }
  }
  const topUp = num(parsed.topUpCredits)
  return {
    available: true,
    reason: null,
    plan: str(parsed.plan),
    windows,
    topUpCredits: topUp != null && topUp >= 0 ? topUp : null
  }
}

// ===== Devin =====

const DEVIN_IDS: readonly string[] = ['devinDaily', 'devinWeekly']

export interface DevinWindowVM {
  id: string
  percent: number
  resetsAt: number | null
}

export interface DevinQuotaVM {
  available: boolean
  reason: string | null
  plan: string | null
  windows: DevinWindowVM[]
}

export function summarizeDevinQuota(raw: RawOutcome): DevinQuotaVM {
  const parsed = parseBody(raw)
  if (!parsed) {
    return { available: false, reason: raw.available ? 'malformed-body' : (raw.reason ?? null), plan: null, windows: [] }
  }
  const windows: DevinWindowVM[] = []
  for (const item of Array.isArray(parsed.windows) ? parsed.windows : []) {
    const w = objOf(item)
    if (!w) continue
    const percent = num(w.percent)
    if (percent == null) continue
    windows.push({
      id: typeof w.id === 'string' && DEVIN_IDS.includes(w.id) ? w.id : 'other',
      percent: clampPct(percent),
      resetsAt: toEpochMs(w.resetsAt)
    })
  }
  if (windows.length === 0) {
    return { available: false, reason: 'malformed-body', plan: null, windows: [] }
  }
  return { available: true, reason: null, plan: str(parsed.plan), windows }
}

// ===== Amp =====

const AMP_IDS: readonly string[] = ['ampFree', 'ampSubscriptionOther', 'ampSubscriptionOrb']

export interface AmpMeterVM {
  id: string
  percent: number
  resetsAt: number | null
}

export interface AmpQuotaVM {
  available: boolean
  reason: string | null
  plan: string | null
  meters: AmpMeterVM[]
  individualCredits: number | null
  workspaceCredits: number | null
}

export function summarizeAmpQuota(raw: RawOutcome): AmpQuotaVM {
  const unavailable: AmpQuotaVM = {
    available: false,
    reason: raw.reason ?? null,
    plan: null,
    meters: [],
    individualCredits: null,
    workspaceCredits: null
  }
  const parsed = parseBody(raw)
  if (!parsed) return { ...unavailable, reason: raw.available ? 'malformed-body' : unavailable.reason }
  const meters: AmpMeterVM[] = []
  for (const item of Array.isArray(parsed.windows) ? parsed.windows : []) {
    const w = objOf(item)
    if (!w) continue
    const percent = num(w.percent)
    if (percent == null) continue
    meters.push({
      id: typeof w.id === 'string' && AMP_IDS.includes(w.id) ? w.id : 'other',
      percent: clampPct(percent),
      resetsAt: toEpochMs(w.resetsAt)
    })
  }
  const usd = (value: unknown): number | null => {
    const n = num(value)
    return n != null && n >= 0 ? n : null
  }
  const individualCredits = usd(parsed.topUpCredits)
  const workspaceCredits = usd(parsed.workspaceCredits)
  if (meters.length === 0 && individualCredits == null && workspaceCredits == null) {
    return { ...unavailable, reason: 'malformed-body' }
  }
  return {
    available: true,
    reason: null,
    plan: str(parsed.plan),
    meters,
    individualCredits,
    workspaceCredits
  }
}

// ===== OpenDesign =====

export type OpendesignWindowId = 'fiveHour' | 'weekly' | 'other'

export interface OpendesignWindowVM {
  id: OpendesignWindowId
  percent: number
  resetsAt: number | null
}

export interface OpendesignQuotaVM {
  available: boolean
  reason: string | null
  windows: OpendesignWindowVM[]
  walletUsd: number | null
}

export function summarizeOpendesignQuota(raw: RawOutcome): OpendesignQuotaVM {
  const unavailable: OpendesignQuotaVM = {
    available: false,
    reason: raw.reason ?? null,
    windows: [],
    walletUsd: null
  }
  const parsed = parseBody(raw)
  if (!parsed) return { ...unavailable, reason: raw.available ? 'malformed-body' : unavailable.reason }
  const windows: OpendesignWindowVM[] = []
  for (const item of Array.isArray(parsed.windows) ? parsed.windows : []) {
    const w = objOf(item)
    if (!w) continue
    const percent = num(w.percent)
    if (percent == null) continue
    if (w.id !== 'fiveHour' && w.id !== 'weekly' && w.id !== 'other') continue
    windows.push({ id: w.id, percent: clampPct(percent), resetsAt: toEpochMs(w.resetsAt) })
  }
  if (windows.length === 0) return { ...unavailable, reason: 'malformed-body' }
  return { available: true, reason: null, windows, walletUsd: num(parsed.walletUsd) }
}

// ===== Canonical view =====

function windowView(args: {
  id: string
  labelKey: string
  labelValue?: number
  labelText?: string
  percent: number
  resetsAt: number | null
  remaining?: boolean
  groupId?: string
}): SubscriptionWindowView {
  const view: SubscriptionWindowView = {
    id: args.id,
    labelKey: args.labelKey,
    percent: clampPct(args.percent),
    resetsAt: args.resetsAt
  }
  if (args.labelValue !== undefined) view.labelValue = args.labelValue
  if (args.labelText !== undefined) view.labelText = args.labelText
  if (args.remaining === true) view.remaining = true
  if (args.groupId !== undefined) view.groupId = args.groupId
  return view
}

/**
 * One card's probe outcome in the canonical view. `cardKey` decides which
 * summarizer runs; an unknown key is an unavailable view so a stale snapshot
 * slot from a future build cannot paint anything.
 */
export function summarizeSubscriptionCard(cardKey: string, raw: RawOutcome): SubscriptionCardView {
  const detail = raw.detail ?? null
  const installed = readInstalled(raw.installed)
  switch (cardKey) {
    case 'codex': {
      const vm = summarizeCodexQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      const windows: SubscriptionWindowView[] = []
      if (vm.primary) {
        const label = codexWindowKey(vm.primary.windowSeconds)
        windows.push(
          windowView({
            id: 'primary',
            labelKey: label.key,
            ...(label.value !== undefined ? { labelValue: label.value } : {}),
            percent: vm.primary.percent,
            resetsAt: vm.primary.resetsAt
          })
        )
      }
      if (vm.secondary) {
        const label = codexWindowKey(vm.secondary.windowSeconds)
        windows.push(
          windowView({
            id: 'secondary',
            labelKey: label.key,
            ...(label.value !== undefined ? { labelValue: label.value } : {}),
            percent: vm.secondary.percent,
            resetsAt: vm.secondary.resetsAt
          })
        )
      }
      const balances: SubscriptionBalanceView[] = []
      if (vm.credits) {
        balances.push({
          id: 'credits',
          kind: 'credits',
          labelKey: 'credits',
          amount: vm.credits.balance,
          currency: 'USD',
          unlimited: vm.credits.unlimited
        })
      }
      if (vm.individualLimit) {
        balances.push({
          id: 'individualLimit',
          kind: 'spend-limit',
          labelKey: 'spendLimit',
          amount: vm.individualLimit.percent,
          currency: null,
          reached: vm.individualLimit.reached
        })
      }
      return {
        available: true,
        reason: null,
        plan: vm.plan,
        windows,
        balances,
        resetCredits:
          vm.resetCredits != null ? { count: vm.resetCredits, expiresAt: vm.resetCreditsExpiry } : null,
        expiresAt: null,
        detail,
        installed,
        stale: false
      }
    }
    case 'claude': {
      const vm = summarizeClaudeQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      const windows = vm.windows.map((w) =>
        windowView({ id: w.id, labelKey: w.id, percent: w.percent, resetsAt: w.resetsAt })
      )
      for (const scoped of vm.scoped) {
        windows.push(
          windowView({
            id: `scoped-${scoped.label}`,
            labelKey: 'scoped',
            labelText: scoped.label,
            percent: scoped.percent,
            resetsAt: scoped.resetsAt
          })
        )
      }
      return { ...emptyView(null), available: true, windows, detail, installed }
    }
    case 'gemini': {
      const vm = summarizeGeminiQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      const labelKeys: Record<GeminiGroupId, string> = {
        pro: 'geminiPro',
        flash: 'geminiFlash',
        flashLite: 'geminiFlashLite'
      }
      return {
        ...emptyView(null),
        available: true,
        windows: vm.groups.map((g) =>
          windowView({ id: g.id, labelKey: labelKeys[g.id], percent: g.percent, resetsAt: g.resetsAt })
        ),
        detail,
        installed
      }
    }
    case 'grok': {
      const vm = summarizeGrokQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      return {
        ...emptyView(null),
        available: true,
        plan: vm.plan,
        windows: [windowView({ id: 'billing', labelKey: 'billing', percent: vm.percent, resetsAt: vm.resetsAt })],
        resetCredits:
          vm.remainingResets != null ? { count: vm.remainingResets, expiresAt: vm.resetsExpireAt } : null,
        detail,
        installed
      }
    }
    case 'trae':
    case 'trae-intl': {
      const vm = summarizeTraeQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      return {
        ...emptyView(null),
        available: true,
        plan: vm.plan,
        windows: [windowView({ id: 'period', labelKey: 'billing', percent: vm.percent, resetsAt: vm.resetsAt })],
        balances: [
          {
            id: 'period',
            kind: 'credits',
            labelKey: 'creditsUsed',
            amount: vm.consumed,
            currency: vm.unit
          }
        ],
        detail,
        installed
      }
    }
    case 'kimi': {
      const vm = summarizeKimiQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      const balances: SubscriptionBalanceView[] = []
      if (vm.wallet) {
        balances.push({
          id: 'wallet',
          kind: 'wallet',
          labelKey: 'wallet',
          amount: vm.wallet.remaining,
          currency: vm.wallet.currency
        })
      }
      return {
        ...emptyView(null),
        available: true,
        windows: vm.windows.map((w) =>
          windowView({ id: w.id, labelKey: w.id, percent: w.percent, resetsAt: w.resetsAt })
        ),
        balances,
        detail,
        installed
      }
    }
    case 'antigravity-ide':
    case 'antigravity':
    case 'antigravity-cli': {
      const vm = summarizeAntigravityQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed: vm.installed }
      const windows: SubscriptionWindowView[] = []
      for (const group of vm.groups) {
        for (const bucket of group.buckets) {
          windows.push(
            windowView({
              id: `${group.id}.${bucket.id}`,
              labelKey: bucket.window,
              labelValue: undefined,
              percent: bucket.remainingPct,
              resetsAt: bucket.resetsAt,
              remaining: true,
              groupId: group.id
            })
          )
        }
      }
      return { ...emptyView(null), available: true, windows, detail, installed: vm.installed }
    }
    case 'cursor': {
      const vm = summarizeCursorQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      const balances: SubscriptionBalanceView[] = []
      if (vm.creditBalance) {
        balances.push({
          id: 'creditGrant',
          kind: 'credits',
          labelKey: 'creditGrant',
          amount: vm.creditBalance.remainingUsd,
          currency: 'USD'
        })
      }
      return {
        ...emptyView(null),
        available: true,
        plan: vm.plan,
        windows: vm.windows.map((w) =>
          windowView({ id: w.id, labelKey: w.id, percent: w.percent, resetsAt: w.resetsAt })
        ),
        balances,
        expiresAt: vm.creditBalance?.expiresAt ?? null,
        detail,
        installed
      }
    }
    case 'copilot': {
      const vm = summarizeCopilotQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      return {
        ...emptyView(null),
        available: true,
        plan: vm.plan,
        windows: vm.windows.map((w) =>
          windowView({ id: w.id, labelKey: w.id, percent: w.percent, resetsAt: w.resetsAt })
        ),
        detail,
        installed
      }
    }
    case 'cline':
    case 'jetbrains':
    case 'windsurf':
    case 'kiro':
    case 'kilo':
    case 'alibaba':
    case 'qwen':
    case 'alitoken': {
      const vm = summarizeSessionQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail: vm.detail ?? detail, installed }
      const balances: SubscriptionBalanceView[] = []
      if (vm.topUpCredits != null) {
        balances.push({
          id: 'topUp',
          kind: 'credits',
          labelKey: 'topUpCredits',
          amount: vm.topUpCredits,
          currency: 'USD'
        })
      }
      return {
        ...emptyView(null),
        available: true,
        plan: vm.plan,
        windows: vm.windows.map((w) =>
          windowView({ id: w.id, labelKey: w.id, percent: w.percent, resetsAt: w.resetsAt })
        ),
        balances,
        detail: vm.detail ?? detail,
        installed,
        stale: vm.stale === true
      }
    }
    case 'qoder': {
      const vm = summarizeQoderQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      const view = emptyView(null)
      view.available = true
      view.detail = detail
      view.installed = installed
      view.plan = vm.userType
      view.windows = [
        windowView({ id: 'credits', labelKey: 'credits', percent: vm.percent, resetsAt: null })
      ]
      view.balances = [
        {
          id: 'credits',
          kind: 'credits',
          labelKey: 'credits',
          amount: vm.remaining,
          currency: vm.unit
        }
      ]
      return view
    }
    case 'factory': {
      const vm = summarizeFactoryQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      const balances: SubscriptionBalanceView[] = []
      if (vm.topUpCredits != null) {
        balances.push({
          id: 'topUp',
          kind: 'credits',
          labelKey: 'topUpCredits',
          amount: vm.topUpCredits,
          currency: 'USD'
        })
      }
      return {
        ...emptyView(null),
        available: true,
        plan: vm.plan,
        windows: vm.windows.map((w) =>
          windowView({ id: w.id, labelKey: w.id, percent: w.percent, resetsAt: w.resetsAt })
        ),
        balances,
        detail,
        installed
      }
    }
    case 'devin': {
      const vm = summarizeDevinQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      return {
        ...emptyView(null),
        available: true,
        plan: vm.plan,
        windows: vm.windows.map((w) =>
          windowView({ id: w.id, labelKey: w.id, percent: w.percent, resetsAt: w.resetsAt })
        ),
        detail,
        installed
      }
    }
    case 'amp': {
      const vm = summarizeAmpQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      const balances: SubscriptionBalanceView[] = []
      if (vm.individualCredits != null) {
        balances.push({
          id: 'individual',
          kind: 'credits',
          labelKey: 'individualCredits',
          amount: vm.individualCredits,
          currency: 'USD'
        })
      }
      if (vm.workspaceCredits != null) {
        balances.push({
          id: 'workspace',
          kind: 'credits',
          labelKey: 'workspaceCredits',
          amount: vm.workspaceCredits,
          currency: 'USD'
        })
      }
      return {
        ...emptyView(null),
        available: true,
        plan: vm.plan,
        windows: vm.meters.map((meter) =>
          windowView({ id: meter.id, labelKey: meter.id, percent: meter.percent, resetsAt: meter.resetsAt })
        ),
        balances,
        detail,
        installed
      }
    }
    case 'opendesign': {
      const vm = summarizeOpendesignQuota(raw)
      if (!vm.available) return { ...emptyView(vm.reason), detail, installed }
      const balances: SubscriptionBalanceView[] = []
      if (vm.walletUsd != null) {
        balances.push({
          id: 'wallet',
          kind: 'wallet',
          labelKey: 'wallet',
          amount: vm.walletUsd,
          currency: 'USD'
        })
      }
      return {
        ...emptyView(null),
        available: true,
        windows: vm.windows.map((w) =>
          windowView({ id: w.id, labelKey: w.id, percent: w.percent, resetsAt: w.resetsAt })
        ),
        balances,
        detail,
        installed
      }
    }
    default:
      return { ...emptyView('unknown-card'), detail }
  }
}
