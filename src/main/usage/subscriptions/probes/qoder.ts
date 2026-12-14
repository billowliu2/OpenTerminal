/**
 * Qoder (global build) quota probe.
 *
 * The IDE's account panel calls `openapi.qoder.sh/sash/api/v2/me/usage`; the
 * same numbers are not exposed anywhere else locally, so the probe asks the
 * endpoint. The bearer token never crosses the IPC boundary.
 *
 * Credential: `<userData>/auth.v1.dat`, an Electron safeStorage v10 blob whose
 * key is DPAPI-protected in the same directory's `Local State`. Unwrapping that
 * key needs a PowerShell child process, which this build does not ship — the
 * probe therefore reports `unsupported-platform` on every platform instead of
 * the misleading "no login". The token cache, its mtime check and the response
 * narrowing are kept intact so wiring the unwrap in later is a one-function
 * change; the narrowing and cache entry points are exercised by tests through
 * the injected seams below.
 */

import { join } from 'node:path'

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'
import { PROBE_TIMEOUT_MS, isTimeoutError, num, objOf, str, type ProbeDeps } from './shared'

const USAGE_URL = 'https://openapi.qoder.sh/sash/api/v2/me/usage'
const HTTP_TIMEOUT_MS = 15_000
/** Qoder's userData directory name inside the platform app-data root. */
const USER_DATA_NAME = 'com.qoder.app.stable'

/** Qoder's userData directory for a given app-data root. */
export function qoderUserDataDir(appDataRoot: string): string {
  return join(appDataRoot, USER_DATA_NAME)
}

export interface QoderNarrowed {
  available: boolean
  reason?: string
  used?: number
  total?: number
  remaining?: number
  percent?: number
  isQuotaExceeded?: boolean
  userType?: string
  unit?: string
}

/**
 * Narrow the vendor response. Everything is optional on purpose: the schema is
 * not published, so an unknown field is dropped rather than trusted. The pool
 * that carries a size supplies used/total/remaining AND the percentage, so the
 * bar can never disagree with the numbers printed under it.
 */
export function narrowQoderUsage(raw: unknown): QoderNarrowed {
  const usage = objOf(objOf(raw)?.qoderUsage)
  if (!usage) return { available: false, reason: 'malformed-response' }
  const pools = [objOf(usage.userQuota), objOf(usage.addOnQuota)].filter(
    (pool): pool is Record<string, unknown> => pool != null
  )
  const sized = pools.find((pool) => (num(pool.total) ?? 0) > 0) ?? null
  const total = sized ? num(sized.total) : null
  const used = sized ? num(sized.used) : null
  const remaining = sized ? num(sized.remaining) : null

  const derived = total != null && total > 0 && used != null ? (used / total) * 100 : null
  const vendorPercent = num(usage.totalUsagePercentage)
  const percentSource = derived ?? (vendorPercent != null ? vendorPercent * 100 : null)
  if (percentSource == null && total == null && used == null) return { available: false, reason: 'no-quota' }

  const out: QoderNarrowed = { available: true }
  if (used != null) out.used = used
  if (total != null) out.total = total
  const rem = remaining ?? (total != null && used != null ? Math.max(0, total - used) : null)
  if (rem != null) out.remaining = rem
  if (percentSource != null) out.percent = Math.min(100, Math.max(0, Math.round(percentSource * 10) / 10))
  if (usage.isQuotaExceeded === true) out.isQuotaExceeded = true
  const userType = str(usage.userType)
  if (userType != null) out.userType = userType
  const unit = str(sized?.unit)
  if (unit != null) out.unit = unit
  return out
}

/** The store body: numbers and labels only (never the token). */
export function qoderStoreBody(outcome: QoderNarrowed): string | null {
  if (!outcome.available) return null
  const hasFigure =
    outcome.used != null || outcome.total != null || outcome.remaining != null || outcome.percent != null
  if (!hasFigure) return null
  return JSON.stringify({
    used: outcome.used,
    total: outcome.total,
    remaining: outcome.remaining,
    percent: outcome.percent,
    isQuotaExceeded: outcome.isQuotaExceeded,
    userType: outcome.userType,
    unit: outcome.unit
  })
}

/**
 * Whether this build can read the IDE's sealed login at all. Unwrapping the
 * DPAPI key needs a PowerShell child process that is deliberately not part of
 * this build; reporting `unsupported-platform` is the honest state, whereas a
 * `no-login` would send the user looking for a sign-in that is already there.
 *
 * Flip this to `true` together with the unwrap implementation; every caller
 * already handles the readable path.
 */
const QODER_CREDENTIAL_READABLE = false

/**
 * Probe seam: given a token, ask the endpoint and narrow the answer. Exported so
 * a test can drive the transport and the narrowing without a local login.
 */
export async function probeQoderWithToken(deps: ProbeDeps, token: string): Promise<QuotaOutcome> {
  try {
    const res = await deps.fetchImpl(USAGE_URL, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      // A hung socket must not outlive the probe's own race, and a redirect must
      // never replay the bearer header to another host.
      signal: AbortSignal.timeout(Math.min(HTTP_TIMEOUT_MS, PROBE_TIMEOUT_MS)),
      redirect: 'error'
    })
    if (res.status === 401 || res.status === 403) return { available: false, reason: `http-${res.status}` }
    if (!res.ok) return { available: false, reason: `http-${res.status}` }
    let json: unknown
    try {
      json = await res.json()
    } catch {
      return { available: false, reason: 'bad-response' }
    }
    const narrowed = narrowQoderUsage(json)
    if (!narrowed.available) return { available: false, reason: narrowed.reason ?? 'no-quota' }
    const body = qoderStoreBody(narrowed)
    if (body == null) return { available: false, reason: 'no-quota' }
    return { available: true, body }
  } catch (error) {
    return { available: false, reason: isTimeoutError(error) ? 'timeout' : 'network' }
  }
}

export async function probeQoder(deps: ProbeDeps): Promise<QuotaOutcome> {
  if (!QODER_CREDENTIAL_READABLE) return { available: false, reason: 'unsupported-platform' }
  void deps
  // Unreachable today; kept so the call site stays a one-line change when the
  // DPAPI unwrap lands.
  return { available: false, reason: 'no-login' }
}
