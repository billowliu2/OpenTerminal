import { useCallback, useEffect, useRef, useState } from 'react'
import { App, Button } from 'antd'
import type { IDockviewPanelProps } from 'dockview-react'

import { getLaunchAgent } from '@shared/agentLaunch'
import { DEFAULT_LANGUAGE, tFor, type Language } from '@shared/i18n'
import type { AgentChatConfigKind } from '@shared/agentChat'
import { useSettingsStore } from '@renderer/settings/store'
import { PanelErrorBoundary } from '../ErrorBoundary'
import { useAgentChatStore } from './agentChatStore'
import type { AgentChatParams, AgentChatViewState } from './agentChatViewModel'
import { ChatEmptyState, ChatMessageRow } from './chat/ChatTranscript'
import { ChatPromptDock } from './chat/ChatPromptDock'
import { ChatComposer } from './chat/ChatComposer'
import './agentChat.css'

export type AgentChatPanelProps = IDockviewPanelProps<AgentChatParams>

export function AgentChatPanel({ params, api }: AgentChatPanelProps): React.JSX.Element {
  const language = useSettingsStore((s) => s.settings.system.language ?? DEFAULT_LANGUAGE)
  return (
    <div className="workspace-chat-panel">
      <PanelErrorBoundary label={tFor(language, 'workspace.error.panelTitle')}>
        <AgentChatSurface params={params} api={api} language={language} />
      </PanelErrorBoundary>
    </div>
  )
}

function permissionReceiptKey(outcome: 'selected' | 'rejected' | 'cancelled' | 'timeout'): string {
  if (outcome === 'selected') return 'workspace.chat.permissionApproved'
  if (outcome === 'rejected' || outcome === 'cancelled') return 'workspace.chat.permissionRejected'
  return 'workspace.chat.permissionTimedOut'
}

function questionReceiptKey(outcome: 'accepted' | 'cancelled' | 'timeout'): string {
  if (outcome === 'accepted') return 'workspace.chat.questionAnswered'
  if (outcome === 'cancelled') return 'workspace.chat.questionCancelled'
  return 'workspace.chat.permissionTimedOut'
}

function AgentChatSurface({
  params,
  api,
  language
}: {
  params: AgentChatParams
  api: AgentChatPanelProps['api']
  language: Language
}): React.JSX.Element {
  const { message } = App.useApp()
  const chatId = params.chatId
  const agentId = params.agentId ?? 'kimi'
  const agentLabel = getLaunchAgent(agentId)?.label ?? agentId

  const entry = useAgentChatStore((s) => s.chats[chatId])
  const openChat = useAgentChatStore((s) => s.open)
  const ensureChat = useAgentChatStore((s) => s.ensureChat)
  const setOpenFailure = useAgentChatStore((s) => s.setOpenFailure)
  const promptChat = useAgentChatStore((s) => s.prompt)
  const cancelChat = useAgentChatStore((s) => s.cancel)
  const respondPermission = useAgentChatStore((s) => s.respondPermission)
  const respondQuestion = useAgentChatStore((s) => s.respondQuestion)
  const setConfig = useAgentChatStore((s) => s.setConfig)
  const dropChat = useAgentChatStore((s) => s.drop)

  const view: AgentChatViewState | undefined = entry?.view
  const opening = entry?.opening ?? true
  const openError = entry?.openError

  const paramsRef = useRef(params)
  paramsRef.current = params
  const mountedRef = useRef(true)
  const openTokenRef = useRef(0)
  const startOpen = useCallback(
    async (options: { resumeId?: string } = {}): Promise<void> => {
      const token = ++openTokenRef.current
      ensureChat(chatId)
      const current = paramsRef.current
      let detections: Awaited<ReturnType<typeof window.api.detectAgentLaunch>> = []
      try {
        detections = await window.api.detectAgentLaunch(false)
      } catch {
        detections = []
      }
      if (token !== openTokenRef.current || !mountedRef.current) return
      const detection = detections.find((item) => item.id === agentId)
      if (!detection || detection.state !== 'installed' || !detection.commandPath) {
        setOpenFailure(chatId, { reason: 'cli-missing', message: '' })
        return
      }
      const resumeId = options.resumeId ?? current.providerSessionId
      const result = await openChat({
        chatId,
        agentId,
        commandPath: detection.commandPath,
        ...(current.cwd ? { cwd: current.cwd } : {}),
        ...(current.model ? { model: current.model } : {}),
        ...(current.modelChatId ? { modelChatId: current.modelChatId } : {}),
        ...(current.thinking ? { thinking: current.thinking } : {}),
        ...(resumeId ? { resume: { providerSessionId: resumeId } } : {})
      })
      if (token !== openTokenRef.current || !mountedRef.current) return
      void result
    },
    [agentId, chatId, ensureChat, openChat, setOpenFailure]
  )

  useEffect(() => {
    mountedRef.current = true
    void startOpen()
    return () => {
      mountedRef.current = false
      dropChat(chatId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- open once per panel mount
  }, [chatId])

  // Persist the provider session id (and resolved cwd) into the dockview panel
  // params so layout JSON / session.json restore it for `session/load`.
  useEffect(() => {
    const providerSessionId = view?.providerSessionId
    if (!providerSessionId) return
    const current = paramsRef.current
    if (current.providerSessionId === providerSessionId && (!view.cwd || current.cwd === view.cwd)) return
    const next: AgentChatParams = {
      ...current,
      providerSessionId,
      ...(view.cwd ? { cwd: view.cwd } : {})
    }
    paramsRef.current = next
    api.updateParameters(next)
  }, [view?.providerSessionId, view?.cwd, api])

  const status = view?.status ?? 'starting'
  const busy = view?.busy ?? false
  const messages = view?.messages ?? []
  const notices = view?.notices ?? []
  const config = view?.config

  const hasLive = status === 'ready' || status === 'streaming'
  const sendDisabled = !hasLive || opening || busy

  const [draft, setDraft] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const permissionId = view?.permission?.requestId
  const questionId = view?.question?.requestId

  const scrollToBottom = useCallback((): void => {
    const list = listRef.current
    if (!list || !stickRef.current) return
    list.scrollTop = list.scrollHeight
  }, [])

  useEffect(() => {
    scrollToBottom()
  }, [messages, permissionId, questionId, scrollToBottom])

  const onListScroll = (): void => {
    const list = listRef.current
    if (!list) return
    stickRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 40
  }

  const handleSend = useCallback(async (): Promise<void> => {
    const text = draft.trim()
    if (!text || sendDisabled) return
    setDraft('')
    stickRef.current = true
    const result = await promptChat(chatId, text)
    if (!result.ok) {
      setDraft((prev) => (prev === '' ? text : prev))
      message.error(result.message || tFor(language, 'workspace.chat.openFailed'))
    }
  }, [chatId, draft, language, message, promptChat, sendDisabled])

  const handleStop = useCallback((): void => {
    void cancelChat(chatId)
  }, [cancelChat, chatId])

  const handleSetConfig = useCallback(
    async (kind: AgentChatConfigKind, value: string): Promise<void> => {
      const result = await setConfig(chatId, kind, value)
      if (!result.ok) message.error(result.message || tFor(language, 'workspace.chat.openFailed'))
    },
    [chatId, language, message, setConfig]
  )

  const handleRetry = useCallback((): void => {
    void startOpen()
  }, [startOpen])

  const handleNewConversation = useCallback((): void => {
    const current = paramsRef.current
    const next: AgentChatParams = { ...current }
    delete next.providerSessionId
    paramsRef.current = next
    api.updateParameters(next)
    // Start from a clean view: the new `open` returns a fresh generation.
    dropChat(chatId)
    void startOpen()
  }, [api, chatId, dropChat, startOpen])

  const handleOpenFolder = useCallback((dir: string): void => {
    void window.api.openDirectory(dir).catch(() => undefined)
  }, [])

  const showEmpty = messages.length === 0 && !openError
  const showSessionMissing = openError?.reason === 'resume-unknown'
  const showCliMissing = openError?.reason === 'cli-missing'
  const showOpenError = Boolean(openError) && !showSessionMissing && !showCliMissing
  const cwd = view?.cwd ?? params.cwd

  return (
    <div className="workspace-chat-layout">
      <div className="workspace-chat-body" ref={listRef} onScroll={onListScroll}>
        <div className="workspace-chat-column">
          {showSessionMissing && (
            <div className="workspace-chat-error">
              <div className="workspace-chat-error-text">{tFor(language, 'workspace.chat.sessionMissing')}</div>
              <div className="workspace-chat-error-actions">
                <Button type="primary" size="small" onClick={handleNewConversation}>
                  {tFor(language, 'workspace.chat.newConversation')}
                </Button>
              </div>
            </div>
          )}
          {showCliMissing && (
            <div className="workspace-chat-error">
              <div className="workspace-chat-error-text">{tFor(language, 'workspace.chat.cliMissing')}</div>
              <div className="workspace-chat-error-actions">
                <Button size="small" onClick={handleRetry}>
                  {tFor(language, 'workspace.chat.retry')}
                </Button>
              </div>
            </div>
          )}
          {showOpenError && openError && (
            <div className="workspace-chat-error">
              <div className="workspace-chat-error-text">
                {tFor(language, 'workspace.chat.openFailed')}
                {openError.message ? `: ${openError.message}` : ''}
              </div>
              <div className="workspace-chat-error-actions">
                <Button size="small" onClick={handleRetry}>
                  {tFor(language, 'workspace.chat.retry')}
                </Button>
                <Button size="small" type="primary" onClick={handleNewConversation}>
                  {tFor(language, 'workspace.chat.newConversation')}
                </Button>
              </div>
            </div>
          )}
          {showEmpty && !showSessionMissing && !showCliMissing && !showOpenError && (
            <ChatEmptyState agentLabel={agentLabel} language={language} />
          )}
          {messages.map((item) => (
            <ChatMessageRow key={item.id} item={item} language={language} />
          ))}
          {view?.permissionResolved && !view?.permission && (
            <div className="workspace-chat-receipt">
              {tFor(language, permissionReceiptKey(view.permissionResolved.outcome))}
            </div>
          )}
          {view?.questionResolved && !view?.question && (
            <div className="workspace-chat-receipt">
              {tFor(language, questionReceiptKey(view.questionResolved.outcome))}
            </div>
          )}
          {view?.error && (
            <div className="workspace-chat-message-error-block">
              <div className="workspace-chat-message-error-text">{view.error}</div>
              <div className="workspace-chat-error-actions">
                <Button size="small" onClick={handleRetry}>
                  {tFor(language, 'workspace.chat.retry')}
                </Button>
              </div>
            </div>
          )}
          {notices.map((notice, index) => (
            <div key={`notice-${index}`} className="workspace-chat-notice">
              {notice}
            </div>
          ))}
        </div>
      </div>

      <div className="workspace-chat-dock">
        <div className="workspace-chat-column workspace-chat-dock-column">
          <ChatPromptDock
            permission={view?.permission}
            question={view?.question}
            language={language}
            disabled={!hasLive}
            onRespondPermission={(requestId, optionId) => void respondPermission(chatId, requestId, optionId)}
            onRespondQuestion={(requestId, answers) => void respondQuestion(chatId, requestId, answers)}
          />
          <ChatComposer
            language={language}
            agentLabel={agentLabel}
            draft={draft}
            onDraftChange={setDraft}
            onSend={() => void handleSend()}
            onStop={handleStop}
            busy={busy}
            hasLive={hasLive}
            opening={opening}
            config={config}
            usage={view?.usage}
            cwd={cwd}
            onSetConfig={(kind, value) => void handleSetConfig(kind, value)}
            onOpenFolder={handleOpenFolder}
          />
        </div>
      </div>
    </div>
  )
}
