import { useEffect, useRef, useState } from 'react'
import { Input, InputNumber, Select, Switch } from 'antd'

import { tFor, type Language } from '@shared/i18n'
import type { AgentChatQuestionField } from '@shared/agentChat'
import type { AgentChatViewState } from '../agentChatViewModel'
import { IconChevronDown, IconShield } from './chatIcons'

export interface ChatPromptDockProps {
  permission: AgentChatViewState['permission']
  question: AgentChatViewState['question']
  language: Language
  disabled?: boolean
  onRespondPermission: (requestId: string, optionId: string | null) => void
  onRespondQuestion: (requestId: string, answers: Record<string, unknown> | null) => void
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

/**
 * Permission request card: shield + title + monospace detail (clamped to 3
 * lines with a Details toggle) + countdown + compact option buttons.
 */
export function ChatPermissionCard({
  permission,
  language,
  disabled,
  onRespond
}: {
  permission: NonNullable<AgentChatViewState['permission']>
  language: Language
  disabled?: boolean
  onRespond: (optionId: string | null) => void
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const detailRef = useRef<HTMLDivElement>(null)
  const [overflowing, setOverflowing] = useState(false)
  const now = useNow(true)
  const remaining = Math.max(0, permission.expiresAt - now)
  const detail = permission.detail ?? ''

  useEffect(() => {
    setExpanded(false)
  }, [permission.requestId])

  useEffect(() => {
    const node = detailRef.current
    if (!node) return
    const check = (): void => {
      setOverflowing(node.scrollHeight > node.clientHeight + 2)
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(check)
    observer.observe(node)
    return () => observer.disconnect()
  }, [detail, expanded])

  const firstAllowIndex = permission.options.findIndex((option) => option.kind.startsWith('allow'))

  return (
    <div
      className="workspace-chat-approval-card"
      role="group"
      aria-label={permission.title}
      data-request-id={permission.requestId}
    >
      <div className="workspace-chat-approval-head">
        <span className="workspace-chat-approval-icon" aria-hidden="true">
          <IconShield size={14} />
        </span>
        <div className="workspace-chat-approval-titles">
          <div className="workspace-chat-approval-title">{permission.title}</div>
          <div className="workspace-chat-approval-meta">
            <span>{tFor(language, 'workspace.chat.permissionTitle')}</span>
            <span aria-hidden="true">·</span>
            <span className="workspace-chat-approval-countdown">{formatCountdown(remaining)}</span>
          </div>
        </div>
      </div>
      {detail && (
        <div className="workspace-chat-approval-detail-block">
          <div
            ref={detailRef}
            className={`workspace-chat-approval-detail${expanded ? ' is-expanded' : ''}`}
          >
            {detail}
          </div>
          {(overflowing || expanded) && (
            <button
              type="button"
              className="workspace-chat-approval-details-toggle"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <span>{tFor(language, 'workspace.chat.details')}</span>
              <IconChevronDown size={12} className={`workspace-chat-chevron${expanded ? ' is-open' : ''}`} />
            </button>
          )}
        </div>
      )}
      <div className="workspace-chat-approval-actions">
        {permission.options.map((option, index) => {
          const isAllow = option.kind.startsWith('allow')
          const isReject = option.kind.startsWith('reject')
          const primary = isAllow && index === firstAllowIndex
          return (
            <button
              key={option.optionId}
              type="button"
              disabled={disabled}
              className={`workspace-chat-approval-option${primary ? ' is-primary' : ''}${isReject ? ' is-reject' : ''}${!primary && !isReject ? ' is-ghost' : ''}`}
              onClick={() => onRespond(option.optionId)}
            >
              {option.name}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function QuestionFieldControl({
  field,
  value,
  onChange
}: {
  field: AgentChatQuestionField
  value: unknown
  onChange: (value: unknown) => void
}): React.JSX.Element {
  if (field.type === 'boolean') {
    return <Switch checked={Boolean(value)} onChange={(checked) => onChange(checked)} />
  }
  if (field.type === 'number') {
    return (
      <InputNumber
        style={{ width: '100%' }}
        value={typeof value === 'number' ? value : undefined}
        onChange={(next) => onChange(typeof next === 'number' ? next : 0)}
      />
    )
  }
  if (field.type === 'enum') {
    const choices = (field.choices ?? []).map((choice) => ({ value: choice.value, label: choice.label }))
    return (
      <Select
        size="small"
        style={{ width: '100%' }}
        value={typeof value === 'string' ? value : undefined}
        options={choices}
        onChange={(next: string) => onChange(next)}
      />
    )
  }
  return (
    <Input
      value={typeof value === 'string' ? value : ''}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

/** Question card: same dock framing as the approval card. */
export function ChatQuestionCard({
  question,
  language,
  disabled,
  onSubmit,
  onCancel
}: {
  question: NonNullable<AgentChatViewState['question']>
  language: Language
  disabled?: boolean
  onSubmit: (answers: Record<string, unknown>) => void
  onCancel: () => void
}): React.JSX.Element {
  const [values, setValues] = useState<Record<string, unknown>>({})
  const now = useNow(true)
  const remaining = Math.max(0, question.expiresAt - now)

  useEffect(() => {
    setValues({})
  }, [question.requestId])

  const setField = (key: string, value: unknown): void =>
    setValues((prev) => ({ ...prev, [key]: value }))

  return (
    <div
      className="workspace-chat-question-card"
      role="group"
      aria-label={question.message}
      data-request-id={question.requestId}
    >
      <div className="workspace-chat-approval-head">
        <span className="workspace-chat-approval-icon" aria-hidden="true">
          <IconShield size={14} />
        </span>
        <div className="workspace-chat-approval-titles">
          <div className="workspace-chat-approval-title">{question.message}</div>
          <div className="workspace-chat-approval-meta">
            <span className="workspace-chat-approval-countdown">{formatCountdown(remaining)}</span>
          </div>
        </div>
      </div>
      {question.fields.map((field) => (
        <label key={field.key} className="workspace-chat-field">
          <span className="workspace-chat-field-label">{field.title}</span>
          <QuestionFieldControl
            field={field}
            value={values[field.key]}
            onChange={(value) => setField(field.key, value)}
          />
        </label>
      ))}
      <div className="workspace-chat-approval-actions">
        <button
          type="button"
          disabled={disabled}
          className="workspace-chat-approval-option is-primary"
          onClick={() => onSubmit(values)}
        >
          {tFor(language, 'workspace.chat.questionSubmit')}
        </button>
        <button
          type="button"
          disabled={disabled}
          className="workspace-chat-approval-option is-ghost"
          onClick={onCancel}
        >
          {tFor(language, 'workspace.chat.questionCancel')}
        </button>
      </div>
    </div>
  )
}

/** Fixed dock above the composer: approval + question cards in the 736px column. */
export function ChatPromptDock({
  permission,
  question,
  language,
  disabled,
  onRespondPermission,
  onRespondQuestion
}: ChatPromptDockProps): React.JSX.Element | null {
  if (!permission && !question) return null
  return (
    <div className="workspace-chat-dock-cards">
      {permission && (
        <ChatPermissionCard
          key={permission.requestId}
          permission={permission}
          language={language}
          disabled={disabled}
          onRespond={(optionId) => onRespondPermission(permission.requestId, optionId)}
        />
      )}
      {question && (
        <ChatQuestionCard
          key={question.requestId}
          question={question}
          language={language}
          disabled={disabled}
          onSubmit={(answers) => onRespondQuestion(question.requestId, answers)}
          onCancel={() => onRespondQuestion(question.requestId, null)}
        />
      )}
    </div>
  )
}
