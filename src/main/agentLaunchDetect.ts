import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { LAUNCH_AGENTS, type LaunchAgentId } from '../shared/agentLaunch'
import type { AgentLaunchDetection } from '../shared/ipc'

export const AGENT_LAUNCH_DETECT_TTL_MS = 45_000

type StatLike = { isFile(): boolean; mode: number }

export interface AgentLaunchDetectOptions {
  /** Environment table; production reads `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Home directory; production reads `os.homedir()`. */
  homeDir?: string
  /** Platform; production reads `process.platform`. */
  platform?: NodeJS.Platform
  /** PATH value; defaults to `env.PATH` / `env.Path`. */
  pathEnv?: string
  /** Clock for the cache TTL; injected by tests. */
  now?: () => number
  /** File probing seam; production uses `fs.statSync`. */
  statImpl?: (path: string) => StatLike
  /** Await seam before running a probe; production leaves this unset. */
  beforeProbe?: () => Promise<void> | void
}

interface DetectContext {
  env: NodeJS.ProcessEnv
  home: string
  platform: NodeJS.Platform
  pathEnv: string
  stat: (path: string) => StatLike
  /** POSIX execute-bit check; not enforceable on a real Windows filesystem. */
  enforceExecBits: boolean
}

interface CachedResult {
  at: number
  results: AgentLaunchDetection[]
}

const cache = new Map<string, CachedResult>()
const inflight = new Map<string, Promise<AgentLaunchDetection[]>>()
const generations = new Map<string, number>()
let generationSeq = 0
const statIds = new WeakMap<object, number>()
let nextStatId = 1

function statId(fn: (path: string) => StatLike): number {
  const existing = statIds.get(fn)
  if (existing !== undefined) return existing
  const id = nextStatId++
  statIds.set(fn, id)
  return id
}

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  const direct = env[name]
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  if (platform === 'win32') {
    const wanted = name.toUpperCase()
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() !== wanted) continue
      const value = env[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  return undefined
}

function contextOf(options: AgentLaunchDetectOptions | undefined): DetectContext {
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const pathEnv = options?.pathEnv ?? envValue(env, 'PATH', platform) ?? ''
  const stat = options?.statImpl ?? statSync
  return {
    env,
    home: options?.homeDir ?? homedir(),
    platform,
    pathEnv,
    stat,
    enforceExecBits:
      platform !== 'win32' && !(process.platform === 'win32' && stat === statSync)
  }
}

function contextKey(ctx: DetectContext, statFn: (path: string) => StatLike): string {
  const env = ctx.env
  return JSON.stringify([
    ctx.platform,
    ctx.home,
    ctx.pathEnv,
    envValue(env, 'PATHEXT', ctx.platform) ?? '',
    envValue(env, 'APPDATA', ctx.platform) ?? '',
    envValue(env, 'LOCALAPPDATA', ctx.platform) ?? '',
    envValue(env, 'KIMI_CODE_HOME', ctx.platform) ?? '',
    envValue(env, 'MINIMAX_DATA_DIR', ctx.platform) ?? '',
    envValue(env, 'MAVIS_DATA_DIR', ctx.platform) ?? '',
    envValue(env, 'OPENCODE_CONFIG_DIR', ctx.platform) ?? '',
    statId(statFn)
  ])
}

function sanitizeProbeError(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code)) {
    return `probe failed (${code})`
  }
  return 'probe failed'
}

function isMissingCode(code: string): boolean {
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function splitPathEntries(ctx: DetectContext): string[] {
  const raw = ctx.pathEnv
  if (!raw) return []
  const looksWindows = ctx.platform === 'win32' || /(^|;)[A-Za-z]:[\\/]/.test(raw)
  const separator = looksWindows ? ';' : ':'
  return raw
    .split(separator)
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

function pushUnique(dirs: string[], dir: string | undefined, caseInsensitive: boolean): void {
  if (!dir) return
  const trimmed = dir.trim()
  if (!trimmed) return
  const key = caseInsensitive ? trimmed.toLowerCase() : trimmed
  if (dirs.some((existing) => (caseInsensitive ? existing.toLowerCase() : existing) === key)) return
  dirs.push(trimmed)
}

/** Directories to search, known install locations first, then PATH entries. */
function searchDirs(ctx: DetectContext): string[] {
  const dirs: string[] = []
  const caseInsensitive = ctx.platform === 'win32' || process.platform === 'win32'
  const add = (dir: string | undefined): void => pushUnique(dirs, dir, caseInsensitive)

  const appData = envValue(ctx.env, 'APPDATA', ctx.platform)
  const localAppData = envValue(ctx.env, 'LOCALAPPDATA', ctx.platform)
  const kimiHome = envValue(ctx.env, 'KIMI_CODE_HOME', ctx.platform)
  const minimaxData =
    envValue(ctx.env, 'MINIMAX_DATA_DIR', ctx.platform) ??
    envValue(ctx.env, 'MAVIS_DATA_DIR', ctx.platform)

  if (ctx.platform === 'win32') {
    add(join(appData ?? join(ctx.home, 'AppData', 'Roaming'), 'npm'))
    if (localAppData) add(join(localAppData, 'npm'))
  }

  add(join(ctx.home, '.local', 'bin'))
  add(join(ctx.home, '.bun', 'bin'))
  add(join(ctx.home, '.npm-global', 'bin'))
  add(join(ctx.home, '.opencode', 'bin'))

  if (kimiHome) add(join(kimiHome, 'bin'))
  add(join(ctx.home, '.kimi-code', 'bin'))

  add(join(ctx.home, '.minimax-code'))
  add(join(ctx.home, '.minimax-code', 'bin'))
  if (minimaxData) {
    add(minimaxData)
    add(join(minimaxData, 'bin'))
  }

  for (const entry of splitPathEntries(ctx)) add(entry)
  return dirs
}

function candidateNames(command: string, ctx: DetectContext): string[] {
  if (ctx.platform !== 'win32') return [command]
  const pathext = envValue(ctx.env, 'PATHEXT', ctx.platform)
  const extensions: string[] = []
  const seen = new Set<string>()
  const addExtension = (ext: string): void => {
    const trimmed = ext.trim()
    if (!trimmed) return
    const normalized = trimmed.toLowerCase()
    if (seen.has(normalized)) return
    seen.add(normalized)
    extensions.push(trimmed.startsWith('.') ? trimmed : `.${trimmed}`)
  }
  if (pathext) {
    for (const ext of pathext.split(';')) addExtension(ext)
  }
  for (const ext of ['.exe', '.cmd', '.bat', '.com']) addExtension(ext)

  const names: string[] = []
  const seenNames = new Set<string>()
  const addName = (name: string): void => {
    const key = name.toLowerCase()
    if (seenNames.has(key)) return
    seenNames.add(key)
    names.push(name)
  }
  for (const ext of extensions) addName(`${command}${ext}`)
  // Extensionless shims (e.g. npm-installed shell wrappers without an extension).
  addName(command)
  return names
}

function isExecutableFile(stat: StatLike, ctx: DetectContext): boolean {
  if (!stat.isFile()) return false
  if (!ctx.enforceExecBits) return true
  return (stat.mode & 0o111) !== 0
}

interface CommandProbe {
  path?: string
  error?: string
}

function probeCommand(command: string, ctx: DetectContext, dirs: string[]): CommandProbe {
  const names = candidateNames(command, ctx)
  let error: string | undefined
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name)
      let stat: StatLike
      try {
        stat = ctx.stat(candidate)
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code
        if (typeof code === 'string' && isMissingCode(code)) continue
        if (error === undefined) error = sanitizeProbeError(err)
        continue
      }
      if (isExecutableFile(stat, ctx)) return { path: candidate }
    }
  }
  return { error }
}

function detectSpec(
  spec: (typeof LAUNCH_AGENTS)[number],
  ctx: DetectContext,
  dirs: string[]
): AgentLaunchDetection {
  const id = spec.id as LaunchAgentId
  let commandPath: string | undefined
  let commandError: string | undefined
  for (const command of spec.commands) {
    const result = probeCommand(command, ctx, dirs)
    if (result.path) {
      commandPath = result.path
      commandError = undefined
      break
    }
    if (result.error && commandError === undefined) commandError = result.error
  }
  if (!commandPath) {
    return commandError
      ? { id, state: 'unknown', error: commandError }
      : { id, state: 'not-installed' }
  }

  const required = spec.requiredCommands ?? []
  for (const requiredCommand of required) {
    const result = probeCommand(requiredCommand, ctx, dirs)
    if (result.path) continue
    if (result.error) return { id, state: 'unknown', error: result.error }
    return { id, state: 'not-installed' }
  }
  return { id, state: 'installed', commandPath }
}

function runDetection(ctx: DetectContext): AgentLaunchDetection[] {
  const dirs = searchDirs(ctx)
  const results: AgentLaunchDetection[] = []
  for (const spec of LAUNCH_AGENTS) {
    try {
      results.push(detectSpec(spec, ctx, dirs))
    } catch (err) {
      results.push({
        id: spec.id as LaunchAgentId,
        state: 'unknown',
        error: sanitizeProbeError(err)
      })
    }
  }
  return results
}

function cloneResults(results: AgentLaunchDetection[]): AgentLaunchDetection[] {
  return results.map((entry) => ({ ...entry }))
}

function pruneCache(now: number): void {
  if (cache.size <= 16) return
  for (const [key, entry] of cache) {
    if (now - entry.at >= AGENT_LAUNCH_DETECT_TTL_MS) cache.delete(key)
  }
}

/**
 * Probe every launch agent. Returns one record per LAUNCH_AGENTS entry (never
 * trimmed). Results are cached in-process for 45s; concurrent callers share
 * one probe. `force` bypasses the cache so the UI can retry an unknown agent.
 */
export function detectAgentLaunch(
  force?: boolean,
  options?: AgentLaunchDetectOptions
): Promise<AgentLaunchDetection[]> {
  const ctx = contextOf(options)
  const statFn = ctx.stat
  const key = contextKey(ctx, statFn)
  const nowFn = options?.now ?? Date.now

  if (force === true) {
    cache.delete(key)
  } else {
    const cached = cache.get(key)
    if (cached) {
      if (nowFn() - cached.at < AGENT_LAUNCH_DETECT_TTL_MS) {
        return Promise.resolve(cloneResults(cached.results))
      }
      cache.delete(key)
    }
  }

  // A forced call runs a fresh probe even if a non-forced one is in flight.
  if (force !== true) {
    const pending = inflight.get(key)
    if (pending) return pending.then(cloneResults)
  }

  const generation = ++generationSeq
  generations.set(key, generation)

  const promise = Promise.resolve()
    .then(async () => {
      const beforeProbe = options?.beforeProbe
      if (beforeProbe) await beforeProbe()
      const results = runDetection(ctx)
      if (generations.get(key) === generation) {
        cache.set(key, { at: nowFn(), results })
        pruneCache(nowFn())
      }
      return results
    })
    .finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key)
    })

  if (force !== true) inflight.set(key, promise)
  return promise.then(cloneResults)
}

/** Drop every cached detection and in-flight/generation state (tests). */
export function clearAgentLaunchDetectCache(): void {
  cache.clear()
  inflight.clear()
  generations.clear()
}
