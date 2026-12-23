import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Popover } from 'antd'

import { tFor, type Language } from '@shared/i18n'
import type { AgentChatConfigKind, AgentChatConfigState } from '@shared/agentChat'
import type { AgentChatUsage } from '../agentChatViewModel'
import {
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconFolder,
  IconSearch,
  IconShield,
  IconStop
} from './chatIcons'

const MAX_COMPOSER_LINES = 8
const RING_SIZE = 16
const RING_RADIUS = 7
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

export interface ChatComposerProps {
  language: Language
  agentLabel: string
  draft: string
  onDraftChange: (value: string) => void
  onSend: () => void
  onStop: () => void
  busy: boolean
  hasLive: boolean
  opening?: boolean
  config?: AgentChatConfigState
  usage?: AgentChatUsage
  cwd?: string
  onSetConfig: (kind: AgentChatConfigKind, value: string) => void
  onOpenFolder?: (cwd: string) => void
}

function modelDisplayName(config: AgentChatConfigState | undefined, language: Language): string {
  if (!config) return tFor(language, 'workspace.chat.model')
  const hit = config.models.find((model) => model.value === config.currentModel)
  return hit?.name ?? config.currentModel ?? tFor(language, 'workspace.chat.model')
}

function thinkingDisplayName(config: AgentChatConfigState | undefined, language: Language): string {
  if (!config) return tFor(language, 'workspace.chat.thinkingDefault')
  const current = config.currentThinking
  if (!current || current === 'off') return tFor(language, 'workspace.chat.thinkingDefault')
  const hit = config.thinking.find((choice) => choice.value === current)
  return hit?.name ?? current
}

function modeDisplayName(config: AgentChatConfigState | undefined, language: Language): string {
  if (!config) return tFor(language, 'workspace.chat.modeDefault')
  const hit = config.modes.find((mode) => mode.id === config.currentMode)
  return hit?.name ?? config.currentMode ?? tFor(language, 'workspace.chat.modeDefault')
}

function ContextUsageRing({
  usage,
  language
}: {
  usage?: AgentChatUsage
  language: Language
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  if (!usage || !Number.isFinite(usage.size) || usage.size <= 0) return null
  const used = Math.max(0, Math.min(usage.used, usage.size))
  const pct = Math.max(0, Math.min(100, (used / usage.size) * 100))
  const dashOffset = RING_CIRCUMFERENCE * (1 - pct / 100)
  const percentText = `${Math.round(pct * 10) / 10}%`
  const label = `${tFor(language, 'workspace.chat.contextLabel')} ${used} / ${usage.size} (${percentText})`
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={['hover', 'click']}
      mouseEnterDelay={0.15}
      placement="topRight"
      content={
        <div className="workspace-chat-usage-pop">
          <div className="workspace-chat-usage-pop-head">
            <span className="workspace-chat-usage-pop-title">{tFor(language, 'workspace.chat.contextTitle')}</span>
            <span className="workspace-chat-usage-pop-value">{`${used} / ${usage.size} (${percentText})`}</span>
          </div>
          <div
            className="workspace-chat-usage-bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
            aria-label={label}
          >
            <div className="workspace-chat-usage-bar-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      }
    >
      <button
        type="button"
        className="workspace-chat-usage-ring"
        aria-label={label}
        title={label}
        onMouseDown={(event) => event.preventDefault()}
      >
        <svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden="true">
          <circle
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            className="workspace-chat-usage-ring-track"
          />
          <circle
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            className="workspace-chat-usage-ring-fill"
          />
        </svg>
      </button>
    </Popover>
  )
}

function ModePicker({
  language,
  config,
  disabled,
  onSetConfig
}: {
  language: Language
  config?: AgentChatConfigState
  disabled?: boolean
  onSetConfig: (kind: AgentChatConfigKind, value: string) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const modes = config?.modes ?? []
  const content = (
    <div className="workspace-chat-pop-list" role="listbox" aria-label={tFor(language, 'workspace.chat.mode')}>
      {modes.map((mode) => {
        const active = mode.id === config?.currentMode
        return (
          <button
            key={mode.id}
            type="button"
            role="option"
            aria-selected={active}
            className={`workspace-chat-pop-item${active ? ' is-active' : ''}`}
            onClick={() => {
              setOpen(false)
              if (!active) onSetConfig('mode', mode.id)
            }}
          >
            <span className="workspace-chat-pop-item-label">{mode.name}</span>
            {active && <IconCheck size={12} />}
          </button>
        )
      })}
    </div>
  )
  return (
    <Popover open={open} onOpenChange={setOpen} trigger="click" placement="topLeft" content={content}>
      <button
        type="button"
        className="workspace-chat-ghost-button"
        disabled={disabled || modes.length === 0}
        title={tFor(language, 'workspace.chat.mode')}
        aria-label={`${tFor(language, 'workspace.chat.mode')}: ${modeDisplayName(config, language)}`}
        onMouseDown={(event) => event.preventDefault()}
      >
        <IconShield size={13} />
        <span className="workspace-chat-ghost-label">{modeDisplayName(config, language)}</span>
        <IconChevronDown size={11} />
      </button>
    </Popover>
  )
}

function ModelPicker({
  language,
  config,
  disabled,
  onSetConfig
}: {
  language: Language
  config?: AgentChatConfigState
  disabled?: boolean
  onSetConfig: (kind: AgentChatConfigKind, value: string) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const models = config?.models ?? []
  const thinking = config?.thinking ?? []

  useEffect(() => {
    if (!open) setQuery('')
  }, [open])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (q === '') return models
    return models.filter(
      (model) => model.name.toLowerCase().includes(q) || model.value.toLowerCase().includes(q)
    )
  }, [models, query])

  const label = `${modelDisplayName(config, language)} · ${thinkingDisplayName(config, language)}`

  const content = (
    <div className="workspace-chat-model-pop">
      <div className="workspace-chat-model-search">
        <IconSearch size={13} />
        <input
          type="text"
          value={query}
          placeholder={tFor(language, 'workspace.chat.searchModels')}
          aria-label={tFor(language, 'workspace.chat.searchModels')}
          onChange={(event) => setQuery(event.target.value)}
          onMouseDown={(event) => event.stopPropagation()}
        />
      </div>
      <div className="workspace-chat-pop-section-title">{tFor(language, 'workspace.chat.model')}</div>
      <div className="workspace-chat-pop-list" role="listbox" aria-label={tFor(language, 'workspace.chat.model')}>
        {filtered.length === 0 && (
          <div className="workspace-chat-pop-empty">{tFor(language, 'workspace.chat.noModels')}</div>
        )}
        {filtered.map((model) => {
          const active = model.value === config?.currentModel
          return (
            <button
              key={model.value}
              type="button"
              role="option"
              aria-selected={active}
              className={`workspace-chat-pop-item${active ? ' is-active' : ''}`}
              title={model.value}
              onClick={() => {
                setOpen(false)
                if (!active) onSetConfig('model', model.value)
              }}
            >
              <span className="workspace-chat-pop-item-label">{model.name}</span>
              {active && <IconCheck size={12} />}
            </button>
          )
        })}
      </div>
      {thinking.length > 0 && (
        <>
          <div className="workspace-chat-pop-section-title">{tFor(language, 'workspace.chat.thinking')}</div>
          <div className="workspace-chat-pop-list" role="listbox" aria-label={tFor(language, 'workspace.chat.thinking')}>
            {thinking.map((choice) => {
              const active = choice.value === (config?.currentThinking ?? '')
              return (
                <button
                  key={choice.value}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`workspace-chat-pop-item${active ? ' is-active' : ''}`}
                  onClick={() => {
                    setOpen(false)
                    if (!active) onSetConfig('thinking', choice.value)
                  }}
                >
                  <span className="workspace-chat-pop-item-label">{choice.name}</span>
                  {active && <IconCheck size={12} />}
                </button>
              )
            })}
          </div>
        </>
      )}
    </div>
  )

  return (
    <Popover open={open} onOpenChange={setOpen} trigger="click" placement="topRight" content={content}>
      <button
        type="button"
        className="workspace-chat-ghost-button is-model"
        disabled={disabled || models.length === 0}
        title={label}
        aria-label={label}
        onMouseDown={(event) => event.preventDefault()}
      >
        <span className="workspace-chat-ghost-label">{label}</span>
        <IconChevronDown size={11} />
      </button>
    </Popover>
  )
}

export function ChatComposer({
  language,
  agentLabel,
  draft,
  onDraftChange,
  onSend,
  onStop,
  busy,
  hasLive,
  opening = false,
  config,
  usage,
  cwd,
  onSetConfig,
  onOpenFolder
}: ChatComposerProps): React.JSX.Element {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const composingRef = useRef(false)
  const hasDraft = draft.trim() !== ''
  const stops = busy && !hasDraft
  const sendDisabled = !hasLive || opening || busy || !hasDraft
  const disabled = !hasLive || opening

  const resize = useCallback((): void => {
    const el = textareaRef.current
    if (!el) return
    const style = window.getComputedStyle(el)
    const lineHeight = Number.parseFloat(style.lineHeight) || 20
    const paddingTop = Number.parseFloat(style.paddingTop) || 0
    const paddingBottom = Number.parseFloat(style.paddingBottom) || 0
    const maxHeight = lineHeight * MAX_COMPOSER_LINES + paddingTop + paddingBottom
    el.style.height = 'auto'
    const next = Math.min(el.scrollHeight, maxHeight)
    el.style.height = `${next}px`
    el.style.overflowY = el.scrollHeight > maxHeight ? 'auto' : 'hidden'
  }, [])

  useLayoutEffect(() => {
    resize()
  }, [draft, resize])

  useEffect(() => {
    const onResize = (): void => resize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [resize])

  const handleSend = (): void => {
    if (sendDisabled) return
    onSend()
  }

  const handleStop = (): void => {
    if (!busy) return
    onStop()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape' && busy) {
      event.preventDefault()
      event.stopPropagation()
      onStop()
      return
    }
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent.isComposing || composingRef.current) return
    event.preventDefault()
    handleSend()
  }

  return (
    <div className="workspace-chat-composer-wrap">
      <div className="workspace-chat-composer-card">
        <textarea
          ref={textareaRef}
          className="workspace-chat-composer-input"
          rows={1}
          value={draft}
          disabled={disabled}
          placeholder={tFor(language, 'workspace.chat.composerPlaceholder', { agent: agentLabel })}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
        />
        <div className="workspace-chat-composer-toolbar">
          <div className="workspace-chat-composer-left">
            <ModePicker
              language={language}
              config={config}
              disabled={disabled}
              onSetConfig={onSetConfig}
            />
          </div>
          <div className="workspace-chat-composer-right">
            <ModelPicker
              language={language}
              config={config}
              disabled={disabled}
              onSetConfig={onSetConfig}
            />
            <ContextUsageRing usage={usage} language={language} />
            <button
              type="button"
              className={`workspace-chat-send-button${stops ? ' is-stop' : ''}`}
              disabled={stops ? false : sendDisabled}
              aria-label={stops ? tFor(language, 'workspace.chat.stop') : tFor(language, 'workspace.chat.send')}
              title={stops ? tFor(language, 'workspace.chat.stop') : tFor(language, 'workspace.chat.send')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={stops ? handleStop : handleSend}
            >
              {stops ? <IconStop size={14} /> : <IconArrowUp size={16} />}
            </button>
          </div>
        </div>
      </div>
      {cwd && (
        <div className="workspace-chat-cwd" title={cwd}>
          {onOpenFolder ? (
            <button
              type="button"
              className="workspace-chat-cwd-button"
              title={`${tFor(language, 'workspace.chat.openFolder')} — ${cwd}`}
              onClick={() => onOpenFolder(cwd)}
            >
              <IconFolder size={11} />
              <span className="workspace-chat-cwd-text">{cwd}</span>
            </button>
          ) : (
            <span className="workspace-chat-cwd-button is-static">
              <IconFolder size={11} />
              <span className="workspace-chat-cwd-text">{cwd}</span>
            </span>
          )}
        </div>
      )}
    </div>
  )
}
