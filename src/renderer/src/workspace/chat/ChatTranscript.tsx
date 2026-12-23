import { useEffect, useRef, useState } from 'react'
import { App } from 'antd'

import { tFor, type Language } from '@shared/i18n'
import type { AgentChatToolCall } from '@shared/agentChat'
import {
  summarizeToolRun,
  toolCategoryOf,
  toolTargetOf,
  toolRunParts,
  type AgentChatMessage,
  type ChatToolRunSummary
} from '../agentChatViewModel'
import { ChatMarkdown } from './ChatMarkdown'
import {
  IconAlert,
  IconBox,
  IconBubble,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconFileText,
  IconPencil,
  IconSpark,
  IconTerminal
} from './chatIcons'

const COPY_FEEDBACK_MS = 1600
const TOOL_OUTPUT_MAX = 260

function copyClipboard(text: string): Promise<void> {
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (!clip || typeof clip.writeText !== 'function') return Promise.reject(new Error('no clipboard'))
  return clip.writeText(text)
}

function useCopyFeedback(): {
  copied: boolean
  copy: (text: string, onError: () => void) => void
} {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])
  const copy = (text: string, onError: () => void): void => {
    copyClipboard(text)
      .then(() => {
        setCopied(true)
        if (timerRef.current !== null) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => {
          setCopied(false)
          timerRef.current = null
        }, COPY_FEEDBACK_MS)
      })
      .catch(onError)
  }
  return { copied, copy }
}

export function ChatEmptyState({
  agentLabel,
  language
}: {
  agentLabel: string
  language: Language
}): React.JSX.Element {
  return (
    <div className="workspace-chat-empty">
      <div className="workspace-chat-empty-icon" aria-hidden="true">
        <IconBubble size={24} />
      </div>
      <div className="workspace-chat-empty-title">
        {tFor(language, 'workspace.chat.emptyTitle', { agent: agentLabel })}
      </div>
      <div className="workspace-chat-empty-desc">
        {tFor(language, 'workspace.chat.emptyDesc', { agent: agentLabel })}
      </div>
    </div>
  )
}

function UserBubble({ item }: { item: AgentChatMessage }): React.JSX.Element {
  return (
    <div className="workspace-chat-row is-user">
      <div className="workspace-chat-user-bubble">
        <div className="workspace-chat-user-text">{item.text}</div>
      </div>
    </div>
  )
}

function ThoughtRow({
  thought,
  language
}: {
  thought: string
  language: Language
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="workspace-chat-thought">
      <button
        type="button"
        className="workspace-chat-thought-toggle"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="workspace-chat-thought-icon" aria-hidden="true">
          <IconSpark size={13} />
        </span>
        <span className="workspace-chat-thought-label">{tFor(language, 'workspace.chat.thoughtProcess')}</span>
        <IconChevronRight
          size={12}
          className={`workspace-chat-chevron${open ? ' is-open' : ''}`}
        />
      </button>
      {open && (
        <div className="workspace-chat-thought-body">
          <ChatMarkdown text={thought} language={language} />
        </div>
      )}
    </div>
  )
}

function categoryIcon(category: ReturnType<typeof toolCategoryOf>): React.JSX.Element {
  if (category === 'command') return <IconTerminal size={13} />
  if (category === 'read') return <IconFileText size={13} />
  if (category === 'edit') return <IconPencil size={13} />
  return <IconBox size={13} />
}

function toolRunSummaryText(summary: ChatToolRunSummary, language: Language): string {
  if (summary.kind === 'running') {
    return tFor(language, 'workspace.chat.toolRunRunning')
  }
  const parts = toolRunParts(summary)
  const pieces = parts.map(({ category, count }) => {
    if (category === 'command') return tFor(language, 'workspace.chat.toolRunCommands', { count })
    if (category === 'read') return tFor(language, 'workspace.chat.toolRunReads', { count })
    if (category === 'edit') return tFor(language, 'workspace.chat.toolRunEdits', { count })
    return tFor(language, 'workspace.chat.toolRunOthers', { count })
  })
  return pieces.join(tFor(language, 'workspace.chat.toolRunSep'))
}

function ToolRow({
  tool,
  language
}: {
  tool: AgentChatToolCall
  language: Language
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const hasOutput = typeof tool.text === 'string' && tool.text.trim() !== ''
  const category = toolCategoryOf(tool)
  const target = toolTargetOf(tool)
  return (
    <div className={`workspace-chat-tool-row is-${tool.status}`}>
      <button
        type="button"
        className="workspace-chat-tool-row-head"
        aria-expanded={hasOutput ? open : undefined}
        disabled={!hasOutput}
        onClick={() => {
          if (hasOutput) setOpen((prev) => !prev)
        }}
      >
        <span className="workspace-chat-tool-icon" aria-hidden="true">
          {categoryIcon(category)}
        </span>
        <span className="workspace-chat-tool-title">{tool.title}</span>
        {target && target !== tool.title && (
          <span className="workspace-chat-tool-target" title={target}>
            {target}
          </span>
        )}
        {hasOutput && (
          <IconChevronRight
            size={12}
            className={`workspace-chat-chevron workspace-chat-tool-chevron${open ? ' is-open' : ''}`}
          />
        )}
      </button>
      {open && hasOutput && (
        <pre className="workspace-chat-tool-output" style={{ maxHeight: TOOL_OUTPUT_MAX }}>
          {tool.text}
        </pre>
      )}
    </div>
  )
}

function ToolRunGroup({
  tools,
  language
}: {
  tools: AgentChatToolCall[]
  language: Language
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const summary = summarizeToolRun(tools)
  if (tools.length === 0) return null

  const running = summary.kind === 'running'
  const summaryText = running
    ? (summary.activeTitle ?? toolRunSummaryText(summary, language))
    : toolRunSummaryText(summary, language)

  return (
    <div className="workspace-chat-tool-run">
      <button
        type="button"
        className="workspace-chat-tool-run-head"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className={`workspace-chat-tool-run-icon${running ? ' is-running' : ''}`} aria-hidden="true">
          {running ? <IconTerminal size={13} /> : summary.failed > 0 ? <IconAlert size={13} /> : <IconTerminal size={13} />}
        </span>
        <span className={`workspace-chat-tool-run-summary${running ? ' is-running' : ''}`}>{summaryText}</span>
        {summary.failed > 0 && (
          <span className="workspace-chat-tool-run-failed">
            {tFor(language, 'workspace.chat.toolRunFailed', { count: summary.failed })}
          </span>
        )}
        {!running && summary.failed === 0 && (
          <span className="workspace-chat-tool-run-check" aria-hidden="true">
            <IconCheck size={12} />
          </span>
        )}
        <IconChevronDown
          size={12}
          className={`workspace-chat-chevron${open ? ' is-open' : ''}`}
        />
      </button>
      {open && (
        <div className="workspace-chat-tool-run-members">
          {tools.map((tool) => (
            <ToolRow key={tool.toolCallId} tool={tool} language={language} />
          ))}
        </div>
      )}
    </div>
  )
}

function AssistantRow({
  item,
  language
}: {
  item: AgentChatMessage
  language: Language
}): React.JSX.Element {
  const { message } = App.useApp()
  const { copied, copy } = useCopyFeedback()
  const showCopy = !item.streaming && item.text.trim() !== ''

  return (
    <div className="workspace-chat-row is-assistant">
      {item.thought && <ThoughtRow thought={item.thought} language={language} />}
      {item.tools.length > 0 && <ToolRunGroup tools={item.tools} language={language} />}
      {item.text && (
        <div className="workspace-chat-assistant-body">
          <ChatMarkdown text={item.text} language={language} />
        </div>
      )}
      {item.error && <div className="workspace-chat-message-error">{item.error}</div>}
      {showCopy && (
        <div className="workspace-chat-assistant-controls">
          <button
            type="button"
            className="workspace-chat-copy-button"
            aria-label={tFor(language, 'workspace.chat.copy')}
            title={tFor(language, 'workspace.chat.copy')}
            onClick={() => copy(item.text, () => message.error(tFor(language, 'workspace.chat.copyFailed')))}
          >
            <IconCopy size={12} />
            <span>{copied ? tFor(language, 'workspace.chat.copied') : tFor(language, 'workspace.chat.copy')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

export function ChatMessageRow({
  item,
  language
}: {
  item: AgentChatMessage
  language: Language
}): React.JSX.Element {
  return item.role === 'user' ? <UserBubble item={item} /> : <AssistantRow item={item} language={language} />
}
