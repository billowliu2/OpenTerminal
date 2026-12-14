/**
 * Shared probe helpers (P7a).
 *
 * Every probe takes a {@link ProbeDeps} object instead of reading `process.env`,
 * `homedir()` or `net.fetch` directly: tests inject a temp home, a fake
 * environment, a platform and a local `fetchImpl`, so no test touches the real
 * user profile or the network. Production passes `process.env`, `homedir()` and
 * Electron's `net.fetch`.
 */

import { readFile } from 'node:fs/promises'

import type { QuotaOutcome } from '../../../../shared/usage/subscriptionCards'

export type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>

/** `child_process.execFile` shape, promisified; injected so no test spawns. */
export type ExecFileImpl = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; windowsHide?: boolean; maxBuffer?: number }
) => Promise<{ stdout: string; stderr: string }>

export interface ProbeDeps {
  fetchImpl: FetchImpl
  /** Defaults to `process.platform` */
  platform?: NodeJS.Platform
  /** Defaults to `process.env` */
  env?: NodeJS.ProcessEnv
  /** Defaults to `os.homedir()` */
  homeDir?: string
  /** Defaults to `%APPDATA%` (win) / `~/.config` — the base of per-app userData */
  appDataDir?: string
  /** Defaults to `%LOCALAPPDATA%` (win) / `~/.cache` */
  localAppDataDir?: string
  /** Defaults to a promisified `execFile`; injected so tests never spawn */
  execFileImpl?: ExecFileImpl
  /** Defaults to `Date.now` */
  now?: () => number
}

export function platformOf(deps: ProbeDeps): NodeJS.Platform {
  return deps.platform ?? process.platform
}

export function envOf(deps: ProbeDeps): NodeJS.ProcessEnv {
  return deps.env ?? process.env
}

export function nowOf(deps: ProbeDeps): number {
  return (deps.now ?? Date.now)()
}

export function homeOf(deps: ProbeDeps): string {
  return deps.homeDir ?? ''
}

/** Short timeout: quota probes are UX garnish, never the critical path. */
export const PROBE_TIMEOUT_MS = 10_000

export function timeoutSignal(ms: number = PROBE_TIMEOUT_MS): AbortSignal {
  return AbortSignal.timeout(ms)
}

export function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  return name === 'TimeoutError' || name === 'AbortError'
}

export async function readTextFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

export type ReadJsonResult =
  | { ok: true; json: unknown }
  | { ok: false; missing: boolean }

export async function readJsonFile(path: string): Promise<ReadJsonResult> {
  try {
    return { ok: true, json: JSON.parse(await readFile(path, 'utf8')) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    return { ok: false, missing: code === 'ENOENT' }
  }
}

export function objOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** A plain object member, or null (never an array). */
export function pickObject(root: unknown, key: string): Record<string, unknown> | null {
  const obj = objOf(root)
  return obj ? objOf(obj[key]) : null
}

/** Copy the listed members (when present) into a fresh object, verbatim. */
export function pickMembers(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key]
  }
  return out
}

export function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

export function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Epoch seconds, epoch ms or an ISO stamp → epoch ms; null when unusable. */
export function epochMs(value: unknown): number | null {
  if (typeof value === 'string' && !/^\s*\d+(\.\d+)?\s*$/.test(value)) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  const n = num(value)
  if (n == null) return null
  return n < 1e12 ? n * 1000 : n
}

/** ISO / numeric-string timestamp → epoch ms; null when unusable. */
export function isoOrNumericMs(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null
  if (/^\d+$/.test(value.trim())) {
    const ms = Number(value.trim())
    return Number.isFinite(ms) ? ms : null
  }
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** Reject values that would break an HTTP header or a native consumer. */
export function safeToken(value: unknown): string | null {
  const text = str(value)
  if (text == null) return null
  // eslint-disable-next-line no-control-regex
  if (/[\r\n\u0000-\u001f]/.test(text)) return null
  return text
}

export function unavailable(reason: string, detail?: string): QuotaOutcome {
  return detail === undefined ? { available: false, reason } : { available: false, reason, detail }
}

/** A bounded detail string: counts and reason names only, never a value. */
export function shortDetail(parts: Array<string | number | false | null | undefined>): string {
  return parts
    .filter((part): part is string | number => part !== false && part != null && part !== '')
    .join(' ')
    .slice(0, 300)
}
