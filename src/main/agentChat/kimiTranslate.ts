import type {
  AgentChatConfigState,
  AgentChatEvent,
  AgentChatPermissionOption,
  AgentChatPermissionRequest,
  AgentChatQuestionField,
  AgentChatQuestionRequest,
  AgentChatToolCall,
  AgentChatToolStatus
} from '../../shared/agentChat'

/**
 * Pure translation of Kimi ACP `session/update` payloads into the contract's
 * `AgentChatEvent` shapes. Zero imports beyond types so tests can drive it.
 */

export const TOOL_TEXT_MAX = 4096
const PERMISSION_DETAIL_MAX = 500
const QUESTION_FIELD_MAX = 32
const QUESTION_CHOICES_MAX = 100

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}

/** Extract text from an ACP content block (object) or an array of blocks. */
function contentText(content: unknown): string {
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const entry of content) {
      const text = contentText(entry)
      if (text) parts.push(text)
    }
    return parts.join('')
  }
  if (!isRecord(content)) return ''
  if (content.type === 'text' && typeof content.text === 'string') return content.text
  if (isRecord(content.content)) return contentText(content.content)
  return ''
}

function toolStatus(value: unknown): AgentChatToolStatus {
  return value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'failed'
    ? value
    : 'pending'
}

/**
 * Per-provider-session memory for tool call titles. Kimi sends the real title
 * on the first `tool_call` (and again on the in-progress update), but later
 * frames omit it; without the memory the title would regress to the raw id.
 */
export interface KimiToolTitleState {
  titles: Map<string, string>
}

export function createKimiToolTitleState(): KimiToolTitleState {
  return { titles: new Map() }
}

function translateToolCall(
  update: Record<string, unknown>,
  fallbackId: string,
  titleState?: KimiToolTitleState
): AgentChatToolCall | undefined {
  const toolCallId = str(update.toolCallId) ?? fallbackId
  if (!toolCallId) return undefined
  const rawTitle = str(update.title)
  let title: string
  if (rawTitle !== undefined && rawTitle !== '') {
    title = rawTitle
    titleState?.titles.set(toolCallId, rawTitle)
  } else {
    const remembered = titleState?.titles.get(toolCallId)
    title = remembered ?? str(update.kind) ?? toolCallId
  }
  const kind = str(update.kind)
  const status = toolStatus(update.status)
  const running = status === 'pending' || status === 'in_progress'
  let text: string
  if (running) {
    const rawInput = update.rawInput
    text = rawInput !== undefined && rawInput !== null ? JSON.stringify(rawInput) ?? '' : ''
  } else {
    text = contentText(update.content)
  }
  const call: AgentChatToolCall = {
    toolCallId,
    title,
    status
  }
  if (kind !== undefined) call.kind = kind
  if (text) call.text = truncate(text, TOOL_TEXT_MAX)
  return call
}

/**
 * Translate one `session/update` notification. The contract's event union is
 * the only output; unknown update kinds are ignored (returns no events).
 */
export function translateKimiUpdate(params: unknown, titleState?: KimiToolTitleState): AgentChatEvent[] {
  if (!isRecord(params)) return []
  const update = isRecord(params.update) ? params.update : undefined
  if (!update) return []
  const kind = str(update.sessionUpdate) ?? ''
  switch (kind) {
    case 'user_message_chunk': {
      const text = contentText(update.content)
      return text ? [{ type: 'user_message', text }] : []
    }
    case 'agent_thought_chunk': {
      const text = contentText(update.content)
      return text ? [{ type: 'thought_delta', text }] : []
    }
    case 'agent_message_chunk': {
      const text = contentText(update.content)
      return text ? [{ type: 'message_delta', text }] : []
    }
    case 'tool_call':
      {
        const call = translateToolCall(update, '', titleState)
        return call ? [{ type: 'tool_call', call }] : []
      }
    case 'tool_call_update': {
      const call = translateToolCall(update, '', titleState)
      return call ? [{ type: 'tool_call', call }] : []
    }
    case 'usage_update': {
      const used = num(update.used) ?? num(update.usageUsed) ?? 0
      const size = num(update.size) ?? num(update.contextWindowSize) ?? num(update.sizeTotal) ?? 0
      if (used === 0 && size === 0) return []
      return [{ type: 'usage', used: Math.max(0, Math.round(used)), size: Math.max(0, Math.round(size)) }]
    }
    default:
      return []
  }
}

/** Convert `configOptions` + `modes` from a session/new|load response or update. */
export function parseKimiConfig(
  configOptions: unknown,
  modes?: unknown,
  previous?: AgentChatConfigState
): AgentChatConfigState {
  const options = Array.isArray(configOptions) ? configOptions : []
  let models: AgentChatConfigState['models'] = previous?.models ?? []
  let currentModel = previous?.currentModel
  let thinking: AgentChatConfigState['thinking'] = previous?.thinking ?? []
  let currentThinking = previous?.currentThinking
  let modeList: { id: string; name: string }[] = previous?.modes ?? []
  let currentMode = previous?.currentMode

  for (const entry of options) {
    if (!isRecord(entry)) continue
    const id = str(entry.id) ?? ''
    const category = str(entry.category) ?? ''
    const rawOptions = Array.isArray(entry.options) ? entry.options : []
    const choices = rawOptions
      .filter(isRecord)
      .map((option) => {
        const value = str(option.value)
        if (value === undefined) return undefined
        const name = str(option.name) ?? value
        return { value, name }
      })
      .filter((option): option is { value: string; name: string } => option !== undefined)
    if (id === 'model' || category === 'model') {
      models = choices.map((choice) => ({ ...choice }))
      currentModel = str(entry.currentValue) ?? currentModel
    } else if (id === 'thinking' || category === 'thought_level') {
      thinking = choices.map((choice) => ({ ...choice }))
      currentThinking = str(entry.currentValue) ?? currentThinking
    } else if (id === 'mode' || category === 'mode') {
      if (choices.length > 0 && modeList.length === 0) {
        modeList = choices.map((choice) => ({ id: choice.value, name: choice.name }))
      }
      currentMode = str(entry.currentValue) ?? currentMode
    }
  }

  if (isRecord(modes)) {
    const available = Array.isArray(modes.availableModes) ? modes.availableModes : []
    const parsed = available
      .filter(isRecord)
      .map((mode) => {
        const id = str(mode.id)
        if (id === undefined) return undefined
        return { id, name: str(mode.name) ?? id }
      })
      .filter((mode): mode is { id: string; name: string } => mode !== undefined)
    if (parsed.length > 0) modeList = parsed
    const currentModeId = str(modes.currentModeId)
    if (currentModeId !== undefined) currentMode = currentModeId
  }

  const config: AgentChatConfigState = {
    models,
    thinking,
    modes: modeList
  }
  if (currentModel !== undefined) config.currentModel = currentModel
  if (currentThinking !== undefined) config.currentThinking = currentThinking
  if (currentMode !== undefined) config.currentMode = currentMode
  return config
}

export function parsePermissionRequest(
  params: unknown
): Omit<AgentChatPermissionRequest, 'requestId' | 'expiresAt'> | undefined {
  if (!isRecord(params)) return undefined
  const toolCall = isRecord(params.toolCall) ? params.toolCall : {}
  const toolCallId = str(toolCall.toolCallId) ?? str(params.toolCallId) ?? ''
  if (!toolCallId) return undefined
  const options: AgentChatPermissionOption[] = Array.isArray(params.options)
    ? params.options.filter(isRecord).flatMap((option) => {
        const optionId = str(option.optionId) ?? str(option.id)
        if (optionId === undefined) return []
        return [
          {
            optionId,
            name: str(option.name) ?? optionId,
            kind: str(option.kind) ?? 'allow'
          }
        ]
      })
    : []
  const title = str(toolCall.title) ?? str(toolCall.kind) ?? toolCallId
  const detailText = contentText(toolCall.content)
    .trim()
    .replace(/^requesting approval to(?:\s+|$)/i, '')
    .trim()
  const request: Omit<AgentChatPermissionRequest, 'requestId' | 'expiresAt'> = {
    toolCallId,
    title,
    options
  }
  if (detailText) request.detail = truncate(detailText, PERMISSION_DETAIL_MAX)
  return request
}

export type QuestionOutcome =
  | { ok: true; message: string; fields: AgentChatQuestionField[] }
  | { ok: false; reason: string }

function choicesFromEnum(list: unknown[]): { value: string; label: string }[] | undefined {
  const choices: { value: string; label: string }[] = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') {
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        choices.push({ value: String(item), label: String(item) })
      } else continue
      continue
    }
    const rec = item as Record<string, unknown>
    const constant = rec.const ?? rec.value
    if (constant === undefined) continue
    choices.push({ value: String(constant), label: str(rec.title) ?? String(constant) })
    if (choices.length >= QUESTION_CHOICES_MAX) break
  }
  return choices.length > 0 ? choices : undefined
}

/**
 * Translate an `elicitation/create` form request. Any field type outside the
 * supported set fails the whole request (caller answers `cancel` + notice).
 */
export function parseQuestionRequest(params: unknown): QuestionOutcome {
  if (!isRecord(params)) return { ok: false, reason: 'invalid-form' }
  const message = str(params.message) ?? ''
  const schema = isRecord(params.requestedSchema) ? params.requestedSchema : {}
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const requiredKeys = new Set(
    Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === 'string') : []
  )
  const fields: AgentChatQuestionField[] = []
  for (const key of Object.keys(properties).slice(0, QUESTION_FIELD_MAX)) {
    const prop = properties[key]
    if (!isRecord(prop)) return { ok: false, reason: 'unsupported-field' }
    const title = str(prop.title) ?? key
    const typeName = str(prop.type)
    let field: AgentChatQuestionField
    if (Array.isArray(prop.enum)) {
      const choices = choicesFromEnum(prop.enum)
      if (!choices) return { ok: false, reason: 'unsupported-field' }
      field = { key, title, type: 'enum', choices }
    } else if (Array.isArray(prop.oneOf)) {
      const choices = choicesFromEnum(prop.oneOf)
      if (!choices) return { ok: false, reason: 'unsupported-field' }
      field = { key, title, type: 'enum', choices }
    } else if (typeName === 'array') {
      const items = isRecord(prop.items) ? prop.items : {}
      if (!Array.isArray(items.enum)) return { ok: false, reason: 'unsupported-field' }
      const choices = choicesFromEnum(items.enum)
      if (!choices) return { ok: false, reason: 'unsupported-field' }
      field = { key, title, type: 'enum', choices }
    } else if (typeName === 'string') {
      field = { key, title, type: 'string' }
    } else if (typeName === 'boolean') {
      field = { key, title, type: 'boolean' }
    } else if (typeName === 'number' || typeName === 'integer') {
      field = { key, title, type: 'number' }
    } else {
      return { ok: false, reason: 'unsupported-field' }
    }
    if (requiredKeys.has(key)) field.required = true
    fields.push(field)
  }
  if (fields.length === 0) return { ok: false, reason: 'empty-form' }
  return { ok: true, message: str(params.message) === undefined ? '' : message, fields }
}

/** Validate the renderer's answer map against the field list before accepting. */
export function checkQuestionAnswers(
  fields: readonly AgentChatQuestionField[],
  answers: Record<string, unknown>
): Record<string, unknown> {
  const allowed = new Set(fields.map((field) => field.key))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(answers)) {
    if (!allowed.has(key)) continue
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value
    }
  }
  return out
}

export function requestIdFor(kind: 'permission' | 'question', rawId: number | string): string {
  return `${kind === 'permission' ? 'perm' : 'q'}-${String(rawId)}`
}
