/**
 * Console-card probes: the four cards that read a MANUALLY pasted credential
 * instead of a local login — `opendesign` (a Cookie header), and `alibaba` /
 * `qwen` / `alitoken` (a "copy as cURL" command from the console's own Network
 * panel).
 *
 * A pasted request is a credential: its Cookie header IS the session. It is
 * stored encrypted by `store.ts` and never re-emitted anywhere except the
 * request it authenticates.
 *
 * Replaying the console's own request is the only reliable way to read these
 * quotas: the session token each console holds lives in page runtime state, not
 * in a cookie this app can reconstruct, so a rebuilt request is rejected as
 * "not logged in".
 *
 * All requests go through the injected `fetchImpl` with `redirect: 'error'` and a
 * bounded timeout, and the URL/host allowlists are re-applied on every use —
 * the stored text is on disk and could have been edited by hand.
 */

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'
import { isTimeoutError, objOf, shortDetail, num } from './shared'
import type { ProbeDeps } from './shared'

/** Hosts a pasted console request may target, by suffix. */
const ALIYUN_HOSTS = ['aliyun.com', 'alibabacloud.com', 'qwencloud.com']

/** Headers a console RPC needs; anything else a page could inject is dropped. */
const KEPT_HEADERS = [
  'cookie',
  'content-type',
  'accept',
  'origin',
  'referer',
  'x-xsrf-token',
  'x-csrf-token',
  'x-requested-with',
  'user-agent'
]

const PASTE_TIMEOUT_MS = 20_000

export interface PastedRequest {
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body: string
}

export type PastedTarget = 'alibaba' | 'alitoken' | 'qwen'

export type ParseResult =
  | { ok: true; request: PastedRequest; target: PastedTarget }
  | {
      ok: false
      reason:
        | 'empty'
        | 'no-url'
        | 'bad-url'
        | 'not-https'
        | 'host-not-allowed'
        | 'unknown-console'
        | 'no-cookie'
    }

function allowedAliyunHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return ALIYUN_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
}

/** Shell-like tokenizer: single/double quotes, backslash escapes outside them. */
export function tokenizeCurl(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i] as string
    if (quote) {
      if (char === quote) {
        quote = null
        continue
      }
      if (char === '\\' && quote === '"' && i + 1 < input.length) {
        current += input[i + 1]
        i += 1
        continue
      }
      current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started || current !== '') {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    if (char === '\\' && i + 1 < input.length) {
      current += input[i + 1]
      i += 1
      started = true
      continue
    }
    current += char
    started = true
  }
  if (started || current !== '') tokens.push(current)
  return tokens
}

function targetFor(request: PastedRequest): PastedTarget | null {
  const host = new URL(request.url).hostname.toLowerCase()
  if (host.endsWith('qwencloud.com')) return 'qwen'
  if (/tokenplan|\/personal\/api\//i.test(request.url) || /tokenplan|personal/i.test(request.body)) {
    return 'alitoken'
  }
  if (/codingplan/i.test(request.url) || /codingplan/i.test(request.body)) return 'alibaba'
  return null
}

/**
 * Parse a "copy as cURL" command.
 *
 * A bare `Cookie: …` header cannot carry the URL, so it is rejected: the
 * console's own request is what makes the replay trustworthy.
 */
export function parseCurl(input: string): ParseResult {
  const text = input.replace(/\\\r?\n/g, ' ').trim()
  if (text === '') return { ok: false, reason: 'empty' }
  if (!/\bcurl\b/i.test(text) && /^\s*(cookie|accept|content-type)\s*:/im.test(text)) {
    return { ok: false, reason: 'no-url' }
  }

  const tokens = tokenizeCurl(text)
  let url = ''
  let method = ''
  const headers: Record<string, string> = {}
  let body = ''

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string
    const value = (): string => (i + 1 < tokens.length ? (tokens[i + 1] as string) : '')
    if (token === '-H' || token === '--header') {
      const raw = value()
      i += 1
      const colon = raw.indexOf(':')
      if (colon > 0) {
        const name = raw.slice(0, colon).trim()
        const headerValue = raw.slice(colon + 1).trim()
        // Header injection cannot survive a newline in a value.
        if (name !== '' && !/[\r\n]/.test(headerValue)) headers[name.toLowerCase()] = headerValue
      }
      continue
    }
    if (token === '-X' || token === '--request') {
      method = value().toUpperCase()
      i += 1
      continue
    }
    if (token === '-d' || token === '--data' || token === '--data-raw' || token === '--data-binary') {
      body = value()
      i += 1
      continue
    }
    if (token === '-b' || token === '--cookie') {
      const raw = value()
      i += 1
      if (!/[\r\n]/.test(raw)) headers.cookie = raw
      continue
    }
    if (token === '--url') {
      url = value()
      i += 1
      continue
    }
    if (token.startsWith('http://') || token.startsWith('https://')) {
      if (url === '') url = token
      continue
    }
  }

  if (url === '') return { ok: false, reason: 'no-url' }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, reason: 'bad-url' }
  }
  if (parsed.protocol !== 'https:') return { ok: false, reason: 'not-https' }
  if (!allowedAliyunHost(parsed.hostname)) return { ok: false, reason: 'host-not-allowed' }
  if (!headers.cookie || headers.cookie.trim() === '') return { ok: false, reason: 'no-cookie' }

  const kept: Record<string, string> = {}
  for (const name of KEPT_HEADERS) {
    const value = headers[name]
    if (value) kept[name] = value
  }

  const request: PastedRequest = {
    url: parsed.toString(),
    method: method === 'GET' ? 'GET' : 'POST',
    headers: kept,
    body
  }
  const target = targetFor(request)
  if (!target) return { ok: false, reason: 'unknown-console' }
  return { ok: true, request, target }
}

/** Re-validate a stored request before replaying it (the file can be hand-edited). */
export function sanitizeStoredPastedRequest(raw: unknown): PastedRequest | null {
  const candidate = objOf(raw)
  if (!candidate || typeof candidate.url !== 'string') return null
  let parsed: URL
  try {
    parsed = new URL(candidate.url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || !allowedAliyunHost(parsed.hostname)) return null
  const rawHeaders = objOf(candidate.headers)
  if (!rawHeaders) return null
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(rawHeaders)) {
    const key = name.toLowerCase()
    if (!KEPT_HEADERS.includes(key) || typeof value !== 'string' || /[\r\n]/.test(value)) continue
    headers[key] = value
  }
  if (!headers.cookie) return null
  return {
    url: parsed.toString(),
    method: candidate.method === 'GET' ? 'GET' : 'POST',
    headers,
    body: typeof candidate.body === 'string' ? candidate.body : ''
  }
}

// ===== Ali console payload → windows =====

export interface AliWindow {
  id: 'ali5h' | 'aliWeekly' | 'aliMonthly'
  percent: number
  resetsAt: number | null
}

function parseConsoleTime(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (/^\d+$/.test(trimmed)) return parseConsoleTime(Number(trimmed))
  // A console wall-clock string without a zone is taken as UTC; reading it in
  // the machine's zone would shift every reset countdown by the UTC offset.
  const zoned = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed
  const parsed = Date.parse(zoned)
  return Number.isFinite(parsed) ? parsed : null
}

/** Depth-first objects, so a nested `data` wrapper needs no fixed path. */
function objects(value: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (value === null || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    for (const item of value) objects(item, out)
    return out
  }
  const record = value as Record<string, unknown>
  out.push(record)
  for (const child of Object.values(record)) objects(child, out)
  return out
}

function aliWindowOf(
  source: Record<string, unknown>,
  id: AliWindow['id'],
  usedKeys: string[],
  totalKeys: string[],
  resetKeys: string[]
): AliWindow | null {
  let used: number | null = null
  let total: number | null = null
  for (const key of usedKeys) {
    used = num(source[key])
    if (used != null) break
  }
  for (const key of totalKeys) {
    total = num(source[key])
    if (total != null) break
  }
  if (used == null || total == null || total <= 0 || used < 0) return null
  let resetsAt: number | null = null
  for (const key of resetKeys) {
    resetsAt = parseConsoleTime(source[key])
    if (resetsAt != null) break
  }
  return { id, percent: Math.max(0, Math.min(100, (used / total) * 100)), resetsAt }
}

/**
 * The three quota windows from a OneConsole payload. The Coding Plan answers
 * under `codingPlanQuotaInfo`; the personal token plan uses the same counter
 * names in its usage object. A payload with no usable counter returns null —
 * this never degrades to 0%.
 */
export function windowsFromConsolePayload(payload: unknown): AliWindow[] | null {
  const candidates = objects(payload)
  // More than one plan instance means the payload does not identify a single
  // account; reporting the first would be a plausible but wrong percentage.
  const withInfo = candidates.filter(
    (record) => record.codingPlanQuotaInfo && typeof record.codingPlanQuotaInfo === 'object'
  )
  if (withInfo.length > 1) return null
  let source: Record<string, unknown> | null = null
  if (withInfo.length === 1) {
    source = objOf(withInfo[0]?.codingPlanQuotaInfo)
  } else {
    const direct = candidates.filter(
      (record) => 'per5HourUsedQuota' in record || 'perWeekUsedQuota' in record || 'perBillMonthUsedQuota' in record
    )
    if (direct.length !== 1) return null
    source = direct[0] ?? null
  }
  if (!source) return null
  const windows: AliWindow[] = []
  const five = aliWindowOf(
    source,
    'ali5h',
    ['per5HourUsedQuota', 'perFiveHourUsedQuota'],
    ['per5HourTotalQuota', 'perFiveHourTotalQuota'],
    ['per5HourQuotaNextRefreshTime', 'perFiveHourQuotaNextRefreshTime']
  )
  if (five) windows.push(five)
  const weekly = aliWindowOf(source, 'aliWeekly', ['perWeekUsedQuota'], ['perWeekTotalQuota'], [
    'perWeekQuotaNextRefreshTime'
  ])
  if (weekly) windows.push(weekly)
  const monthly = aliWindowOf(
    source,
    'aliMonthly',
    ['perBillMonthUsedQuota', 'perMonthUsedQuota'],
    ['perBillMonthTotalQuota', 'perMonthTotalQuota'],
    ['perBillMonthQuotaNextRefreshTime', 'perMonthQuotaNextRefreshTime']
  )
  if (monthly) windows.push(monthly)
  return windows.length > 0 ? windows : null
}

function planName(payload: unknown): string | null {
  for (const record of objects(payload)) {
    for (const key of ['planName', 'instanceName', 'packageName']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim().slice(0, 80)
    }
  }
  return null
}

export async function replayPastedRequest(deps: ProbeDeps, request: PastedRequest): Promise<QuotaOutcome> {
  const trace = `pasted ${request.method}`
  try {
    const res = await deps.fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.method === 'GET' ? undefined : request.body,
      redirect: 'error',
      signal: AbortSignal.timeout(PASTE_TIMEOUT_MS)
    })
    if (res.status === 401 || res.status === 403) {
      return { available: false, reason: 'reauth', detail: shortDetail([`http-${res.status}`, trace]) }
    }
    if (!res.ok) return { available: false, reason: `http-${res.status}`, detail: trace }
    const text = await res.text()
    if (text.includes('ConsoleNeedLogin') || text.includes('Login.NotLogined')) {
      return { available: false, reason: 'reauth', detail: shortDetail(['need-login', trace]) }
    }
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      return { available: false, reason: 'parse-failed', detail: shortDetail([`not-json bytes=${text.length}`, trace]) }
    }
    const windows = windowsFromConsolePayload(payload)
    if (!windows) return { available: false, reason: 'parse-failed', detail: shortDetail(['no-window', trace]) }
    return {
      available: true,
      body: JSON.stringify({ plan: planName(payload), windows, topUpCredits: null, stale: false }),
      detail: trace
    }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network', detail: trace }
  }
}

/**
 * The three cURL cards: the pasted text is parsed once at save time
 * (`store.ts` keeps whatever the user pasted) and re-parsed here, so a text that
 * no longer parses simply reports `invalid-credential`.
 */
export async function probePastedCard(deps: ProbeDeps, rawText: string, target: PastedTarget): Promise<QuotaOutcome> {
  const parsed = parseCurl(rawText)
  if (!parsed.ok) return { available: false, reason: 'invalid-credential', detail: parsed.reason }
  if (parsed.target !== target) return { available: false, reason: 'invalid-credential', detail: 'wrong-console' }
  return replayPastedRequest(deps, parsed.request)
}

// ===== OpenDesign (pasted Cookie header) =====

const OPENDESIGN_API_BASE = 'https://amr-api.open-design.ai/api/v1'
const OPENDESIGN_CURRENT_WORKSPACE_URL = `${OPENDESIGN_API_BASE}/workspaces/current`
const OPENDESIGN_TIMEOUT_MS = 15_000
const OPENDESIGN_MAX_CREDENTIAL_CHARS = 16_384
const OPENDESIGN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/

export type OpendesignCredential =
  | { kind: 'control-key'; authorization: string }
  | { kind: 'cookie'; header: string }

/**
 * Accept either form: a `vela_ctrl_…` control key, or a Cookie request header
 * pasted from the browser's Network panel (with or without a `cookie:` prefix).
 * Control characters, newlines and oversized values are rejected here so nothing
 * hostile is ever decrypted back out of the store; an inference key is refused
 * by name — it cannot read quota and storing it would only produce 401s.
 */
export function normalizeOpendesignCredential(value: unknown): OpendesignCredential | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (raw === '' || raw.length > OPENDESIGN_MAX_CREDENTIAL_CHARS) return null
  // eslint-disable-next-line no-control-regex
  if (/[\r\n\u0000-\u001f\u007f]/.test(raw)) return null
  const withoutBearer = raw.replace(/^Bearer\s+/i, '')
  const looksCookie = /^cookie:/i.test(raw) || withoutBearer.includes('=') || withoutBearer.includes(';')
  if (!looksCookie && /^vela_ctrl_[A-Za-z0-9._-]{10,4080}$/.test(withoutBearer)) {
    return { kind: 'control-key', authorization: `Bearer ${withoutBearer}` }
  }
  if (/^sk-amr/i.test(withoutBearer)) return null
  const cookie = raw.replace(/^cookie:\s*/i, '')
  const parts = cookie
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length === 0) return null
  if (parts.some((part) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[\x21-\x3a\x3c-\x7e]*$/.test(part))) return null
  return { kind: 'cookie', header: parts.join('; ') }
}

/** A stored credential still has to normalise; anything else reads as absent. */
export function credentialFromStoredText(rawText: string | null): OpendesignCredential | null {
  if (rawText == null) return null
  return normalizeOpendesignCredential(rawText)
}

function workspaceIdOf(value: unknown): string | null {
  const record = objOf(value)
  const id = typeof record?.activeWorkspaceId === 'string' ? record.activeWorkspaceId : record?.workspaceId
  return typeof id === 'string' && OPENDESIGN_ID_PATTERN.test(id) ? id : null
}

export interface OpendesignRow {
  id: 'fiveHour' | 'weekly' | 'other'
  percent: number
  resetsAt: number | null
}

/**
 * The usage payload resolves by name and cross-checks its own arithmetic. The
 * preflight form wraps the identical window payload in `codingPlan`; both levels
 * must agree. The window identity is its duration: 5h / 7d carry their own ids,
 * anything else lands as `other` rather than being dropped.
 */
export function parseOpendesignUsage(value: unknown, workspaceId: string): OpendesignRow[] | null {
  let payload = objOf(value)
  if (!payload) return null
  const inner = payload.codingPlan
  if (inner !== undefined) {
    const plan = objOf(inner)
    if (!plan) return null
    if (payload.workspaceId !== workspaceId) return null
    if (plan.workspaceId !== undefined && plan.workspaceId !== workspaceId) return null
    payload = { ...payload, ...plan, workspaceMemberId: payload.workspaceMemberId ?? plan.workspaceMemberId }
  }
  if (payload.workspaceId !== workspaceId) return null
  if (
    payload.workspaceMemberId != null &&
    (typeof payload.workspaceMemberId !== 'string' || !OPENDESIGN_ID_PATTERN.test(payload.workspaceMemberId))
  ) {
    return null
  }
  if (typeof payload.eligible !== 'boolean' || !Array.isArray(payload.windows) || payload.windows.length > 32) {
    return null
  }
  const seen = new Set<string>()
  const rows: OpendesignRow[] = []
  for (const raw of payload.windows) {
    const row = objOf(raw)
    if (!row) return null
    if (typeof row.policyId !== 'string' || row.policyId === '' || seen.has(row.policyId)) return null
    seen.add(row.policyId)
    if (typeof row.durationSeconds !== 'number' || !Number.isSafeInteger(row.durationSeconds) || row.durationSeconds <= 0) {
      return null
    }
    const counters = [row.usedCredits, row.remainingCredits, row.limitCredits]
    if (!counters.every((c) => typeof c === 'string' && /^\d{1,80}$/.test(c))) return null
    // BigInt is the only safe arithmetic for allowance numbers beyond 2^53.
    const used = BigInt(row.usedCredits as string)
    const remaining = BigInt(row.remainingCredits as string)
    const limit = BigInt(row.limitCredits as string)
    if (limit <= 0n || remaining > limit || remaining !== (used >= limit ? 0n : limit - used)) return null
    let resetsAt: number | null = null
    if (row.resetsAt != null) {
      if (typeof row.resetsAt !== 'string') return null
      const parsed = Date.parse(row.resetsAt)
      if (!Number.isFinite(parsed)) return null
      resetsAt = parsed
    }
    const duration = row.durationSeconds
    rows.push({
      id: duration === 5 * 60 * 60 ? 'fiveHour' : duration === 7 * 24 * 60 * 60 ? 'weekly' : 'other',
      // Three-decimal precision via the same BigInt ratio the contract uses.
      percent: Number((used > limit ? limit : used) * 100000n / limit) / 1000,
      resetsAt
    })
  }
  if (payload.eligible && rows.length === 0) return null
  if (!payload.eligible && payload.windows.length > 0) return null
  return rows
}

async function opendesignGet(
  deps: ProbeDeps,
  url: string,
  credential: OpendesignCredential,
  workspaceId?: string
): Promise<{ status: number; json: unknown }> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (credential.kind === 'control-key') headers.Authorization = credential.authorization
  else headers.Cookie = credential.header
  if (workspaceId !== undefined) headers['x-vela-workspace-id'] = workspaceId
  const res = await deps.fetchImpl(url, {
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(OPENDESIGN_TIMEOUT_MS)
  })
  let json: unknown = null
  try {
    json = JSON.parse(await res.text())
  } catch {
    // A non-JSON error page (challenge, gateway) leaves the status to speak.
  }
  return { status: res.status, json }
}

export async function probeOpendesign(deps: ProbeDeps, rawText: string | null): Promise<QuotaOutcome> {
  const credential = credentialFromStoredText(rawText)
  if (!credential) return { available: false, reason: rawText == null ? 'no-auth' : 'invalid-credential' }
  try {
    const current = await opendesignGet(deps, OPENDESIGN_CURRENT_WORKSPACE_URL, credential)
    if (current.status === 401 || current.status === 403) return { available: false, reason: 'reauth' }
    if (current.status >= 400) return { available: false, reason: `http-${current.status}` }
    const workspaceId = workspaceIdOf(current.json)
    if (!workspaceId) return { available: false, reason: 'parse-failed' }

    // Control-key route reads preflight (windows wrapped in `codingPlan`); the
    // cookie route reads coding-plan-usage directly.
    const kind = credential.kind === 'control-key' ? 'preflight' : 'coding-plan-usage'
    const usageUrl = `${OPENDESIGN_API_BASE}/workspaces/${workspaceId}/billing/${kind}`
    const usage = await opendesignGet(deps, usageUrl, credential, workspaceId)
    if (usage.status === 401 || usage.status === 403) return { available: false, reason: 'reauth' }
    if (usage.status >= 400) return { available: false, reason: `http-${usage.status}` }
    const rows = parseOpendesignUsage(usage.json, workspaceId)
    if (!rows) return { available: false, reason: 'parse-failed' }
    if (rows.length === 0) return { available: false, reason: 'no-plan' }
    // Fixed display order: 5-hour first, then 7-day, then anything else by arrival.
    const order = { fiveHour: 0, weekly: 1, other: 2 } as const
    rows.sort((a, b) => order[a.id] - order[b.id])
    return {
      available: true,
      body: JSON.stringify({ plan: null, windows: rows, topUpCredits: null, stale: false })
    }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}
