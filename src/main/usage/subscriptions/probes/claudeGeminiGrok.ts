/**
 * Claude Code / Gemini CLI / Grok quota probes: local OAuth login → official
 * endpoint → narrowed body. Credentials (tokens, refresh tokens, client secrets)
 * stay inside the main process; only usage numbers are returned.
 *
 * Gemini's token refresh happens IN MEMORY for the probe only — the CLI's own
 * credential file is never written back.
 */

import { join } from 'node:path'

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'
import {
  PROBE_TIMEOUT_MS,
  isTimeoutError,
  num as sharedNum,
  objOf,
  pickMembers,
  pickObject,
  readJsonFile,
  safeToken,
  str,
  type FetchImpl,
  type ProbeDeps
} from './shared'

// ===== Claude Code =====

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
/** Required for OAuth-issued tokens; the endpoint rejects them without it. */
const CLAUDE_OAUTH_BETA = 'oauth-2025-04-20'

/** The usage response reduced to the windows and scoped limits the card parses. */
export function narrowClaudeUsage(raw: unknown): Record<string, unknown> {
  const root = objOf(raw)
  if (!root) return {}
  const out: Record<string, unknown> = {}
  for (const key of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet']) {
    const window = objOf(root[key])
    if (window) out[key] = pickMembers(window, ['utilization', 'resets_at'])
  }
  if (Array.isArray(root.limits)) {
    const limits: unknown[] = []
    for (const limit of root.limits) {
      const record = objOf(limit)
      if (!record) continue
      const item = pickMembers(record, ['percent', 'utilization', 'resets_at', 'kind'])
      const model = objOf(objOf(record.scope)?.model)
      if (model) item.scope = { model: pickMembers(model, ['display_name', 'displayName']) }
      limits.push(item)
    }
    out.limits = limits
  }
  return out
}

export async function probeClaude(deps: ProbeDeps): Promise<QuotaOutcome> {
  const base = deps.env?.CLAUDE_CONFIG_DIR?.trim() || join(deps.homeDir ?? '', '.claude')
  const credFile = await readJsonFile(join(base, '.credentials.json'))
  if (!credFile.ok) return { available: false, reason: credFile.missing ? 'no-auth-file' : 'parse-failed' }
  const oauth = pickObject(credFile.json, 'claudeAiOauth') ?? pickObject(credFile.json, 'claude.ai_oauth')
  const token = safeToken(oauth?.accessToken)
  if (token == null) return { available: false, reason: 'no-oauth-token' }

  // Expiry is not checked locally: the server is the source of truth, and the
  // CLI's own refresh may have happened after the file's stamp.
  try {
    const res = await deps.fetchImpl(CLAUDE_USAGE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': CLAUDE_OAUTH_BETA,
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
    return { available: true, body: JSON.stringify(narrowClaudeUsage(parsed)) }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

// ===== Gemini CLI =====

const GEMINI_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GEMINI_LOAD_URL = 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist'
const GEMINI_QUOTA_URL = 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota'
// Public OAuth client of the open-source gemini-cli ("installed app" client,
// whose secret is published upstream by design — not a user secret).
const GEMINI_CLIENT_ID = '681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com'
const GEMINI_CLIENT_SECRET = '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'

async function refreshGeminiToken(fetchImpl: FetchImpl, refreshToken: string): Promise<string | null> {
  const form = new URLSearchParams({
    client_id: GEMINI_CLIENT_ID,
    client_secret: GEMINI_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  })
  const res = await fetchImpl(GEMINI_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'error',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
  })
  if (!res.ok) return null
  const json = (await res.json()) as { access_token?: unknown }
  return safeToken(json.access_token)
}

/** `cloudaicompanionProject` arrives as a plain string or an {id|projectId} object. */
function extractProjectId(value: unknown): string | null {
  const direct = str(value)
  if (direct != null) return direct
  const obj = objOf(value)
  if (!obj) return null
  return str(obj.id) ?? str(obj.projectId)
}

export async function probeGemini(deps: ProbeDeps): Promise<QuotaOutcome> {
  const credFile = await readJsonFile(join(deps.homeDir ?? '', '.gemini', 'oauth_creds.json'))
  if (!credFile.ok) return { available: false, reason: credFile.missing ? 'no-auth-file' : 'parse-failed' }
  const creds = objOf(credFile.json) ?? {}
  const accessToken = safeToken(creds.access_token)
  const refreshToken = safeToken(creds.refresh_token)
  const expiry = sharedNum(creds.expiry_date)
  const stale = expiry == null || (deps.now ?? Date.now)() + 60_000 >= expiry

  let token = accessToken
  if ((token == null || stale) && refreshToken != null) {
    try {
      const refreshed = await refreshGeminiToken(deps.fetchImpl, refreshToken)
      if (refreshed) token = refreshed
    } catch {
      // A transport failure on the refresh path reads as a failed refresh below.
    }
  }
  if (token == null) {
    return { available: false, reason: refreshToken != null ? 'refresh-failed' : 'no-refresh-token' }
  }

  const authHeaders = { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  const postJson = (url: string, payload: unknown): Promise<Response> =>
    deps.fetchImpl(url, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })

  try {
    const loadRes = await postJson(GEMINI_LOAD_URL, { metadata: { ideType: 'GEMINI', pluginType: 'GEMINI' } })
    if (loadRes.status === 401 || loadRes.status === 403) {
      return { available: false, reason: `http-${loadRes.status}` }
    }
    let projectId: string | null = null
    if (loadRes.ok) {
      const reply = (await loadRes.json().catch(() => ({}))) as { cloudaicompanionProject?: unknown }
      projectId = extractProjectId(reply.cloudaicompanionProject)
    }
    // Without a project id the quota endpoint still answers with personal buckets.
    const quotaRes = await postJson(GEMINI_QUOTA_URL, projectId ? { project: projectId } : {})
    if (!quotaRes.ok) return { available: false, reason: `http-${quotaRes.status}` }
    const quotaJson = (await quotaRes.json().catch(() => ({}))) as { buckets?: unknown }
    return {
      available: true,
      body: JSON.stringify({ buckets: Array.isArray(quotaJson.buckets) ? quotaJson.buckets : [] })
    }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

// ===== Grok (SuperGrok) =====

const GROK_BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits'
const GROK_SETTINGS_URL = 'https://cli-chat-proxy.grok.com/v1/settings'
/** Banked resets, gRPC-Web on the web app's own billing service. */
const GROK_RESETS_URL = 'https://grok.com/prod_mc_billing.ConsumerUiSvc/GetRemainingResets'

export interface GrokBankedResets {
  count: number
  expiresAt: number | null
}

/**
 * `~/.grok/auth.json` (or `$GROK_HOME`): top-level keys are OIDC scope URLs and
 * values carry the bearer under `key`. Preference: SuperGrok OIDC scope →
 * legacy sign-in scope → any keyed entry.
 */
export async function readGrokToken(deps: ProbeDeps): Promise<string | null> {
  const base = deps.env?.GROK_HOME?.trim() || join(deps.homeDir ?? '', '.grok')
  const file = await readJsonFile(join(base, 'auth.json'))
  if (!file.ok) return null
  const parsed = objOf(file.json)
  if (!parsed) return null
  let fallback: string | null = null
  let oidc: string | null = null
  let legacy: string | null = null
  for (const [scope, entry] of Object.entries(parsed)) {
    const key = safeToken(objOf(entry)?.key)
    if (key == null) continue
    if (scope.startsWith('https://auth.x.ai::')) oidc ??= key
    else if (scope === 'https://accounts.x.ai/sign-in') legacy ??= key
    else fallback ??= key
  }
  return oidc ?? legacy ?? fallback
}

async function grokGet(
  fetchImpl: FetchImpl,
  token: string,
  url: string
): Promise<{ status: number; json: unknown }> {
  const res = await fetchImpl(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      'x-xai-token-auth': 'xai-grok-cli',
      Accept: 'application/json',
      'User-Agent': 'Grok Build'
    },
    redirect: 'error',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
  })
  let json: unknown = null
  try {
    json = await res.json()
  } catch {
    json = null
  }
  return { status: res.status, json }
}

/** Used percent 0-100, tolerating the several response shapes the endpoint grew. */
function extractGrokPercent(billing: unknown): number | null {
  const root = objOf(billing)
  if (!root) return null
  const config = objOf(root.config) ?? root
  const direct = sharedNum(config.creditUsagePercent) ?? sharedNum(config.credit_usage_percent)
  if (direct != null) return direct
  const usage = objOf(config.usage) ?? {}
  const used = sharedNum(usage.onDemandUsed) ?? sharedNum(usage.includedUsed) ?? sharedNum(usage.totalUsed)
  const cap = sharedNum(config.onDemandCap) ?? sharedNum(config.monthlyLimit)
  if (used != null && cap != null && cap > 0) return (used / cap) * 100
  return null
}

function extractGrokResetsAt(billing: unknown): number | null {
  const root = objOf(billing)
  if (!root) return null
  const config = objOf(root.config) ?? root
  const period = objOf(config.currentPeriod) ?? {}
  const raw = str(period.end) ?? str(config.billingPeriodEnd) ?? str(config.billingPeriodEndAt)
  if (raw == null) return null
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

// --- bounded protobuf / gRPC-Web reader for the banked-reset read ---

const FIELD_TOKENS = 10
const FIELD_VALIDITY_END = 30
const RESET_SECONDS_MAX = 4_200_000_000
const GRPC_WEB_MAX_BYTES = 2 * 1024 * 1024

function readVarint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0
  let shift = 0
  for (let index = 0; index < 10; index += 1) {
    if (offset + index >= bytes.length) return null
    const byte = bytes[offset + index] as number
    if (shift === 63 && byte > 1) return null
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return { value, next: offset + index + 1 }
    shift += 7
  }
  return null
}

function skipField(bytes: Uint8Array, offset: number, wireType: number): number | null {
  switch (wireType) {
    case 0: {
      const value = readVarint(bytes, offset)
      return value?.next ?? null
    }
    case 1:
      return offset + 8 <= bytes.length ? offset + 8 : null
    case 2: {
      const length = readVarint(bytes, offset)
      if (!length) return null
      const end = length.next + length.value
      return end <= bytes.length ? end : null
    }
    case 5:
      return offset + 4 <= bytes.length ? offset + 4 : null
    default:
      return null
  }
}

function delimited(bytes: Uint8Array, offset: number): { payload: Uint8Array; next: number } | null {
  const length = readVarint(bytes, offset)
  if (!length) return null
  const end = length.next + length.value
  if (end > bytes.length) return null
  return { payload: bytes.subarray(length.next, end), next: end }
}

/** One reset token: `token_id` (the spending handle) is skipped, never parsed. */
function resetTokenExpiryMs(bytes: Uint8Array): { malformed: boolean; expiresAtMs: number | null } {
  let offset = 0
  let expiresAtMs: number | null = null
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset)
    if (!key) return { malformed: true, expiresAtMs: null }
    if (key.value === ((FIELD_VALIDITY_END << 3) | 2)) {
      const timestamp = delimited(bytes, key.next)
      if (!timestamp) return { malformed: true, expiresAtMs: null }
      let inner = 0
      let seconds: number | null = null
      while (inner < timestamp.payload.length) {
        const innerKey = readVarint(timestamp.payload, inner)
        if (!innerKey) return { malformed: true, expiresAtMs: null }
        if (innerKey.value === 1 << 3) {
          const value = readVarint(timestamp.payload, innerKey.next)
          if (!value) return { malformed: true, expiresAtMs: null }
          seconds = value.value
          inner = value.next
        } else {
          const next = skipField(timestamp.payload, innerKey.next, innerKey.value & 7)
          if (next == null) return { malformed: true, expiresAtMs: null }
          inner = next
        }
      }
      if (seconds != null && seconds > 0 && seconds <= RESET_SECONDS_MAX) expiresAtMs = seconds * 1000
      offset = timestamp.next
    } else {
      const next = skipField(bytes, key.next, key.value & 7)
      if (next == null) return { malformed: true, expiresAtMs: null }
      offset = next
    }
  }
  return { malformed: false, expiresAtMs }
}

function parseResetResponse(bytes: Uint8Array): { count: number; expiresAt: number | null } | null {
  let offset = 0
  let count = 0
  let expiresAt: number | null = null
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset)
    if (!key) return null
    if (key.value === ((FIELD_TOKENS << 3) | 2)) {
      const token = delimited(bytes, key.next)
      if (!token) return null
      const expiry = resetTokenExpiryMs(token.payload)
      if (expiry.malformed) return null
      count += 1
      if (expiry.expiresAtMs != null && (expiresAt == null || expiry.expiresAtMs < expiresAt)) {
        expiresAt = expiry.expiresAtMs
      }
      offset = token.next
    } else {
      const next = skipField(bytes, key.next, key.value & 7)
      if (next == null) return null
      offset = next
    }
  }
  return { count, expiresAt }
}

/**
 * Walk the gRPC-Web frames. A rejected call still answers HTTP 200, with the
 * failure in a trailer — so `grpc-status` is checked before any count is
 * believed.
 */
export function parseGrokResetCredits(bytes: Uint8Array): GrokBankedResets | null {
  if (bytes.length === 0 || bytes.length > GRPC_WEB_MAX_BYTES) return null
  let offset = 0
  let count = 0
  let expiresAt: number | null = null
  let sawDataFrame = false
  while (offset < bytes.length) {
    if (bytes.length - offset < 5) return null
    const flags = bytes[offset] as number
    const length =
      (((bytes[offset + 1] as number) << 24) |
        ((bytes[offset + 2] as number) << 16) |
        ((bytes[offset + 3] as number) << 8) |
        (bytes[offset + 4] as number)) >>>
      0
    offset += 5
    const end = offset + length
    if (end > bytes.length) return null
    if ((flags & 0x80) !== 0) {
      const trailer = Buffer.from(bytes.subarray(offset, end)).toString('utf8')
      for (const line of trailer.split(/[\r\n]+/)) {
        const separator = line.indexOf(':')
        if (separator < 0) continue
        if (
          line.slice(0, separator).trim().toLowerCase() === 'grpc-status' &&
          line.slice(separator + 1).trim() !== '0'
        ) {
          return null
        }
      }
    } else if (flags === 0) {
      const parsed = parseResetResponse(bytes.subarray(offset, end))
      if (!parsed) return null
      sawDataFrame = true
      count += parsed.count
      if (parsed.expiresAt != null && (expiresAt == null || parsed.expiresAt < expiresAt)) {
        expiresAt = parsed.expiresAt
      }
    } else {
      return null
    }
    offset = end
  }
  return sawDataFrame ? { count, expiresAt } : null
}

async function fetchGrokBankedResets(fetchImpl: FetchImpl, token: string): Promise<GrokBankedResets | null> {
  try {
    const res = await fetchImpl(GROK_RESETS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/grpc-web+proto',
        'x-grpc-web': '1',
        Origin: 'https://grok.com'
      },
      body: new Uint8Array([0, 0, 0, 0, 0]),
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (!res.ok) return null
    return parseGrokResetCredits(new Uint8Array(await res.arrayBuffer()))
  } catch {
    return null
  }
}

export async function probeGrok(deps: ProbeDeps): Promise<QuotaOutcome> {
  const token = await readGrokToken(deps)
  if (token == null) return { available: false, reason: 'no-auth-file' }
  try {
    // The enhancement reads start concurrently: none can change the outcome, so
    // none may extend the probe's latency.
    const billingPromise = grokGet(deps.fetchImpl, token, GROK_BILLING_URL)
    const planPromise = grokGet(deps.fetchImpl, token, GROK_SETTINGS_URL).then(
      (settings) =>
        settings.status >= 200 && settings.status < 300
          ? str(objOf(settings.json)?.subscription_tier_display) ??
            str(objOf(settings.json)?.subscriptionTierDisplay)
          : null,
      () => null
    )
    const bankedPromise = fetchGrokBankedResets(deps.fetchImpl, token)

    const billing = await billingPromise
    if (billing.status === 401 || billing.status === 403) {
      return { available: false, reason: `http-${billing.status}` }
    }
    if (billing.status >= 400 || billing.json == null) {
      return { available: false, reason: `http-${billing.status}` }
    }
    const percent = extractGrokPercent(billing.json)
    if (percent == null) return { available: false, reason: 'malformed-body' }

    const [plan, banked] = await Promise.all([planPromise, bankedPromise])
    const body: Record<string, unknown> = {
      percent: Math.min(100, Math.max(0, percent)),
      resetsAt: extractGrokResetsAt(billing.json),
      plan
    }
    if (banked) {
      body.remainingResets = banked.count
      if (banked.expiresAt != null) body.resetsExpireAt = banked.expiresAt
    }
    return { available: true, body: JSON.stringify(body) }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}
