/**
 * Native agent chat view model: pure event reducer + fenced-code splitter.
 *
 * Zero runtime imports — `tests/agent-chat-view.mjs` loads this file directly
 * through Node's native type stripping. The shared contract is pulled in with
 * `import type` only (erased before Node sees it).
 */
import type {
  AgentChatConfigState,
  AgentChatEvent,
  AgentChatEventEnvelope,
  AgentChatPermissionRequest,
  AgentChatQuestionRequest,
  AgentChatStatus,
  AgentChatToolCall,
  NativeChatAgentId
} from '../../../shared/agentChat.ts'

/** Params persisted in the dockview panel (layout JSON / session.json). */
export interface AgentChatParams {
  chatId: string
  agentId: NativeChatAgentId
  /** provider session id learned from `session/new`; reused for `session/load` on restore */
  providerSessionId?: string
  cwd?: string
  model?: string
  modelChatId?: string
  thinking?: string
}

export interface AgentChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  thought: string
  tools: AgentChatToolCall[]
  streaming: boolean
  error?: string
}

export interface AgentChatUsage {
  used: number
  size: number
}

export interface AgentChatPermissionOutcome {
  requestId: string
  outcome: 'selected' | 'rejected' | 'cancelled' | 'timeout'
}

export interface AgentChatQuestionOutcome {
  requestId: string
  outcome: 'accepted' | 'cancelled' | 'timeout'
}

export interface AgentChatViewState {
  status: AgentChatStatus
  detail?: string
  config?: AgentChatConfigState
  messages: AgentChatMessage[]
  permission?: AgentChatPermissionRequest
  permissionResolved?: AgentChatPermissionOutcome
  question?: AgentChatQuestionRequest
  questionResolved?: AgentChatQuestionOutcome
  usage?: AgentChatUsage
  error?: string
  busy: boolean
  stopReason?: string
  notices: string[]
  lastSeq: number
  generation?: number
  /** Learned from the `session` event; the panel writes it back into params. */
  providerSessionId?: string
  cwd?: string
}

/** Maximum notices kept (oldest dropped). */
export const AGENT_CHAT_MAX_NOTICES = 5
/** Maximum notices kept (oldest dropped). */
export function initialAgentChatView(): AgentChatViewState {
  return {
    status: 'starting',
    messages: [],
    busy: false,
    notices: [],
    lastSeq: -1
  }
}

function lastAssistantIndex(messages: AgentChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'assistant') return index
  }
  return -1
}

interface ReduceContext {
  generation?: number
  seq: number
}

/**
 * Append `patch` onto the trailing assistant message, creating one when the
 * transcript is empty or already ends with a user message. A delta belongs to
 * the turn currently at the tail; an earlier assistant bubble must not absorb
 * a later turn (replayed history has no `turn_start` placeholder to keep the
 * tail on the assistant).
 */
function withAssistant(
  state: AgentChatViewState,
  ctx: ReduceContext,
  patch: (message: AgentChatMessage) => AgentChatMessage
): AgentChatViewState {
  const messages = state.messages
  const last = messages[messages.length - 1]
  const index = last !== undefined && last.role === 'assistant' ? messages.length - 1 : -1
  if (index === -1) {
    const fresh: AgentChatMessage = {
      id: `a-${ctx.generation ?? 0}-${ctx.seq}`,
      role: 'assistant',
      text: '',
      thought: '',
      tools: [],
      streaming: true
    }
    return { ...state, messages: [...messages, patch(fresh)] }
  }
  const next = messages.slice()
  next[index] = patch(messages[index])
  return { ...state, messages: next }
}

function upsertTool(tools: AgentChatToolCall[], call: AgentChatToolCall): AgentChatToolCall[] {
  const index = tools.findIndex((tool) => tool.toolCallId === call.toolCallId)
  if (index === -1) return [...tools, call]
  const previous = tools[index]
  const keepTitle =
    call.title === call.toolCallId && previous.title !== previous.toolCallId && previous.title !== call.toolCallId
  const merged: AgentChatToolCall = {
    ...previous,
    ...call,
    title: keepTitle ? previous.title : call.title,
    text: call.text ?? previous.text
  }
  const next = tools.slice()
  next[index] = merged
  return next
}

function applyEvent(
  state: AgentChatViewState,
  event: AgentChatEvent,
  ctx: ReduceContext
): AgentChatViewState {
  switch (event.type) {
    case 'status': {
      const busy =
        event.status === 'streaming'
          ? true
          : event.status === 'closed' || event.status === 'error'
            ? false
            : state.busy
      return {
        ...state,
        status: event.status,
        ...(event.detail !== undefined ? { detail: event.detail } : {}),
        busy
      }
    }
    case 'session':
      return {
        ...state,
        providerSessionId: event.providerSessionId,
        cwd: event.cwd,
        config: event.config
      }
    case 'config':
      return { ...state, config: event.config }
    case 'turn_start': {
      const message: AgentChatMessage = {
        id: `a-${ctx.generation ?? 0}-${ctx.seq}`,
        role: 'assistant',
        text: '',
        thought: '',
        tools: [],
        streaming: true
      }
      return { ...state, messages: [...state.messages, message], busy: true }
    }
    case 'user_message': {
      const message: AgentChatMessage = {
        id: `u-${ctx.generation ?? 0}-${ctx.seq}`,
        role: 'user',
        text: event.text,
        thought: '',
        tools: [],
        streaming: false
      }
      const messages = state.messages.slice()
      const last = messages[messages.length - 1]
      // `turn_start` opens an empty streaming assistant bubble just before the
      // user's prompt arrives: keep the transcript in reading order by seating
      // the user message ahead of that empty placeholder.
      const placeholder =
        last !== undefined &&
        last.role === 'assistant' &&
        last.streaming &&
        last.text === '' &&
        last.thought === '' &&
        last.tools.length === 0
      if (placeholder) messages.splice(messages.length - 1, 0, message)
      else messages.push(message)
      return { ...state, messages }
    }
    case 'thought_delta':
      if (event.text === '') return state
      return withAssistant(state, ctx, (message) => ({
        ...message,
        thought: message.thought + event.text
      }))
    case 'message_delta':
      if (event.text === '') return state
      return withAssistant(state, ctx, (message) => ({
        ...message,
        text: message.text + event.text
      }))
    case 'tool_call':
      return withAssistant(state, ctx, (message) => ({
        ...message,
        tools: upsertTool(message.tools, event.call)
      }))
    case 'permission':
      return { ...state, permission: event.request }
    case 'permission_resolved': {
      if (state.permission?.requestId !== event.requestId) return state
      return {
        ...state,
        permission: undefined,
        permissionResolved: { requestId: event.requestId, outcome: event.outcome }
      }
    }
    case 'question':
      return { ...state, question: event.request }
    case 'question_resolved': {
      if (state.question?.requestId !== event.requestId) return state
      return {
        ...state,
        question: undefined,
        questionResolved: { requestId: event.requestId, outcome: event.outcome }
      }
    }
    case 'usage':
      return { ...state, usage: { used: event.used, size: event.size } }
    case 'turn_end': {
      const base = withAssistant(state, ctx, (message) => ({
        ...message,
        streaming: false
      }))
      return { ...base, busy: false, stopReason: event.stopReason }
    }
    case 'notice': {
      const notices = [...state.notices, event.message]
      while (notices.length > AGENT_CHAT_MAX_NOTICES) notices.shift()
      return { ...state, notices }
    }
    case 'error': {
      const next: AgentChatViewState = { ...state, error: event.message }
      if (event.fatal) {
        next.status = 'error'
        next.busy = false
        const index = lastAssistantIndex(next.messages)
        if (index !== -1 && next.messages[index].streaming) {
          const messages = next.messages.slice()
          messages[index] = { ...messages[index], streaming: false }
          next.messages = messages
        }
      }
      return next
    }
    default:
      return state
  }
}

export interface AgentChatEnvelopeLike {
  chatId?: string
  generation?: number
  seq: number
  event: AgentChatEvent
}

/**
 * Fold one envelope into the view. Never mutates `state`: an unchanged state
 * comes back as the same reference (a stale `seq` is dropped outright).
 */
export function reduceAgentChatEvent(
  state: AgentChatViewState,
  envelope: AgentChatEnvelopeLike | AgentChatEventEnvelope
): AgentChatViewState {
  const generation = typeof envelope.generation === 'number' ? envelope.generation : undefined
  let base = state
  if (generation !== undefined && state.generation !== undefined && generation !== state.generation) {
    base = { ...initialAgentChatView(), generation }
  }
  if (envelope.seq <= base.lastSeq) return state
  const ctx: ReduceContext = { generation: generation ?? base.generation, seq: envelope.seq }
  const applied = applyEvent(base, envelope.event, ctx)
  return {
    ...applied,
    lastSeq: envelope.seq,
    ...(generation !== undefined ? { generation } : {})
  }
}

/**
 * Apply a replay buffer (oldest first) numbering events from `firstSeq` (the
 * real `seq` of `events[0]` from the main process, default 1). Numbering with
 * the live sequence is what lets a replay racing live events converge: an
 * event already applied live is skipped, one not yet seen is applied.
 */
export function applyAgentChatReplay(
  state: AgentChatViewState,
  events: readonly AgentChatEvent[],
  generation?: number,
  firstSeq = 1
): AgentChatViewState {
  const base = typeof firstSeq === 'number' && Number.isFinite(firstSeq) ? firstSeq : 1
  let current = state
  for (let index = 0; index < events.length; index += 1) {
    current = reduceAgentChatEvent(current, {
      ...(typeof generation === 'number' ? { generation } : {}),
      seq: base + index,
      event: events[index]
    })
  }
  // A replayed buffer holds history only: the live turn starts after open
  // returns the replay, so no message is still streaming and the view is idle.
  let changed = current.busy
  const messages = current.messages.map((message) => {
    if (message.role !== 'assistant' || !message.streaming) return message
    changed = true
    return { ...message, streaming: false }
  })
  if (!changed) return current
  return { ...current, messages, busy: false }
}

export interface AgentChatSegment {
  kind: 'text' | 'code'
  value: string
  lang?: string
}

const FENCE_RE = /```([^\n`]*)\r?\n?([\s\S]*?)(?:\r?\n?```|$)/g

/** Split message text into prose and ``` fenced code blocks (no Markdown lib). */
export function renderSegments(text: string): AgentChatSegment[] {
  if (typeof text !== 'string' || text === '') return []
  const segments: AgentChatSegment[] = []
  FENCE_RE.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = FENCE_RE.exec(text)) !== null) {
    if (match[0].length === 0) {
      FENCE_RE.lastIndex += 1
      continue
    }
    if (match.index > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, match.index) })
    }
    const lang = match[1].trim()
    const value = match[2].replace(/\r?\n$/, '')
    segments.push(lang ? { kind: 'code', value, lang } : { kind: 'code', value })
    cursor = FENCE_RE.lastIndex
  }
  if (cursor < text.length) segments.push({ kind: 'text', value: text.slice(cursor) })
  return segments
}

/* ------------------------------------------------------------------ *
 * Zero-dependency chat Markdown parser (no raw HTML, no external lib)
 * ------------------------------------------------------------------ */

export type ChatInlineNode =
  | { type: 'text'; text: string }
  | { type: 'break' }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: ChatInlineNode[] }
  | { type: 'em'; children: ChatInlineNode[] }
  | { type: 'strongEm'; children: ChatInlineNode[] }
  | { type: 'del'; children: ChatInlineNode[] }
  | { type: 'link'; href: string; children: ChatInlineNode[] }

export interface ChatListItem {
  children: ChatBlock[]
}

export type ChatBlock =
  | { type: 'heading'; level: number; children: ChatInlineNode[] }
  | { type: 'paragraph'; children: ChatInlineNode[] }
  | { type: 'code'; code: string; lang?: string }
  | { type: 'list'; ordered: boolean; start: number; items: ChatListItem[] }
  | { type: 'quote'; children: ChatBlock[] }
  | { type: 'table'; header: ChatInlineNode[][]; rows: ChatInlineNode[][][] }
  | { type: 'hr' }

/** Link schemes the chat renderer will surface as clickable links. */
export function isAllowedChatLink(url: string): boolean {
  if (typeof url !== 'string') return false
  const trimmed = url.trim()
  if (trimmed === '' || /[\s<>"']/.test(trimmed)) return false
  if (!/^(https?:|mailto:)/i.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:'
  } catch {
    return false
  }
}

function trimUrlTail(url: string): string {
  let out = url
  while (out.length > 0 && /[.,;:!?'"]$/.test(out)) out = out.slice(0, -1)
  while (out.endsWith(')')) {
    const open = (out.match(/\(/g) ?? []).length
    const close = (out.match(/\)/g) ?? []).length
    if (open >= close) break
    out = out.slice(0, -1)
  }
  return out
}

function findEmphasisClose(text: string, delim: string, from: number): number {
  let index = text.indexOf(delim, from)
  while (index !== -1) {
    const before = text[index - 1]
    const after = text[index + delim.length]
    if (before !== undefined && !/\s/.test(before)) {
      if (delim[0] !== '_' || after === undefined || !/[A-Za-z0-9_]/.test(after)) return index
    }
    index = text.indexOf(delim, index + 1)
  }
  return -1
}

function parseEmphasisAt(text: string, index: number): { node: ChatInlineNode; next: number } | null {
  const ch = text[index]
  if (ch !== '*' && ch !== '_' && ch !== '~') return null
  let run = 0
  while (text[index + run] === ch) run += 1
  let delim: string
  let type: 'strong' | 'em' | 'strongEm' | 'del'
  if (ch === '~') {
    if (run < 2) return null
    delim = '~~'
    type = 'del'
  } else {
    const prev = index > 0 ? text[index - 1] : ''
    if (ch === '_' && /[A-Za-z0-9_]/.test(prev)) return null
    if (run >= 3) {
      delim = ch.repeat(3)
      type = 'strongEm'
    } else if (run === 2) {
      delim = ch.repeat(2)
      type = 'strong'
    } else {
      delim = ch
      type = 'em'
    }
  }
  const contentStart = index + delim.length
  const first = text[contentStart]
  if (first === undefined || /\s/.test(first)) return null
  const close = findEmphasisClose(text, delim, contentStart + 1)
  if (close === -1 || close === contentStart) return null
  const inner = text.slice(contentStart, close)
  if (inner.trim() === '') return null
  const children = parseInlineMarkdown(inner)
  const node: ChatInlineNode =
    type === 'strongEm' ? { type: 'strongEm', children } : type === 'strong' ? { type: 'strong', children } : type === 'em' ? { type: 'em', children } : { type: 'del', children }
  return { node, next: close + delim.length }
}

function parseLinkAt(text: string, index: number): { node: ChatInlineNode; next: number } | null {
  if (text[index] !== '[') return null
  let closeBracket = -1
  for (let i = index + 1; i < text.length; i += 1) {
    const c = text[i]
    if (c === '\\') {
      i += 1
      continue
    }
    if (c === '\n') return null
    if (c === '[') return null
    if (c === ']') {
      closeBracket = i
      break
    }
  }
  if (closeBracket === -1 || text[closeBracket + 1] !== '(') return null
  let closeParen = -1
  for (let i = closeBracket + 2; i < text.length; i += 1) {
    const c = text[i]
    if (c === '\\') {
      i += 1
      continue
    }
    if (c === '\n') return null
    if (c === ')') {
      closeParen = i
      break
    }
  }
  if (closeParen === -1) return null
  const raw = text.slice(index, closeParen + 1)
  const label = text.slice(index + 1, closeBracket)
  const url = text.slice(closeBracket + 2, closeParen).trim()
  if (label.trim() === '' || url === '' || !isAllowedChatLink(url)) {
    return { node: { type: 'text', text: raw }, next: closeParen + 1 }
  }
  return { node: { type: 'link', href: url, children: parseInlineMarkdown(label) }, next: closeParen + 1 }
}

/** Parse inline Markdown (code, emphasis, links, line breaks) into a structured AST. */
export function parseInlineMarkdown(text: string): ChatInlineNode[] {
  if (typeof text !== 'string' || text === '') return []
  const nodes: ChatInlineNode[] = []
  let buffer = ''
  const pushText = (value: string): void => {
    if (value === '') return
    const last = nodes[nodes.length - 1]
    if (last !== undefined && last.type === 'text') {
      nodes[nodes.length - 1] = { type: 'text', text: last.text + value }
    } else {
      nodes.push({ type: 'text', text: value })
    }
  }
  const flush = (): void => {
    if (buffer !== '') {
      pushText(buffer)
      buffer = ''
    }
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|<>]/.test(text[i + 1])) {
      buffer += text[i + 1]
      i += 2
      continue
    }
    if (ch === '\n') {
      flush()
      if (nodes[nodes.length - 1]?.type !== 'break') nodes.push({ type: 'break' })
      i += 1
      continue
    }
    if (ch === '`') {
      let ticks = 1
      while (text[i + ticks] === '`') ticks += 1
      const fence = '`'.repeat(ticks)
      const close = text.indexOf(fence, i + ticks)
      if (close !== -1) {
        flush()
        let code = text.slice(i + ticks, close)
        if (code.length > 1 && code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') {
          code = code.slice(1, -1)
        }
        nodes.push({ type: 'code', text: code })
        i = close + ticks
        continue
      }
    }
    if (ch === '[') {
      const link = parseLinkAt(text, i)
      if (link) {
        flush()
        if (link.node.type === 'text') pushText(link.node.text)
        else nodes.push(link.node)
        i = link.next
        continue
      }
    }
    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(text.slice(i, i + 8))) {
      const prev = i > 0 ? text[i - 1] : ''
      if (prev === '' || !/[A-Za-z0-9]/.test(prev)) {
        let end = i
        while (end < text.length && !/[\s<>"']/.test(text[end])) end += 1
        const url = trimUrlTail(text.slice(i, end))
        if (isAllowedChatLink(url)) {
          flush()
          nodes.push({ type: 'link', href: url, children: [{ type: 'text', text: url }] })
          i += url.length
          continue
        }
      }
    }
    if (ch === '*' || ch === '_' || ch === '~') {
      const emphasis = parseEmphasisAt(text, i)
      if (emphasis) {
        flush()
        nodes.push(emphasis.node)
        i = emphasis.next
        continue
      }
    }
    buffer += ch
    i += 1
  }
  flush()
  return nodes
}

const HEADING_RE = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/
const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const FENCE_OPEN_RE = /^ {0,3}```(.*)$/
const FENCE_CLOSE_RE = /^ {0,3}```\s*$/
const QUOTE_LINE_RE = /^ {0,3}>\s?(.*)$/
const LIST_ITEM_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/

function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    const c = trimmed[i]
    if (c === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (c === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += c
  }
  cells.push(current.trim())
  return cells
}

function isTableStart(lines: string[], index: number): boolean {
  const line = lines[index]
  const next = lines[index + 1]
  if (line === undefined || next === undefined) return false
  if (!line.includes('|') || !next.includes('-')) return false
  if (!TABLE_SEP_RE.test(next)) return false
  return splitTableRow(line).length > 0
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]
  if (line === undefined || line.trim() === '') return true
  if (FENCE_OPEN_RE.test(line)) return true
  if (HEADING_RE.test(line)) return true
  if (HR_RE.test(line)) return true
  if (/^ {0,3}>/.test(line)) return true
  if (LIST_ITEM_RE.test(line)) return true
  if (isTableStart(lines, index)) return true
  return false
}

function parseList(lines: string[], startIndex: number): { block: ChatBlock; next: number } {
  const first = LIST_ITEM_RE.exec(lines[startIndex])
  if (!first) return { block: { type: 'paragraph', children: [] }, next: startIndex + 1 }
  const baseIndent = first[1].length
  const ordered = /\d/.test(first[2])
  const start = ordered ? Number.parseInt(first[2], 10) || 1 : 1
  const items: ChatListItem[] = []
  let i = startIndex
  while (i < lines.length) {
    const match = LIST_ITEM_RE.exec(lines[i])
    if (!match) break
    if (match[1].length !== baseIndent) break
    if (/\d/.test(match[2]) !== ordered) break
    const contentIndent = baseIndent + match[2].length + 1
    const itemLines: string[] = [match[3]]
    i += 1
    while (i < lines.length) {
      const next = lines[i]
      if (next.trim() === '') {
        let j = i + 1
        while (j < lines.length && lines[j].trim() === '') j += 1
        if (j >= lines.length) {
          i = j
          break
        }
        const peek = lines[j]
        const peekIndent = (/^\s*/.exec(peek)?.[0] ?? '').length
        if (peekIndent > baseIndent) {
          itemLines.push('')
          i = j
          continue
        }
        const peekList = LIST_ITEM_RE.exec(peek)
        if (peekList && peekIndent === baseIndent && /\d/.test(peekList[2]) === ordered) i = j
        else i = j
        break
      }
      const indent = (/^\s*/.exec(next)?.[0] ?? '').length
      const nextList = LIST_ITEM_RE.exec(next)
      if (nextList && indent <= baseIndent) break
      if (indent > baseIndent) {
        const strip = Math.min(indent, contentIndent)
        itemLines.push(next.slice(strip))
        i += 1
        continue
      }
      if (isBlockStart(lines, i)) break
      itemLines.push(next.trim())
      i += 1
    }
    items.push({ children: parseBlocksFromLines(itemLines) })
  }
  return { block: { type: 'list', ordered, start, items }, next: i }
}

function parseBlocksFromLines(lines: string[]): ChatBlock[] {
  const blocks: ChatBlock[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '') {
      i += 1
      continue
    }
    const fence = FENCE_OPEN_RE.exec(line)
    if (fence) {
      const lang = fence[1].trim().split(/\s+/)[0] ?? ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length) i += 1
      const code = codeLines.join('\n')
      blocks.push(lang ? { type: 'code', code, lang } : { type: 'code', code })
      continue
    }
    const heading = HEADING_RE.exec(line)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, children: parseInlineMarkdown((heading[2] ?? '').trim()) })
      i += 1
      continue
    }
    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' })
      i += 1
      continue
    }
    if (/^ {0,3}>/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const q = QUOTE_LINE_RE.exec(lines[i])
        if (q) {
          quoteLines.push(q[1])
          i += 1
          continue
        }
        if (lines[i].trim() === '') break
        if (isBlockStart(lines, i)) break
        quoteLines.push(lines[i])
        i += 1
      }
      blocks.push({ type: 'quote', children: parseBlocksFromLines(quoteLines) })
      continue
    }
    if (isTableStart(lines, i)) {
      const header = splitTableRow(line).map((cell) => parseInlineMarkdown(cell))
      const columnCount = header.length
      i += 2
      const rows: ChatInlineNode[][][] = []
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
        const cells = splitTableRow(lines[i]).slice(0, columnCount)
        while (cells.length < columnCount) cells.push('')
        rows.push(cells.map((cell) => parseInlineMarkdown(cell)))
        i += 1
      }
      blocks.push({ type: 'table', header, rows })
      continue
    }
    if (LIST_ITEM_RE.test(line)) {
      const parsed = parseList(lines, i)
      blocks.push(parsed.block)
      i = parsed.next
      continue
    }
    const paraLines: string[] = [line.trim()]
    i += 1
    while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines, i)) {
      paraLines.push(lines[i].trim())
      i += 1
    }
    blocks.push({ type: 'paragraph', children: parseInlineMarkdown(paraLines.join('\n')) })
  }
  return blocks
}

/** Parse chat Markdown into a render-ready AST (raw HTML stays literal text). */
export function parseChatMarkdown(text: string): ChatBlock[] {
  if (typeof text !== 'string' || text === '') return []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  return parseBlocksFromLines(lines)
}

/* ------------------------------------------------------------------ *
 * Tool-call grouping helpers
 * ------------------------------------------------------------------ */

export type ChatToolCategory = 'command' | 'read' | 'edit' | 'other'

const COMMAND_TOOL_RE = /(^|[^a-z])(bash|shell|powershell|pwsh|terminal|execute|exec|command|cmd|run_command|run_shell|run_terminal)([^a-z]|$)/
const EDIT_TOOL_RE = /(^|[^a-z])(write|edit|patch|create|delete|remove|move|rename|replace|insert|apply)([^a-z]|$)/
const READ_TOOL_RE = /(^|[^a-z])(read|glob|grep|search|websearch|find|list|view|fetch|lookup|cat)([^a-z]|$)/

export function toolCategoryOf(tool: Pick<AgentChatToolCall, 'title' | 'kind'>): ChatToolCategory {
  const title = typeof tool?.title === 'string' ? tool.title.trim() : ''
  const kind = typeof tool?.kind === 'string' ? tool.kind.trim() : ''
  const probe = `${title} ${kind}`.toLowerCase()
  if (/^running\s*:/.test(title.toLowerCase()) || COMMAND_TOOL_RE.test(probe)) return 'command'
  if (EDIT_TOOL_RE.test(probe)) return 'edit'
  if (READ_TOOL_RE.test(probe)) return 'read'
  return 'other'
}

export interface ChatToolRunSummary {
  total: number
  completed: number
  failed: number
  active: number
  activeTitle?: string
  counts: Record<ChatToolCategory, number>
  kind: 'empty' | 'running' | 'completed' | 'failed'
}

export function summarizeToolRun(tools: readonly AgentChatToolCall[]): ChatToolRunSummary {
  const list = Array.isArray(tools) ? tools : []
  const counts: Record<ChatToolCategory, number> = { command: 0, read: 0, edit: 0, other: 0 }
  let completed = 0
  let failed = 0
  let active = 0
  let activeTitle: string | undefined
  let pendingTitle: string | undefined
  for (const tool of list) {
    if (!tool) continue
    counts[toolCategoryOf(tool)] += 1
    if (tool.status === 'completed') completed += 1
    else if (tool.status === 'failed') failed += 1
    else {
      active += 1
      if (tool.status === 'in_progress') activeTitle = tool.title
      pendingTitle = tool.title
    }
  }
  const kind: ChatToolRunSummary['kind'] =
    list.length === 0 ? 'empty' : active > 0 ? 'running' : failed > 0 ? 'failed' : 'completed'
  const summary: ChatToolRunSummary = { total: list.length, completed, failed, active, counts, kind }
  const shown = activeTitle ?? pendingTitle
  if (shown) summary.activeTitle = shown
  return summary
}

export function toolRunParts(summary: ChatToolRunSummary): { category: ChatToolCategory; count: number }[] {
  const order: ChatToolCategory[] = ['command', 'read', 'edit', 'other']
  return order.filter((category) => summary.counts[category] > 0).map((category) => ({ category, count: summary.counts[category] }))
}

/** One-line target summary for a tool row (first non-empty line of its text, else title). */
export function toolTargetOf(tool: Pick<AgentChatToolCall, 'title' | 'text'>): string {
  const text = typeof tool?.text === 'string' ? tool.text : ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line !== '') return line.length > 140 ? `${line.slice(0, 139)}…` : line
  }
  return typeof tool?.title === 'string' ? tool.title : ''
}
