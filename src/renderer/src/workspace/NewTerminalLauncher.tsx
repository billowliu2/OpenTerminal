import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { App, Button, Input, Tooltip } from 'antd'
import {
  CheckOutlined,
  CloseOutlined,
  CodeOutlined,
  ReloadOutlined,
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
import { parseAgentConfigPayload, type AgentConfigPayload } from '@shared/usage/agentConfig'
import { LaunchAgentMark } from '../usage/logos'
import { useWorkspaceModeStore } from './workspaceModeStore'
import { useNewTerminalLauncherStore, type NewTerminalPlacement } from './newTerminalLauncherStore'
import { placeLauncherPanel, type LauncherViewport } from './newTerminalLauncherAnchor'
import {
  USAGE_OPEN_AGENTS_EVENT,
  buildAgentLaunchSelection,
  buildModelChoices,
  canLaunchRow,
  effortOptionsForModel,
  filterLaunchAgentRows,
  loadRememberedSelections,
  moveModelSelection,
  p5AgentForLaunchAgent,
  promptCheckForSpec,
  promptErrorKey,
  resolveInitialSelection,
  rowsFromDetections,
  saveRememberedSelections,
  sortLaunchAgentRows,
  updateRememberedSelection,
  type LaunchAgentRow,
  type LaunchDetectionLike,
  type LaunchModelChoices,
  type P5LaunchAgentId,
  type RememberedSelections
} from './newTerminalLauncherView'
import './newTerminalLauncher.css'

export interface NewTerminalLauncherProps {
  onLaunch: (placement: NewTerminalPlacement, launch?: AgentLaunchSelection) => Promise<void>
}

type SelectedTarget = 'blank' | LaunchAgentId
type ConfigResults = Partial<Record<P5LaunchAgentId, AgentConfigPayload | null>>

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim().slice(0, 300)
  if (typeof error === 'string' && error.trim()) return error.trim().slice(0, 300)
  return ''
}

export function NewTerminalLauncher({ onLaunch }: NewTerminalLauncherProps): React.JSX.Element | null {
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
  const [prompt, setPrompt] = useState('')
  const [launching, setLaunching] = useState(false)
  const [remembered, setRemembered] = useState<RememberedSelections>(() =>
    loadRememberedSelections()
  )

  const detectGenRef = useRef(0)
  const configGenRef = useRef(0)
  const requestedConfigsRef = useRef<Set<string>>(new Set())
  const touchedSelectionRef = useRef(false)
  const launchingRef = useRef(false)
  const wasOpenRef = useRef(false)
  const triggerRef = useRef<HTMLElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<InputRef>(null)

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
        return
      }
      const list: readonly LaunchDetectionLike[] = await run(force)
      if (gen !== detectGenRef.current) return
      setRows(rowsFromDetections(list))
      setDetectFailed(false)
    } catch {
      if (gen !== detectGenRef.current) return
      // A failed probe is `unknown` with a retry — never "not installed".
      setRows(rowsFromDetections([]))
      setDetectFailed(true)
    } finally {
      if (gen === detectGenRef.current) setDetecting(false)
    }
  }, [])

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
    setPrompt('')
    setModelId(undefined)
    setEffort(undefined)
    setLaunching(false)
    launchingRef.current = false
    setDetectFailed(false)
    setConfigs({})
    setConfigLoading(false)
    setRemembered(loadRememberedSelections())
    void detect(false)
    return () => {
      detectGenRef.current += 1
      configGenRef.current += 1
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

  const promptCheck = useMemo(() => {
    if (!selectedSpec) return { ok: true } as const
    return promptCheckForSpec(selectedSpec, prompt)
  }, [selectedSpec, prompt])
  const promptError = promptErrorKey(promptCheck)

  const launchBlank = useCallback(async (): Promise<void> => {
    if (launchingRef.current) return
    launchingRef.current = true
    setLaunching(true)
    try {
      await onLaunch(placement, undefined)
      closeLauncher()
    } catch (error) {
      message.error(errorText(error) || t('workspace.launcher.launchFailed'))
    } finally {
      launchingRef.current = false
      setLaunching(false)
    }
  }, [onLaunch, placement, closeLauncher, message])

  const canLaunchAgent =
    selected !== 'blank' &&
    canLaunchRow(selectedRow) &&
    selectedSpec !== undefined &&
    choices !== null &&
    !launching &&
    promptCheck.ok

  const launchAgent = useCallback(async (): Promise<void> => {
    if (launchingRef.current || selected === 'blank') return
    const row = selectedRow
    if (!row || !canLaunchRow(row)) return
    const check = promptCheckForSpec(row.spec, prompt)
    if (!check.ok) {
      message.error(t(promptErrorKey(check) ?? 'workspace.launcher.promptUnsupported'))
      return
    }
    const selection = buildAgentLaunchSelection({
      row,
      model: modelId,
      effort: row.spec.effortArg.kind === 'none' ? undefined : effort,
      prompt
    })
    if (!selection) {
      message.error(t('workspace.launcher.notInstalled'))
      return
    }
    launchingRef.current = true
    setLaunching(true)
    try {
      await onLaunch(placement, selection)
      if (p5AgentForLaunchAgent(row.spec.id) !== 'mcode') {
        const next = updateRememberedSelection(remembered, row.spec.id, {
          model: modelId ?? '',
          effort: row.spec.effortArg.kind === 'none' ? undefined : effort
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
    }
  }, [selected, selectedRow, prompt, modelId, effort, remembered, onLaunch, placement, closeLauncher, message])

  const openAgentSettings = useCallback((): void => {
    closeLauncher()
    useWorkspaceModeStore.getState().setMode('usage')
    window.dispatchEvent(new CustomEvent(USAGE_OPEN_AGENTS_EVENT))
  }, [closeLauncher])

  const selectAgent = useCallback((row: LaunchAgentRow): void => {
    if (!canLaunchRow(row)) return
    touchedSelectionRef.current = false
    setSelected(row.spec.id)
    setModelQuery('')
    setPrompt('')
    setModelId(undefined)
    setEffort(undefined)
    setConfigLoading(false)
  }, [])

  const selectBlank = useCallback((): void => {
    touchedSelectionRef.current = false
    setSelected('blank')
    setModelQuery('')
    setPrompt('')
    setModelId(undefined)
    setEffort(undefined)
    setConfigLoading(false)
  }, [])

  const chooseModel = useCallback((id: string | undefined): void => {
    touchedSelectionRef.current = true
    setModelId(id)
    if (choices) {
      const nextEfforts = effortOptionsForModel(choices, id)
      setEffort((current) => (current && nextEfforts.includes(current) ? current : undefined))
    }
  }, [choices])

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
      if (event.key === 'Enter' && event.ctrlKey) {
        event.preventDefault()
        void launchBlank()
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        handleClose()
        return
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey) {
        if (onButton) return
        event.preventDefault()
        if (selected === 'blank') void launchBlank()
        else if (canLaunchAgent) void launchAgent()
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
    [launchBlank, handleClose, selected, canLaunchAgent, launchAgent, choices, filteredModels, modelId, chooseModel]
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
                    {model.label !== model.id ? (
                      <span className="nt-launcher-model-id">{model.id}</span>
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

        {selectedSpec.promptMode === 'argv' && (
          <div className="nt-launcher-prompt">
            <div className="nt-launcher-section-label">{t('workspace.launcher.prompt')}</div>
            <Input.TextArea
              className="nt-launcher-prompt-input"
              placeholder={t('workspace.launcher.promptPlaceholder')}
              value={prompt}
              autoSize={{ minRows: 1, maxRows: 3 }}
              disabled={!installed}
              status={promptError ? 'error' : undefined}
              onChange={(e) => setPrompt(e.target.value)}
            />
            {promptError ? (
              <div className="nt-launcher-prompt-error" role="alert">
                {t(promptError)}
              </div>
            ) : (
              <div className="nt-launcher-prompt-hint">{t('workspace.launcher.promptHint')}</div>
            )}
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
              </button>
              {visibleRows.map((row) => {
                const enabled = canLaunchRow(row)
                const isActive = selected === row.spec.id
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
                        <span className={`nt-launcher-agent-state is-${row.state}`}>
                          {statusText(row)}
                        </span>
                      </span>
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
            <footer className="nt-launcher-footer">
              <span className="nt-launcher-footer-hint">{t('workspace.launcher.blankShortcut')}</span>
              <Button
                type="primary"
                loading={launching}
                disabled={selected !== 'blank' && !canLaunchAgent}
                onClick={() => void (selected === 'blank' ? launchBlank() : launchAgent())}
              >
                {t('workspace.launcher.launch')}
              </Button>
            </footer>
          </section>
        </div>
      </div>,
      document.body
    )
  )
}
