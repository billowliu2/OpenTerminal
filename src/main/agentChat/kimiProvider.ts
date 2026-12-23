import { spawn as nodeSpawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import {
  AGENT_CHAT_CLIENT_NAME,
  AGENT_CHAT_HANDSHAKE_TIMEOUT_MS,
  AGENT_CHAT_PROTOCOL_VERSION,
  compareVersions,
  isProviderSessionId,
  matchChatModel,
  type AgentChatConfigState,
  type AgentChatEvent,
  type AgentChatOpenOptions,
  type AgentChatPermissionRequest,
  type AgentChatQuestionField,
  type AgentChatQuestionRequest,
  type NativeChatAgentSpec
} from '../../shared/agentChat'
import { AcpPeerError, NOT_FOUND, createAcpPeer, type AcpPeer } from './acpPeer'
import {
  checkQuestionAnswers,
  createKimiToolTitleState,
  parseKimiConfig,
  parsePermissionRequest,
  parseQuestionRequest,
  translateKimiUpdate
} from './kimiTranslate'

export const STDERR_CAPTURE_MAX = 8 * 1024
export const DIAGNOSTIC_TEXT_MAX = 300

/** Remove credential-shaped substrings and flatten to one bounded line. */
export function sanitizeText(input: unknown): string {
  let text = typeof input === 'string' ? input : input instanceof Error ? input.message : String(input ?? '')
  text = text.replace(/[\r\n\t]+/g, ' ')
  text = text.replace(/\bsk-[A-Za-z0-9_-]{4,}/g, 'sk-[redacted]')
  text = text.replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}/g, '[redacted]')
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [redacted]')
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]')
  text = text.replace(/((?:api[_-]?key|access[_-]?token|token|secret|password)\s*[=:]\s*)(\S+)/gi, '$1[redacted]')
  text = text.replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[redacted]')
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > DIAGNOSTIC_TEXT_MAX) text = `${text.slice(0, DIAGNOSTIC_TEXT_MAX)}…`
  return text
}

export type KimiErrorReason =
  | 'spawn-failed'
  | 'handshake-timeout'
  | 'handshake-failed'
  | 'session-failed'
  | 'resume-unknown'
  | 'prompt-failed'
  | 'busy'
  | 'config-rejected'
  | 'closed'

export class KimiProviderError extends Error {
  readonly reason: KimiErrorReason
  readonly code?: number

  constructor(reason: KimiErrorReason, message: string, code?: number) {
    super(message)
    this.name = 'KimiProviderError'
    this.reason = reason
    this.code = code
  }
}

export interface SpawnHandle {
  stdin: Writable | null
  stdout: Readable | null
  stderr: Readable | null
  on(event: string, listener: (...args: any[]) => void): unknown
  kill(signal?: NodeJS.Signals | number): boolean
  pid?: number
}

export type SpawnImpl = (
  command: string,
  args: string[],
  options: {
    cwd?: string
    env: Record<string, string | undefined>
    windowsHide: boolean
    stdio: [unknown, unknown, unknown]
  }
) => SpawnHandle

export interface PermissionDecision {
  outcome: 'selected' | 'cancelled' | 'timeout'
  optionId: string | null
}

export interface QuestionDecision {
  outcome: 'accepted' | 'cancelled' | 'timeout'
  answers: Record<string, unknown> | null
}

export type PermissionInput = Omit<AgentChatPermissionRequest, 'requestId' | 'expiresAt'>
export type QuestionInput = {
  message: string
  fields: AgentChatQuestionField[]
}

export interface KimiProviderDeps {
  options: AgentChatOpenOptions
  spec: NativeChatAgentSpec
  spawnImpl?: SpawnImpl
  env?: NodeJS.ProcessEnv
  log?: (line: string) => void
  onUpdate: (event: AgentChatEvent) => void
  onPermission: (request: PermissionInput) => Promise<PermissionDecision>
  onQuestion: (request: QuestionInput) => Promise<QuestionDecision>
  onExit: (info: { code: number | null; signal: string | null; intentional: boolean; stderr: string }) => void
}

export interface KimiProvider {
  handshake(): Promise<void>
  openSession(): Promise<{ providerSessionId: string; config: AgentChatConfigState }>
  applyLaunchOptions(): Promise<{ config: AgentChatConfigState; notices: string[] }>
  prompt(text: string): Promise<{ stopReason: string }>
  cancel(): void
  setConfig(kind: 'model' | 'thinking' | 'mode', value: string): Promise<AgentChatConfigState>
  getConfig(): AgentChatConfigState | undefined
  getStderrSummary(): string
  close(): void
  isAlive(): boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof AcpPeerError && error.kind === 'timeout'
}

function isUnknownSessionError(error: unknown): boolean {
  return error instanceof AcpPeerError && error.code === -32602
}

function isAgentBusyError(error: unknown): boolean {
  if (!(error instanceof AcpPeerError)) return false
  if (error.code !== -32600 && error.code !== -32603) return false
  const haystack = `${error.message} ${JSON.stringify(error.data ?? '')}`
  return haystack.includes('agent_busy')
}

export function createKimiProvider(deps: KimiProviderDeps): KimiProvider {
  const { options, spec } = deps
  const log = deps.log ?? ((): void => undefined)
  const spawnImpl: SpawnImpl =
    deps.spawnImpl ??
    ((command, args, opts) => nodeSpawn(command, args, opts as never) as unknown as SpawnHandle)
  const baseEnv = deps.env ?? process.env

  let child: SpawnHandle | undefined
  let peer: AcpPeer | undefined
  let exited = false
  let intentional = false
  let spawnError: string | undefined
  let stderrText = ''
  let sessionId: string | undefined
  let config: AgentChatConfigState | undefined
  const toolTitles = createKimiToolTitleState()

  function emit(event: AgentChatEvent): void {
    try {
      deps.onUpdate(event)
    } catch {
      /* a listener must not destabilise the peer */
    }
  }

  function stderrSummary(): string {
    return sanitizeText(stderrText)
  }

  function failExit(): void {
    if (exited) return
    exited = true
    const info = {
      code: exitInfo?.code ?? null,
      signal: exitInfo?.signal ?? null,
      intentional,
      stderr: stderrSummary()
    }
    try {
      deps.onExit(info)
    } catch {
      /* ignore */
    }
  }

  let exitInfo: { code: number | null; signal: string | null } | undefined

  function spawnChild(): SpawnHandle {
    const env: Record<string, string | undefined> = { ...baseEnv, ...spec.env }
    let handle: SpawnHandle
    try {
      handle = spawnImpl(options.commandPath, [...spec.args], {
        cwd: options.cwd,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (error) {
      throw new KimiProviderError('spawn-failed', sanitizeText(error))
    }
    if (!handle || !handle.stdin || !handle.stdout) {
      throw new KimiProviderError('spawn-failed', 'spawn returned no stdio pipes')
    }
    child = handle
    handle.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderrText.length >= STDERR_CAPTURE_MAX) return
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stderrText = (stderrText + text).slice(0, STDERR_CAPTURE_MAX)
    })
    handle.stderr?.on('error', () => {
      /* stderr diagnostics are best effort */
    })
    handle.on('error', (error: unknown) => {
      spawnError = sanitizeText(error)
      exitInfo = exitInfo ?? { code: null, signal: null }
      peer?.dispose()
      failExit()
    })
    handle.on('exit', (code: number | null, signal: string | null) => {
      exitInfo = { code: typeof code === 'number' ? code : null, signal: signal ?? null }
      peer?.dispose()
      failExit()
    })
    return handle
  }

  async function handleAgentRequest(method: string, params: unknown): Promise<unknown> {
    if (method === 'session/request_permission') {
      const parsed = parsePermissionRequest(params)
      if (!parsed) return { outcome: { outcome: 'cancelled' } }
      const answer = await deps.onPermission(parsed)
      if (answer.outcome === 'selected' && answer.optionId !== null) {
        return { outcome: { outcome: 'selected', optionId: answer.optionId } }
      }
      return { outcome: { outcome: 'cancelled' } }
    }
    if (method === 'elicitation/create') {
      const parsed = parseQuestionRequest(params)
      if (!parsed.ok) {
        emit({ type: 'notice', message: `unsupported question (${parsed.reason}); skipped` })
        return { action: 'cancel' }
      }
      const answer = await deps.onQuestion({ message: parsed.message, fields: parsed.fields })
      if (answer.outcome === 'accepted' && answer.answers) {
        return { action: 'accept', content: checkQuestionAnswers(parsed.fields, answer.answers) }
      }
      return { action: 'cancel' }
    }
    return NOT_FOUND
  }

  function ensurePeer(): AcpPeer {
    if (peer) return peer
    const handle = spawnChild()
    const created = createAcpPeer({
      stdin: handle.stdin as Writable,
      stdout: handle.stdout as Readable,
      kill: () => {
        try {
          handle.kill()
        } catch {
          /* already gone */
        }
      },
      log
    })
    created.onNotification((method, params) => {
      if (method !== 'session/update' || !isRecord(params)) return
      const update = isRecord(params.update) ? params.update : undefined
      const kind = typeof update?.sessionUpdate === 'string' ? update.sessionUpdate : ''
      if (kind === 'config_option_update') {
        if (config) config = parseKimiConfig(update?.configOptions, undefined, config)
        return
      }
      if (kind === 'current_mode_update') {
        const modeId = typeof update?.currentModeId === 'string' ? update.currentModeId : undefined
        if (config && modeId !== undefined) config = { ...config, currentMode: modeId }
        return
      }
      for (const event of translateKimiUpdate(params, toolTitles)) emit(event)
    })
    created.onRequest((method, params) => handleAgentRequest(method, params))
    peer = created
    return created
  }

  async function handshake(): Promise<void> {
    const acp = ensurePeer()
    let init: unknown
    try {
      init = await acp.request(
        'initialize',
        {
          protocolVersion: AGENT_CHAT_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} }
          },
          clientInfo: { name: AGENT_CHAT_CLIENT_NAME, version: '1.0.0' }
        },
        AGENT_CHAT_HANDSHAKE_TIMEOUT_MS
      )
    } catch (error) {
      if (spawnError) throw new KimiProviderError('spawn-failed', spawnError)
      if (isTimeoutError(error)) {
        throw new KimiProviderError('handshake-timeout', 'acp initialize timed out')
      }
      if (exited) throw new KimiProviderError('handshake-failed', 'cli exited during initialize')
      throw new KimiProviderError(
        'handshake-failed',
        sanitizeText(error instanceof Error ? error.message : error)
      )
    }
    if (!isRecord(init)) throw new KimiProviderError('handshake-failed', 'initialize returned no result')
    if (init.protocolVersion !== AGENT_CHAT_PROTOCOL_VERSION) {
      throw new KimiProviderError(
        'handshake-failed',
        `unsupported protocol version ${String(init.protocolVersion)}`
      )
    }
    const agentInfo = isRecord(init.agentInfo) ? init.agentInfo : undefined
    const version = typeof agentInfo?.version === 'string' ? agentInfo.version : undefined
    if (version && compareVersions(version, spec.minVersion) < 0) {
      throw new KimiProviderError(
        'handshake-failed',
        `cli version ${sanitizeText(version)} is older than ${spec.minVersion}`
      )
    }
  }

  async function openSession(): Promise<{ providerSessionId: string; config: AgentChatConfigState }> {
    const acp = ensurePeer()
    const sessionCwd = options.cwd ?? process.cwd()
    if (options.resume) {
      const requested = options.resume.providerSessionId
      let load: unknown
      try {
        load = await acp.request(
          'session/load',
          { sessionId: requested, cwd: sessionCwd, mcpServers: [] },
          AGENT_CHAT_HANDSHAKE_TIMEOUT_MS
        )
      } catch (error) {
        if (isUnknownSessionError(error)) {
          throw new KimiProviderError('resume-unknown', 'saved session no longer exists')
        }
        if (isTimeoutError(error)) {
          throw new KimiProviderError('handshake-timeout', 'session load timed out')
        }
        throw new KimiProviderError(
          'session-failed',
          sanitizeText(error instanceof Error ? error.message : error)
        )
      }
      const rec = isRecord(load) ? load : {}
      sessionId = requested
      config = parseKimiConfig(rec.configOptions, rec.modes)
      return { providerSessionId: requested, config }
    }
    let created: unknown
    try {
      created = await acp.request(
        'session/new',
        { cwd: sessionCwd, mcpServers: [] },
        AGENT_CHAT_HANDSHAKE_TIMEOUT_MS
      )
    } catch (error) {
      if (isTimeoutError(error)) {
        throw new KimiProviderError('handshake-timeout', 'session/new timed out')
      }
      throw new KimiProviderError(
        'session-failed',
        sanitizeText(error instanceof Error ? error.message : error)
      )
    }
    if (!isRecord(created) || !isProviderSessionId(created.sessionId)) {
      throw new KimiProviderError('session-failed', 'session/new returned no usable sessionId')
    }
    sessionId = created.sessionId
    config = parseKimiConfig(created.configOptions, created.modes)
    return { providerSessionId: sessionId, config }
  }

  function requireSession(): string {
    if (!sessionId) throw new KimiProviderError('session-failed', 'session is not open')
    return sessionId
  }

  async function callSetConfigOption(
    configId: 'model' | 'thinking',
    value: string
  ): Promise<AgentChatConfigState> {
    const acp = ensurePeer()
    const sid = requireSession()
    try {
      const result = await acp.request(
        'session/set_config_option',
        { sessionId: sid, configId, value },
        30_000
      )
      const rec = isRecord(result) ? result : {}
      config = parseKimiConfig(rec.configOptions, undefined, config)
      return config
    } catch (error) {
      throw new KimiProviderError(
        'config-rejected',
        sanitizeText(error instanceof Error ? error.message : error),
        error instanceof AcpPeerError ? error.code : undefined
      )
    }
  }

  async function setConfig(kind: 'model' | 'thinking' | 'mode', value: string): Promise<AgentChatConfigState> {
    if (kind === 'model' || kind === 'thinking') return callSetConfigOption(kind, value)
    const acp = ensurePeer()
    const sid = requireSession()
    try {
      await acp.request('session/set_mode', { sessionId: sid, modeId: value }, 30_000)
    } catch (error) {
      throw new KimiProviderError(
        'config-rejected',
        sanitizeText(error instanceof Error ? error.message : error),
        error instanceof AcpPeerError ? error.code : undefined
      )
    }
    const previous = config ?? { models: [], thinking: [], modes: [] }
    config = { ...previous, currentMode: value }
    return config
  }

  async function applyLaunchOptions(): Promise<{ config: AgentChatConfigState; notices: string[] }> {
    const current = config ?? { models: [], thinking: [], modes: [] }
    const notices: string[] = []
    if (options.model || options.modelChatId) {
      const hit = matchChatModel(current, options.model, options.modelChatId)
      if (hit && hit !== current.currentModel) {
        config = await callSetConfigOption('model', hit)
      } else if (!hit) {
        const label = options.modelChatId ?? options.model ?? ''
        notices.push(`Model "${sanitizeText(label)}" is not offered by the CLI; keeping the current model.`)
      }
    }
    const latest = config ?? current
    if (
      options.thinking &&
      spec.thinkingOptions.includes(options.thinking) &&
      options.thinking !== latest.currentThinking
    ) {
      config = await callSetConfigOption('thinking', options.thinking)
    }
    return { config: config ?? latest, notices }
  }

  async function prompt(text: string): Promise<{ stopReason: string }> {
    const acp = ensurePeer()
    const sid = requireSession()
    try {
      const result = await acp.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text }] }, 0)
      const rec = isRecord(result) ? result : {}
      const stopReason = typeof rec.stopReason === 'string' && rec.stopReason !== '' ? rec.stopReason : 'unknown'
      return { stopReason }
    } catch (error) {
      if (isAgentBusyError(error)) {
        throw new KimiProviderError('busy', 'agent busy', error instanceof AcpPeerError ? error.code : undefined)
      }
      throw new KimiProviderError(
        'prompt-failed',
        sanitizeText(error instanceof Error ? error.message : error),
        error instanceof AcpPeerError ? error.code : undefined
      )
    }
  }

  function cancel(): void {
    if (!peer || !sessionId) return
    peer.notify('session/cancel', { sessionId })
  }

  function close(): void {
    intentional = true
    if (!child) return
    if (!exited) {
      try {
        const ok = child.kill()
        if (!ok && exitInfo === undefined) {
          exitInfo = { code: null, signal: null }
          peer?.dispose()
          failExit()
        }
      } catch {
        exitInfo = exitInfo ?? { code: null, signal: null }
        peer?.dispose()
        failExit()
      }
    }
  }

  return {
    handshake,
    openSession,
    applyLaunchOptions,
    prompt,
    cancel,
    setConfig,
    getConfig: () => config,
    getStderrSummary: stderrSummary,
    close,
    isAlive: () => !exited
  }
}
