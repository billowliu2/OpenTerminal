/**
 * 原生智能体聊天（ACP over stdio）共享契约：纯数据 + 纯函数，零运行时 import。
 *
 * 主进程持有 CLI 子进程（当前只有 `kimi acp`）并翻译协议；渲染层只看到这里的
 * 事件。公开形状里永远没有 env / apiKey / 完整命令行；prompt 只在 IPC 载荷里
 * 单向流动，不进日志、不进快照、不进诊断。
 *
 * 协议事实（Kimi Code CLI 2.10.1，2026-12-17 实测）：
 *   initialize → session/new { cwd, mcpServers } → { sessionId, configOptions, modes }
 *   session/load 先回放历史（user → thought → message）再返回 { configOptions, modes }，
 *     响应里没有 sessionId；未知 id 返回 -32602
 *   session/prompt → { stopReason }；流式 session/update：agent_thought_chunk /
 *     agent_message_chunk / tool_call / tool_call_update / usage_update /
 *     config_option_update / current_mode_update
 *   session/set_config_option { sessionId, configId: 'model' | 'thinking', value } →
 *     { configOptions }；model 只接受完整 `provider/model` id，别名会被 -32603 拒绝
 *   session/set_mode { sessionId, modeId } → {}
 *   session/request_permission → { outcome: { outcome: 'selected', optionId } | { outcome: 'cancelled' } }
 *   elicitation/create { mode: 'form', message, requestedSchema } →
 *     { action: 'accept', content } | { action: 'cancel' }
 */

import type { LaunchAgentId } from './agentLaunch'

export const AGENT_CHAT_PROTOCOL_VERSION = 1
export const AGENT_CHAT_CLIENT_NAME = 'openterminal'
/** Longest prompt the renderer may send (code points). */
export const AGENT_CHAT_MAX_PROMPT_LENGTH = 16_384
/** Live chat subprocesses per app run; beyond this `open` refuses with `limit`. */
export const AGENT_CHAT_MAX_CONCURRENT = 8
/** initialize + session/new must finish within this, or the chat fails. */
export const AGENT_CHAT_HANDSHAKE_TIMEOUT_MS = 30_000
/** A permission card / question stays answerable this long, then is auto-cancelled. */
export const AGENT_CHAT_PERMISSION_TTL_MS = 10 * 60_000
/** One prompt turn may run this long before the service cancels it. */
export const AGENT_CHAT_PROMPT_TIMEOUT_MS = 30 * 60_000
/** Events kept per chat for replay (a late subscriber / restored pane). */
export const AGENT_CHAT_REPLAY_LIMIT = 5000

export interface NativeChatAgentSpec {
  id: LaunchAgentId
  /** argv appended to the detected executable */
  args: string[]
  /** lowest CLI version that speaks ACP correctly */
  minVersion: string
  /** merged over the app env for the subprocess */
  env: Record<string, string>
  /** thought_level values in display order; `off` disables thinking */
  thinkingOptions: string[]
}

/** The agents whose native chat is wired up. Anything else is `unsupported`. */
export const NATIVE_CHAT_AGENTS: Readonly<Record<'kimi', NativeChatAgentSpec>> = {
  kimi: {
    id: 'kimi',
    args: ['acp'],
    minVersion: '2.5.0',
    env: { KIMI_CODE_NO_AUTO_UPDATE: '1' },
    thinkingOptions: ['off', 'low', 'high', 'max']
  }
}

export type NativeChatAgentId = keyof typeof NATIVE_CHAT_AGENTS

export function isNativeChatAgentId(value: unknown): value is NativeChatAgentId {
  return typeof value === 'string' && Object.hasOwn(NATIVE_CHAT_AGENTS, value)
}

export type AgentChatCapabilityState = 'supported' | 'needs-update' | 'unsupported' | 'unknown'

export interface AgentChatCapability {
  id: LaunchAgentId
  state: AgentChatCapabilityState
  /** CLI version when the probe read one */
  version?: string
  /** sanitized single-line reason for `unknown` */
  detail?: string
}

export type AgentChatFailureReason =
  | 'invalid-options'
  | 'unknown-agent'
  | 'not-installed'
  | 'limit'
  | 'spawn-failed'
  | 'handshake-timeout'
  | 'handshake-failed'
  | 'session-failed'
  | 'resume-unknown'
  | 'browser-unavailable'
  | 'internal'

export interface AgentChatResumeRef {
  /** provider session id learned from an earlier `session/new` (e.g. `session_<uuid>`) */
  providerSessionId: string
}

export interface AgentChatOpenOptions {
  /** renderer-generated id; restored panes reuse it so the pane and process stay paired */
  chatId: string
  agentId: NativeChatAgentId
  /** absolute executable path from the launcher detection */
  commandPath: string
  cwd?: string
  /** launcher model id (config alias for kimi) */
  model?: string
  /** ACP `provider/model` id when the launcher could derive it */
  modelChatId?: string
  /** thought_level value (kimi); omitted = keep the CLI default */
  thinking?: string
  /** optional first prompt, sent once the session is ready */
  prompt?: string
  /** re-open a saved conversation with `session/load` */
  resume?: AgentChatResumeRef
}

export type AgentChatOpenResult =
  | {
      ok: true
      chatId: string
      generation: number
      /** `seq` of `events[0]`; the renderer numbers replayed events from it so
       *  a replay racing live events for the same chat converges (never 0-based:
       *  live `seq` starts at 1, and the ring buffer may have dropped old events). */
      firstSeq: number
      events: AgentChatEvent[]
    }
  | { ok: false; reason: AgentChatFailureReason; message: string }

export type AgentChatStatus = 'starting' | 'ready' | 'streaming' | 'error' | 'closed'

export interface AgentChatChoice {
  value: string
  name: string
}

export interface AgentChatConfigState {
  models: AgentChatChoice[]
  currentModel?: string
  thinking: AgentChatChoice[]
  currentThinking?: string
  modes: { id: string; name: string }[]
  currentMode?: string
}

export type AgentChatToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

export interface AgentChatToolCall {
  toolCallId: string
  title: string
  kind?: string
  status: AgentChatToolStatus
  /** flattened text blocks of the call (streamed args while running, output after) */
  text?: string
}

export interface AgentChatPermissionOption {
  optionId: string
  name: string
  kind: string
}

export interface AgentChatPermissionRequest {
  requestId: string
  toolCallId: string
  title: string
  options: AgentChatPermissionOption[]
  /** "Requesting approval to …" action line when the agent sent one */
  detail?: string
  expiresAt: number
}

export type AgentChatQuestionFieldType = 'string' | 'boolean' | 'enum' | 'number'

export interface AgentChatQuestionField {
  key: string
  title: string
  type: AgentChatQuestionFieldType
  choices?: { value: string; label: string }[]
  required?: boolean
}

export interface AgentChatQuestionRequest {
  requestId: string
  message: string
  fields: AgentChatQuestionField[]
  expiresAt: number
}

export type AgentChatEvent =
  | { type: 'status'; status: AgentChatStatus; detail?: string }
  | { type: 'session'; providerSessionId: string; cwd: string; config: AgentChatConfigState }
  | { type: 'config'; config: AgentChatConfigState }
  | { type: 'turn_start' }
  | { type: 'user_message'; text: string }
  | { type: 'thought_delta'; text: string }
  | { type: 'message_delta'; text: string }
  | { type: 'tool_call'; call: AgentChatToolCall }
  | { type: 'permission'; request: AgentChatPermissionRequest }
  | { type: 'permission_resolved'; requestId: string; outcome: 'selected' | 'rejected' | 'cancelled' | 'timeout' }
  | { type: 'question'; request: AgentChatQuestionRequest }
  | { type: 'question_resolved'; requestId: string; outcome: 'accepted' | 'cancelled' | 'timeout' }
  | { type: 'usage'; used: number; size: number }
  | { type: 'turn_end'; stopReason: string }
  | { type: 'notice'; message: string }
  | { type: 'error'; message: string; fatal: boolean }

/** What the main process broadcasts; `generation` + `seq` let the renderer drop stale events. */
export interface AgentChatEventEnvelope {
  chatId: string
  generation: number
  seq: number
  event: AgentChatEvent
}

export type AgentChatConfigKind = 'model' | 'thinking' | 'mode'

export type AgentChatPromptResult =
  | { ok: true }
  | { ok: false; reason: AgentChatFailureReason | 'busy' | 'not-open' | 'closed'; message: string }

export type AgentChatConfigResult =
  | { ok: true; current?: string }
  | { ok: false; reason: 'invalid' | 'not-open' | 'closed' | 'rejected' | 'unavailable'; message: string }

const CHAT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const PROVIDER_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/
const PATH_MAX = 4096
const MODEL_MAX = 256

export function isAgentChatChatId(value: unknown): value is string {
  return typeof value === 'string' && CHAT_ID_RE.test(value)
}

export function isProviderSessionId(value: unknown): value is string {
  return typeof value === 'string' && PROVIDER_SESSION_RE.test(value)
}

function cleanPath(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > max || CONTROL_RE.test(trimmed)) return undefined
  return trimmed
}

function cleanModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > MODEL_MAX || /[\r\n\t]/.test(trimmed) || CONTROL_RE.test(trimmed)) {
    return undefined
  }
  return trimmed
}

export type AgentChatPromptValidation =
  | { ok: true; value: string }
  | { ok: false; reason: 'not-string' | 'empty' | 'too-long' | 'control-characters' }

/** Chat prompts may span lines (\\n, \\t allowed); other C0/DEL characters are refused. */
export function validateAgentChatPrompt(input: unknown): AgentChatPromptValidation {
  if (typeof input !== 'string') return { ok: false, reason: 'not-string' }
  if (input.trim() === '') return { ok: false, reason: 'empty' }
  if (input.length > AGENT_CHAT_MAX_PROMPT_LENGTH) return { ok: false, reason: 'too-long' }
  if (CONTROL_RE.test(input)) return { ok: false, reason: 'control-characters' }
  return { ok: true, value: input }
}

export type AgentChatOpenParse =
  | { ok: true; value: AgentChatOpenOptions }
  | { ok: false; reason: 'invalid-options'; message: string }

/** The only entry to the main-process chat service; malformed input never reaches a spawn. */
export function parseAgentChatOpenOptions(raw: unknown): AgentChatOpenParse {
  const fail = (message: string): AgentChatOpenParse => ({ ok: false, reason: 'invalid-options', message })
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('options must be an object')
  const rec = raw as Record<string, unknown>
  if (!isAgentChatChatId(rec.chatId)) return fail('invalid chatId')
  if (!isNativeChatAgentId(rec.agentId)) return fail('unsupported agent')
  const commandPath = cleanPath(rec.commandPath, PATH_MAX)
  if (!commandPath) return fail('invalid commandPath')
  const cwd = rec.cwd === undefined || rec.cwd === null ? undefined : cleanPath(rec.cwd, PATH_MAX)
  if (rec.cwd !== undefined && rec.cwd !== null && !cwd) return fail('invalid cwd')
  const model = rec.model === undefined || rec.model === null ? undefined : cleanModel(rec.model)
  if (rec.model !== undefined && rec.model !== null && !model) return fail('invalid model')
  const modelChatId =
    rec.modelChatId === undefined || rec.modelChatId === null ? undefined : cleanModel(rec.modelChatId)
  if (rec.modelChatId !== undefined && rec.modelChatId !== null && !modelChatId) return fail('invalid modelChatId')
  let thinking: string | undefined
  if (rec.thinking !== undefined && rec.thinking !== null) {
    thinking = cleanModel(rec.thinking)
    if (!thinking) return fail('invalid thinking')
  }
  let prompt: string | undefined
  if (rec.prompt !== undefined && rec.prompt !== null && rec.prompt !== '') {
    const checked = validateAgentChatPrompt(rec.prompt)
    if (!checked.ok) return fail(`invalid prompt (${checked.reason})`)
    prompt = checked.value
  }
  let resume: AgentChatResumeRef | undefined
  if (rec.resume !== undefined && rec.resume !== null) {
    const ref = rec.resume as Record<string, unknown>
    if (!ref || typeof ref !== 'object' || !isProviderSessionId(ref.providerSessionId)) {
      return fail('invalid resume')
    }
    resume = { providerSessionId: ref.providerSessionId }
  }
  const value: AgentChatOpenOptions = { chatId: rec.chatId, agentId: rec.agentId, commandPath }
  if (cwd) value.cwd = cwd
  if (model) value.model = model
  if (modelChatId) value.modelChatId = modelChatId
  if (thinking) value.thinking = thinking
  if (prompt) value.prompt = prompt
  if (resume) value.resume = resume
  return { ok: true, value }
}

/**
 * Resolve the launcher's model pick to an ACP config-option value: the derived
 * `provider/model` id first, then an exact value, then a unique name match, then a
 * unique `/alias` suffix. Ambiguous or unknown picks return undefined (the caller
 * keeps the CLI default and says so).
 */
export function matchChatModel(
  config: AgentChatConfigState,
  model: string | undefined,
  modelChatId: string | undefined
): string | undefined {
  const options = Array.isArray(config?.models) ? config.models : []
  if (modelChatId) {
    const hit = options.find((option) => option.value === modelChatId)
    if (hit) return hit.value
  }
  if (model) {
    const exact = options.find((option) => option.value === model)
    if (exact) return exact.value
    const named = options.filter((option) => option.name === model)
    if (named.length === 1) return named[0].value
    const suffixed = options.filter((option) => option.value.endsWith(`/${model}`))
    if (suffixed.length === 1) return suffixed[0].value
  }
  return undefined
}

function versionParts(value: string): number[] {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(value.trim())
  if (!match) return []
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)]
}

/** Compare dotted versions ("2.10.1" > "2.5.0"); unparseable values sort lowest. */
export function compareVersions(a: string, b: string): number {
  const left = versionParts(a)
  const right = versionParts(b)
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return -1
  if (right.length === 0) return 1
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

/** `provider/model` id an ACP config option expects for a kimi config alias. */
export function chatModelIdFor(provider: string | undefined, alias: string): string | undefined {
  const name = typeof provider === 'string' ? provider.trim() : ''
  const key = typeof alias === 'string' ? alias.trim() : ''
  if (!name || !key || /[\r\n/]/.test(name) || /[\r\n/]/.test(key)) return undefined
  return `${name}/${key}`
}
