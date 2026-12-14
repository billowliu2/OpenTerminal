/**
 * Local-login plan probes: Cursor, GitHub Copilot, Cline Pass, JetBrains AI,
 * Windsurf, Kiro and Kilo.
 *
 * Each one reads the client's OWN on-disk login (or, for JetBrains and Windsurf,
 * the IDE's own local cache) and then either calls the vendor endpoint or
 * finishes locally. Nothing is written back, no login is ever started, and only
 * usage numbers are returned — every response is narrowed to the fields
 * `subscriptionSummarizers.ts` reads, so `usage-quota-cache.json` never holds an
 * account identifier.
 */

import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'
import {
  PROBE_TIMEOUT_MS,
  epochMs,
  finite,
  isTimeoutError,
  isoOrNumericMs,
  num,
  objOf,
  pickMembers,
  readJsonFile,
  readTextFile,
  safeToken,
  str,
  type ProbeDeps
} from './shared'

// ===== GitHub Copilot =====

const COPILOT_USER_URL = 'https://api.github.com/copilot_internal/user'

function copilotCandidates(deps: ProbeDeps): string[] {
  const env = deps.env ?? {}
  const home = deps.homeDir ?? ''
  const out: string[] = []
  if (env.LOCALAPPDATA) out.push(join(env.LOCALAPPDATA, 'github-copilot', 'hosts.json'))
  out.push(join(home, '.config', 'github-copilot', 'hosts.json'))
  if (env.APPDATA) out.push(join(env.APPDATA, 'github-copilot', 'hosts.json'))
  return out
}

async function readCopilotToken(deps: ProbeDeps): Promise<string | null> {
  for (const path of copilotCandidates(deps)) {
    const file = await readJsonFile(path)
    const root = file.ok ? objOf(file.json) : null
    if (!root) continue
    // Prefer the public host, but any entry carrying a token will do.
    const entries = Object.entries(root).sort(([a], [b]) =>
      a === 'github.com' ? -1 : b === 'github.com' ? 1 : 0
    )
    for (const [, value] of entries) {
      const token = safeToken(objOf(value)?.oauth_token)
      if (token != null) return token
    }
  }
  return null
}

/** `copilot_internal/user` reduced to what the card parses. */
export function narrowCopilotUsage(raw: unknown): Record<string, unknown> {
  const root = objOf(raw)
  if (!root) return {}
  const out: Record<string, unknown> = {}
  if (typeof root.copilot_plan === 'string') out.copilot_plan = root.copilot_plan
  if (root.quota_reset_date !== undefined) out.quota_reset_date = root.quota_reset_date
  const snapshots = objOf(root.quota_snapshots)
  if (snapshots) {
    const picked: Record<string, unknown> = {}
    for (const key of ['premium_interactions', 'chat']) {
      const snapshot = objOf(snapshots[key])
      if (snapshot && snapshot.percent_remaining !== undefined) {
        picked[key] = { percent_remaining: snapshot.percent_remaining }
      }
    }
    out.quota_snapshots = picked
  }
  return out
}

export async function probeCopilot(deps: ProbeDeps): Promise<QuotaOutcome> {
  const token = await readCopilotToken(deps)
  if (token == null) return { available: false, reason: 'no-login' }
  try {
    const res = await deps.fetchImpl(COPILOT_USER_URL, {
      method: 'GET',
      headers: {
        Authorization: `token ${token}`,
        'Editor-Version': 'vscode/1.96.2',
        'User-Agent': 'GitHubCopilotChat/0.26.7',
        'X-Github-Api-Version': '2025-04-01',
        Accept: 'application/json'
      },
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (!res.ok) return { available: false, reason: `http-${res.status}` }
    let parsed: unknown
    try {
      parsed = JSON.parse(await res.text())
    } catch {
      return { available: false, reason: 'bad-response' }
    }
    return { available: true, body: JSON.stringify(narrowCopilotUsage(parsed)) }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

// ===== Cursor =====

const CURSOR_PERIOD_URL = 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage'
const CURSOR_PLAN_URL = 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo'
const CURSOR_CREDITS_URL = 'https://api2.cursor.sh/aiserver.v1.DashboardService/GetClientVisibleCreditGrants'
const CURSOR_USAGE_URL = 'https://cursor.com/api/usage-summary'
const CURSOR_UA = 'cursor-agent/2026.07.07'
/** Cursor's sealed-token prefix (Chromium safeStorage ciphertext, base64) */
const SEALED_PREFIX = 'cursor-safe-storage:v1:'

function cursorCandidates(deps: ProbeDeps): { auth: string[]; state: string[] } {
  const env = deps.env ?? {}
  const home = deps.homeDir ?? ''
  const auth: string[] = []
  const statePaths: string[] = []
  const configRoot = env.XDG_CONFIG_HOME ?? join(home, '.config')
  auth.push(join(configRoot, 'cursor', 'auth.json'))
  if (env.APPDATA) auth.push(join(env.APPDATA, 'cursor', 'auth.json'))
  if (env.LOCALAPPDATA) auth.push(join(env.LOCALAPPDATA, 'cursor-agent', 'auth.json'))

  if (env.APPDATA) statePaths.push(join(env.APPDATA, 'Cursor', 'User', 'globalStorage', 'state.vscdb'))
  statePaths.push(join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb'))
  statePaths.push(join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb'))
  return { auth, state: statePaths }
}

function tokenFromCell(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) {
    const utf16 = Buffer.from(value).toString('utf16le').replace(/\0+$/, '').trim()
    if (utf16 !== '') return utf16
    return Buffer.from(value).toString('utf8').replace(/\0+$/, '').trim() || null
  }
  return null
}

async function readCursorStateToken(path: string): Promise<{ token: string | null; sealed: boolean }> {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('cursorAuth/accessToken') as
        | { value?: unknown }
        | undefined
      const token = tokenFromCell(row?.value)
      if (token == null) return { token: null, sealed: false }
      if (token.startsWith(SEALED_PREFIX)) return { token: null, sealed: true }
      return { token, sealed: false }
    } finally {
      db.close()
    }
  } catch {
    return { token: null, sealed: false }
  }
}

/**
 * The CLI's login file or the IDE's state database. The sealed form (Chromium
 * ciphertext keyed through DPAPI) is reported as `sealed-token` rather than
 * guessed at — unwrapping it needs a native call this build does not ship, and a
 * wrong guess would send a non-token as a bearer header.
 */
export async function readCursorToken(deps: ProbeDeps): Promise<{ token: string | null; sealed: boolean }> {
  const { auth, state: statePaths } = cursorCandidates(deps)
  let sawSealed = false
  for (const path of auth) {
    const file = await readJsonFile(path)
    const token = safeToken(file.ok ? objOf(file.json)?.accessToken : null)
    if (token == null) continue
    if (token.startsWith(SEALED_PREFIX)) {
      sawSealed = true
      continue
    }
    return { token, sealed: false }
  }
  for (const path of statePaths) {
    const found = await readCursorStateToken(path)
    if (found.sealed) return { token: null, sealed: true }
    if (found.token != null) return { token: found.token, sealed: false }
  }
  return { token: null, sealed: sawSealed }
}

/** The period payload (or the legacy summary) reduced to what the card parses. */
export function narrowCursorUsage(raw: unknown): Record<string, unknown> {
  const root = objOf(raw)
  if (!root) return {}
  const out = pickMembers(root, ['is_unlimited', 'isUnlimited', 'billing_cycle_end', 'billingCycleEnd'])
  const period = objOf(root.planUsage)
  if (period) out.planUsage = pickMembers(period, ['totalPercentUsed', 'autoPercentUsed'])
  for (const key of ['individual_usage', 'individualUsage'] as const) {
    const branch = objOf(root[key])
    const plan = branch ? objOf(branch.plan) : null
    if (!plan) continue
    out[key] = {
      plan: pickMembers(
        plan,
        key === 'individual_usage'
          ? ['total_percent_used', 'auto_percent_used', 'api_percent_used']
          : ['totalPercentUsed', 'autoPercentUsed', 'apiPercentUsed']
      )
    }
  }
  return out
}

/** The spending page's credit grants, bounded and sorted earliest-expiring first. */
export function creditGrantsFromPayload(raw: unknown): Array<{ remainingUsd: number; expiresAt: number | null }> {
  const root = objOf(raw)
  const grants = root && Array.isArray(root.grants) ? root.grants : []
  const out: Array<{ remainingUsd: number; expiresAt: number | null }> = []
  for (const item of grants) {
    const grant = objOf(item)
    if (!grant) continue
    const totalCents = num(grant.totalCents) ?? num(grant.total_cents)
    const remainingCents = num(grant.remainingCents) ?? num(grant.remaining_cents)
    if (totalCents == null || totalCents <= 0 || remainingCents == null || remainingCents < 0) continue
    const expires = num(grant.expiresAtMs) ?? num(grant.expires_at_ms)
    out.push({ remainingUsd: remainingCents / 100, expiresAt: expires != null && expires > 0 ? expires : null })
    if (out.length >= 8) break
  }
  out.sort((a, b) => (a.expiresAt ?? Number.POSITIVE_INFINITY) - (b.expiresAt ?? Number.POSITIVE_INFINITY))
  return out
}

async function cursorPost(deps: ProbeDeps, url: string, token: string): Promise<Response | null> {
  try {
    return await deps.fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1'
      },
      body: '{}',
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
  } catch {
    return null
  }
}

async function fetchCursorPlanName(deps: ProbeDeps, token: string): Promise<string | null> {
  const res = await cursorPost(deps, CURSOR_PLAN_URL, token)
  if (!res || !res.ok) return null
  try {
    const parsed = objOf(await res.json())
    return str(objOf(parsed?.planInfo)?.planName)?.slice(0, 80) ?? null
  } catch {
    return null
  }
}

async function fetchCursorPeriod(deps: ProbeDeps, token: string): Promise<Record<string, unknown> | null> {
  const res = await cursorPost(deps, CURSOR_PERIOD_URL, token)
  if (!res || !res.ok) return null
  try {
    const parsed = await res.json()
    const planUsage = objOf(objOf(parsed)?.planUsage)
    if (!planUsage) return null
    const usable = num(planUsage.totalPercentUsed) ?? num(planUsage.autoPercentUsed)
    return usable == null ? null : narrowCursorUsage(parsed)
  } catch {
    return null
  }
}

async function fetchCursorGrants(deps: ProbeDeps, token: string): Promise<Array<{ remainingUsd: number; expiresAt: number | null }>> {
  const res = await cursorPost(deps, CURSOR_CREDITS_URL, token)
  if (!res || !res.ok) return []
  try {
    return creditGrantsFromPayload(await res.json())
  } catch {
    return []
  }
}

export async function probeCursor(deps: ProbeDeps): Promise<QuotaOutcome> {
  const { token, sealed } = await readCursorToken(deps)
  if (sealed) return { available: false, reason: 'sealed-token' }
  if (token == null) return { available: false, reason: 'no-login' }
  try {
    let grantsField: Record<string, unknown> = {}
    // A JWT-shaped token can use the current Connect endpoints; anything else is
    // never sent as a bearer header.
    if (token.split('.').length === 3) {
      const [period, planName, grants] = await Promise.all([
        fetchCursorPeriod(deps, token),
        fetchCursorPlanName(deps, token),
        fetchCursorGrants(deps, token)
      ])
      if (grants.length > 0) grantsField = { creditGrants: grants }
      if (period) {
        const merged = planName ? { ...period, cursorPlanName: planName, ...grantsField } : { ...period, ...grantsField }
        return { available: true, body: JSON.stringify(merged) }
      }
    }

    // Legacy fallback: the web session authenticates with a cookie whose account
    // id is the tail of the JWT `sub` claim.
    const payload = token.split('.')[1]
    let accountId = ''
    if (payload) {
      try {
        const base64 = payload.replace(/-/g, '+').replace(/_/g, '/')
        const json = Buffer.from(base64 + '='.repeat((4 - (base64.length % 4)) % 4), 'base64').toString('utf8')
        const sub = str(objOf(JSON.parse(json))?.sub) ?? ''
        accountId = sub.split('|').pop() ?? ''
      } catch {
        accountId = ''
      }
    }
    if (accountId === '') return { available: false, reason: 'unexpected-token' }

    const res = await deps.fetchImpl(CURSOR_USAGE_URL, {
      method: 'GET',
      headers: {
        Cookie: `WorkosCursorSessionToken=${accountId}%3A%3A${token}`,
        'User-Agent': CURSOR_UA,
        Accept: 'application/json',
        Origin: 'https://cursor.com'
      },
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (!res.ok) return { available: false, reason: `http-${res.status}` }
    let parsed: unknown
    try {
      parsed = JSON.parse(await res.text())
    } catch {
      return { available: false, reason: 'bad-response' }
    }
    return { available: true, body: JSON.stringify({ ...narrowCursorUsage(parsed), ...grantsField }) }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

// ===== Cline Pass =====

const CLINE_USAGE_URL = 'https://api.cline.bot/api/v1/users/me/plan/usage-limits'
const CLINE_WINDOW_IDS: Record<string, string> = {
  five_hour: 'clineFiveHour',
  weekly: 'clineWeekly',
  monthly: 'clineMonthly'
}

export function clineProvidersPath(deps: ProbeDeps): string {
  const env = deps.env ?? {}
  const home = deps.homeDir ?? ''
  const expand = (value: string): string => {
    if (value === '~') return home
    if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
    return value
  }
  const cleaned = (key: string): string | null => {
    const value = env[key]?.trim()
    return value ? expand(value) : null
  }
  const explicit = cleaned('CLINE_PROVIDER_SETTINGS_PATH')
  if (explicit) return explicit
  const dataDir = cleaned('CLINE_DATA_DIR')
  if (dataDir) return join(dataDir, 'settings', 'providers.json')
  const clineDir = cleaned('CLINE_DIR')
  const root = clineDir ? join(clineDir, 'data') : join(home, '.cline', 'data')
  return join(root, 'settings', 'providers.json')
}

/** Bearer token from Cline's settings file (OAuth wins over a stored API key). */
export function credentialFromProviders(raw: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const providers = objOf(objOf(parsed)?.providers)
  const settings = objOf(objOf(providers?.cline)?.settings)
  if (!settings) return null
  const access = safeToken(objOf(settings.auth)?.accessToken)
  if (access != null) return access.startsWith('workos:') ? access : `workos:${access}`
  return safeToken(settings.apiKey) ?? safeToken(objOf(settings.auth)?.apiKey)
}

/** Map the plan payload to window numbers; a bad known window is omitted. */
export function windowsFromClineLimits(payload: unknown): Array<{ id: string; percent: number; resetsAt: number | null }> | null {
  const body = objOf(payload)
  if (!body || body.success !== true) return null
  const data = objOf(body.data)
  if (!data || !Array.isArray(data.limits)) return null
  const windows: Array<{ id: string; percent: number; resetsAt: number | null }> = []
  for (const raw of data.limits) {
    const limit = objOf(raw)
    if (!limit) continue
    const type = typeof limit.type === 'string' ? limit.type : ''
    const id = CLINE_WINDOW_IDS[type]
    if (!id) continue
    const percent = num(limit.percentUsed)
    if (percent == null) continue
    const resetsRaw = limit.resetsAt
    let resetsAt: number | null = null
    if (typeof resetsRaw === 'string' && resetsRaw.trim() !== '') {
      resetsAt = epochMs(resetsRaw)
      if (resetsAt == null) continue
    } else if (resetsRaw != null) {
      continue
    }
    windows.push({ id, percent: Math.max(0, Math.min(100, percent)), resetsAt })
  }
  return windows
}

export async function probeCline(deps: ProbeDeps): Promise<QuotaOutcome> {
  const raw = await readTextFile(clineProvidersPath(deps))
  if (raw == null) return { available: false, reason: 'no-auth' }
  const token = credentialFromProviders(raw)
  if (token == null) return { available: false, reason: 'no-auth' }
  try {
    const res = await deps.fetchImpl(CLINE_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (res.status === 401 || res.status === 403) return { available: false, reason: 'reauth' }
    if (!res.ok) return { available: false, reason: `http-${res.status}` }
    let parsed: unknown
    try {
      parsed = JSON.parse(await res.text())
    } catch {
      return { available: false, reason: 'bad-response' }
    }
    const windows = windowsFromClineLimits(parsed)
    if (!windows || windows.length === 0) return { available: false, reason: 'parse-failed' }
    return {
      available: true,
      body: JSON.stringify({ plan: null, windows, topUpCredits: null, stale: false })
    }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

// ===== Kilo =====

const KILO_PROCEDURES = ['user.getCreditBlocks', 'kiloPass.getState', 'user.getAutoTopUpPaymentMethod'] as const
const KILO_USAGE_URL = `https://app.kilo.ai/api/trpc/${KILO_PROCEDURES.join(',')}?batch=1&input=${encodeURIComponent(
  JSON.stringify({ 0: { json: null }, 1: { json: null }, 2: { json: null } })
)}`

export function kiloAuthCandidates(deps: ProbeDeps): string[] {
  const env = deps.env ?? {}
  const home = deps.homeDir ?? ''
  const expand = (value: string): string => {
    if (value === '~') return home
    if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
    return value
  }
  const paths: string[] = []
  const xdg = env.XDG_DATA_HOME?.trim()
  if (xdg) paths.push(join(expand(xdg), 'kilo', 'auth.json'))
  paths.push(join(home, '.local', 'share', 'kilo', 'auth.json'))
  if (env.APPDATA) paths.push(join(env.APPDATA, 'kilo', 'auth.json'))
  if (env.LOCALAPPDATA) paths.push(join(env.LOCALAPPDATA, 'kilo', 'auth.json'))
  return paths
}

export function kiloTokenFromAuth(raw: string): string | null {
  try {
    return safeToken(objOf(objOf(JSON.parse(raw))?.kilo)?.access)
  } catch {
    return null
  }
}

function walk(value: unknown, visit: (record: Record<string, unknown>) => void): void {
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit)
    return
  }
  const record = value as Record<string, unknown>
  visit(record)
  for (const child of Object.values(record)) walk(child, visit)
}

function resultJson(entry: unknown): unknown {
  const result = objOf(objOf(entry)?.result)
  if (!result) return null
  const data = objOf(result.data)
  if (data && 'json' in data) return data.json ?? null
  return result.data ?? result.json ?? null
}

function kiloCreditWindow(payload: unknown): { percent: number; resetsAt: number | null } | null {
  const found: { blocks: unknown[] | null; zeroBalance: boolean } = { blocks: null, zeroBalance: false }
  walk(payload, (record) => {
    if (Array.isArray(record.creditBlocks)) found.blocks = record.creditBlocks
    if (record.totalBalance_mUsd === 0) found.zeroBalance = true
  })
  if (found.blocks) {
    let total = 0
    let remaining = 0
    let saw = false
    for (const block of found.blocks) {
      const record = objOf(block)
      if (!record) continue
      const amount = finite(record.amount_mUsd)
      const balance = finite(record.balance_mUsd)
      if (amount != null) {
        total += amount / 1_000_000
        saw = true
      }
      if (balance != null) remaining += balance / 1_000_000
    }
    if (saw && total > 0) {
      return { percent: Math.max(0, Math.min(100, ((total - remaining) / total) * 100)), resetsAt: null }
    }
  }
  if (found.zeroBalance) return { percent: 100, resetsAt: null }
  return null
}

function kiloPassWindow(payload: unknown): { percent: number; resetsAt: number | null; plan: string | null } | null {
  const found: { subscription: Record<string, unknown> | null; plan: string | null } = { subscription: null, plan: null }
  walk(payload, (record) => {
    if (record.currentPeriodUsageUsd != null || record.currentPeriodBaseCreditsUsd != null) found.subscription = record
    const name = str(record.planName)
    if (name != null) found.plan = name.slice(0, 80)
  })
  if (!found.subscription) return null
  const used = finite(found.subscription.currentPeriodUsageUsd)
  const base = finite(found.subscription.currentPeriodBaseCreditsUsd)
  const bonus = finite(found.subscription.currentPeriodBonusCreditsUsd) ?? 0
  if (used == null || base == null) return null
  const total = base + Math.max(0, bonus)
  if (total <= 0) return null
  const resetRaw =
    found.subscription.nextBillingAt ?? found.subscription.nextRenewalAt ?? found.subscription.renewsAt
  const resetsAt = typeof resetRaw === 'string' ? epochMs(resetRaw) : null
  return {
    percent: Math.max(0, Math.min(100, (used / total) * 100)),
    resetsAt,
    plan: found.plan
  }
}

export function windowsFromKiloBatch(payload: unknown): {
  plan: string | null
  windows: Array<{ id: string; percent: number; resetsAt: number | null }>
} | null {
  const entries = Array.isArray(payload) ? payload : payload && typeof payload === 'object' ? [payload] : null
  if (!entries) return null
  const credits = kiloCreditWindow(resultJson(entries[0]))
  const pass = kiloPassWindow(resultJson(entries[1]))
  const windows: Array<{ id: string; percent: number; resetsAt: number | null }> = []
  if (credits) windows.push({ id: 'kiloCredits', percent: credits.percent, resetsAt: credits.resetsAt })
  if (pass) windows.push({ id: 'kiloPass', percent: pass.percent, resetsAt: pass.resetsAt })
  if (windows.length === 0) return null
  return { plan: pass?.plan ?? null, windows }
}

export async function probeKilo(deps: ProbeDeps): Promise<QuotaOutcome> {
  let token = safeToken(deps.env?.KILO_API_KEY)
  if (token == null) {
    for (const path of kiloAuthCandidates(deps)) {
      const raw = await readTextFile(path)
      if (raw == null) continue
      token = kiloTokenFromAuth(raw)
      if (token != null) break
    }
  }
  if (token == null) return { available: false, reason: 'no-auth' }
  try {
    const res = await deps.fetchImpl(KILO_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (res.status === 401 || res.status === 403) return { available: false, reason: 'reauth' }
    if (!res.ok) return { available: false, reason: `http-${res.status}` }
    let parsed: unknown
    try {
      parsed = JSON.parse(await res.text())
    } catch {
      return { available: false, reason: 'bad-response' }
    }
    const batch = windowsFromKiloBatch(parsed)
    if (!batch) return { available: false, reason: 'parse-failed' }
    return {
      available: true,
      body: JSON.stringify({ plan: batch.plan, windows: batch.windows, topUpCredits: null, stale: false })
    }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

// ===== Kiro =====

const KIRO_TARGET = 'AmazonCodeWhispererService.GetUsageLimits'
const KIRO_ENDPOINTS: Record<string, string> = {
  'us-east-1': 'https://codewhisperer.us-east-1.amazonaws.com/',
  'eu-central-1': 'https://q.eu-central-1.amazonaws.com/'
}
const RESET_MIN = 1_000_000_000
const RESET_MAX = 4_102_444_800

export function kiroDbCandidates(deps: ProbeDeps): string[] {
  const env = deps.env ?? {}
  const home = deps.homeDir ?? ''
  const paths: string[] = []
  const override = env.KIRO_DATA_DIR?.trim()
  if (override) paths.push(join(override, 'data.sqlite3'))
  if (env.APPDATA) paths.push(join(env.APPDATA, 'kiro-cli', 'data.sqlite3'))
  if (env.LOCALAPPDATA) paths.push(join(env.LOCALAPPDATA, 'kiro-cli', 'data.sqlite3'))
  paths.push(join(home, 'Library', 'Application Support', 'kiro-cli', 'data.sqlite3'))
  const xdg = env.XDG_DATA_HOME?.trim()
  if (xdg) paths.push(join(xdg, 'kiro-cli', 'data.sqlite3'))
  paths.push(join(home, '.local', 'share', 'kiro-cli', 'data.sqlite3'))
  return paths
}

function cellText(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) {
    const text = Buffer.from(value).toString('utf8').replace(/\0+$/, '').trim()
    return text || null
  }
  return null
}

async function readKiroIdentity(
  path: string
): Promise<{ token: string | null; profileArn: string | null; profilePresent: boolean }> {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const tokenRow = db.prepare('SELECT value FROM auth_kv WHERE key = ?').get('kirocli:odic:token') as
        | { value?: unknown }
        | undefined
      const profileRow = db.prepare('SELECT value FROM state WHERE key = ?').get('api.codewhisperer.profile') as
        | { value?: unknown }
        | undefined
      const tokenJson = cellText(tokenRow?.value)
      let token: string | null = null
      if (tokenJson) {
        try {
          token = safeToken(objOf(JSON.parse(tokenJson))?.access_token)
        } catch {
          token = null
        }
      }
      if (!profileRow) return { token, profileArn: null, profilePresent: false }
      const profileJson = cellText(profileRow.value)
      let arn: string | null = null
      if (profileJson) {
        try {
          arn = safeToken(objOf(JSON.parse(profileJson))?.arn)
        } catch {
          arn = null
        }
      }
      return { token, profileArn: arn, profilePresent: true }
    } finally {
      db.close()
    }
  } catch {
    return { token: null, profileArn: null, profilePresent: false }
  }
}

/** Region from a CodeWhisperer profile ARN; an unsupported ARN fails closed. */
export function kiroEndpoint(profileArn: string | null): string | null {
  if (profileArn == null) return KIRO_ENDPOINTS['us-east-1'] ?? null
  if (/[\s\u0000-\u001f]/.test(profileArn)) return null
  const parts = profileArn.split(':')
  if (parts.length !== 6 || parts[0] !== 'arn' || parts[1] !== 'aws' || parts[2] !== 'codewhisperer') return null
  const resource = parts[5] as string
  if (!resource.startsWith('profile/') || resource.length <= 'profile/'.length) return null
  return KIRO_ENDPOINTS[parts[3] as string] ?? null
}

export function windowFromKiroLimits(payload: unknown): { percent: number; resetsAt: number } | null {
  const root = objOf(payload)
  if (!root || !Array.isArray(root.usageBreakdownList)) return null
  const credits = root.usageBreakdownList.filter(
    (item) => objOf(item)?.resourceType === 'CREDIT'
  )
  if (credits.length !== 1) return null
  const credit = objOf(credits[0])
  if (!credit) return null
  const limit = finite(credit.usageLimitWithPrecision)
  const totalUsed = finite(credit.currentUsageWithPrecision)
  const overage = finite(credit.currentOveragesWithPrecision) ?? 0
  if (limit == null || limit <= 0 || totalUsed == null || totalUsed < 0 || overage < 0 || totalUsed < overage) {
    return null
  }
  const planUsed = totalUsed - overage
  const bonuses = Array.isArray(credit.bonuses) ? credit.bonuses : []
  if (bonuses.length === 0 && planUsed > limit) return null
  const reset = finite(credit.nextDateReset) ?? finite(root.nextDateReset)
  if (reset == null || reset < RESET_MIN || reset > RESET_MAX) return null
  return { percent: Math.max(0, Math.min(100, (planUsed / limit) * 100)), resetsAt: reset * 1000 }
}

export async function probeKiro(deps: ProbeDeps): Promise<QuotaOutcome> {
  const path = kiroDbCandidates(deps).find((candidate) => existsSync(candidate))
  if (!path) return { available: false, reason: 'no-auth' }
  const identity = await readKiroIdentity(path)
  if (identity.token == null) return { available: false, reason: 'no-auth' }
  if (identity.profilePresent && identity.profileArn == null) return { available: false, reason: 'parse-failed' }
  const endpoint = kiroEndpoint(identity.profileArn)
  if (endpoint == null) return { available: false, reason: 'parse-failed' }
  try {
    const res = await deps.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${identity.token}`,
        'Content-Type': 'application/x-amz-json-1.0',
        'X-Amz-Target': KIRO_TARGET,
        Accept: 'application/json'
      },
      body: JSON.stringify(identity.profileArn ? { profileArn: identity.profileArn } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (res.status === 401 || res.status === 403) return { available: false, reason: 'reauth' }
    if (!res.ok) return { available: false, reason: `http-${res.status}` }
    let parsed: unknown
    try {
      parsed = JSON.parse(await res.text())
    } catch {
      return { available: false, reason: 'bad-response' }
    }
    const window = windowFromKiroLimits(parsed)
    if (!window) return { available: false, reason: 'parse-failed' }
    return {
      available: true,
      body: JSON.stringify({
        plan: 'Kiro',
        windows: [{ id: 'kiroMonthly', percent: window.percent, resetsAt: window.resetsAt }],
        topUpCredits: null,
        stale: false
      })
    }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

// ===== Windsurf (local cache only) =====

const WINDSURF_KEY = 'windsurf.settings.cachedPlanInfo'

export function windsurfDbCandidates(deps: ProbeDeps): string[] {
  const env = deps.env ?? {}
  const home = deps.homeDir ?? ''
  const paths: string[] = []
  if (env.APPDATA) paths.push(join(env.APPDATA, 'Windsurf', 'User', 'globalStorage', 'state.vscdb'))
  paths.push(join(home, 'Library', 'Application Support', 'Windsurf', 'User', 'globalStorage', 'state.vscdb'))
  paths.push(join(home, '.config', 'Windsurf', 'User', 'globalStorage', 'state.vscdb'))
  return paths
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value))
}

function counterWindow(
  id: string,
  used: number | null,
  remaining: number | null,
  total: number | null
): { id: string; percent: number; resetsAt: number | null } | null {
  if (total == null || total <= 0) return null
  const inferred = used ?? (remaining == null ? null : Math.max(0, total - remaining))
  if (inferred == null) return null
  return { id, percent: clampPct((Math.max(0, Math.min(total, inferred)) / total) * 100), resetsAt: null }
}

/** The cached plan JSON reduced to windows; null when nothing is defensible. */
export function windowsFromWindsurfPlan(raw: unknown): {
  plan: string | null
  windows: Array<{ id: string; percent: number; resetsAt: number | null }>
} | null {
  const root = objOf(raw)
  if (!root) return null
  const plan = str(root.planName)?.slice(0, 80) ?? null
  const windows: Array<{ id: string; percent: number; resetsAt: number | null }> = []
  const quota = objOf(root.quotaUsage)
  if (quota) {
    const daily = finite(quota.dailyRemainingPercent)
    const weekly = finite(quota.weeklyRemainingPercent)
    const dailyReset = finite(quota.dailyResetAtUnix)
    const weeklyReset = finite(quota.weeklyResetAtUnix)
    if (daily != null) {
      windows.push({ id: 'windsurfDaily', percent: clampPct(100 - daily), resetsAt: dailyReset == null ? null : dailyReset * 1000 })
    }
    if (weekly != null) {
      windows.push({
        id: 'windsurfWeekly',
        percent: clampPct(100 - weekly),
        resetsAt: weeklyReset == null ? null : weeklyReset * 1000
      })
    }
  }
  const usage = objOf(root.usage)
  // Counters are only a fallback when the cache has no official quota windows.
  if (windows.length === 0 && usage) {
    if (!windows.some((win) => win.id === 'windsurfDaily')) {
      const messages = counterWindow(
        'windsurfMessages',
        finite(usage.usedMessages),
        finite(usage.remainingMessages),
        finite(usage.messages)
      )
      if (messages) windows.push(messages)
    }
    if (!windows.some((win) => win.id === 'windsurfWeekly')) {
      const flow = counterWindow(
        'windsurfFlow',
        finite(usage.usedFlowActions),
        finite(usage.remainingFlowActions),
        finite(usage.flowActions)
      )
      if (flow) windows.push(flow)
    }
  }
  if (windows.length === 0) return null
  return { plan, windows }
}

function jsonFromCell(value: unknown): unknown | null {
  const textOf = (bytes: Uint8Array, encoding: 'utf8' | 'utf16le'): unknown | null => {
    const text = Buffer.from(bytes).toString(encoding).replace(/\0+$/, '').trim()
    if (text === '') return null
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }
  if (typeof value === 'string') {
    try {
      return JSON.parse(value)
    } catch {
      return null
    }
  }
  if (value instanceof Uint8Array) return textOf(value, 'utf8') ?? textOf(value, 'utf16le')
  return null
}

async function readWindsurfCachedPlan(
  path: string
): Promise<{ status: 'ok' | 'missing' | 'failed'; plan: unknown }> {
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(WINDSURF_KEY) as
        | { value?: unknown }
        | undefined
      if (!row) return { status: 'missing', plan: null }
      return { status: 'ok', plan: jsonFromCell(row.value) }
    } finally {
      db.close()
    }
  } catch {
    return { status: 'failed', plan: null }
  }
}

export async function probeWindsurf(deps: ProbeDeps): Promise<QuotaOutcome> {
  const path = windsurfDbCandidates(deps).find((candidate) => existsSync(candidate))
  if (!path) return { available: false, reason: 'no-auth' }
  const row = await readWindsurfCachedPlan(path)
  if (row.status === 'failed') return { available: false, reason: 'probe-failed' }
  if (row.status === 'missing') return { available: false, reason: 'no-data' }
  const parsed = windowsFromWindsurfPlan(row.plan)
  if (!parsed) return { available: false, reason: 'no-data' }
  return {
    available: true,
    body: JSON.stringify({ plan: parsed.plan, windows: parsed.windows, topUpCredits: null, stale: true })
  }
}

// ===== JetBrains AI (config XML + IDE log tail) =====

const JB_QUOTA_FILE = 'AIAssistantQuotaManager2.xml'
const JB_UNITS_PER_CREDIT = 100_000
const JB_LOG_TAIL = 4 * 1024 * 1024
const JB_QUOTA_MARKER = 'QuotaManager2Impl - New quota state is: '
const JB_REFILL_MARKER = 'QuotaManager2Impl - New quota refill state is: '
const JB_JUNIE_MARKER = 'AiaActivationTransmitter - Received message from junie: quota_update:'
const JB_DISABLED_ASSISTANT = 'Error(exception=com.intellij.ml.llm.core.AIAssistantForbiddenException'

const JB_IDE_PREFIXES: Array<[string, string]> = [
  ['IntelliJIdea', 'IntelliJ IDEA'],
  ['PyCharm', 'PyCharm'],
  ['WebStorm', 'WebStorm'],
  ['GoLand', 'GoLand'],
  ['CLion', 'CLion'],
  ['DataGrip', 'DataGrip'],
  ['RubyMine', 'RubyMine'],
  ['Rider', 'Rider'],
  ['PhpStorm', 'PhpStorm'],
  ['AppCode', 'AppCode'],
  ['Fleet', 'Fleet'],
  ['AndroidStudio', 'Android Studio'],
  ['RustRover', 'RustRover'],
  ['Aqua', 'Aqua'],
  ['DataSpell', 'DataSpell']
]

interface JbQuotaNumbers {
  used: number
  maximum: number
  topUpCredits: number | null
  resetsAt: number | null
}

interface JbIdeHit {
  name: string
  quotaPath: string
  basePath: string
}

export function jetbrainsConfigRoots(deps: ProbeDeps): string[] {
  const env = deps.env ?? {}
  const home = deps.homeDir ?? ''
  const roots: string[] = []
  if (env.APPDATA) roots.push(join(env.APPDATA, 'JetBrains'), join(env.APPDATA, 'Google'))
  roots.push(
    join(home, 'Library', 'Application Support', 'JetBrains'),
    join(home, 'Library', 'Application Support', 'Google'),
    join(home, '.config', 'JetBrains'),
    join(home, '.config', 'Google'),
    join(home, '.local', 'share', 'JetBrains')
  )
  return roots
}

/** The log for THIS install only: a Windows config never reads a foreign log. */
export function jetbrainsLogPath(ideBase: string, deps: ProbeDeps): string | null {
  const env = deps.env ?? {}
  const home = deps.homeDir ?? ''
  const vendor = basename(dirname(ideBase))
  if (vendor !== 'JetBrains' && vendor !== 'Google') return null
  const configRoot = dirname(ideBase)
  const ide = basename(ideBase)
  if (env.APPDATA && configRoot === join(env.APPDATA, vendor)) {
    return env.LOCALAPPDATA ? join(env.LOCALAPPDATA, vendor, ide, 'log', 'idea.log') : null
  }
  if (configRoot === join(home, 'Library', 'Application Support', vendor)) {
    return join(home, 'Library', 'Logs', vendor, ide, 'idea.log')
  }
  if (configRoot === join(home, '.config', vendor) || configRoot === join(home, '.local', 'share', vendor)) {
    return join(home, '.cache', vendor, ide, 'log', 'idea.log')
  }
  return null
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, digits: string) => String.fromCodePoint(Number(digits)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function optionValue(component: string, name: string): string | null {
  const patterns = [
    new RegExp(`<option\\b[^>]*\\bname\\s*=\\s*["']${name}["'][^>]*\\bvalue\\s*=\\s*["']([^"']*)["']`, 'i'),
    new RegExp(`<option\\b[^>]*\\bvalue\\s*=\\s*["']([^"']*)["'][^>]*\\bname\\s*=\\s*["']${name}["']`, 'i')
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(component)
    if (match?.[1]) return decodeEntities(match[1])
  }
  return null
}

function jbPair(source: Record<string, unknown> | null, usedKey: string, maxKey: string): { used: number; maximum: number } | null {
  if (!source) return null
  const used = num(source[usedKey])
  const maximum = num(source[maxKey])
  if (used == null || maximum == null || maximum <= 0 || used < 0) return null
  return { used, maximum }
}

function jbTopUpCredits(source: unknown): number | null {
  const record = objOf(source)
  if (!record) return null
  const maximum = num(record.maximum)
  const available = num(record.available)
  if (maximum == null || available == null || maximum <= 0 || available < 0) return null
  return Math.min(available, maximum) / JB_UNITS_PER_CREDIT
}

function jbQuotaFromInfo(json: unknown, refill: unknown): JbQuotaNumbers | null {
  const body = objOf(json)
  if (!body) return null
  const selected = jbPair(objOf(body.tariffQuota), 'current', 'maximum') ?? jbPair(body, 'current', 'maximum')
  if (!selected) return null
  const refillObj = objOf(refill)
  const nested = objOf(refillObj?.tariff)?.next
  return {
    used: selected.used,
    maximum: selected.maximum,
    topUpCredits: jbTopUpCredits(body.topUpQuota),
    resetsAt: isoOrNumericMs(refillObj?.next) ?? isoOrNumericMs(nested)
  }
}

export function jetbrainsQuotaFromXml(xml: string): JbQuotaNumbers | null {
  const component = /<component\b[^>]*\bname\s*=\s*["']AIAssistantQuotaManager2["'][^>]*>[\s\S]*?<\/component>/i.exec(xml)
  if (!component) return null
  const infoRaw = optionValue(component[0] as string, 'quotaInfo')
  if (!infoRaw) return null
  let info: unknown
  try {
    info = JSON.parse(infoRaw)
  } catch {
    return null
  }
  const refillRaw = optionValue(component[0] as string, 'nextRefill')
  let refill: unknown = null
  if (refillRaw) {
    try {
      refill = JSON.parse(refillRaw)
    } catch {
      refill = null
    }
  }
  return jbQuotaFromInfo(info, refill)
}

function jbLogTimestamp(line: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}),(\d{3})$/.exec(line.slice(0, 23))
  if (!match) return null
  const parsed = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(match[7])
  ).getTime()
  return Number.isFinite(parsed) ? parsed : null
}

function afterMarker(line: string, marker: string): string | null {
  const at = line.indexOf(marker)
  if (at < 0 || jbLogTimestamp(line) == null) return null
  return line.slice(at + marker.length)
}

const JB_LEGACY_QUOTA =
  /^Available\(current=([0-9.eE+-]+), maximum=([0-9.eE+-]+), until=([^,)\s]+), tariffQuota=QuotaDetails\(current=([0-9.eE+-]+), maximum=([0-9.eE+-]+), available=([0-9.eE+-]+)\)(?:, topUpQuota=QuotaDetails\(current=([0-9.eE+-]+), maximum=([0-9.eE+-]+), available=([0-9.eE+-]+)\))?\)$/
const JB_JBAI_QUOTA =
  /^Available\(quota=JbaiQuota\(license=[^,()]*, current=([0-9.eE+-]+), maximum=([0-9.eE+-]+), quotaID=JbaiQuotaId\([^()]*\), until=([^,)\s]+), tariffQuota=Details\(current=([0-9.eE+-]+), maximum=([0-9.eE+-]+), available=([0-9.eE+-]+)\)(?:, topUpQuota=Details\(current=([0-9.eE+-]+), maximum=([0-9.eE+-]+), available=([0-9.eE+-]+)\))?\)\)$/

function jbQuotaFromLegacy(state: string): JbQuotaNumbers | null {
  const match = JB_LEGACY_QUOTA.exec(state) ?? JB_JBAI_QUOTA.exec(state)
  if (!match) return null
  const tariffMax = Number(match[5])
  const used = Number(match[4])
  if (!Number.isFinite(tariffMax) || tariffMax <= 0 || !Number.isFinite(used) || used < 0) return null
  const topUpAvailable = match[8] != null ? Number(match[8]) : null
  const topUpMax = match[9] != null ? Number(match[9]) : null
  return {
    used,
    maximum: tariffMax,
    topUpCredits:
      topUpAvailable != null && topUpMax != null && Number.isFinite(topUpAvailable) && topUpAvailable > 0
        ? Math.min(topUpMax, topUpAvailable) / JB_UNITS_PER_CREDIT
        : null,
    resetsAt: null
  }
}

function jbQuotaFromJunie(state: string): JbQuotaNumbers | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(state)
  } catch {
    return null
  }
  const tariff = objOf(objOf(parsed)?.tariffQuota)
  if (!tariff) return null
  const amount = (field: unknown): number | null => num(objOf(field)?.amount)
  const used = amount(tariff.current)
  const maximum = amount(tariff.maximum)
  if (used == null || maximum == null || maximum <= 0 || used < 0) return null
  const top = objOf(objOf(parsed)?.topUpQuota)
  const topAvailable = top ? amount(top.available) : null
  const topMaximum = top ? amount(top.maximum) : null
  return {
    used,
    maximum,
    topUpCredits:
      topAvailable != null && topMaximum != null && topMaximum > 0 && topAvailable >= 0
        ? Math.min(topAvailable, topMaximum) / JB_UNITS_PER_CREDIT
        : null,
    resetsAt: null
  }
}

const JB_LEGACY_REFILL = /^Known\(next=([^,)\s]+), tariff=QuotaRefillInfoTariff\(amount=([0-9.eE+-]+), duration=([^,)\s]+)\)\)$/
const JB_JBAI_REFILL = /^Known\(refill=JbaiQuotaRefill\(tariff=JbaiQuotaTariff\(amount=([0-9.eE+-]+), period=([^,)\s]+)\), next=([^,)\s]+), last=[^,)\s]+\)$/

function jbRefillFromLine(line: string): number | null {
  const state = afterMarker(line, JB_REFILL_MARKER)
  if (state == null) return null
  const legacy = JB_LEGACY_REFILL.exec(state)
  if (legacy) return isoOrNumericMs(legacy[1])
  const jbai = JB_JBAI_REFILL.exec(state)
  return jbai ? isoOrNumericMs(jbai[3]) : null
}

/** Newest complete quota record in a log tail; an unrecognized latest record invalidates it. */
export function jetbrainsQuotaFromLog(content: string): { at: number; quota: JbQuotaNumbers } | null {
  const lines = content.split(/\r?\n/).filter((line) => line.length > 0).reverse()
  let quota: { at: number; quota: JbQuotaNumbers } | null = null
  let resetsAt: number | null = null
  let sawRefill = false
  for (const line of lines) {
    if (line.includes(JB_QUOTA_MARKER + JB_DISABLED_ASSISTANT)) continue
    const legacy = afterMarker(line, JB_QUOTA_MARKER)
    const junie = afterMarker(line, JB_JUNIE_MARKER)
    if (legacy != null || junie != null) {
      const parsed = legacy != null ? jbQuotaFromLegacy(legacy) : jbQuotaFromJunie(junie ?? '')
      if (!parsed) {
        if (!quota) return null
        break
      }
      if (!quota) quota = { at: jbLogTimestamp(line) ?? 0, quota: parsed }
    } else if (!sawRefill && line.includes(JB_REFILL_MARKER)) {
      sawRefill = true
      resetsAt = jbRefillFromLine(line)
    }
    if (quota && sawRefill) break
  }
  if (!quota) return null
  return { at: quota.at, quota: { ...quota.quota, resetsAt: resetsAt ?? quota.quota.resetsAt } }
}

async function readLogTail(path: string): Promise<string | null> {
  try {
    const info = await stat(path)
    const { open } = await import('node:fs/promises')
    const handle = await open(path, 'r')
    try {
      const count = Math.min(info.size, JB_LOG_TAIL)
      const buf = Buffer.alloc(count)
      await handle.read(buf, 0, count, info.size - count)
      if (count === 0 || buf[count - 1] !== 0x0a) return null
      const start = info.size > JB_LOG_TAIL ? buf.indexOf(0x0a) : -1
      const slice = start >= 0 ? buf.subarray(start + 1) : buf
      return slice.toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

function jbIdeFromDir(name: string, root: string): JbIdeHit | null {
  const lower = name.toLowerCase()
  for (const [prefix, display] of JB_IDE_PREFIXES) {
    if (!lower.startsWith(prefix.toLowerCase())) continue
    const version = name.slice(prefix.length) || 'Unknown'
    const basePath = join(root, name)
    return { name: `${display} ${version}`, quotaPath: join(basePath, 'options', JB_QUOTA_FILE), basePath }
  }
  return null
}

async function detectJbIdes(deps: ProbeDeps): Promise<JbIdeHit[]> {
  const found: JbIdeHit[] = []
  for (const root of jetbrainsConfigRoots(deps)) {
    let names: string[]
    try {
      names = await readdir(root)
    } catch {
      continue
    }
    for (const name of names) {
      const ide = jbIdeFromDir(name, root)
      if (ide) found.push(ide)
    }
  }
  return found
}

async function jbMtime(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return null
  }
}

function jbBody(plan: string | null, quota: JbQuotaNumbers): string {
  return JSON.stringify({
    plan,
    windows: [
      { id: 'jetbrainsMonthly', percent: Math.max(0, Math.min(100, (quota.used / quota.maximum) * 100)), resetsAt: quota.resetsAt }
    ],
    topUpCredits: quota.topUpCredits,
    stale: false
  })
}

export async function probeJetBrains(deps: ProbeDeps): Promise<QuotaOutcome> {
  const ides = await detectJbIdes(deps)
  const evidence = await Promise.all(
    ides.map(async (ide) => {
      const xmlAt = await jbMtime(ide.quotaPath)
      const logPath = jetbrainsLogPath(ide.basePath, deps)
      const content = logPath ? await readLogTail(logPath) : null
      const log = content ? jetbrainsQuotaFromLog(content) : null
      return { ide, xmlAt, log, at: Math.max(xmlAt ?? 0, log?.at ?? 0) }
    })
  )
  const selected = evidence.filter((item) => item.at > 0).sort((a, b) => b.at - a.at)[0]
  if (!selected) return { available: false, reason: 'no-auth' }
  // A newer log replaces a stale XML; an unreadable XML is not papered over with
  // an older log.
  if (selected.log && selected.xmlAt != null && selected.log.at > selected.xmlAt) {
    return { available: true, body: jbBody(selected.ide.name, selected.log.quota) }
  }
  if (selected.xmlAt != null) {
    const xmlText = (await readFile(selected.ide.quotaPath, 'utf8').catch(() => '')) || ''
    const xml = jetbrainsQuotaFromXml(xmlText)
    if (!xml) return { available: false, reason: 'parse-failed' }
    return { available: true, body: jbBody(selected.ide.name, xml) }
  }
  if (selected.log) return { available: true, body: jbBody(selected.ide.name, selected.log.quota) }
  return { available: false, reason: 'no-auth' }
}
