import {
  NATIVE_CHAT_AGENTS,
  compareVersions,
  type AgentChatCapability
} from '../../shared/agentChat'
import type { LaunchAgentId } from '../../shared/agentLaunch'
import type { AgentLaunchDetection } from '../../shared/ipc'
import { detectAgentLaunch } from '../agentLaunchDetect'
import { spawn as nodeSpawn } from 'node:child_process'
import { sanitizeText, type SpawnHandle, type SpawnImpl } from './kimiProvider'

export const CAPABILITY_CACHE_TTL_MS = 10 * 60_000
export const VERSION_PROBE_TIMEOUT_MS = 5_000

export interface CapabilityProberDeps {
  /** Detection seam; production reads `detectAgentLaunch(false)`. */
  detectImpl?: (force: boolean) => Promise<AgentLaunchDetection[]>
  spawnImpl?: SpawnImpl
  env?: NodeJS.ProcessEnv
  now?: () => number
  cacheTtlMs?: number
}

export interface CapabilityProber {
  capabilities(): Promise<AgentChatCapability[]>
  clearCache(): void
}

const VERSION_RE = /(\d+\.\d+(?:\.\d+)?)/

function parseVersion(output: string): string | undefined {
  const match = VERSION_RE.exec(output)
  if (!match) return undefined
  const parts = match[1].split('.')
  if (parts.length < 3) parts.push('0')
  return parts.slice(0, 3).join('.')
}

interface VersionProbeResult {
  version?: string
  error?: string
}

function probeVersion(
  commandPath: string,
  spawnImpl: SpawnImpl,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<VersionProbeResult> {
  return new Promise((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (result: VersionProbeResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(result)
    }
    let handle: SpawnHandle
    try {
      handle = spawnImpl(commandPath, ['--version'], {
        env: { ...env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      finish({ error: sanitizeText(error) })
      return
    }
    timer = setTimeout(() => {
      try {
        handle.kill()
      } catch {
        /* already gone */
      }
      finish({ error: 'version probe timed out' })
    }, timeoutMs)
    timer.unref()
    let output = ''
    handle.stdout?.on('data', (chunk: Buffer | string) => {
      if (output.length >= 4096) return
      output += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    })
    handle.stdout?.on('error', () => {
      /* probe output is best effort */
    })
    const parse = (): void => {
      const version = parseVersion(output)
      if (version) finish({ version })
      else finish({ error: output.trim() === '' ? 'version output was empty' : 'version was not recognized' })
    }
    handle.on('close', parse)
    handle.on('exit', () => {
      // `close` normally arrives right after; give stdout a beat to flush.
      const fallback = setTimeout(parse, 200)
      fallback.unref()
    })
    handle.on('error', (error: unknown) => finish({ error: sanitizeText(error) }))
  })
}

export function defaultSpawnImpl(): SpawnImpl {
  return ((command, args, opts) => nodeSpawn(command, args, opts as never) as unknown as SpawnHandle)
}

export function createCapabilityProber(deps: CapabilityProberDeps = {}): CapabilityProber {
  const detect = deps.detectImpl ?? ((force: boolean) => detectAgentLaunch(force))
  const spawnImpl = deps.spawnImpl ?? defaultSpawnImpl()
  const env = deps.env ?? process.env
  const now = deps.now ?? Date.now
  const ttl = deps.cacheTtlMs ?? CAPABILITY_CACHE_TTL_MS

  const cache = new Map<string, { at: number; capability: AgentChatCapability }>()
  const inflight = new Map<string, Promise<AgentChatCapability>>()

  async function probeOne(
    specId: LaunchAgentId,
    detection: AgentLaunchDetection | undefined
  ): Promise<AgentChatCapability> {
    const spec = NATIVE_CHAT_AGENTS[specId as keyof typeof NATIVE_CHAT_AGENTS]
    if (!spec) return { id: specId, state: 'unsupported' }
    const commandPath = detection?.state === 'installed' ? detection.commandPath : undefined
    if (!commandPath) return { id: specId, state: 'unsupported' }
    const key = `${specId}:${commandPath}`
    const cached = cache.get(key)
    if (cached && now() - cached.at < ttl) return { ...cached.capability }
    const pending = inflight.get(key)
    if (pending) return pending.then((cap) => ({ ...cap }))

    const task = (async (): Promise<AgentChatCapability> => {
      const result = await probeVersion(commandPath, spawnImpl, env, VERSION_PROBE_TIMEOUT_MS)
      let capability: AgentChatCapability
      if (result.version) {
        capability = {
          id: specId,
          state: compareVersions(result.version, spec.minVersion) >= 0 ? 'supported' : 'needs-update',
          version: result.version
        }
      } else {
        capability = { id: specId, state: 'unknown', detail: result.error ?? 'version probe failed' }
      }
      cache.set(key, { at: now(), capability })
      return capability
    })().finally(() => {
      inflight.delete(key)
    })
    inflight.set(key, task)
    return task.then((cap) => ({ ...cap }))
  }

  async function capabilities(): Promise<AgentChatCapability[]> {
    const detections = await detect(false)
    const byId = new Map(detections.map((entry) => [entry.id, entry]))
    const results: AgentChatCapability[] = []
    for (const spec of Object.values(NATIVE_CHAT_AGENTS)) {
      const id = spec.id as LaunchAgentId
      try {
        results.push(await probeOne(id, byId.get(id)))
      } catch (error) {
        results.push({
          id,
          state: 'unknown',
          detail: sanitizeText(error instanceof Error ? error.message : error)
        })
      }
    }
    return results
  }

  return {
    capabilities,
    clearCache: () => {
      cache.clear()
      inflight.clear()
    }
  }
}
