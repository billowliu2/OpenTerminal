/**
 * Codex quota probe: the local ChatGPT login (`~/.codex/auth.json`, or
 * `$CODEX_HOME`) plus the official wham endpoints.
 *
 * The returned body is NARROWED to what `subscriptionSummarizers.ts` parses:
 * plan id, credits, spend cap, the two rate-limit windows and the reset-credit
 * count (plus the earliest reset-credit expiry from the companion read).
 * Everything else the endpoint sends — account identifiers, organization
 * metadata — never reaches the snapshot file or the renderer.
 */

import { join } from 'node:path'

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'
import {
  PROBE_TIMEOUT_MS,
  isTimeoutError,
  objOf,
  pickMembers,
  readJsonFile,
  str,
  type ProbeDeps
} from './shared'

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
/** A bounded scan: a hostile `credits` array cannot make this loop unbounded. */
const CREDITS_CAP = 64

/** The wham response reduced to the fields the summarizer reads. */
export function narrowCodexUsage(raw: unknown): Record<string, unknown> {
  const root = objOf(raw)
  if (!root) return {}
  const out: Record<string, unknown> = {}
  if (typeof root.plan_type === 'string') out.plan_type = root.plan_type
  const credits = objOf(root.credits)
  if (credits) out.credits = pickMembers(credits, ['unlimited', 'balance'])
  const spend = objOf(root.spend_control)
  if (spend) {
    const picked = pickMembers(spend, ['reached'])
    const limit = objOf(spend.individual_limit)
    if (limit) picked.individual_limit = pickMembers(limit, ['used_percent', 'percent', 'reached'])
    out.spend_control = picked
  }
  const rateLimit = objOf(root.rate_limit)
  if (rateLimit) {
    const picked: Record<string, unknown> = {}
    for (const key of ['primary_window', 'secondary_window']) {
      const window = objOf(rateLimit[key])
      if (window) {
        picked[key] = pickMembers(window, [
          'used_percent',
          'usedPercent',
          'limit_window_seconds',
          'limitWindowSeconds',
          'reset_at',
          'resetAt',
          'resets_at'
        ])
      }
    }
    out.rate_limit = picked
  }
  const resetCredits = objOf(root.rate_limit_reset_credits)
  if (resetCredits) out.rate_limit_reset_credits = pickMembers(resetCredits, ['available_count'])
  return out
}

function intOf(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  return null
}

function epochMs(value: unknown): number | null {
  if (typeof value === 'string' && !/^\s*\d+(\.\d+)?\s*$/.test(value)) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : Number.NaN
  if (!Number.isFinite(parsed)) return null
  return parsed < 1e12 ? parsed * 1000 : parsed
}

/**
 * The companion reset-credit read: it only ever ADDS an expiry date (and a
 * fallback count when the usage response said nothing), so any failure costs
 * that field and never the windows.
 */
export function resetCreditsFromPayload(raw: unknown): { availableCount: number; earliestExpiryMs: number | null } | null {
  const root = objOf(raw)
  if (!root) return null
  const count = intOf(root.available_count) ?? intOf(root.availableCount)
  if (count == null || count <= 0) return null
  const credits = Array.isArray(root.credits) ? root.credits.slice(0, CREDITS_CAP) : []
  let earliestExpiryMs: number | null = null
  for (const item of credits) {
    const credit = objOf(item)
    if (!credit) continue
    // A spent/expired row's earlier expiry would misstate when usable resets lapse.
    if (typeof credit.status === 'string' && credit.status !== 'available') continue
    const expiry = epochMs(credit.expires_at) ?? epochMs(credit.expiresAt)
    if (expiry != null && (earliestExpiryMs == null || expiry < earliestExpiryMs)) earliestExpiryMs = expiry
  }
  return { availableCount: count, earliestExpiryMs }
}

/** Fold the companion read into the narrowed body; the usage count always wins. */
export function mergeCodexResetCredits(
  narrowed: Record<string, unknown>,
  reset: { availableCount: number; earliestExpiryMs: number | null } | null
): Record<string, unknown> {
  if (!reset) return narrowed
  const existing = objOf(narrowed.rate_limit_reset_credits)
  const usageCount = existing ? intOf(existing.available_count) : null
  const merged: Record<string, unknown> = { ...(existing ?? {}) }
  if (usageCount == null && reset.availableCount > 0) merged.available_count = reset.availableCount
  if (reset.earliestExpiryMs != null) merged.expiresAtMs = reset.earliestExpiryMs
  if (existing && Object.keys(merged).length === Object.keys(existing).length) return narrowed
  return { ...narrowed, rate_limit_reset_credits: merged }
}

async function fetchResetCredits(
  deps: ProbeDeps,
  headers: Record<string, string>
): Promise<{ availableCount: number; earliestExpiryMs: number | null } | null> {
  try {
    const res = await deps.fetchImpl(RESET_CREDITS_URL, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (!res.ok) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(await res.text())
    } catch {
      return null
    }
    return resetCreditsFromPayload(parsed)
  } catch {
    return null
  }
}

export async function probeCodex(deps: ProbeDeps): Promise<QuotaOutcome> {
  const home = deps.env?.CODEX_HOME?.trim() || join(deps.homeDir ?? '', '.codex')
  const auth = await readJsonFile(join(home, 'auth.json'))
  if (!auth.ok) return { available: false, reason: auth.missing ? 'no-auth-file' : 'parse-failed' }
  const root = objOf(auth.json)
  const authMode = str(root?.auth_mode)
  const tokens = objOf(root?.tokens)
  const accessToken = str(tokens?.access_token)
  if (authMode !== 'chatgpt' || accessToken == null) return { available: false, reason: 'no-chatgpt-auth' }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': 'codex-cli',
    Accept: 'application/json'
  }
  const accountId = str(tokens?.account_id)
  if (accountId != null) headers['ChatGPT-Account-Id'] = accountId

  try {
    const [res, reset] = await Promise.all([
      deps.fetchImpl(USAGE_URL, { headers, redirect: 'error', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }),
      fetchResetCredits(deps, headers)
    ])
    if (!res.ok) return { available: false, reason: `http-${res.status}` }
    let parsed: unknown
    try {
      parsed = JSON.parse(await res.text())
    } catch {
      return { available: false, reason: 'bad-response' }
    }
    return { available: true, body: JSON.stringify(mergeCodexResetCredits(narrowCodexUsage(parsed), reset)) }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}
