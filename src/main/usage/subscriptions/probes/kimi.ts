/**
 * Kimi Code quota probe.
 *
 * Two separate billing surfaces exist and a credential for one is rejected by
 * the other — this probe only handles the Kimi CODE subscription side:
 *
 *  - local loopback server `127.0.0.1:58627..58629/api/v1/oauth/usage` (the
 *    officially documented surface; token in `~/.kimi-code/server.token`), then
 *  - remote `api.kimi.com/coding/v1/usages` with the CLI's own OAuth token.
 *
 * The Moonshot platform balance is a different credential on a different
 * surface and stays out of this probe. Numbers here are percentages of the plan
 * allowance, not token counts.
 */

import { join } from 'node:path'

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'
import { PROBE_TIMEOUT_MS, num, objOf, readTextFile, type FetchImpl, type ProbeDeps } from './shared'

const LOCAL_PORTS = [58627, 58628, 58629]
const REMOTE_USAGES_URL = 'https://api.kimi.com/coding/v1/usages'

export type KimiWindowId = 'fiveHour' | 'weekly' | 'monthTotal' | 'monthCode'

const WINDOW_ORDER: Record<KimiWindowId, number> = { fiveHour: 0, weekly: 1, monthTotal: 2, monthCode: 3 }

interface QuotaWindow {
  id: KimiWindowId
  percent: number
  resetsAt: number | null
}

interface QuotaWallet {
  remaining: number | null
  total: number | null
  used: number | null
  currency: string | null
}

interface ParsedUsage {
  windows: QuotaWindow[]
  wallet: QuotaWallet | null
}

function credentialPaths(home: string): string[] {
  return [
    join(home, '.kimi-code', 'credentials', 'kimi-code.json'),
    join(home, '.kimi', 'credentials', 'kimi-code.json')
  ]
}

function serverTokenPaths(home: string): string[] {
  return [join(home, '.kimi-code', 'server.token'), join(home, '.kimi', 'server.token')]
}

async function firstReadable(paths: string[]): Promise<string | null> {
  for (const path of paths) {
    const text = (await readTextFile(path))?.trim()
    if (text) return text
  }
  return null
}

function asEpochMs(value: unknown): number | null {
  if (typeof value === 'string' && !/^\d+$/.test(value)) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  const n = num(value)
  if (n == null) return null
  return n < 1e12 ? n * 1000 : n
}

function clampPercent(n: number): number {
  return Math.min(100, Math.max(0, n))
}

/**
 * `used`/`limit` → percentage. The loopback server reports both as 0-100
 * percentages (a fresh window reads `used: 9, limit: 100`), so the ratio form
 * only applies when `limit` is some other scale.
 */
function percentFromUsedLimit(used: number | null, limit: number | null): number | null {
  if (used == null) return null
  if (limit != null && limit > 0 && limit !== 100) return (used / limit) * 100
  return used
}

function percentFromRatio(ratio: number | null): number | null {
  if (ratio == null) return null
  return ratio <= 1 ? ratio * 100 : ratio
}

/** `{duration: 5, unit: "hour"}` → a canonical id; unrecognized yields null. */
function windowIdFromDescriptor(desc: unknown): KimiWindowId | null {
  const d = objOf(desc)
  if (!d) return null
  const duration = num(d.duration)
  const unit = typeof d.unit === 'string' ? d.unit.toLowerCase() : ''
  if (duration == null) return null
  if (unit.startsWith('hour') && duration === 5) return 'fiveHour'
  if (unit.startsWith('week')) return 'weekly'
  if (unit.startsWith('month')) return 'monthTotal'
  if (unit.startsWith('day') && duration === 7) return 'weekly'
  return null
}

function walletFromCents(raw: unknown): QuotaWallet | null {
  const w = objOf(raw)
  if (!w) return null
  const cents = (key: string): number | null => {
    const n = num(w[key])
    return n == null ? null : n / 100
  }
  const remaining = cents('balanceCents')
  const total = cents('totalCents')
  const used = cents('monthlyUsedCents')
  if (remaining == null && total == null && used == null) return null
  const currency = typeof w.currency === 'string' && w.currency.trim() !== '' ? w.currency.trim() : null
  return { remaining, total, used, currency }
}

/** The loopback server's payload (`{kind:"ok", summary, limits, extra_usage}`). */
function parseLoopback(data: unknown): ParsedUsage | null {
  const d = objOf(data)
  if (!d || d.kind !== 'ok') return null
  const windows: QuotaWindow[] = []
  const push = (entry: unknown): void => {
    const e = objOf(entry)
    if (!e) return
    const detail = objOf(e.detail)
    const id = windowIdFromDescriptor(e.window ?? detail?.window)
    if (!id) return
    const pct = percentFromUsedLimit(num(e.used ?? detail?.used), num(e.limit ?? detail?.limit))
    if (pct == null) return
    windows.push({
      id,
      percent: clampPercent(pct),
      resetsAt: asEpochMs(e.reset_at ?? e.resetTime ?? detail?.reset_at ?? detail?.resetTime)
    })
  }
  if (Array.isArray(d.limits)) for (const entry of d.limits) push(entry)
  const summary = objOf(d.summary)
  if (summary) {
    const id = windowIdFromDescriptor(summary.window) ?? 'weekly'
    const pct = percentFromUsedLimit(num(summary.used), num(summary.limit))
    if (pct != null) {
      windows.push({
        id,
        percent: clampPercent(pct),
        resetsAt: asEpochMs(summary.reset_at ?? summary.resetTime)
      })
    }
  }
  if (windows.length === 0) return null
  return { windows, wallet: walletFromCents(d.extra_usage) }
}

/** The remote payload's quota model, with the legacy limit/remaining shape as fallback. */
function parseRemote(json: unknown): ParsedUsage | null {
  const root = objOf(json)
  if (!root) return null
  const usages = objOf(root.usages)
  const windows: QuotaWindow[] = []
  if (usages) {
    const map: Array<[string, KimiWindowId]> = [
      ['limit_5h', 'fiveHour'],
      ['limit_7d', 'weekly'],
      ['limit_month_total', 'monthTotal'],
      ['limit_month_code', 'monthCode']
    ]
    for (const [key, id] of map) {
      const entry = objOf(usages[key])
      if (!entry) continue
      const pct = percentFromRatio(num(entry.used_ratio))
      if (pct == null) continue
      windows.push({ id, percent: clampPercent(pct), resetsAt: asEpochMs(entry.reset_time ?? entry.resetTime) })
    }
    if (windows.length > 0) return { windows, wallet: walletFromCents(root.boosterWallet) }
  }

  const legacy: QuotaWindow[] = []
  const fromLimitPair = (raw: unknown, id: KimiWindowId): void => {
    const e = objOf(raw)
    if (!e) return
    const limit = num(e.limit)
    const remaining = num(e.remaining)
    if (limit == null || limit <= 0) return
    const used = Math.max(0, limit - (remaining ?? limit))
    legacy.push({
      id,
      percent: clampPercent((used / limit) * 100),
      resetsAt: asEpochMs(e.resetTime ?? e.reset_time)
    })
  }
  if (Array.isArray(root.limits)) {
    for (const entry of root.limits) {
      const e = objOf(entry)
      const detail = objOf(e?.detail) ?? e
      fromLimitPair(detail, windowIdFromDescriptor(e?.window ?? detail?.window) ?? 'fiveHour')
    }
  }
  fromLimitPair(root.usage, 'weekly')
  if (legacy.length === 0) return null
  return { windows: legacy, wallet: walletFromCents(root.boosterWallet) }
}

function finalize(parsed: ParsedUsage): ParsedUsage | null {
  const byId = new Map<KimiWindowId, QuotaWindow>()
  for (const w of parsed.windows) byId.set(w.id, w)
  if (byId.size === 0) return null
  const windows = [...byId.values()].sort((a, b) => WINDOW_ORDER[a.id] - WINDOW_ORDER[b.id])
  return { windows, wallet: parsed.wallet }
}

async function offer(
  fetchImpl: FetchImpl,
  url: string,
  headers: Record<string, string>
): Promise<{ status: number; json: unknown } | null> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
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
  } catch {
    return null
  }
}

export async function probeKimi(deps: ProbeDeps): Promise<QuotaOutcome> {
  const home = deps.homeDir ?? ''

  // 1. Loopback server: documented, needs no credential parsing, cannot race
  // the CLI's own token refresh.
  const serverToken = await firstReadable(serverTokenPaths(home))
  if (serverToken) {
    for (const port of LOCAL_PORTS) {
      const reply = await offer(deps.fetchImpl, `http://127.0.0.1:${port}/api/v1/oauth/usage`, {
        Authorization: `Bearer ${serverToken}`,
        Accept: 'application/json'
      })
      if (!reply) continue
      if (reply.status === 401 || reply.status === 403) break
      if (reply.status !== 200) continue
      const parsed = parseLoopback(objOf(reply.json)?.data)
      const done = parsed ? finalize(parsed) : null
      if (!done) continue
      return { available: true, body: JSON.stringify({ source: 'local-server', ...done }) }
    }
  }

  // 2. Remote endpoint with the CLI's OAuth token. A locally-stale token is still
  // attempted once: the server is the source of truth.
  const storedToken = await firstReadable(credentialPaths(home))
  let oauthToken: string | null = null
  if (storedToken) {
    try {
      const parsed = objOf(JSON.parse(storedToken))
      const token = parsed?.access_token
      oauthToken = typeof token === 'string' && token !== '' ? token : null
    } catch {
      oauthToken = null
    }
  }
  if (oauthToken == null) return { available: false, reason: 'no-auth-file' }

  const reply = await offer(deps.fetchImpl, REMOTE_USAGES_URL, {
    Authorization: `Bearer ${oauthToken}`,
    Accept: 'application/json'
  })
  if (!reply) return { available: false, reason: 'probe-failed' }
  if (reply.status !== 200) return { available: false, reason: `http-${reply.status}` }
  const parsed = parseRemote(reply.json)
  const done = parsed ? finalize(parsed) : null
  if (!done) return { available: false, reason: 'malformed-body' }
  return { available: true, body: JSON.stringify({ source: 'remote', ...done }) }
}
