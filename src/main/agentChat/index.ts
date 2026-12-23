import { ipcMain } from 'electron'
import { Ipc } from '../../shared/ipc'
import {
  isAgentChatChatId,
  type AgentChatCapability,
  type AgentChatConfigResult,
  type AgentChatOpenResult,
  type AgentChatPromptResult
} from '../../shared/agentChat'
import { appLog } from '../appLog'
import { broadcast } from '../broadcast'
import {
  createAgentChatService,
  getAgentChatService,
  setAgentChatService,
  type AgentChatService
} from './service'

const REQUEST_ID_MAX = 64
const OPTION_ID_MAX = 128
const CONFIG_VALUE_MAX = 256
const ANSWERS_MAX_KEYS = 32
const ANSWERS_MAX_DEPTH = 2

function sanitizeRequestId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length === 0 || value.length > REQUEST_ID_MAX) return null
  if (/[\x00-\x1f\x7f]/.test(value)) return null
  return value
}

function sanitizeOptionId(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  if (value.length === 0 || value.length > OPTION_ID_MAX) return undefined
  if (/[\x00-\x1f\x7f]/.test(value)) return undefined
  return value
}

/** Plain object, depth ≤ 2, ≤ 32 keys, values only string/number/boolean/null. */
function sanitizeAnswers(value: unknown, depth = 0): Record<string, unknown> | null | undefined {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (depth > ANSWERS_MAX_DEPTH) return undefined
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec)
  if (keys.length > ANSWERS_MAX_KEYS) return undefined
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    const entry = rec[key]
    if (entry === null || typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') {
      if (typeof key !== 'string' || key.length === 0 || key.length > 64) return undefined
      out[key] = entry
    } else if (typeof entry === 'object' && !Array.isArray(entry) && depth < ANSWERS_MAX_DEPTH) {
      const nested = sanitizeAnswers(entry, depth + 1)
      if (nested === undefined || nested === null) return undefined
      out[key] = nested
    } else {
      return undefined
    }
  }
  return out
}

let registered = false

export function registerAgentChatIpc(service?: AgentChatService): void {
  if (registered) return
  registered = true
  const active: AgentChatService =
    service ??
    createAgentChatService({
      broadcastImpl: (channel, payload) => broadcast(channel, payload),
      log: (line) => {
        void appLog('main', line)
      }
    })
  if (!service) setAgentChatService(active)

  ipcMain.handle(Ipc.AGENT_CHAT_CAPABILITIES, (): Promise<AgentChatCapability[]> => active.capabilities())
  ipcMain.handle(Ipc.AGENT_CHAT_OPEN, (_event, raw: unknown): Promise<AgentChatOpenResult> => active.open(raw))
  ipcMain.handle(Ipc.AGENT_CHAT_PROMPT, (_event, chatId: unknown, text: unknown): Promise<AgentChatPromptResult> => {
    if (!isAgentChatChatId(chatId)) {
      return Promise.resolve({ ok: false, reason: 'invalid-options', message: 'invalid chatId' })
    }
    return active.prompt(chatId, text)
  })
  ipcMain.handle(Ipc.AGENT_CHAT_CANCEL, (_event, chatId: unknown): Promise<void> => {
    if (!isAgentChatChatId(chatId)) return Promise.resolve()
    return active.cancel(chatId)
  })
  ipcMain.handle(
    Ipc.AGENT_CHAT_PERMISSION_RESPOND,
    (_event, chatId: unknown, requestId: unknown, optionId: unknown): Promise<void> => {
      if (!isAgentChatChatId(chatId)) return Promise.resolve()
      const rid = sanitizeRequestId(requestId)
      const oid = sanitizeOptionId(optionId)
      if (rid === null || oid === undefined) return Promise.resolve()
      return active.respondPermission(chatId, rid, oid)
    }
  )
  ipcMain.handle(
    Ipc.AGENT_CHAT_QUESTION_RESPOND,
    (_event, chatId: unknown, requestId: unknown, answers: unknown): Promise<void> => {
      if (!isAgentChatChatId(chatId)) return Promise.resolve()
      const rid = sanitizeRequestId(requestId)
      const clean = sanitizeAnswers(answers)
      if (rid === null || clean === undefined) return Promise.resolve()
      return active.respondQuestion(chatId, rid, clean)
    }
  )
  ipcMain.handle(
    Ipc.AGENT_CHAT_SET_CONFIG,
    (_event, chatId: unknown, kind: unknown, value: unknown): Promise<AgentChatConfigResult> => {
      if (!isAgentChatChatId(chatId)) return Promise.resolve({ ok: false, reason: 'invalid', message: 'invalid chatId' })
      if (kind !== 'model' && kind !== 'thinking' && kind !== 'mode') {
        return Promise.resolve({ ok: false, reason: 'invalid', message: 'invalid config kind' })
      }
      if (
        typeof value !== 'string' ||
        value.trim() === '' ||
        value.length > CONFIG_VALUE_MAX ||
        /[\r\n\t]/.test(value)
      ) {
        return Promise.resolve({ ok: false, reason: 'invalid', message: 'invalid config value' })
      }
      return active.setConfig(chatId, kind, value)
    }
  )
  ipcMain.handle(Ipc.AGENT_CHAT_CLOSE, (_event, chatId: unknown): Promise<void> => {
    if (!isAgentChatChatId(chatId)) return Promise.resolve()
    return active.close(chatId)
  })
}

export function closeAllAgentChats(): Promise<void> {
  return getAgentChatService().closeAll()
}

export { createAgentChatService, getAgentChatService, setAgentChatService }
