/**
 * CLI / vendor-endpoint probes: Factory Droid, Devin (Connect-RPC) and Amp (the
 * `amp usage` CLI sheet).
 *
 * Factory reads `FACTORY_API_KEY` (or the droid CLI's own `~/.factory/.env`) and
 * asks the official billing endpoints. Devin reads the CLI's
 * `credentials.toml` (`windsurf_api_key`) and sends it in a Connect-RPC JSON
 * body. Amp runs the CLI and parses its balance sheet — no credential file is
 * read at all there.
 *
 * Every response is read by NAME and anything missing or contradictory degrades
 * the window: a drifted payload never becomes a painted 0%.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'
import {
  PROBE_TIMEOUT_MS,
  finite,
  isTimeoutError,
  num,
  objOf,
  readTextFile,
  safeToken,
  str,
  type ProbeDeps
} from './shared'

// ===== Factory Droid =====

const FACTORY_BILLING_LIMITS_URL = 'https://api.factory.ai/api/billing/limits'
const FACTORY_LEGACY_USAGE_URL = 'https://api.factory.ai/api/organization/subscription/usage?useCache=true'
const FACTORY_AUTH_ME_URL = 'https://api.factory.ai/api/app/auth/me'
const PLAN_MAX_LENGTH = 80

export interface FactoryWindow {
  id:
    | 'factoryFiveHour'
    | 'factoryWeekly'
    | 'factoryMonthly'
    | 'factoryCoreFiveHour'
    | 'factoryCoreWeekly'
    | 'factoryCoreMonthly'
    | 'factoryStandard'
    | 'factoryPremium'
  percent: number
  resetsAt: number | null
}

/** Only `FACTORY_API_KEY=…` / `export FACTORY_API_KEY=…` lines are read. */
export function apiKeyFromDotEnv(raw: string): string | null {
  for (const line of raw.split('\n')) {
    const match = /^export\s+FACTORY_API_KEY\s*=\s*(.+)$|^FACTORY_API_KEY\s*=\s*(.+)$/.exec(line.trim())
    const value = (match?.[1] ?? match?.[2])?.trim()
    if (!value) continue
    const unquoted = value.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim()
    if (unquoted === '') continue
    if (safeToken(unquoted) == null) continue
    return unquoted
  }
  return null
}

function factoryWindowEndMs(value: unknown): number | null {
  if (typeof value === 'number') {
    const ms = value > 1e12 ? value : value * 1000
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return factoryWindowEndMs(numeric)
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value))
}

/**
 * One billing window. A window that ended (a past `windowEnd` with no
 * `secondsRemaining`) is stale server-side and reads as 0%, mirroring the web
 * UI; a window that never started keeps its percentage with no reset.
 */
export function windowFromBilling(raw: unknown, now: number): { percent: number; resetsAt: number | null } | null {
  const window = objOf(raw)
  if (!window) return null
  const usedPercent = finite(window.usedPercent)
  if (usedPercent == null) return null
  const end = factoryWindowEndMs(window.windowEnd)
  const secondsRemaining = finite(window.secondsRemaining)
  let resetsAt: number | null = null
  if (secondsRemaining != null && secondsRemaining > 0) resetsAt = now + secondsRemaining * 1000
  else if (end != null && end > now) resetsAt = end
  const percent = resetsAt == null && end != null ? 0 : clampPct(usedPercent)
  return { percent, resetsAt }
}

const FACTORY_STANDARD_IDS: [FactoryWindow['id'], FactoryWindow['id'], FactoryWindow['id']] = [
  'factoryFiveHour',
  'factoryWeekly',
  'factoryMonthly'
]
const FACTORY_CORE_IDS: [FactoryWindow['id'], FactoryWindow['id'], FactoryWindow['id']] = [
  'factoryCoreFiveHour',
  'factoryCoreWeekly',
  'factoryCoreMonthly'
]

function factoryPoolWindows(
  pool: unknown,
  now: number,
  ids: [FactoryWindow['id'], FactoryWindow['id'], FactoryWindow['id']]
): FactoryWindow[] {
  const obj = objOf(pool)
  if (!obj) return []
  const out: FactoryWindow[] = []
  const keys = ['fiveHour', 'weekly', 'monthly'] as const
  for (let index = 0; index < keys.length; index += 1) {
    const parsed = windowFromBilling(obj[keys[index]], now)
    if (!parsed) continue
    out.push({ id: ids[index] as FactoryWindow['id'], percent: parsed.percent, resetsAt: parsed.resetsAt })
  }
  return out
}

function factoryCoreHasUsage(core: Record<string, unknown>): boolean {
  for (const key of ['fiveHour', 'weekly', 'monthly'] as const) {
    const window = objOf(core[key])
    if (!window) continue
    if ((finite(window.usedPercent) ?? 0) > 0) return true
    if (window.windowEnd != null || finite(window.secondsRemaining) != null) return true
  }
  return false
}

export function windowsFromFactoryLimits(
  payload: unknown,
  now: number
): { windows: FactoryWindow[]; topUpCredits: number | null } | null {
  const root = objOf(payload)
  if (!root || root.usesTokenRateLimitsBilling !== true) return null
  const limits = objOf(root.limits)
  const standard = objOf(limits?.standard)
  if (!limits || !standard) return null
  const windows = factoryPoolWindows(standard, now, FACTORY_STANDARD_IDS)
  const core = objOf(limits.core)
  if (core && factoryCoreHasUsage(core)) windows.push(...factoryPoolWindows(core, now, FACTORY_CORE_IDS))
  const balanceCents = finite(root.extraUsageBalanceCents)
  const topUpCredits = balanceCents != null && balanceCents >= 0 ? balanceCents / 100 : null
  return { windows, topUpCredits }
}

/**
 * Legacy Standard/Premium accounts answer `/api/organization/subscription/usage`
 * with token counts against an allowance. `usedRatio` (0..1) wins when present.
 */
export function windowsFromFactoryLegacy(payload: unknown, now: number): FactoryWindow[] | null {
  const usage = objOf(objOf(payload)?.usage)
  if (!usage) return null
  const windows: FactoryWindow[] = []
  const pools: Array<{ key: 'standard' | 'premium'; id: FactoryWindow['id'] }> = [
    { key: 'standard', id: 'factoryStandard' },
    { key: 'premium', id: 'factoryPremium' }
  ]
  for (const pool of pools) {
    const tokenUsage = objOf(usage[pool.key])
    if (!tokenUsage) continue
    const ratio = finite(tokenUsage.usedRatio)
    let percent: number | null = null
    if (ratio != null && ratio >= 0 && ratio <= 1) {
      percent = clampPct(ratio * 100)
    } else {
      const used = finite(tokenUsage.userTokens)
      const allowance = finite(tokenUsage.totalAllowance)
      if (used != null && used >= 0 && allowance != null && allowance > 0) {
        percent = clampPct((used / allowance) * 100)
      }
    }
    if (percent == null) continue
    const end = factoryWindowEndMs(usage.endDate)
    windows.push({ id: pool.id, percent, resetsAt: end != null && end > now ? end : null })
  }
  return windows.length > 0 ? windows : null
}

/** Plan label from `/api/app/auth/me`; a missing plan never fails the quota read. */
export function planFromFactoryAuth(payload: unknown): string | null {
  const organization = objOf(objOf(payload)?.organization)
  const subscription = objOf(organization?.subscription)
  const plan = objOf(objOf(subscription?.orbSubscription)?.plan)
  const name = str(plan?.name)
  if (name != null) return name.slice(0, PLAN_MAX_LENGTH)
  const tier = str(subscription?.factoryTier)
  return tier != null ? tier.slice(0, PLAN_MAX_LENGTH) : null
}

interface FactoryJsonResult {
  ok: boolean
  status: number
  json: unknown
}

async function factoryGet(deps: ProbeDeps, url: string, apiKey: string): Promise<FactoryJsonResult> {
  const res = await deps.fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'x-factory-client': 'web-app'
    },
    redirect: 'error',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
  })
  if (!res.ok) return { ok: false, status: res.status, json: null }
  try {
    return { ok: true, status: res.status, json: JSON.parse(await res.text()) }
  } catch {
    return { ok: false, status: res.status, json: null }
  }
}

export async function probeFactory(deps: ProbeDeps): Promise<QuotaOutcome> {
  let apiKey = safeToken(deps.env?.FACTORY_API_KEY)
  if (apiKey == null) {
    const envFile = join(deps.homeDir ?? '', '.factory', '.env')
    const raw = await readTextFile(envFile)
    if (raw != null) apiKey = apiKeyFromDotEnv(raw)
  }
  if (apiKey == null) return { available: false, reason: 'no-auth' }

  const now = (deps.now ?? Date.now)()
  try {
    let windows: FactoryWindow[] = []
    let topUpCredits: number | null = null
    const limits = await factoryGet(deps, FACTORY_BILLING_LIMITS_URL, apiKey)
    let tryLegacy = false
    if (limits.ok) {
      const fromLimits = windowsFromFactoryLimits(limits.json, now)
      if (fromLimits) {
        windows = fromLimits.windows
        topUpCredits = fromLimits.topUpCredits
      } else {
        tryLegacy = true
      }
    } else if (limits.status === 401 || limits.status === 403) {
      return { available: false, reason: 'reauth' }
    } else {
      // Legacy Standard/Premium accounts may not serve /billing/limits at all,
      // and a 200 carrying an HTML challenge parses as no-status.
      tryLegacy = true
    }
    if (tryLegacy) {
      const legacy = await factoryGet(deps, FACTORY_LEGACY_USAGE_URL, apiKey)
      if (!legacy.ok) return { available: false, reason: `http-${legacy.status}` }
      const legacyWindows = windowsFromFactoryLegacy(legacy.json, now)
      if (!legacyWindows) return { available: false, reason: 'parse-failed' }
      windows = legacyWindows
    }
    if (windows.length === 0) return { available: false, reason: 'parse-failed' }

    let plan: string | null = null
    try {
      const auth = await factoryGet(deps, FACTORY_AUTH_ME_URL, apiKey)
      if (auth.ok) plan = planFromFactoryAuth(auth.json)
    } catch {
      // The plan label is garnish; the windows stand on their own.
    }
    return { available: true, body: JSON.stringify({ plan, windows, topUpCredits, stale: false }) }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

// ===== Devin =====

const DEVIN_USER_STATUS_URL =
  'https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus'
const DEVIN_RESET_MIN = 1_000_000_000
const DEVIN_RESET_MAX = 4_200_000_000

export interface DevinWindow {
  id: 'devinDaily' | 'devinWeekly'
  percent: number
  resetsAt: number | null
}

export function devinCredentialCandidates(deps: ProbeDeps): string[] {
  const env = deps.env ?? {}
  const home = deps.homeDir ?? ''
  const paths: string[] = []
  if (env.APPDATA) paths.push(join(env.APPDATA, 'devin', 'credentials.toml'))
  const xdg = env.XDG_DATA_HOME?.trim()
  if (xdg) paths.push(join(xdg, 'devin', 'credentials.toml'))
  paths.push(join(home, '.local', 'share', 'devin', 'credentials.toml'))
  return paths
}

/** The only value taken from the CLI's credentials file. */
export function windsurfApiKeyFromToml(raw: string): string | null {
  let root: unknown
  try {
    root = parseToml(raw)
  } catch {
    return null
  }
  const obj = objOf(root)
  const tables: unknown[] = [root, ...(obj ? Object.values(obj) : [])]
  for (const table of tables) {
    const key = objOf(table)?.windsurf_api_key
    if (typeof key !== 'string') continue
    const token = safeToken(key)
    if (token != null) return token
  }
  return null
}

function devinResetMs(value: unknown): { absent: true } | { absent: false; ok: boolean; at: number } {
  if (value == null) return { absent: true }
  const seconds = num(value)
  if (seconds == null || seconds < DEVIN_RESET_MIN || seconds > DEVIN_RESET_MAX) {
    return { absent: false, ok: false, at: 0 }
  }
  return { absent: false, ok: true, at: seconds * 1000 }
}

/**
 * Daily/weekly REMAINING percentages inverted into the consumed percentage the
 * cards render. A reset without a remaining percentage is an exhausted window;
 * a remaining percentage without a reset keeps `resetsAt: null`.
 */
export function windowsFromDevinStatus(payload: unknown): DevinWindow[] | null {
  const planStatus = objOf(objOf(objOf(payload)?.userStatus)?.planStatus)
  if (!planStatus) return null
  const windows: DevinWindow[] = []
  const pools: Array<{
    remainingKey: 'dailyQuotaRemainingPercent' | 'weeklyQuotaRemainingPercent'
    resetKey: 'dailyQuotaResetAtUnix' | 'weeklyQuotaResetAtUnix'
    id: DevinWindow['id']
  }> = [
    { remainingKey: 'dailyQuotaRemainingPercent', resetKey: 'dailyQuotaResetAtUnix', id: 'devinDaily' },
    { remainingKey: 'weeklyQuotaRemainingPercent', resetKey: 'weeklyQuotaResetAtUnix', id: 'devinWeekly' }
  ]
  for (const pool of pools) {
    const remaining = num(planStatus[pool.remainingKey])
    const reset = devinResetMs(planStatus[pool.resetKey])
    if (remaining == null && reset.absent) continue
    if (!reset.absent && !reset.ok) continue
    const used = remaining == null ? 100 : clampPct(100 - remaining)
    windows.push({ id: pool.id, percent: used, resetsAt: reset.absent ? null : reset.at })
  }
  return windows.length > 0 ? windows : null
}

export function planFromDevinStatus(payload: unknown): string | null {
  const planInfo = objOf(objOf(objOf(objOf(payload)?.userStatus)?.planStatus)?.planInfo)
  const name = str(planInfo?.planName)
  return name != null ? name.slice(0, PLAN_MAX_LENGTH) : null
}

export async function probeDevin(deps: ProbeDeps): Promise<QuotaOutcome> {
  let apiKey: string | null = null
  for (const path of devinCredentialCandidates(deps)) {
    const raw = await readFile(path, 'utf8').catch(() => null)
    if (raw == null) continue
    apiKey = windsurfApiKeyFromToml(raw)
    if (apiKey != null) break
  }
  if (apiKey == null) return { available: false, reason: 'no-auth' }
  try {
    const res = await deps.fetchImpl(DEVIN_USER_STATUS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
      body: JSON.stringify({
        metadata: {
          apiKey,
          ideName: 'devin-cli',
          extensionName: 'devin-cli',
          ideVersion: '0.0.0',
          extensionVersion: '0.0.0'
        }
      }),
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
    const windows = windowsFromDevinStatus(parsed)
    if (!windows) return { available: false, reason: 'parse-failed' }
    return {
      available: true,
      body: JSON.stringify({ plan: planFromDevinStatus(parsed), windows, topUpCredits: null, stale: false })
    }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

// ===== Amp =====

export interface AmpUsageMeters {
  plan: string | null
  freeRemainingPercent: number | null
  subscriptionOtherRemainingPercent: number | null
  subscriptionOrbRemainingPercent: number | null
  subscriptionResetsAt: number | null
  individualCreditsUsd: number | null
  workspaceCreditsUsd: number | null
}

export interface AmpCliResult {
  code: number | null
  out: string
  err: string
  missing: boolean
  timedOut: boolean
}

const AMP_CLI_TIMEOUT_MS = 10_000
/** Cap the capture: a runaway CLI must not grow the main-process heap. */
const AMP_CAP_BYTES = 256 * 1024

function ampPercentValue(value: string | undefined): number | null {
  if (value == null) return null
  const parsed = Number.parseFloat(value)
  if (!Number.isFinite(parsed) || parsed < 0) return null
  return Math.min(parsed, 100)
}

function ampMoneyValue(value: string | undefined): number | null {
  if (value == null) return null
  const parsed = Number.parseFloat(value.replace(/,/g, ''))
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

/** Strip ANSI escapes and Markdown bold: both wrap the meter labels. */
function ampNormalizeLine(line: string): string {
  // eslint-disable-next-line no-control-regex
  return line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\*\*/g, '').trim()
}

/**
 * One `amp usage` sheet, parsed by label. A line that drifts from the known
 * wording costs only its own meter; a sheet with no meter at all is null.
 */
export function parseAmpUsageText(text: string, now: number = Date.now()): AmpUsageMeters | null {
  const meters: AmpUsageMeters = {
    plan: null,
    freeRemainingPercent: null,
    subscriptionOtherRemainingPercent: null,
    subscriptionOrbRemainingPercent: null,
    subscriptionResetsAt: null,
    individualCreditsUsd: null,
    workspaceCreditsUsd: null
  }
  for (const rawLine of text.split('\n')) {
    const line = ampNormalizeLine(rawLine)
    if (line === '') continue

    const free = /^Amp Free:\s*(\d+(?:\.\d+)?)\s*%\s*remaining/.exec(line)
    if (free) {
      meters.freeRemainingPercent = ampPercentValue(free[1])
      continue
    }

    const subscription =
      /^Amp (.+?) Subscription:\s*(\d+(?:\.\d+)?)\s*%\s*other usage(?:\s+and\s+(\d+(?:\.\d+)?)\s*%\s*orb usage)?\s*remaining/.exec(
        line
      )
    if (subscription) {
      const plan = subscription[1]?.trim().slice(0, 80) ?? ''
      if (plan !== '') meters.plan = plan
      meters.subscriptionOtherRemainingPercent = ampPercentValue(subscription[2])
      meters.subscriptionOrbRemainingPercent = ampPercentValue(subscription[3])
      const renewal = /resets upon renewal in (\d+)\s*days?/.exec(line)
      if (renewal) {
        const days = Number.parseInt(renewal[1] as string, 10)
        if (Number.isFinite(days) && days >= 0) meters.subscriptionResetsAt = now + days * 86_400_000
      }
      continue
    }

    const individual = /^Individual credits:\s*\$([\d,]+(?:\.\d+)?)\s*remaining/.exec(line)
    if (individual) {
      meters.individualCreditsUsd = ampMoneyValue(individual[1])
      continue
    }

    const workspace = /^Workspace credits:\s*\$([\d,]+(?:\.\d+)?)\s*remaining/.exec(line)
    if (workspace) meters.workspaceCreditsUsd = ampMoneyValue(workspace[1])
  }

  const hasMeter =
    meters.freeRemainingPercent != null ||
    meters.subscriptionOtherRemainingPercent != null ||
    meters.subscriptionOrbRemainingPercent != null ||
    meters.individualCreditsUsd != null ||
    meters.workspaceCreditsUsd != null
  return hasMeter ? meters : null
}

/** The normalized body: CONSUMED percentages plus the credit balances as USD. */
export function bodyFromAmpMeters(meters: AmpUsageMeters): string {
  const windows: Array<{ id: string; percent: number; resetsAt: number | null }> = []
  if (meters.freeRemainingPercent != null) {
    windows.push({ id: 'ampFree', percent: clampPct(100 - meters.freeRemainingPercent), resetsAt: null })
  }
  if (meters.subscriptionOtherRemainingPercent != null) {
    windows.push({
      id: 'ampSubscriptionOther',
      percent: clampPct(100 - meters.subscriptionOtherRemainingPercent),
      resetsAt: meters.subscriptionResetsAt
    })
  }
  if (meters.subscriptionOrbRemainingPercent != null) {
    windows.push({
      id: 'ampSubscriptionOrb',
      percent: clampPct(100 - meters.subscriptionOrbRemainingPercent),
      resetsAt: meters.subscriptionResetsAt
    })
  }
  return JSON.stringify({
    plan: meters.plan,
    windows,
    topUpCredits: meters.individualCreditsUsd,
    workspaceCredits: meters.workspaceCreditsUsd,
    stale: false
  })
}

/**
 * Run `amp usage` once through the injected executor. npm-global installs land
 * as `amp.cmd` on Windows, which CreateProcess cannot start directly, so the
 * Windows call goes through `cmd.exe /c` with a constant argv (no injection
 * surface, since the shell adds none of its own arguments).
 */
export async function runAmpUsageCli(deps: ProbeDeps): Promise<AmpCliResult> {
  const execFileImpl = deps.execFileImpl
  if (!execFileImpl) return { code: null, out: '', err: '', missing: true, timedOut: false }
  const isWin = (deps.platform ?? process.platform) === 'win32'
  const file = isWin ? 'cmd.exe' : 'amp'
  const args = isWin ? ['/c', 'amp', 'usage'] : ['usage']
  try {
    const { stdout } = await execFileImpl(file, args, {
      timeout: AMP_CLI_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: AMP_CAP_BYTES
    })
    return { code: 0, out: stdout ?? '', err: '', missing: false, timedOut: false }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { killed?: boolean; stdout?: string }
    if (err.code === 'ENOENT') return { code: null, out: '', err: '', missing: true, timedOut: false }
    if (err.killed === true) return { code: null, out: '', err: '', missing: false, timedOut: true }
    // A non-zero exit with parseable output is still accepted (tokscale's
    // precedent: complete output beats a late panic).
    const out = typeof err.stdout === 'string' ? err.stdout : ''
    return { code: 1, out, err: '', missing: false, timedOut: false }
  }
}

export async function probeAmp(deps: ProbeDeps): Promise<QuotaOutcome> {
  try {
    const result = await runAmpUsageCli(deps)
    if (result.missing) return { available: false, reason: 'no-cli' }
    if (result.timedOut) return { available: false, reason: 'timeout' }
    const meters = parseAmpUsageText(result.out, (deps.now ?? Date.now)())
    if (!meters) return { available: false, reason: 'parse-failed' }
    return { available: true, body: bodyFromAmpMeters(meters) }
  } catch {
    return { available: false, reason: 'probe-failed' }
  }
}
