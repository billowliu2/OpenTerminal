import {
  AGENT_CHAT_MAX_CONCURRENT,
  AGENT_CHAT_PERMISSION_TTL_MS,
  AGENT_CHAT_PROMPT_TIMEOUT_MS,
  AGENT_CHAT_REPLAY_LIMIT,
  NATIVE_CHAT_AGENTS,
  isAgentChatChatId,
  parseAgentChatOpenOptions,
  validateAgentChatPrompt,
  type AgentChatCapability,
  type AgentChatConfigKind,
  type AgentChatConfigResult,
  type AgentChatConfigState,
  type AgentChatEvent,
  type AgentChatEventEnvelope,
  type AgentChatFailureReason,
  type AgentChatOpenOptions,
  type AgentChatOpenResult,
  type AgentChatPermissionRequest,
  type AgentChatPromptResult,
  type AgentChatQuestionRequest,
  type AgentChatStatus
} from '../../shared/agentChat'
import { Ipc } from '../../shared/ipc'
import type { AgentLaunchDetection } from '../../shared/ipc'
import { createCapabilityProber, type CapabilityProber } from './capabilities'
import {
  KimiProviderError,
  createKimiProvider,
  sanitizeText,
  type KimiProvider,
  type SpawnImpl
} from './kimiProvider'

export type AgentChatBroadcast = (channel: string, payload: unknown) => void

export interface AgentChatServiceDeps {
  spawnImpl?: SpawnImpl
  env?: NodeJS.ProcessEnv
  now?: () => number
  log?: (line: string) => void
  broadcastImpl?: AgentChatBroadcast
  detectImpl?: (force: boolean) => Promise<AgentLaunchDetection[]>
  prober?: CapabilityProber
  permissionTtlMs?: number
  promptTimeoutMs?: number
  replayLimit?: number
}

export interface AgentChatService {
  capabilities(): Promise<AgentChatCapability[]>
  open(raw: unknown): Promise<AgentChatOpenResult>
  prompt(chatId: unknown, raw: unknown): Promise<AgentChatPromptResult>
  cancel(chatId: unknown): Promise<void>
  respondPermission(chatId: unknown, requestId: unknown, optionId: unknown): Promise<void>
  respondQuestion(chatId: unknown, requestId: unknown, answers: unknown): Promise<void>
  setConfig(chatId: unknown, kind: unknown, value: unknown): Promise<AgentChatConfigResult>
  close(chatId: unknown): Promise<void>
  closeAll(): Promise<void>
  /** Read-only test seam: number of live chats. */
  liveCount(): number
}

interface PendingPermission {
  requestId: string
  timer: NodeJS.Timeout
  /** Option kinds by id: a chosen `reject*` option resolves as `rejected`, not `selected`. */
  options: AgentChatPermissionRequest['options']
  resolve: (optionId: string | null) => void
}

interface PendingQuestion {
  requestId: string
  timer: NodeJS.Timeout
  resolve: (answers: Record<string, unknown> | null) => void
}

interface ChatRecord {
  chatId: string
  generation: number
  seq: number
  /** `seq` of `events[0]`; advances when `replayLimit` trims the head. */
  firstSeq: number
  status: AgentChatStatus
  agentId: 'kimi'
  providerSessionId?: string
  cwd: string
  config?: AgentChatConfigState
  events: AgentChatEvent[]
  startedAt: number
  provider: KimiProvider
  busy: boolean
  turnTimer?: NodeJS.Timeout
  permission?: PendingPermission
  question?: PendingQuestion
  closing: boolean
  exited: boolean
}

function isLive(record: ChatRecord): boolean {
  return (
    !record.closing &&
    !record.exited &&
    (record.status === 'starting' || record.status === 'ready' || record.status === 'streaming')
  )
}

function shortId(chatId: string): string {
  return chatId.slice(0, 8)
}

function isPlainAnswers(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value as Record<string, unknown>)
  if (keys.length > 32) return false
  for (const key of keys) {
    const entry = (value as Record<string, unknown>)[key]
    if (entry === undefined || entry === null) continue
    if (typeof entry !== 'string' && typeof entry !== 'number' && typeof entry !== 'boolean') return false
  }
  return true
}

function failureReason(reason: KimiProviderError['reason']): AgentChatFailureReason {
  switch (reason) {
    case 'spawn-failed':
    case 'handshake-timeout':
    case 'handshake-failed':
    case 'session-failed':
    case 'resume-unknown':
      return reason
    default:
      return 'handshake-failed'
  }
}

export function createAgentChatService(deps: AgentChatServiceDeps = {}): AgentChatService {
  const now = deps.now ?? Date.now
  const log = deps.log ?? ((): void => undefined)
  const broadcast: AgentChatBroadcast = deps.broadcastImpl ?? ((): void => undefined)
  const replayLimit = Math.max(1, deps.replayLimit ?? AGENT_CHAT_REPLAY_LIMIT)
  const permissionTtlMs = deps.permissionTtlMs ?? AGENT_CHAT_PERMISSION_TTL_MS
  const promptTimeoutMs = deps.promptTimeoutMs ?? AGENT_CHAT_PROMPT_TIMEOUT_MS

  const prober =
    deps.prober ??
    createCapabilityProber({
      detectImpl: deps.detectImpl,
      spawnImpl: deps.spawnImpl,
      env: deps.env,
      now
    })

  const chats = new Map<string, ChatRecord>()
  const opening = new Map<string, Promise<AgentChatOpenResult>>()
  let generationSeq = 0
  let requestCounter = 0

  function recordLog(event: string): void {
    try {
      log(event)
    } catch {
      /* logging must never break a chat */
    }
  }

  function emit(record: ChatRecord, event: AgentChatEvent): void {
    record.seq += 1
    record.events.push(event)
    if (record.events.length > replayLimit) {
      const dropped = record.events.length - replayLimit
      record.events.splice(0, dropped)
      record.firstSeq += dropped
    }
    const envelope: AgentChatEventEnvelope = {
      chatId: record.chatId,
      generation: record.generation,
      seq: record.seq,
      event
    }
    try {
      broadcast(Ipc.AGENT_CHAT_EVENT, envelope)
    } catch (error) {
      recordLog(`agentChat broadcast failed: ${sanitizeText(error)}`)
    }
  }

  function setStatus(record: ChatRecord, status: AgentChatStatus, detail?: string): void {
    record.status = status
    const event: AgentChatEvent = { type: 'status', status }
    if (detail) event.detail = detail
    emit(record, event)
  }

  function settlePermission(record: ChatRecord, optionId: string | null): void {
    const pending = record.permission
    if (!pending) return
    const chosen = optionId === null ? undefined : pending.options.find((option) => option.optionId === optionId)
    record.permission = undefined
    clearTimeout(pending.timer)
    pending.resolve(optionId)
    emit(record, {
      type: 'permission_resolved',
      requestId: pending.requestId,
      outcome:
        optionId === null
          ? 'cancelled'
          : chosen && chosen.kind.startsWith('reject')
            ? 'rejected'
            : 'selected'
    })
  }

  function expirePermission(record: ChatRecord, requestId: string): void {
    const pending = record.permission
    if (!pending || pending.requestId !== requestId) return
    record.permission = undefined
    clearTimeout(pending.timer)
    pending.resolve(null)
    emit(record, { type: 'permission_resolved', requestId, outcome: 'timeout' })
  }

  function settleQuestion(record: ChatRecord, answers: Record<string, unknown> | null): void {
    const pending = record.question
    if (!pending) return
    record.question = undefined
    clearTimeout(pending.timer)
    pending.resolve(answers)
    emit(record, {
      type: 'question_resolved',
      requestId: pending.requestId,
      outcome: answers === null ? 'cancelled' : 'accepted'
    })
  }

  function expireQuestion(record: ChatRecord, requestId: string): void {
    const pending = record.question
    if (!pending || pending.requestId !== requestId) return
    record.question = undefined
    clearTimeout(pending.timer)
    pending.resolve(null)
    emit(record, { type: 'question_resolved', requestId, outcome: 'timeout' })
  }

  function endTurn(record: ChatRecord, stopReason: string): void {
    if (record.turnTimer) {
      clearTimeout(record.turnTimer)
      record.turnTimer = undefined
    }
    record.busy = false
    if (record.closing || record.exited) return
    if (record.status === 'streaming') setStatus(record, 'ready')
    emit(record, { type: 'turn_end', stopReason })
  }

  function releaseRecord(record: ChatRecord, emitClosed: boolean): void {
    if (record.closing) return
    record.closing = true
    if (record.turnTimer) {
      clearTimeout(record.turnTimer)
      record.turnTimer = undefined
    }
    record.busy = false
    settlePermission(record, null)
    settleQuestion(record, null)
    try {
      record.provider.close()
    } catch {
      /* already gone */
    }
    if (chats.get(record.chatId) === record) chats.delete(record.chatId)
    if (emitClosed) emit(record, { type: 'status', status: 'closed' })
  }

  function startTurn(record: ChatRecord, text: string): void {
    record.busy = true
    if (record.turnTimer) clearTimeout(record.turnTimer)
    record.turnTimer = setTimeout(() => {
      if (!record.busy || record.closing) return
      recordLog(`agentChat prompt timeout chatId=${shortId(record.chatId)} generation=${record.generation}`)
      try {
        record.provider.cancel()
      } catch {
        /* ignore */
      }
      emit(record, { type: 'error', message: 'Prompt timed out', fatal: false })
    }, promptTimeoutMs)
    record.turnTimer.unref()
    setStatus(record, 'streaming')
    emit(record, { type: 'turn_start' })
    emit(record, { type: 'user_message', text })

    void record.provider.prompt(text).then(
      (outcome) => {
        if (record.closing || record.exited) return
        endTurn(record, outcome.stopReason)
      },
      (error: unknown) => {
        if (record.closing || record.exited) return
        if (error instanceof KimiProviderError && error.reason === 'busy') {
          emit(record, { type: 'notice', message: 'Previous turn has not finished yet.' })
          endTurn(record, 'busy')
          return
        }
        emit(record, {
          type: 'error',
          message: sanitizeText(error instanceof Error ? error.message : error),
          fatal: false
        })
        endTurn(record, 'error')
      }
    )
  }

  async function openLocked(options: AgentChatOpenOptions): Promise<AgentChatOpenResult> {
    const existing = chats.get(options.chatId)
    if (existing && isLive(existing)) {
      return {
        ok: true,
        chatId: existing.chatId,
        generation: existing.generation,
        firstSeq: existing.firstSeq,
        events: existing.events.slice()
      }
    }
    if (existing) releaseRecord(existing, false)

    let live = 0
    for (const record of chats.values()) if (isLive(record)) live += 1
    if (live >= AGENT_CHAT_MAX_CONCURRENT) {
      recordLog(`agentChat open refused limit chatId=${shortId(options.chatId)}`)
      return { ok: false, reason: 'limit', message: 'too many live chats' }
    }

    const spec = NATIVE_CHAT_AGENTS[options.agentId]
    if (!spec) return { ok: false, reason: 'unknown-agent', message: 'unsupported agent' }

    const generation = ++generationSeq
    const startedAt = now()
    const record: ChatRecord = {
      chatId: options.chatId,
      generation,
      seq: 0,
      firstSeq: 1,
      status: 'starting',
      agentId: options.agentId,
      cwd: options.cwd ?? '',
      events: [],
      startedAt,
      provider: undefined as unknown as KimiProvider,
      busy: false,
      closing: false,
      exited: false
    }

    const provider = createKimiProvider({
      options,
      spec,
      spawnImpl: deps.spawnImpl,
      env: deps.env,
      log: (line) => recordLog(`agentChat ${line}`),
      onUpdate: (event) => {
        if (!isLive(record)) return
        emit(record, event)
      },
      onPermission: (request) => {
        if (!isLive(record)) return Promise.resolve({ outcome: 'cancelled' as const, optionId: null })
        const requestId = `perm-${++requestCounter}`
        const expiresAt = now() + permissionTtlMs
        return new Promise((resolve) => {
          const timer = setTimeout(() => expirePermission(record, requestId), permissionTtlMs)
          timer.unref()
          record.permission = {
            requestId,
            timer,
            options: request.options,
            resolve: (optionId) => resolve({ outcome: optionId === null ? 'cancelled' : 'selected', optionId })
          }
          const full: AgentChatPermissionRequest = {
            requestId,
            toolCallId: request.toolCallId,
            title: request.title,
            options: request.options,
            expiresAt
          }
          if (request.detail) full.detail = request.detail
          emit(record, { type: 'permission', request: full })
        })
      },
      onQuestion: (request) => {
        if (!isLive(record)) return Promise.resolve({ outcome: 'cancelled' as const, answers: null })
        const requestId = `q-${++requestCounter}`
        const expiresAt = now() + permissionTtlMs
        return new Promise((resolve) => {
          const timer = setTimeout(() => expireQuestion(record, requestId), permissionTtlMs)
          timer.unref()
          record.question = {
            requestId,
            timer,
            resolve: (answers) => resolve({ outcome: answers === null ? 'cancelled' : 'accepted', answers })
          }
          emit(record, {
            type: 'question',
            request: { requestId, message: request.message, fields: request.fields, expiresAt }
          })
        })
      },
      onExit: (info) => {
        if (record.closing || chats.get(record.chatId) !== record) return
        const running = record.turnTimer !== undefined
        if (record.turnTimer) {
          clearTimeout(record.turnTimer)
          record.turnTimer = undefined
        }
        record.busy = false
        record.exited = true
        settlePermission(record, null)
        settleQuestion(record, null)
        const reason = info.stderr
          ? sanitizeText(info.stderr)
          : info.signal
            ? `signal ${sanitizeText(info.signal)}`
            : `exit code ${info.code ?? 'unknown'}`
        recordLog(
          `agentChat exit chatId=${shortId(record.chatId)} generation=${record.generation} code=${info.code ?? 'null'} signal=${info.signal ?? 'null'} intentional=${info.intentional}`
        )
        if (!info.intentional) {
          emit(record, { type: 'error', message: `CLI exited (${sanitizeText(reason)})`, fatal: true })
        }
        if (running || record.status !== 'closed') setStatus(record, 'closed')
        if (chats.get(record.chatId) === record) chats.delete(record.chatId)
      }
    })
    record.provider = provider
    chats.set(options.chatId, record)
    recordLog(`agentChat open agent=${options.agentId} chatId=${shortId(options.chatId)} generation=${generation}`)
    setStatus(record, 'starting')

    try {
      await provider.handshake()
      const session = await provider.openSession()
      record.providerSessionId = session.providerSessionId
      record.config = session.config
      if (record.closing) return { ok: false, reason: 'internal', message: 'chat closed during open' }
      setStatus(record, 'ready')
      emit(record, {
        type: 'session',
        providerSessionId: session.providerSessionId,
        cwd: record.cwd,
        config: session.config
      })
      const applied = await provider.applyLaunchOptions()
      if (record.closing) return { ok: false, reason: 'internal', message: 'chat closed during open' }
      if (applied.config !== session.config) {
        record.config = applied.config
        emit(record, { type: 'config', config: applied.config })
      }
      for (const notice of applied.notices) emit(record, { type: 'notice', message: notice })
      recordLog(
        `agentChat ready chatId=${shortId(record.chatId)} generation=${generation} ms=${now() - startedAt}`
      )
    } catch (error) {
      const reason: AgentChatFailureReason =
        error instanceof KimiProviderError ? failureReason(error.reason) : 'handshake-failed'
      const message = sanitizeText(error instanceof Error ? error.message : error)
      recordLog(
        `agentChat open failed chatId=${shortId(options.chatId)} generation=${generation} reason=${reason} ms=${now() - startedAt}`
      )
      if (!record.closing) {
        emit(record, { type: 'error', message, fatal: true })
        emit(record, { type: 'status', status: 'closed' })
        record.closing = true
        try {
          provider.close()
        } catch {
          /* ignore */
        }
        if (chats.get(record.chatId) === record) chats.delete(record.chatId)
      }
      return { ok: false, reason, message }
    }

    if (options.prompt) {
      startTurn(record, options.prompt)
    }

    return {
      ok: true,
      chatId: record.chatId,
      generation: record.generation,
      firstSeq: record.firstSeq,
      events: record.events.slice()
    }
  }

  async function open(raw: unknown): Promise<AgentChatOpenResult> {
    const parsed = parseAgentChatOpenOptions(raw)
    if (!parsed.ok) return { ok: false, reason: 'invalid-options', message: parsed.message }
    const chatId = parsed.value.chatId
    const existing = chats.get(chatId)
    if (existing && isLive(existing)) {
      return {
        ok: true,
        chatId,
        generation: existing.generation,
        firstSeq: existing.firstSeq,
        events: existing.events.slice()
      }
    }
    const pending = opening.get(chatId)
    if (pending) return pending
    const task = openLocked(parsed.value).finally(() => {
      if (opening.get(chatId) === task) opening.delete(chatId)
    })
    opening.set(chatId, task)
    return task
  }

  async function prompt(chatId: unknown, raw: unknown): Promise<AgentChatPromptResult> {
    if (!isAgentChatChatId(chatId)) return { ok: false, reason: 'invalid-options', message: 'invalid chatId' }
    const record = chats.get(chatId)
    if (!record) return { ok: false, reason: 'not-open', message: 'chat is not open' }
    if (!isLive(record)) return { ok: false, reason: 'closed', message: 'chat is closed' }
    const checked = validateAgentChatPrompt(raw)
    if (!checked.ok) return { ok: false, reason: 'invalid-options', message: `invalid prompt (${checked.reason})` }
    if (record.busy) return { ok: false, reason: 'busy', message: 'a turn is already running' }
    startTurn(record, checked.value)
    return { ok: true }
  }

  async function cancel(chatId: unknown): Promise<void> {
    if (!isAgentChatChatId(chatId)) return
    const record = chats.get(chatId)
    if (!record || !isLive(record)) return
    try {
      record.provider.cancel()
    } catch {
      /* ignore */
    }
    recordLog(`agentChat cancel chatId=${shortId(chatId)} generation=${record.generation}`)
  }

  async function respondPermission(chatId: unknown, requestId: unknown, optionId: unknown): Promise<void> {
    if (!isAgentChatChatId(chatId)) return
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64) return
    if (optionId !== null && (typeof optionId !== 'string' || optionId.length === 0 || optionId.length > 128)) return
    const record = chats.get(chatId)
    if (!record || record.permission?.requestId !== requestId) return
    settlePermission(record, optionId === null ? null : optionId)
  }

  async function respondQuestion(chatId: unknown, requestId: unknown, answers: unknown): Promise<void> {
    if (!isAgentChatChatId(chatId)) return
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 64) return
    if (answers !== null && !isPlainAnswers(answers)) return
    const record = chats.get(chatId)
    if (!record || record.question?.requestId !== requestId) return
    settleQuestion(record, answers === null ? null : (answers as Record<string, unknown>))
  }

  async function setConfig(chatId: unknown, kind: unknown, value: unknown): Promise<AgentChatConfigResult> {
    if (!isAgentChatChatId(chatId)) return { ok: false, reason: 'invalid', message: 'invalid chatId' }
    if (kind !== 'model' && kind !== 'thinking' && kind !== 'mode') {
      return { ok: false, reason: 'invalid', message: 'invalid config kind' }
    }
    if (typeof value !== 'string' || value.trim() === '' || value.length > 256 || /[\r\n\t]/.test(value)) {
      return { ok: false, reason: 'invalid', message: 'invalid config value' }
    }
    const record = chats.get(chatId)
    if (!record) return { ok: false, reason: 'not-open', message: 'chat is not open' }
    if (!isLive(record)) return { ok: false, reason: 'closed', message: 'chat is closed' }
    try {
      const config = await record.provider.setConfig(kind as AgentChatConfigKind, value)
      if (!isLive(record)) return { ok: false, reason: 'closed', message: 'chat is closed' }
      record.config = config
      emit(record, { type: 'config', config })
      const current =
        kind === 'model' ? config.currentModel : kind === 'thinking' ? config.currentThinking : config.currentMode
      const result: AgentChatConfigResult = { ok: true }
      if (current !== undefined) result.current = current
      return result
    } catch (error) {
      if (error instanceof KimiProviderError && error.reason === 'config-rejected') {
        return { ok: false, reason: 'rejected', message: sanitizeText(error.message) }
      }
      if (error instanceof KimiProviderError && error.reason === 'closed') {
        return { ok: false, reason: 'closed', message: 'chat is closed' }
      }
      return {
        ok: false,
        reason: 'unavailable',
        message: sanitizeText(error instanceof Error ? error.message : error)
      }
    }
  }

  async function close(chatId: unknown): Promise<void> {
    if (!isAgentChatChatId(chatId)) return
    const record = chats.get(chatId)
    if (!record) return
    recordLog(`agentChat close chatId=${shortId(chatId)} generation=${record.generation}`)
    releaseRecord(record, true)
  }

  async function closeAll(): Promise<void> {
    for (const record of [...chats.values()]) {
      recordLog(`agentChat closeAll chatId=${shortId(record.chatId)} generation=${record.generation}`)
      releaseRecord(record, false)
    }
    chats.clear()
  }

  return {
    capabilities: () => prober.capabilities(),
    open,
    prompt,
    cancel,
    respondPermission,
    respondQuestion,
    setConfig,
    close,
    closeAll,
    liveCount: () => {
      let count = 0
      for (const record of chats.values()) if (isLive(record)) count += 1
      return count
    }
  }
}

/** Production singleton wiring (broadcast + appLog injected by index.ts). */
let singleton: AgentChatService | undefined

export function setAgentChatService(service: AgentChatService | undefined): void {
  singleton = service
}

export function getAgentChatService(): AgentChatService {
  if (!singleton) singleton = createAgentChatService()
  return singleton
}
