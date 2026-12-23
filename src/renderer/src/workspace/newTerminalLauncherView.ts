/**
 * New-terminal launcher view model.
 *
 * Pure logic loaded directly by `tests/new-terminal-launcher-view.mjs` through
 * Node's type stripping, so it stays free of React / antd / Electron. Runtime
 * imports are limited to import-free shared modules (`agentLaunch.ts` for the
 * 46-agent catalogue and `agentConfig.ts` for effort ordering). The explicit
 * `.ts` extensions are for Node's ESM resolver, and the `@ts-expect-error
 * TS5097` comments follow the convention for test-loaded modules.
 */

// @ts-expect-error TS5097 — explicit extension for Node's resolver
import { LAUNCH_AGENTS, validateLaunchPrompt } from '../../../shared/agentLaunch.ts'
import type {
  AgentLaunchSelection,
  LaunchAgentId,
  LaunchAgentSpec,
  LaunchModel
} from '../../../shared/agentLaunch.ts'
// @ts-expect-error TS5097 — explicit extension for Node's resolver
import { orderEfforts } from '../../../shared/usage/agentConfig.ts'
import type { AgentConfigPayload } from '../../../shared/usage/agentConfig.ts'
import {
  NATIVE_CHAT_AGENTS,
  chatModelIdFor,
  isNativeChatAgentId,
  validateAgentChatPrompt,
  type AgentChatCapability
// @ts-expect-error TS5097 — explicit extension for Node's resolver
} from '../../../shared/agentChat.ts'

/** localStorage slot holding per-agent model/effort choices (never prompts). */
export const LAST_SELECTION_KEY = 'ot.newTerminal.lastSelection'

/** Window event that asks the mounted UsageWorkspace to open its agents tab. */
export const USAGE_OPEN_AGENTS_EVENT = 'openterminal:usage:openAgents'

export type AgentDetectionState = 'installed' | 'not-installed' | 'unknown'

export interface LaunchDetectionLike {
  id: string
  state: AgentDetectionState
  commandPath?: string
  error?: string
}

function hasCommandPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/** One row of the left rail: always all 46 agents from the shared catalogue. */
export interface LaunchAgentRow {
  spec: LaunchAgentSpec
  state: AgentDetectionState
  installed: boolean
  commandPath?: string
  error?: string
}

/** Values remembered from the previous launch of a given agent. */
export interface RememberedSelection {
  /** '' explicitly means "use the CLI default model"; absent means no opinion. */
  model?: string
  effort?: string
}

/** Map of agent id -> remembered model/effort (never prompts). */
export type RememberedSelections = Record<string, RememberedSelection>

/** P5 configuration agent backing each P5-driven launch agent. */
export type P5LaunchAgentId = 'kimi' | 'opencode' | 'mcode'

export interface LaunchModelChoices {
  models: LaunchModel[]
  defaultModel?: string
  /** True when the agent accepts a model argument and has options to pick. */
  selectable: boolean
  /** True for config-only CLIs (MiniMax Code): never pretend to select model/effort. */
  configOnly: boolean
  /** Default model read from the P5 config, shown read-only for config-only CLIs. */
  configDefault?: string
  /** Default variant/effort recorded in the P5 config, read-only. */
  configVariant?: string
  /** True when the selected model's efforts row may be shown. */
  showEffort: boolean
  p5Agent: P5LaunchAgentId | null
  source: 'static' | 'p5-config' | 'none'
}

export interface ResolvedSelection {
  model?: string
  effort?: string
}

/** Which P5 config backs a launch agent (null = not P5-driven). */
export function p5AgentForLaunchAgent(id: string): P5LaunchAgentId | null {
  if (id === 'kimi') return 'kimi'
  if (id === 'opencode') return 'opencode'
  if (id === 'minimax-code') return 'mcode'
  return null
}

/** Normalize the detection IPC result into all rows; missing entries become unknown. */
export function rowsFromDetections(
  detections: readonly LaunchDetectionLike[] | null | undefined,
  specs: readonly LaunchAgentSpec[] = LAUNCH_AGENTS
): LaunchAgentRow[] {
  const byId = new Map<string, LaunchDetectionLike>()
  if (Array.isArray(detections)) {
    for (const entry of detections) {
      if (entry && typeof entry.id === 'string') byId.set(entry.id, entry)
    }
  }
  return specs.map((spec) => {
    const detected = byId.get(spec.id)
    const rawState: AgentDetectionState =
      detected?.state === 'installed' ||
      detected?.state === 'not-installed' ||
      detected?.state === 'unknown'
        ? detected.state
        : 'unknown'
    const commandPath = hasCommandPath(detected?.commandPath)
      ? detected.commandPath.trim()
      : undefined
    const state: AgentDetectionState =
      rawState === 'installed' && commandPath ? 'installed' : rawState === 'installed' ? 'unknown' : rawState
    const installed = state === 'installed' && commandPath !== undefined
    const error = typeof detected?.error === 'string' && detected.error ? detected.error : undefined
    return {
      spec,
      state,
      installed,
      ...(commandPath ? { commandPath } : {}),
      ...(error ? { error } : {})
    }
  })
}

/** Stable sort: installed agents first, everything else keeps catalogue order. */
export function sortLaunchAgentRows(rows: readonly LaunchAgentRow[]): LaunchAgentRow[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const aRank = a.row.installed ? 0 : 1
      const bRank = b.row.installed ? 0 : 1
      if (aRank !== bRank) return aRank - bRank
      return a.index - b.index
    })
    .map((entry) => entry.row)
}

/** Filter agents by label or id (case-insensitive substring). */
export function filterLaunchAgentRows(
  rows: readonly LaunchAgentRow[],
  query: string
): LaunchAgentRow[] {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (!needle) return [...rows]
  return rows.filter((row) => {
    const label = (row.spec.label ?? '').toLowerCase()
    const id = (row.spec.id ?? '').toLowerCase()
    return label.includes(needle) || id.includes(needle)
  })
}

function dedupeModels(models: LaunchModel[]): LaunchModel[] {
  const seen = new Set<string>()
  const out: LaunchModel[] = []
  for (const model of models) {
    if (!model || typeof model.id !== 'string' || model.id === '') continue
    if (seen.has(model.id)) continue
    seen.add(model.id)
    const chatId = typeof model.chatId === 'string' && model.chatId ? model.chatId : undefined
    out.push({
      id: model.id,
      label: model.label || model.id,
      efforts: Array.isArray(model.efforts) ? [...model.efforts] : [],
      ...(chatId ? { chatId } : {})
    })
  }
  return out
}

function configModelsKimi(raw: AgentConfigPayload | null | undefined): LaunchModel[] {
  if (!raw || !Array.isArray(raw.providers)) return []
  const out: LaunchModel[] = []
  for (const provider of raw.providers) {
    if (!provider || !Array.isArray(provider.models)) continue
    const providerName = provider.name || provider.id
    for (const model of provider.models) {
      if (!model) continue
      const alias = typeof model.alias === 'string' && model.alias ? model.alias : model.id
      if (!alias) continue
      const label =
        (typeof model.displayName === 'string' && model.displayName) ||
        (typeof model.alias === 'string' && model.alias) ||
        model.id
      const chatId = chatModelIdFor(
        typeof providerName === 'string' ? providerName : undefined,
        alias
      )
      out.push({ id: alias, label, efforts: [], ...(chatId ? { chatId } : {}) })
    }
  }
  return dedupeModels(out)
}

function configModelsOpencode(raw: AgentConfigPayload | null | undefined): LaunchModel[] {
  if (!raw || !Array.isArray(raw.providers)) return []
  const out: LaunchModel[] = []
  for (const provider of raw.providers) {
    if (!provider || !Array.isArray(provider.models)) continue
    const providerName = provider.name || provider.id
    for (const model of provider.models) {
      if (!model || !provider.id || !model.id) continue
      const id = `${provider.id}/${model.id}`
      const modelLabel = model.displayName || model.id
      out.push({
        id,
        label: providerName && providerName !== modelLabel ? `${providerName} / ${modelLabel}` : modelLabel,
        efforts: orderEfforts(Array.isArray(model.supportEfforts) ? model.supportEfforts : [])
      })
    }
  }
  return dedupeModels(out)
}

function normalizeMcodeDefault(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const PREFIX = 'custom_provider:'
  return trimmed.startsWith(PREFIX) ? trimmed.slice(PREFIX.length) : trimmed
}

function pickValidDefault(
  candidate: string | undefined,
  models: readonly LaunchModel[]
): string | undefined {
  if (typeof candidate !== 'string' || candidate === '') return undefined
  return models.some((model) => model.id === candidate) ? candidate : undefined
}

/**
 * Choose the models presented for one agent.
 *
 * - kimi: P5 config models; ids are config aliases (the value `-m` accepts), no effort.
 * - opencode: P5 config models; ids are `providerId/model.id`, no effort arg.
 * - minimax-code: config-only; no model/effort argv, so only the config default is shown.
 * - static specs: `spec.models` and `spec.defaultModel`.
 * - everything else: no model list ("use the CLI default model").
 *
 * When a P5 read failed or yielded no models, the static seeds are the fallback.
 */
export function buildModelChoices(
  spec: LaunchAgentSpec,
  rawConfig: AgentConfigPayload | null | undefined
): LaunchModelChoices {
  const p5Agent = p5AgentForLaunchAgent(spec.id)

  if (p5Agent === 'mcode') {
    return {
      models: [],
      selectable: false,
      configOnly: true,
      ...(rawConfig
        ? {
            ...(normalizeMcodeDefault(rawConfig.globals?.defaultModel)
              ? { configDefault: normalizeMcodeDefault(rawConfig.globals?.defaultModel) }
              : {}),
            ...(rawConfig.globals?.defaultModelVariant
              ? { configVariant: rawConfig.globals.defaultModelVariant }
              : {})
          }
        : {}),
      showEffort: false,
      p5Agent,
      source: rawConfig ? 'p5-config' : 'none'
    }
  }

  if (p5Agent === 'kimi' || p5Agent === 'opencode') {
    const configModels =
      p5Agent === 'kimi' ? configModelsKimi(rawConfig) : configModelsOpencode(rawConfig)
    if (rawConfig && configModels.length > 0) {
      const defaultModel = pickValidDefault(rawConfig.globals?.defaultModel, configModels)
      return {
        models: configModels,
        ...(defaultModel ? { defaultModel } : {}),
        selectable: spec.modelArg.kind !== 'none',
        configOnly: false,
        showEffort: false,
        p5Agent,
        source: 'p5-config'
      }
    }
    // Read failure / empty config: fall back to static seeds (kimi/opencode have none).
    const fallback = dedupeModels(spec.models)
    const fallbackDefault = pickValidDefault(spec.defaultModel, fallback)
    return {
      models: fallback,
      ...(fallbackDefault ? { defaultModel: fallbackDefault } : {}),
      selectable: spec.modelArg.kind !== 'none' && fallback.length > 0,
      configOnly: false,
      showEffort: false,
      p5Agent,
      source: fallback.length > 0 ? 'static' : 'none'
    }
  }

  const models = dedupeModels(spec.models)
  const defaultModel = pickValidDefault(spec.defaultModel, models)
  const effortArg = spec.effortArg.kind !== 'none'
  return {
    models,
    ...(defaultModel ? { defaultModel } : {}),
    selectable: spec.modelArg.kind !== 'none' && models.length > 0,
    configOnly: false,
    showEffort: effortArg && models.some((model) => model.efforts.length > 0),
    p5Agent: null,
    source: models.length > 0 ? 'static' : 'none'
  }
}

/** Effort options for a model (empty when the agent has no effort arg). */
export function effortOptionsForModel(
  choices: LaunchModelChoices,
  modelId: string | undefined
): string[] {
  if (!choices.showEffort || choices.models.length === 0) return []
  const model = choices.models.find((entry) => entry.id === modelId)
  if (!model || model.efforts.length === 0) return []
  return orderEfforts(model.efforts)
}

function validText(value: unknown, max: number, allowEmpty: boolean): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value === '') return allowEmpty ? '' : undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) return undefined
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return undefined
  return trimmed
}

/** Clone a remembered map, keeping only valid agent ids and model/effort fields. */
export function sanitizeRememberedSelections(raw: unknown): RememberedSelections {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const known = new Set<string>(LAUNCH_AGENTS.map((spec) => spec.id))
  const out: RememberedSelections = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!known.has(id)) continue
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const model = validText(record.model, 256, true)
    const effort = validText(record.effort, 128, false)
    // prompt is deliberately never read or stored
    if (model === undefined && effort === undefined) continue
    const entry: RememberedSelection = {}
    if (model !== undefined) entry.model = model
    if (effort !== undefined) entry.effort = effort
    out[id] = entry
  }
  return out
}

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** Read remembered choices from localStorage; malformed JSON yields an empty map. */
export function loadRememberedSelections(storage?: StorageLike | null): RememberedSelections {
  try {
    const store =
      storage === undefined
        ? typeof window !== 'undefined' && window.localStorage
          ? window.localStorage
          : null
        : storage
    if (!store) return {}
    const raw = store.getItem(LAST_SELECTION_KEY)
    if (!raw) return {}
    return sanitizeRememberedSelections(JSON.parse(raw))
  } catch {
    return {}
  }
}

/** Persist remembered choices; failures are swallowed (localStorage may be unavailable). */
export function saveRememberedSelections(
  selections: RememberedSelections,
  storage?: StorageLike | null
): void {
  try {
    const store =
      storage === undefined
        ? typeof window !== 'undefined' && window.localStorage
          ? window.localStorage
          : null
        : storage
    if (!store) return
    const clean = sanitizeRememberedSelections(selections)
    // Never write prompts: sanitize already strips everything but model/effort.
    store.setItem(LAST_SELECTION_KEY, JSON.stringify(clean))
  } catch {
    // ignore quota / privacy-mode failures
  }
}

/** Return a new map with one agent's remembered model/effort replaced. */
export function updateRememberedSelection(
  selections: RememberedSelections,
  agentId: string,
  selection: RememberedSelection
): RememberedSelections {
  const next: RememberedSelections = { ...selections }
  const model = validText(selection.model, 256, true)
  const effort = validText(selection.effort, 128, false)
  if (model === undefined && effort === undefined) {
    delete next[agentId]
    return next
  }
  const entry: RememberedSelection = {}
  if (model !== undefined) entry.model = model
  if (effort !== undefined) entry.effort = effort
  next[agentId] = entry
  return sanitizeRememberedSelections(next)
}

/**
 * Resolve the initial model/effort for one agent.
 *
 * Priority: remembered choice > P5 config default / static seed default >
 * "use CLI default" (no model argument).
 */
export function resolveInitialSelection(
  choices: LaunchModelChoices,
  remembered: RememberedSelection | undefined
): ResolvedSelection {
  if (choices.configOnly) return {}
  const ids = new Set(choices.models.map((model) => model.id))
  const pickDefault = (): string | undefined =>
    choices.defaultModel && ids.has(choices.defaultModel) ? choices.defaultModel : undefined
  const thinkingOptions: readonly string[] =
    choices.p5Agent === 'kimi' ? NATIVE_CHAT_AGENTS.kimi.thinkingOptions : []
  const rememberedAllowed = (allowed: readonly string[]): string | undefined =>
    remembered?.effort && allowed.includes(remembered.effort) ? remembered.effort : undefined

  let model: string | undefined
  if (remembered && Object.prototype.hasOwnProperty.call(remembered, 'model')) {
    if (remembered.model === '') model = undefined
    else if (typeof remembered.model === 'string' && ids.has(remembered.model)) model = remembered.model
    else model = pickDefault()
  } else {
    model = pickDefault()
  }

  if (model === undefined) {
    const thinking = rememberedAllowed(thinkingOptions)
    return thinking ? { effort: thinking } : {}
  }

  if (thinkingOptions.length > 0) {
    const thinking = rememberedAllowed(thinkingOptions)
    return thinking ? { model, effort: thinking } : { model }
  }
  const efforts = effortOptionsForModel(choices, model)
  const effort = rememberedAllowed(efforts)
  return effort ? { model, effort } : { model }
}

/** Move a model selection with Up/Down arrows; wraps around the list. */
export function moveModelSelection(
  models: readonly LaunchModel[],
  currentId: string | undefined,
  delta: number
): string | undefined {
  if (!Array.isArray(models) || models.length === 0) return currentId
  const step = delta < 0 ? -1 : 1
  const currentIndex = currentId === undefined ? -1 : models.findIndex((m) => m.id === currentId)
  if (currentIndex < 0) return step > 0 ? models[0].id : models[models.length - 1].id
  const nextIndex = (currentIndex + step + models.length) % models.length
  return models[nextIndex].id
}

/** Move the agent selection with Up/Down arrows among installed rows (wraps). */
export function moveAgentSelection(
  rows: readonly LaunchAgentRow[],
  currentIndex: number,
  delta: number
): number {
  const enabled: number[] = []
  rows.forEach((row, index) => {
    if (row.installed) enabled.push(index)
  })
  if (enabled.length === 0) return -1
  const step = delta < 0 ? -1 : 1
  const pos = enabled.indexOf(currentIndex)
  if (pos < 0) return step > 0 ? enabled[0] : enabled[enabled.length - 1]
  const nextPos = (pos + step + enabled.length) % enabled.length
  return enabled[nextPos]
}

export function canLaunchRow(row: LaunchAgentRow | undefined): boolean {
  return Boolean(
    row &&
      row.state === 'installed' &&
      row.installed &&
      hasCommandPath(row.commandPath)
  )
}

export interface PromptCheck {
  ok: boolean
  reason?: 'not-string' | 'multiline' | 'control-characters' | 'too-long' | 'unsupported'
  value?: string
}

export type PromptRule = 'argv' | 'chat' | 'none'

/**
 * Which prompt editor a row gets: argv agents keep the single-line argv rule,
 * agents that can launch a native chat take the multi-line chat rule, and
 * everything else hides the prompt box.
 */
export function promptRuleFor(spec: LaunchAgentSpec, chatSupported: boolean): PromptRule {
  if (spec.promptMode === 'argv') return 'argv'
  return chatSupported ? 'chat' : 'none'
}

/** Validate the prompt input against the spec's prompt mode. */
export function promptCheckForSpec(
  spec: LaunchAgentSpec,
  prompt: string,
  chatSupported = false
): PromptCheck {
  const rule = promptRuleFor(spec, chatSupported)
  if (rule === 'none') return { ok: true }
  if (rule === 'argv') {
    const result = validateLaunchPrompt(prompt)
    if (!result.ok) return { ok: false, reason: result.reason }
    return { ok: true, value: result.value }
  }
  if (typeof prompt !== 'string') return { ok: false, reason: 'not-string' }
  if (prompt.trim() === '') return { ok: true }
  const result = validateAgentChatPrompt(prompt)
  if (!result.ok) {
    if (result.reason === 'too-long') return { ok: false, reason: 'too-long' }
    if (result.reason === 'control-characters') return { ok: false, reason: 'control-characters' }
    return { ok: false, reason: 'not-string' }
  }
  return { ok: true, value: result.value }
}

/** Translation key for a prompt validation failure (null when valid). */
export function promptErrorKey(check: PromptCheck): string | null {
  if (check.ok) return null
  if (check.reason === 'multiline') return 'workspace.launcher.promptMultiline'
  if (check.reason === 'too-long') return 'workspace.launcher.promptTooLong'
  if (check.reason === 'control-characters') return 'workspace.launcher.promptControl'
  return 'workspace.launcher.promptUnsupported'
}

export type LauncherChatState = 'supported' | 'needs-update' | 'unsupported' | 'unknown' | 'hidden'

/** Chat state of one agent row for the launcher's status text and buttons. */
export function chatStateFor(
  row: LaunchAgentRow | undefined,
  capability?: AgentChatCapability
): LauncherChatState {
  if (!row || !canLaunchRow(row)) return 'hidden'
  if (capability && capability.id === row.spec.id) return capability.state
  return isNativeChatAgentId(row.spec.id) ? 'unknown' : 'unsupported'
}

/** True when the row can launch a native chat (probe still pending counts). */
export function chatSupportedByState(state: LauncherChatState): boolean {
  return state === 'supported' || state === 'unknown'
}

/** Thinking-strength options for the row in chat mode (empty = no thinking bar). */
export function thinkingOptionsFor(spec: LaunchAgentSpec, chatSupported: boolean): string[] {
  if (!chatSupported || !isNativeChatAgentId(spec.id)) return []
  return [...NATIVE_CHAT_AGENTS[spec.id].thinkingOptions]
}

/**
 * What Enter/Ctrl+Enter should do: blank terminal when no agent is selected,
 * Ctrl+Enter always launches the terminal, plain Enter launches chat when the
 * selected agent supports it (otherwise terminal).
 */
export function launcherKeyAction(
  selected: string | null | undefined,
  chatSupported: boolean,
  ctrl: boolean
): 'blank' | 'terminal' | 'chat' {
  if (!selected || selected === 'blank') return 'blank'
  if (ctrl) return 'terminal'
  return chatSupported ? 'chat' : 'terminal'
}

/**
 * Build the selection passed to `addTerminal`. Returns null when the agent
 * cannot be launched (not installed, missing command path, invalid prompt).
 */
export function buildAgentLaunchSelection(input: {
  row: LaunchAgentRow
  model?: string
  effort?: string
  prompt?: string
  chatSupported?: boolean
  chatModelId?: string
  thinking?: string
}): AgentLaunchSelection | null {
  const { row } = input
  if (!canLaunchRow(row)) return null
  const commandPath = row.commandPath?.trim()
  if (!hasCommandPath(commandPath)) return null
  const chatSupported = input.chatSupported === true
  const rule = promptRuleFor(row.spec, chatSupported)
  const selection: AgentLaunchSelection = { agentId: row.spec.id, commandPath }
  if (
    row.spec.modelArg.kind !== 'none' &&
    typeof input.model === 'string' &&
    input.model !== ''
  ) {
    selection.model = input.model
  }
  if (row.spec.effortArg.kind !== 'none' && typeof input.effort === 'string' && input.effort !== '') {
    selection.effort = input.effort
  }
  if (rule === 'argv') {
    const prompt = typeof input.prompt === 'string' ? input.prompt : ''
    if (prompt !== '') {
      const check = promptCheckForSpec(row.spec, prompt, chatSupported)
      if (!check.ok) return null
      if (check.value) selection.prompt = check.value
    }
  } else if (rule === 'chat') {
    const prompt = typeof input.prompt === 'string' ? input.prompt : ''
    if (prompt.trim() !== '') {
      const check = promptCheckForSpec(row.spec, prompt, true)
      if (!check.ok) return null
      if (check.value) selection.prompt = check.value
    }
    if (
      typeof input.chatModelId === 'string' &&
      input.chatModelId.trim() !== '' &&
      input.chatModelId.length <= 256 &&
      !/[\x00-\x1f\x7f]/.test(input.chatModelId)
    ) {
      selection.chatModelId = input.chatModelId.trim()
    }
    if (isNativeChatAgentId(row.spec.id)) {
      const allowed = NATIVE_CHAT_AGENTS[row.spec.id].thinkingOptions
      if (typeof input.thinking === 'string' && allowed.includes(input.thinking)) {
        selection.thinking = input.thinking
      }
    }
  }
  return selection
}


const CHAT_CAPABILITY_STATES = new Set(['supported', 'needs-update', 'unsupported', 'unknown'])

/** Narrow the IPC capability list to well-formed entries; malformed payloads are ignored. */
export function normalizeChatCapabilities(raw: unknown): AgentChatCapability[] {
  if (!Array.isArray(raw)) return []
  const out: AgentChatCapability[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string' || !isLaunchAgentId(rec.id)) continue
    if (typeof rec.state !== 'string' || !CHAT_CAPABILITY_STATES.has(rec.state)) continue
    const entry: AgentChatCapability = {
      id: rec.id,
      state: rec.state as AgentChatCapability['state']
    }
    if (typeof rec.version === 'string' && rec.version) entry.version = rec.version
    if (typeof rec.detail === 'string' && rec.detail) entry.detail = rec.detail
    out.push(entry)
  }
  return out
}

export function isLaunchAgentId(value: unknown): value is LaunchAgentId {
  return typeof value === 'string' && LAUNCH_AGENTS.some((spec) => spec.id === value)
}
