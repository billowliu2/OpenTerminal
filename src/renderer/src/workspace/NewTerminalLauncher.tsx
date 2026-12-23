import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { App, Button, Input, Tooltip } from 'antd'
import {
  CheckOutlined,
  CloseOutlined,
  CodeOutlined,
  ConsoleSqlOutlined,
  CloudServerOutlined,
  FolderOpenOutlined,
  MessageOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  SearchOutlined,
  SettingOutlined
} from '@ant-design/icons'
import type { InputRef } from 'antd'

import { t } from '@shared/i18n'
import {
  filterLaunchModels,
  getLaunchAgent,
  type AgentLaunchSelection,
  type LaunchAgentId
} from '@shared/agentLaunch'
import type { AgentChatCapability } from '@shared/agentChat'
import { parseAgentConfigPayload, type AgentConfigPayload } from '@shared/usage/agentConfig'
import { LaunchAgentMark } from '../usage/logos'
import { useWorkspaceModeStore } from './workspaceModeStore'
import { useNewTerminalLauncherStore, type NewTerminalPlacement } from './newTerminalLauncherStore'
import { placeLauncherPanel, type LauncherViewport } from './newTerminalLauncherAnchor'
import {
  moveQuickActionIndex,
  quickActionsForPlatform,
  type LauncherQuickAction
} from './launcherQuickActions'
import {
  USAGE_OPEN_AGENTS_EVENT,
  buildAgentLaunchSelection,
  buildModelChoices,
  canLaunchRow,
  chatStateFor,
  chatSupportedByState,
  effortOptionsForModel,
  filterLaunchAgentRows,
  loadRememberedSelections,
  moveModelSelection,
  normalizeChatCapabilities,
  p5AgentForLaunchAgent,
  launcherKeyAction,
  resolveInitialSelection,
  rowsFromDetections,
  saveRememberedSelections,
  sortLaunchAgentRows,
  thinkingOptionsFor,
  updateRememberedSelection,
  type LaunchAgentRow,
  type LaunchDetectionLike,
  type LaunchModelChoices,
  type LauncherChatState,
  type P5LaunchAgentId,
  type RememberedSelections
} from './newTerminalLauncherView'
import './newTerminalLauncher.css'

export interface NewTerminalLauncherProps {
  onLaunch: (
    placement: NewTerminalPlacement,
    launch?: AgentLaunchSelection,
    mode?: 'terminal' | 'chat',
    cwd?: string
  ) => Promise<void>
  /** Open a shell terminal directly (quick row); `undefined` = platform default. */
  onQuickShell?: (shell: string | undefined) => Promise<void>
  /** Inherited working directory used when no explicit `cwd` was chosen. */
  defaultCwd?: string
}

type LaunchMode = 'terminal' | 'chat'
type SelectedTarget = 'blank' | LaunchAgentId
type ConfigResults = Partial<Record<P5LaunchAgentId, AgentConfigPayload | null>>

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim().slice(0, 300)
  if (typeof error === 'string' && error.trim()) return error.trim().slice(0, 300)
  return ''
}

function chatStateText(state: LauncherChatState): string {
  if (state === 'supported') return t('workspace.launcher.chatSupported')
  if (state === 'needs-update') return t('workspace.launcher.chatNeedsUpdate')
  if (state === 'unsupported') return t('workspace.launcher.chatUnsupported')
  return t('workspace.launcher.chatDetecting')
}

function rendererPlatformName(): string {
  return (typeof navigator !== 'undefined' ? navigator.platform : '').toLowerCase()
}

function quickActionIcon(action: LauncherQuickAction): React.JSX.Element {
  if (action.id === 'shell-default') return <ConsoleSqlOutlined />
  if (action.id === 'shell-cmd') return <CodeOutlined />
  if (action.id === 'blank') return <PlusOutlined />
  if (action.id === 'ssh') return <CloudServerOutlined />
  return <SettingOutlined />
}

export function NewTerminalLauncher({ onLaunch, onQuickShell, defaultCwd }: NewTerminalLauncherProps): React.JSX.Element | null {
  const { message } = App.useApp()
  const open = useNewTerminalLauncherStore((s) => s.open)
  const placement = useNewTerminalLauncherStore((s) => s.placement)
  const anchor = useNewTerminalLauncherStore((s) => s.anchor)
  const requestId = useNewTerminalLauncherStore((s) => s.requestId)
  const closeLauncher = useNewTerminalLauncherStore((s) => s.close)

  const [viewport, setViewport] = useState<LauncherViewport>(() => ({
    width: typeof window === 'undefined' ? 0 : window.innerWidth,
    height: typeof window === 'undefined' ? 0 : window.innerHeight
  }))

  const [rows, setRows] = useState<LaunchAgentRow[]>(() => rowsFromDetections([]))
  const [detecting, setDetecting] = useState(false)
  const [detectFailed, setDetectFailed] = useState(false)
  const [agentQuery, setAgentQuery] = useState('')
  const [modelQuery, setModelQuery] = useState('')
  const [selected, setSelected] = useState<SelectedTarget>('blank')
  const [configs, setConfigs] = useState<ConfigResults>({})
  const [configLoading, setConfigLoading] = useState(false)
  const [modelId, setModelId] = useState<string | undefined>(undefined)
  const [effort, setEffort] = useState<string | undefined>(undefined)
  const [cwd, setCwd] = useState('')
  const [launching, setLaunching] = useState(false)
  const [launchingMode, setLaunchingMode] = useState<LaunchMode | null>(null)
  const [remembered, setRemembered] = useState<RememberedSelections>(() =>
    loadRememberedSelections()
  )
  const [chatCaps, setChatCaps] = useState<Partial<Record<string, AgentChatCapability>>>({})
  const [activeQuick, setActiveQuick] = useState(0)

  const detectGenRef = useRef(0)
  const configGenRef = useRef(0)
  const chatCapGenRef = useRef(0)
  const requestedConfigsRef = useRef<Set<string>>(new Set())
  const touchedSelectionRef = useRef(false)
  const launchingRef = useRef(false)
  const wasOpenRef = useRef(false)
  const triggerRef = useRef<HTMLElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<InputRef>(null)
  const quickButtonRefs = useRef<Array<HTMLButtonElement | null>>([])

  const quickActions = useMemo(() => quickActionsForPlatform(rendererPlatformName()), [])
  const quickCount = quickActions.length
  const activeQuickIndex = quickCount > 0 ? Math.min(activeQuick, quickCount - 1) : 0

  const probeChatCapabilities = useCallback(async (): Promise<void> => {
    const gen = ++chatCapGenRef.current
    try {
      const run = window.api?.agentChatCapabilities
      if (typeof run !== 'function') {
        if (gen === chatCapGenRef.current) setChatCaps({})
        return
      }
      const list = await run()
      if (gen !== chatCapGenRef.current) return
      const map: Partial<Record<string, AgentChatCapability>> = {}
      for (const cap of normalizeChatCapabilities(list)) map[cap.id] = cap
      setChatCaps(map)
    } catch {
      if (gen !== chatCapGenRef.current) return
      // A failed probe leaves every registered chat agent in the "detecting"
      // state; it never claims the host is unsupported.
      setChatCaps({})
    }
  }, [])

  const detect = useCallback(async (force: boolean): Promise<void> => {
    const gen = ++detectGenRef.current
    setDetecting(true)
    try {
      const run = window.api?.detectAgentLaunch
      if (typeof run !== 'function') {
        if (gen === detectGenRef.current) {
          setRows(rowsFromDetections([]))
          setDetectFailed(false)
        }
        void probeChatCapabilities()
        return
      }
      const list: readonly LaunchDetectionLike[] = await run(force)
      if (gen !== detectGenRef.current) return
      setRows(rowsFromDetections(list))
      setDetectFailed(false)
      void probeChatCapabilities()
    } catch {
      if (gen !== detectGenRef.current) return
      // A failed probe is `unknown` with a retry — never "not installed".
      setRows(rowsFromDetections([]))
      setDetectFailed(true)
      void probeChatCapabilities()
    } finally {
      if (gen === detectGenRef.current) setDetecting(false)
    }
  }, [probeChatCapabilities])

  // Every open starts on the blank terminal, with fresh state and a background
  // detection refresh. `rows` deliberately survives across opens: the panel
  // paints the last result immediately, and a non-forced probe hits the main
  // process 45s cache. Cleanup invalidates in-flight promises from this open.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      return
    }
    // A re-request while a launch is in flight must not cancel the in-flight
    // launch bookkeeping (`launchingRef`/`launching`) or clear the user's input.
    if (launchingRef.current) return
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!wasOpenRef.current) {
      triggerRef.current = active && !panelRef.current?.contains(active) ? active : null
    }
    wasOpenRef.current = true
    touchedSelectionRef.current = false
    requestedConfigsRef.current = new Set()
    setSelected('blank')
    setAgentQuery('')
    setModelQuery('')
    setCwd('')
    setModelId(undefined)
    setEffort(undefined)
    setActiveQuick(0)
    setLaunching(false)
    setLaunchingMode(null)
    launchingRef.current = false
    setDetectFailed(false)
    setConfigs({})
    setConfigLoading(false)
    setRemembered(loadRememberedSelections())
    void detect(false)
    return () => {
      detectGenRef.current += 1
      configGenRef.current += 1
      chatCapGenRef.current += 1
    }
  }, [open, requestId, detect])

  // Re-clamp the anchored panel on window resize. The layout itself is a pure
  // function of (anchor, viewport), so shrinking the window never strands the
  // panel off-screen and growing it restores room for scrolling.
  useEffect(() => {
    if (!open) return
    const onResize = (): void => {
      setViewport({ width: window.innerWidth, height: window.innerHeight })
    }
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [open])

  // Focus the search field once per open, after the panel has mounted.
  useEffect(() => {
    if (!open) return
    const raf = requestAnimationFrame(() => searchRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [open, requestId])

  // Non-modal dismissal: an outside pointerdown closes the panel without
  // swallowing the click (no preventDefault/stopPropagation), so the underlying
  // workspace keeps working in one gesture. Escape is handled globally too for
  // the case where focus has tabbed out of the panel.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const panel = panelRef.current
      if (!panel) return
      if (event.target instanceof Node && panel.contains(event.target)) return
      if (launchingRef.current) return
      closeLauncher()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
      if (launchingRef.current) return
      closeLauncher()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, closeLauncher])

  const selectedRow = useMemo(
    () => (selected === 'blank' ? undefined : rows.find((row) => row.spec.id === selected)),
    [rows, selected]
  )

  const selectedSpec = selected === 'blank' ? undefined : getLaunchAgent(selected)
  const selectedP5 = selected === 'blank' ? null : p5AgentForLaunchAgent(selected)
  const selectedChatState = chatStateFor(selectedRow, selectedRow ? chatCaps[selectedRow.spec.id] : undefined)
  const chatSupported = chatSupportedByState(selectedChatState)
  const thinkingOptions = useMemo(
    () => (selectedSpec ? thinkingOptionsFor(selectedSpec, chatSupported) : []),
    [selectedSpec, chatSupported]
  )
  const showThinking = selectedSpec !== undefined && chatSupported && thinkingOptions.length > 0

  const choices: LaunchModelChoices | null = useMemo(() => {
    if (!selectedSpec) return null
    return buildModelChoices(selectedSpec, selectedP5 ? configs[selectedP5] ?? null : null)
  }, [selectedSpec, selectedP5, configs])

  // P5 config is loaded lazily per agent while open; failures fall back to the
  // static seeds and never block launching.
  useEffect(() => {
    if (!open || selected === 'blank') return
    const p5 = p5AgentForLaunchAgent(selected)
    if (!p5) return
    if (requestedConfigsRef.current.has(p5)) return
    requestedConfigsRef.current.add(p5)
    const gen = configGenRef.current
    setConfigLoading(true)
    void (async () => {
      try {
        const read = window.api?.agentConfigRead
        if (typeof read !== 'function') {
          if (configGenRef.current === gen) {
            setConfigs((prev) => ({ ...prev, [p5]: null }))
          }
          return
        }
        const raw = await read(p5)
        if (configGenRef.current !== gen) return
        setConfigs((prev) => ({ ...prev, [p5]: parseAgentConfigPayload(p5, raw) }))
      } catch {
        if (configGenRef.current !== gen) return
        setConfigs((prev) => ({ ...prev, [p5]: null }))
      } finally {
        if (configGenRef.current === gen) setConfigLoading(false)
      }
    })()
  }, [open, selected, requestId])

  // Apply remembered/default selection once per agent visit; a config read
  // landing later may refine it until the user touches a control.
  useEffect(() => {
    if (!open || !choices || selected === 'blank' || touchedSelectionRef.current) return
    const initial = resolveInitialSelection(choices, remembered[selected])
    setModelId(initial.model)
    setEffort(initial.effort)
  }, [open, selected, choices, remembered])

  const sortedRows = useMemo(() => sortLaunchAgentRows(rows), [rows])
  const visibleRows = useMemo(
    () => filterLaunchAgentRows(sortedRows, agentQuery),
    [sortedRows, agentQuery]
  )

  const filteredModels = useMemo(() => {
    if (!choices) return []
    return filterLaunchModels(choices.models, modelQuery)
  }, [choices, modelQuery])

  const efforts = useMemo(
    () => (choices ? effortOptionsForModel(choices, modelId) : []),
    [choices, modelId]
  )

  const selectedModel = useMemo(
    () => (choices && modelId ? choices.models.find((model) => model.id === modelId) : undefined),
    [choices, modelId]
  )

  const pickCwd = useCallback(async (): Promise<void> => {
    if (launchingRef.current) return
    try {
      const pick = window.api?.pickDirectory
      if (typeof pick !== 'function') return
      const dir = await pick()
      if (typeof dir === 'string' && dir.trim()) setCwd(dir)
    } catch {
      // Cancelled or failed native dialog keeps the previous directory.
    }
  }, [])

  const launchBlank = useCallback(async (): Promise<void> => {
    if (launchingRef.current) return
    launchingRef.current = true
    setLaunching(true)
    setLaunchingMode('terminal')
    try {
      await onLaunch(placement, undefined, 'terminal', cwd || undefined)
      closeLauncher()
    } catch (error) {
      message.error(errorText(error) || t('workspace.launcher.launchFailed'))
    } finally {
      launchingRef.current = false
      setLaunching(false)
      setLaunchingMode(null)
    }
  }, [onLaunch, placement, cwd, closeLauncher, message])

  const canLaunchBase =
    selected !== 'blank' &&
    canLaunchRow(selectedRow) &&
    selectedSpec !== undefined &&
    choices !== null &&
    !launching
  const canLaunchAgent = canLaunchBase
  const canLaunchChat = canLaunchBase && chatSupported

  const launchAgent = useCallback(async (mode: LaunchMode): Promise<void> => {
    if (launchingRef.current || selected === 'blank') return
    const row = selectedRow
    if (!row || !canLaunchRow(row)) return
    const isChat = mode === 'chat'
    if (isChat && !chatSupported) return
    const chatMode = isChat && chatSupported
    const thinking =
      chatMode && typeof effort === 'string' && thinkingOptions.includes(effort) ? effort : undefined
    const selection = buildAgentLaunchSelection({
      row,
      model: modelId,
      effort: row.spec.effortArg.kind === 'none' ? undefined : effort,
      chatSupported: chatMode,
      chatModelId: chatMode ? selectedModel?.chatId : undefined,
      thinking
    })
    if (!selection) {
      message.error(t('workspace.launcher.notInstalled'))
      return
    }
    launchingRef.current = true
    setLaunching(true)
    setLaunchingMode(mode)
    try {
      await onLaunch(placement, selection, isChat ? 'chat' : 'terminal', cwd || undefined)
      if (p5AgentForLaunchAgent(row.spec.id) !== 'mcode') {
        const rememberEffort = row.spec.effortArg.kind !== 'none' || thinkingOptions.length > 0
        const next = updateRememberedSelection(remembered, row.spec.id, {
          model: modelId ?? '',
          effort: rememberEffort ? effort : undefined
        })
        setRemembered(next)
        saveRememberedSelections(next)
      }
      closeLauncher()
    } catch (error) {
      message.error(errorText(error) || t('workspace.launcher.launchFailed'))
    } finally {
      launchingRef.current = false
      setLaunching(false)
      setLaunchingMode(null)
    }
  }, [selected, selectedRow, chatSupported, cwd, modelId, effort, thinkingOptions, selectedModel, remembered, onLaunch, placement, closeLauncher, message])

  const openAgentSettings = useCallback((): void => {
    closeLauncher()
    useWorkspaceModeStore.getState().setMode('usage')
    window.dispatchEvent(new CustomEvent(USAGE_OPEN_AGENTS_EVENT))
  }, [closeLauncher])

  const launchQuickShell = useCallback(
    async (shell: string | undefined): Promise<void> => {
      if (launchingRef.current) return
      launchingRef.current = true
      setLaunching(true)
      setLaunchingMode('terminal')
      try {
        if (typeof onQuickShell === 'function') await onQuickShell(shell)
        else await onLaunch(placement, undefined, 'terminal')
        closeLauncher()
      } catch (error) {
        message.error(errorText(error) || t('workspace.launcher.launchFailed'))
      } finally {
        launchingRef.current = false
        setLaunching(false)
        setLaunchingMode(null)
      }
    },
    [onQuickShell, onLaunch, placement, closeLauncher, message]
  )

  const openSshWorkspace = useCallback((): void => {
    if (launchingRef.current) return
    closeLauncher()
    useWorkspaceModeStore.getState().setMode('ssh')
    void (async () => {
      try {
        const list = await window.api.listConnections()
        if (!Array.isArray(list) || list.length === 0) {
          message.info(t('workspace.hint.sshFromList'))
        }
      } catch {
        message.info(t('workspace.hint.sshFromList'))
      }
    })()
  }, [closeLauncher, message])

  const runQuickAction = useCallback(
    (action: LauncherQuickAction): void => {
      if (launchingRef.current) return
      if (action.id === 'ssh') {
        openSshWorkspace()
        return
      }
      if (action.id === 'agent-settings') {
        openAgentSettings()
        return
      }
      void launchQuickShell(action.shell)
    },
    [openSshWorkspace, openAgentSettings, launchQuickShell]
  )

  const handleQuickRowKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.nativeEvent.isComposing || quickCount === 0) return
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault()
        const delta = event.key === 'ArrowLeft' ? -1 : 1
        const next = moveQuickActionIndex(quickCount, activeQuickIndex, delta)
        setActiveQuick(next)
        quickButtonRefs.current[next]?.focus()
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault()
        const next = event.key === 'Home' ? 0 : quickCount - 1
        setActiveQuick(next)
        quickButtonRefs.current[next]?.focus()
      }
    },
    [quickCount, activeQuickIndex]
  )

  const selectAgent = useCallback((row: LaunchAgentRow): void => {
    if (!canLaunchRow(row)) return
    touchedSelectionRef.current = false
    setSelected(row.spec.id)
    setModelQuery('')
    setModelId(undefined)
    setEffort(undefined)
    setConfigLoading(false)
  }, [])

  const selectBlank = useCallback((): void => {
    touchedSelectionRef.current = false
    setSelected('blank')
    setModelQuery('')
    setModelId(undefined)
    setEffort(undefined)
    setConfigLoading(false)
  }, [])

  const chooseModel = useCallback((id: string | undefined): void => {
    touchedSelectionRef.current = true
    setModelId(id)
    if (choices) {
      const nextEfforts = showThinking ? thinkingOptions : effortOptionsForModel(choices, id)
      setEffort((current) => (current && nextEfforts.includes(current) ? current : undefined))
    }
  }, [choices, showThinking, thinkingOptions])

  const chooseEffort = useCallback((value: string | undefined): void => {
    touchedSelectionRef.current = true
    setEffort(value)
  }, [])

  const restoreFocus = useCallback((): void => {
    const trigger = triggerRef.current
    if (trigger && document.contains(trigger)) {
      requestAnimationFrame(() => {
        if (document.contains(trigger)) trigger.focus()
      })
    }
  }, [])

  const handleClose = useCallback((): void => {
    if (launchingRef.current) return
    closeLauncher()
    restoreFocus()
  }, [closeLauncher, restoreFocus])

  const handleContainerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.nativeEvent.isComposing) return
      const target = event.target as HTMLElement | null
      const tag = target?.tagName ?? ''
      const onButton =
        typeof target?.closest === 'function' && target.closest('button') !== null
      if (event.key === 'Escape') {
        event.preventDefault()
        handleClose()
        return
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey) {
        if (onButton && !event.ctrlKey) return
        const action = launcherKeyAction(selected, chatSupported, event.ctrlKey)
        event.preventDefault()
        if (action === 'blank') void launchBlank()
        else if (action === 'chat') {
          if (canLaunchChat) void launchAgent('chat')
        } else if (canLaunchAgent) void launchAgent('terminal')
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (tag === 'TEXTAREA') return
        if (!choices || choices.models.length === 0) return
        const list = filteredModels.length > 0 ? filteredModels : choices.models
        const delta = event.key === 'ArrowDown' ? 1 : -1
        const next = moveModelSelection(list, modelId, delta)
        if (next !== undefined && next !== modelId) {
          event.preventDefault()
          chooseModel(next)
        }
      }
    },
    [launchBlank, handleClose, selected, chatSupported, canLaunchAgent, canLaunchChat, launchAgent, choices, filteredModels, modelId, chooseModel]
  )

  const statusText = (row: LaunchAgentRow): string => {
    if (row.state === 'installed') return t('workspace.launcher.installed')
    if (row.state === 'not-installed') return t('workspace.launcher.notInstalled')
    return detecting ? t('workspace.launcher.detecting') : t('workspace.launcher.unknown')
  }

  const renderRightPane = (): React.JSX.Element => {
    if (selected === 'blank' || !selectedSpec || !choices) {
      return (
        <div className="nt-launcher-pane is-blank">
          <div className="nt-launcher-pane-head">
            <span className="nt-launcher-pane-icon">
              <CodeOutlined />
            </span>
            <div>
              <div className="nt-launcher-pane-title">{t('workspace.launcher.blank')}</div>
              <div className="nt-launcher-pane-sub">{t('workspace.launcher.blankHint')}</div>
            </div>
          </div>
          <div className="nt-launcher-empty">{t('workspace.launcher.blankDesc')}</div>
        </div>
      )
    }

    const row = selectedRow
    const installed = canLaunchRow(row)
    return (
      <div className="nt-launcher-pane">
        <div className="nt-launcher-pane-head">
          <span className="nt-launcher-pane-icon">
            <LaunchAgentMark agentId={selectedSpec.id} name={selectedSpec.label} size={28} />
          </span>
          <div className="nt-launcher-pane-heading">
            <div className="nt-launcher-pane-title">{selectedSpec.label}</div>
            <div
              className={`nt-launcher-pane-sub nt-launcher-state is-${row?.state ?? 'unknown'}`}
            >
              {row ? statusText(row) : t('workspace.launcher.unknown')}
              {row?.commandPath ? (
                <span className="nt-launcher-command" title={row.commandPath}>
                  {row.commandPath}
                </span>
              ) : null}
            </div>
          </div>
          {row?.state === 'unknown' && (
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={detecting}
              onClick={() => void detect(true)}
            >
              {t('workspace.launcher.retry')}
            </Button>
          )}
        </div>

        {row?.state === 'not-installed' && (
          <div className="nt-launcher-notice is-muted">{t('workspace.launcher.notInstalledHint')}</div>
        )}
        {row?.state === 'unknown' && (
          <div className="nt-launcher-notice is-warning">
            <span>{t('workspace.launcher.unknownHint')}</span>
            <Button
              size="small"
              type="link"
              icon={<ReloadOutlined />}
              loading={detecting}
              onClick={() => void detect(true)}
            >
              {t('workspace.launcher.retry')}
            </Button>
          </div>
        )}

        {choices.configOnly ? (
          <div className="nt-launcher-configonly">
            <div className="nt-launcher-configonly-title">{t('workspace.launcher.configDefault')}</div>
            <div className="nt-launcher-configonly-value">
              {choices.configDefault ?? t('workspace.launcher.useDefaultModel')}
            </div>
            {choices.configVariant ? (
              <div className="nt-launcher-configonly-value">{choices.configVariant}</div>
            ) : null}
            <div className="nt-launcher-notice is-muted">{t('workspace.launcher.configHint')}</div>
            <Button size="small" icon={<SettingOutlined />} onClick={openAgentSettings}>
              {t('workspace.launcher.settings')}
            </Button>
          </div>
        ) : choices.models.length > 0 ? (
          <>
            <div className="nt-launcher-section-label">{t('workspace.launcher.modelLabel')}</div>
            <Input
              className="nt-launcher-search"
              prefix={<SearchOutlined />}
              placeholder={t('workspace.launcher.searchModels')}
              value={modelQuery}
              allowClear
              onChange={(e) => setModelQuery(e.target.value)}
            />
            <div className="nt-launcher-model-list" role="listbox" aria-label={t('workspace.launcher.modelLabel')}>
              <button
                type="button"
                className={`nt-launcher-model-row${modelId === undefined ? ' is-active' : ''}`}
                role="option"
                aria-selected={modelId === undefined}
                onClick={() => chooseModel(undefined)}
              >
                <span className="nt-launcher-check">{modelId === undefined ? <CheckOutlined /> : null}</span>
                <span className="nt-launcher-model-text">
                  <span className="nt-launcher-model-label">{t('workspace.launcher.useDefaultModel')}</span>
                </span>
              </button>
              {filteredModels.map((model) => (
                <button
                  key={model.id}
                  type="button"
                  className={`nt-launcher-model-row${modelId === model.id ? ' is-active' : ''}`}
                  role="option"
                  aria-selected={modelId === model.id}
                  onClick={() => chooseModel(model.id)}
                >
                  <span className="nt-launcher-check">
                    {modelId === model.id ? <CheckOutlined /> : null}
                  </span>
                  <span className="nt-launcher-model-text">
                    <span className="nt-launcher-model-label">{model.label}</span>
                    {model.label !== (model.chatId ?? model.id) ? (
                      <span className="nt-launcher-model-id">{model.chatId ?? model.id}</span>
                    ) : null}
                  </span>
                </button>
              ))}
              {filteredModels.length === 0 && (
                <div className="nt-launcher-empty">{t('workspace.launcher.noModels')}</div>
              )}
            </div>
          </>
        ) : (
          <div className="nt-launcher-empty">
            {configLoading ? t('workspace.launcher.loadingConfig') : t('workspace.launcher.useDefaultModel')}
            {configLoading ? null : (
              <div className="nt-launcher-empty-sub">{t('workspace.launcher.configHint')}</div>
            )}
            <Button size="small" icon={<SettingOutlined />} onClick={openAgentSettings}>
              {t('workspace.launcher.settings')}
            </Button>
          </div>
        )}

        {showThinking && (
          <div className="nt-launcher-effort">
            <div className="nt-launcher-section-label">{t('workspace.launcher.thinking')}</div>
            <div className="nt-launcher-effort-row" role="radiogroup" aria-label={t('workspace.launcher.thinking')}>
              <button
                type="button"
                className={`nt-launcher-chip${effort === undefined ? ' is-active' : ''}`}
                role="radio"
                aria-checked={effort === undefined}
                onClick={() => chooseEffort(undefined)}
              >
                {t('workspace.launcher.effortDefault')}
              </button>
              {thinkingOptions.map((level) => (
                <button
                  key={level}
                  type="button"
                  className={`nt-launcher-chip${effort === level ? ' is-active' : ''}`}
                  role="radio"
                  aria-checked={effort === level}
                  onClick={() => chooseEffort(level)}
                >
                  {level === 'off'
                    ? t('workspace.launcher.effortOff')
                    : level.charAt(0).toUpperCase() + level.slice(1)}
                </button>
              ))}
            </div>
          </div>
        )}

        {choices.showEffort && efforts.length > 0 && (
          <div className="nt-launcher-effort">
            <div className="nt-launcher-section-label">{t('workspace.launcher.effort')}</div>
            <div className="nt-launcher-effort-row" role="radiogroup" aria-label={t('workspace.launcher.effort')}>
              <button
                type="button"
                className={`nt-launcher-chip${effort === undefined ? ' is-active' : ''}`}
                role="radio"
                aria-checked={effort === undefined}
                onClick={() => chooseEffort(undefined)}
              >
                {t('workspace.launcher.effortDefault')}
              </button>
              {efforts.map((level) => (
                <button
                  key={level}
                  type="button"
                  className={`nt-launcher-chip${effort === level ? ' is-active' : ''}`}
                  role="radio"
                  aria-checked={effort === level}
                  onClick={() => chooseEffort(level)}
                >
                  {level === 'off' ? t('workspace.launcher.effortOff') : level}
                </button>
              ))}
            </div>
          </div>
        )}

      </div>
    )
  }

  const panelPlacement = useMemo(
    () => placeLauncherPanel(anchor, viewport),
    [anchor, viewport]
  )

  return (
    !open ? null : createPortal(
      <div
        ref={panelRef}
        className="nt-launcher-panel"
        role="dialog"
        aria-label={t('workspace.launcher.title')}
        style={{
          left: panelPlacement.left,
          top: panelPlacement.top,
          width: panelPlacement.width,
          height: panelPlacement.height
        }}
      >
        <div className="nt-launcher-header">
          <span className="nt-launcher-title">{t('workspace.launcher.title')}</span>
          <button
            type="button"
            className="nt-launcher-close"
            aria-label={t('common.close')}
            title={t('common.close')}
            onClick={handleClose}
          >
            <CloseOutlined />
          </button>
        </div>
        <div
          className="nt-launcher-quick-row"
          role="toolbar"
          aria-label={t('workspace.launcher.quickRowLabel')}
          onKeyDown={handleQuickRowKeyDown}
        >
          {quickActions.map((action, index) => {
            const label = t(action.labelKey)
            const isActive = index === activeQuickIndex
            const isTrailing = action.id === 'agent-settings'
            return (
              <Tooltip
                key={action.id}
                title={
                  <span className="nt-launcher-quick-tip">
                    <span>{label}</span>
                    <kbd>←/→</kbd>
                  </span>
                }
                placement="bottom"
              >
                <button
                  ref={(node) => {
                    quickButtonRefs.current[index] = node
                  }}
                  type="button"
                  className={`nt-launcher-quick-btn${isActive ? ' is-active' : ''}${
                    isTrailing ? ' is-trailing' : ''
                  }`}
                  aria-label={label}
                  data-quick-action={action.id}
                  tabIndex={isActive ? 0 : -1}
                  disabled={launching}
                  onFocus={() => setActiveQuick(index)}
                  onClick={() => runQuickAction(action)}
                >
                  {quickActionIcon(action)}
                </button>
              </Tooltip>
            )
          })}
        </div>
        <div
          className={`nt-launcher${selected === 'blank' ? ' is-blank' : ''}`}
          onKeyDown={handleContainerKeyDown}
        >
          <aside className="nt-launcher-rail">
            <Input
              ref={searchRef}
              className="nt-launcher-search"
              prefix={<SearchOutlined />}
              placeholder={t('workspace.launcher.searchAgents')}
              value={agentQuery}
              allowClear
              onChange={(e) => setAgentQuery(e.target.value)}
            />
            <div className="nt-launcher-agent-list">
              <button
                type="button"
                className={`nt-launcher-agent-row is-blank-row${selected === 'blank' ? ' is-active' : ''}`}
                onClick={selectBlank}
              >
                <span className="nt-launcher-agent-icon">
                  <CodeOutlined />
                </span>
                <span className="nt-launcher-agent-text">
                  <span className="nt-launcher-agent-label">{t('workspace.launcher.blank')}</span>
                </span>
                <RightOutlined className="nt-launcher-agent-chevron" />
              </button>
              {visibleRows.map((row) => {
                const enabled = canLaunchRow(row)
                const isActive = selected === row.spec.id
                const rowChatState = chatStateFor(row, chatCaps[row.spec.id])
                return (
                  <div
                    key={row.spec.id}
                    className={`nt-launcher-agent-wrap${isActive ? ' is-active' : ''}${
                      enabled ? '' : ' is-disabled'
                    }`}
                  >
                    <button
                      type="button"
                      className={`nt-launcher-agent-row${isActive ? ' is-active' : ''}`}
                      disabled={!enabled}
                      title={row.spec.label}
                      onClick={() => selectAgent(row)}
                    >
                      <span className="nt-launcher-agent-icon">
                        <LaunchAgentMark agentId={row.spec.id} name={row.spec.label} size={22} />
                      </span>
                      <span className="nt-launcher-agent-text">
                        <span className="nt-launcher-agent-label">{row.spec.label}</span>
                        {row.state === 'installed' && rowChatState !== 'hidden' ? (
                          <span className={`nt-launcher-agent-state nt-launcher-chat-state is-${rowChatState}`}>
                            {chatStateText(rowChatState)}
                          </span>
                        ) : (
                          <span className={`nt-launcher-agent-state is-${row.state}`}>
                            {statusText(row)}
                          </span>
                        )}
                      </span>
                      <RightOutlined className="nt-launcher-agent-chevron" />
                    </button>
                    {row.state === 'unknown' ? (
                      <Tooltip title={t('workspace.launcher.retry')}>
                        <button
                          type="button"
                          className="nt-launcher-retry"
                          aria-label={t('workspace.launcher.retry')}
                          disabled={detecting}
                          onClick={() => void detect(true)}
                        >
                          <ReloadOutlined spin={detecting} />
                        </button>
                      </Tooltip>
                    ) : null}
                  </div>
                )
              })}
              {visibleRows.length === 0 && (
                <div className="nt-launcher-empty">{t('workspace.launcher.noAgents')}</div>
              )}
            </div>
            {detectFailed && (
              <div className="nt-launcher-notice is-warning">
                <span>{t('workspace.launcher.detectFailed')}</span>
                <Button
                  size="small"
                  type="link"
                  icon={<ReloadOutlined />}
                  loading={detecting}
                  onClick={() => void detect(true)}
                >
                  {t('workspace.launcher.retry')}
                </Button>
              </div>
            )}
            <div className="nt-launcher-rail-footer">
              <Button type="text" size="small" icon={<SettingOutlined />} onClick={openAgentSettings}>
                {t('workspace.launcher.settings')}
              </Button>
            </div>
          </aside>

          <section className="nt-launcher-main">
            {renderRightPane()}
            <div className="nt-launcher-cwd">
              <div className="nt-launcher-section-label">{t('workspace.launcher.cwdLabel')}</div>
              <div className="nt-launcher-cwd-row">
                <Input
                  className="nt-launcher-cwd-input"
                  readOnly
                  value={cwd}
                  placeholder={defaultCwd || t('workspace.launcher.cwdHomeDefault')}
                  title={cwd || defaultCwd || t('workspace.launcher.cwdHomeDefault')}
                  aria-label={t('workspace.launcher.cwdLabel')}
                />
                <Button
                  icon={<FolderOpenOutlined />}
                  onClick={() => void pickCwd()}
                  disabled={launching}
                >
                  {t('workspace.launcher.cwdBrowse')}
                </Button>
                {cwd !== '' && (
                  <Button type="text" onClick={() => setCwd('')} disabled={launching}>
                    {t('workspace.launcher.cwdReset')}
                  </Button>
                )}
              </div>
            </div>
            <footer className="nt-launcher-footer">
              {selected === 'blank' ? (
                <span className="nt-launcher-footer-hint">{t('workspace.launcher.blankShortcut')}</span>
              ) : (
                <span className="nt-launcher-footer-hint" />
              )}
              <div className="nt-launcher-footer-actions">
                <Button
                  className="nt-launcher-btn-terminal"
                  icon={<CodeOutlined />}
                  loading={launching && launchingMode === 'terminal'}
                  disabled={selected !== 'blank' && !canLaunchAgent}
                  onClick={() =>
                    void (selected === 'blank' ? launchBlank() : launchAgent('terminal'))
                  }
                >
                  <span>{t('workspace.launcher.launchTerminal')}</span>
                  <kbd>Ctrl ↵</kbd>
                </Button>
                {selected !== 'blank' && chatSupported && (
                  <Button
                    type="primary"
                    className="nt-launcher-btn-chat"
                    icon={<MessageOutlined />}
                    loading={launching && launchingMode === 'chat'}
                    disabled={!canLaunchChat}
                    onClick={() => void launchAgent('chat')}
                  >
                    <span>{t('workspace.launcher.launchChat')}</span>
                    <kbd>↵</kbd>
                  </Button>
                )}
              </div>
            </footer>
          </section>
        </div>
      </div>,
      document.body
    )
  )
}
