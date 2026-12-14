import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

import {
  maskKey,
  orderEfforts,
  sameMembers,
  sameSequence
} from '../../shared/usage/agentConfig'
import type {
  AgentConfigPayload,
  AgentGlobals,
  AgentModel,
  AgentModelInput,
  AgentProvider,
  AgentProviderInput
} from '../../shared/usage/agentConfig'

/**
 * mcode（`~/.minimax/config.yaml`）读写。
 *
 * 文件里有两棵 provider 树，行为完全不同：
 *
 *   provider.*        托管/内置树。mcode 每次读取都会用官方预置重建，改它毫无
 *                     意义 —— 只读展示，供参考。
 *   custom_provider.* 用户的 BYOK 树：name / api / options.apiKey /
 *                     options.baseURL / models。这是可编辑面。
 *
 * 其余（`region`、`region_key_fingerprint`、`nexus`、`migrations`、
 * `minimax_api` …）原样带过：整份文档解析成一个对象，只改被寻址的子树。
 *
 * 实测往返：`yaml` 在 `singleQuote` 选项下重新序列化真实的 1155 行文件 100% 行
 * 字节一致 —— 不开它，文件里 `'@ai-sdk/anthropic'` 风格的引号每次写入都会被
 * 改成双引号。
 */

/** 保持 mcode 自身格式的序列化选项 */
const YAML_OPTIONS = { singleQuote: true } as const

/**
 * mcode 拒绝用户 provider 复用的键。来自 agent 源码的 `provider-key.ts`；
 * 撞上会让条目不可达而不只是难看，所以新键要避开。
 */
const RESERVED_PROVIDER_KEYS = new Set([
  'minimax',
  'minimax_api',
  'openai-codex',
  'provider',
  'custom_provider'
])

export interface McodeModelRecord {
  name?: unknown
  reasoning?: unknown
  attachment?: unknown
  tool_call?: unknown
  temperature?: unknown
  limit?: { context?: unknown; output?: unknown; input?: unknown }
  modalities?: { input?: unknown; output?: unknown }
  thinking?: { effortOptions?: unknown; defaultEffort?: unknown }
  thinking_config?: { mode?: unknown; default_value?: unknown }
  options?: { reasoningSummary?: unknown }
  [key: string]: unknown
}

export interface McodeProviderRecord {
  name?: unknown
  api?: unknown
  kind?: unknown
  enabled?: unknown
  npm?: unknown
  whitelist?: unknown
  model_order?: unknown
  options?: { apiKey?: unknown; baseURL?: unknown; authMode?: unknown; headers?: unknown }
  models?: Record<string, McodeModelRecord>
  [key: string]: unknown
}

export interface McodeDocument {
  defaultModel?: unknown
  defaultModelVariant?: unknown
  permissionMode?: unknown
  defaultModelThinking?: { effort?: unknown }
  provider?: Record<string, McodeProviderRecord>
  custom_provider?: Record<string, McodeProviderRecord>
  [key: string]: unknown
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** 解析 config.yaml；畸形输入抛解析器自己的错误 */
export function parseMcodeDocument(text: string): McodeDocument {
  const parsed = parseYaml(text)
  const record = asRecord(parsed)
  if (!record) throw new Error('config.yaml did not parse to a mapping')
  return record as McodeDocument
}

/** 用 mcode 兼容的格式序列化回 YAML 文本 */
export function serializeMcodeDocument(doc: McodeDocument): string {
  return stringifyYaml(doc as Record<string, unknown>, YAML_OPTIONS)
}

/**
 * 把一条 mcode 模型记录拆成行为标记与输入模态。
 *
 * mcode 原生就把两者分开（`tool_call` / `reasoning` 布尔与 `modalities.input`），
 * 所以这是投到共享 UI 词汇的直投 —— 写入路径再把布尔推导回来。
 */
function capabilitiesOf(record: McodeModelRecord): {
  capabilities: string[]
  inputModalities: string[]
} {
  const capabilities: string[] = []
  if (record.tool_call === true) capabilities.push('tool_use')
  const mode = str(asRecord(record.thinking_config)?.mode)
  if (mode === 'forced_on') capabilities.push('always_thinking')
  else if (mode === 'switchable' || record.reasoning === true) capabilities.push('thinking')

  const declared = strArray(asRecord(record.modalities)?.input)
  return { capabilities, inputModalities: declared.length > 0 ? declared : ['text'] }
}

function thinkingModeOf(record: McodeModelRecord): AgentModel['thinkingMode'] {
  const mode = str(asRecord(record.thinking_config)?.mode)
  if (mode === 'switchable' || mode === 'forced_on' || mode === 'forced_off' || mode === 'hidden') {
    return mode
  }
  return 'unknown'
}

function toModel(id: string, raw: McodeModelRecord): AgentModel {
  const limit = asRecord(raw.limit) ?? {}
  const thinking = asRecord(raw.thinking) ?? {}
  const { capabilities, inputModalities } = capabilitiesOf(raw)
  return {
    id,
    // mcode 直接按裸 id 键模型，所以 id 与 alias 重合。
    alias: id,
    model: id,
    displayName: str(raw.name) ?? id,
    // mcode 总会写 `name`，从文件读出的记录因此有值。
    displayNameExplicit: str(raw.name) !== undefined,
    providerId: '',
    contextLimit: num(limit.context),
    inputLimit: num(limit.input),
    outputLimit: num(limit.output),
    capabilities,
    inputModalities,
    supportEfforts: orderEfforts(strArray(thinking.effortOptions)),
    defaultEffort: str(thinking.defaultEffort),
    thinkingMode: thinkingModeOf(raw)
  }
}

function toProvider(
  id: string,
  raw: McodeProviderRecord,
  readOnly: boolean,
  readOnlyReason: string | undefined
): AgentProvider {
  const options = asRecord(raw.options) ?? {}
  const apiKey = str(options.apiKey)
  const models = asRecord(raw.models) ?? {}
  return {
    id,
    name: str(raw.name) ?? id,
    protocol: str(raw.api) ?? '',
    baseUrl: str(options.baseURL),
    hasKey: Boolean(apiKey),
    maskedKey: apiKey ? maskKey(apiKey) : undefined,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : undefined,
    readOnly,
    readOnlyReason,
    models: Object.entries(models).map(([mid, mraw]) =>
      toModel(mid, (asRecord(mraw) ?? {}) as McodeModelRecord)
    )
  }
}

/** 把 `custom_provider:<key>/<modelId>` 拆成两半 */
function splitDefaultModel(value: string): { providerKey: string; modelId: string } | null {
  const PREFIX = 'custom_provider:'
  if (!value.startsWith(PREFIX)) return null
  const rest = value.slice(PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return null
  return { providerKey: rest.slice(0, slash), modelId: rest.slice(slash + 1) }
}

/**
 * 从配置文本构建 IPC 载荷。
 *
 * 内置 `provider.*` 树包含在内，让 UI 展示 mcode 自己托管的内容，但标为只读：
 * 那些条目加载时由预置重建，改了会静默消失。
 */
export function readMcodePayload(
  text: string,
  configPath: string,
  cliAvailable: boolean
): AgentConfigPayload {
  const doc = parseMcodeDocument(text)
  const providers: AgentProvider[] = []

  for (const [id, raw] of Object.entries(asRecord(doc.provider) ?? {})) {
    providers.push(
      toProvider(
        id,
        (asRecord(raw) ?? {}) as McodeProviderRecord,
        true,
        '内置托管 provider：mcode 每次加载都会用官方预设重建它，修改不会保留'
      )
    )
  }

  const migrations = asRecord(doc.migrations)
  const migratedKeys = new Set<string>()
  if (migrations) {
    for (const entry of Object.values(migrations)) {
      const record = asRecord(asRecord(entry)?.providers)
      if (record) {
        for (const target of Object.values(record)) {
          if (typeof target === 'string') migratedKeys.add(target)
        }
      }
    }
  }

  for (const [id, raw] of Object.entries(asRecord(doc.custom_provider) ?? {})) {
    providers.push(
      toProvider(
        id,
        (asRecord(raw) ?? {}) as McodeProviderRecord,
        false,
        migratedKeys.has(id) ? '由内置 provider 迁移而来（migrations 记录）' : undefined
      )
    )
  }

  const globals: AgentGlobals = {
    defaultModel: str(doc.defaultModel),
    permissionMode: str(doc.permissionMode),
    defaultModelVariant: str(doc.defaultModelVariant)
  }

  return {
    agent: 'mcode',
    installed: true,
    configPath,
    revision: '',
    globals,
    providers,
    cliAvailable
  }
}

/** 单个 custom provider 的明文凭据，供揭示动作使用 */
export function revealMcodeKey(text: string, providerId: string): string | null {
  const doc = parseMcodeDocument(text)
  const record = asRecord(asRecord(doc.custom_provider)?.[providerId])
  if (!record) return null
  return str(asRecord(record.options)?.apiKey) ?? null
}

/** 单个 custom provider 的端点与凭据，供模型列表请求使用 */
export function readMcodeProviderEndpoint(
  text: string,
  providerId: string
): { baseUrl?: string; protocol: string; apiKey?: string } | null {
  const doc = parseMcodeDocument(text)
  const record = asRecord(asRecord(doc.custom_provider)?.[providerId])
  if (!record) return null
  const options = asRecord(record.options) ?? {}
  return {
    baseUrl: str(options.baseURL),
    protocol: str(record.api) ?? '',
    apiKey: str(options.apiKey)
  }
}

/**
 * 由显示名派生 provider 键，mcode 风格。
 *
 * ASCII 名变成小写 kebab；其它（中文、纯符号）回退 `provider-<6 hex>`。撞名与保留
 * 键加数字后缀。键一旦创建就不可变 —— 重命名会破坏每个 `defaultModel` 指针 ——
 * 所以只在创建时跑一次。
 */
export function deriveProviderKey(name: string, taken: Set<string>): string {
  const kebab = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const base = /^[a-z0-9][a-z0-9-]*$/.test(kebab)
    ? kebab
    : `provider-${Math.floor(Math.random() * 0xffffff)
        .toString(16)
        .padStart(6, '0')}`

  let candidate = RESERVED_PROVIDER_KEYS.has(base) ? `${base}-2` : base
  let suffix = 2
  while (taken.has(candidate) || RESERVED_PROVIDER_KEYS.has(candidate)) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  return candidate
}

/**
 * 把编辑器的字段折进一条 mcode 模型记录。
 *
 * 留 undefined 的字段保留记录原值。mcode 把一个概念铺在多个键上 —— `limit`、
 * `modalities`、三个布尔、两张独立 thinking 表 —— 这里负责让它们彼此一致
 * （声明 image 模态同时打开 `attachment`，`always_thinking` 强制
 * `thinking_config.mode`）。
 */
function applyModelFields(entry: McodeModelRecord, model: AgentModelInput): void {
  if (model.displayName !== undefined) entry.name = model.displayName || model.id
  else if (entry.name === undefined) entry.name = model.id

  if (model.contextLimit !== undefined || model.outputLimit !== undefined) {
    const limit = { ...(asRecord(entry.limit) ?? {}) }
    if (model.contextLimit !== undefined) {
      if (model.contextLimit > 0) limit.context = model.contextLimit
      else delete limit.context
    }
    if (model.outputLimit !== undefined) {
      if (model.outputLimit > 0) limit.output = model.outputLimit
      else delete limit.output
    }
    if (Object.keys(limit).length > 0) entry.limit = limit
    else delete entry.limit
  }

  if (model.inputModalities !== undefined) {
    const current = strArray(asRecord(entry.modalities)?.input)
    const nextModalities = model.inputModalities.length > 0 ? [...model.inputModalities] : ['text']
    if (!sameMembers(current, nextModalities)) {
      const modalities = { ...(asRecord(entry.modalities) ?? {}) }
      modalities.input = nextModalities
      if (!Array.isArray(modalities.output)) modalities.output = ['text']
      entry.modalities = modalities
      // `attachment` 是 mcode 表达「不止文本」的单一开关。
      entry.attachment = model.inputModalities.some((m) => m !== 'text')
    }
  }

  if (model.capabilities !== undefined) {
    const alwaysThinking = model.capabilities.includes('always_thinking')
    const anyThinking = alwaysThinking || model.capabilities.includes('thinking')
    entry.tool_call = model.capabilities.includes('tool_use')
    entry.reasoning = anyThinking

    const config = { ...(asRecord(entry.thinking_config) ?? {}) }
    const hadConfig = Object.keys(config).length > 0
    if (anyThinking) {
      config.mode = alwaysThinking ? 'forced_on' : 'switchable'
      // 只有原本完全没有 thinking_config 的记录才补默认值。给既有记录加一个
      // 用户没碰过的字段，会写进它本不该有的内容 —— 编辑只写变更。
      if (!hadConfig && config.default_value === undefined) config.default_value = 'true'
      entry.thinking_config = config
    } else if (hadConfig) {
      entry.thinking_config = { ...config, mode: 'forced_off' }
    }
  }

  if (model.supportEfforts !== undefined || model.defaultEffort !== undefined) {
    const thinking = { ...(asRecord(entry.thinking) ?? {}) }
    if (model.supportEfforts !== undefined) {
      const ladder = orderEfforts(model.supportEfforts)
      // 档位顺序有意义，未变但顺序不同的集合仍要重写 —— 这正是这里的目的。
      if (!sameSequence(strArray(thinking.effortOptions), ladder)) {
        if (ladder.length > 0) thinking.effortOptions = ladder
        else delete thinking.effortOptions
      }
    }
    if (model.defaultEffort !== undefined) {
      if (model.defaultEffort) thinking.defaultEffort = model.defaultEffort
      else delete thinking.defaultEffort
    }
    if (Object.keys(thinking).length > 0) entry.thinking = thinking
    else delete entry.thinking
  }
}

/**
 * 把一个 provider 的创建/更新应用到文档（原地修改）。
 *
 * `input.id` 是树键。`input.originalId` 存在且不同时条目被移动 —— mcode 的
 * `defaultModel` 指针在同一次处理里改写，移动不可能留下指向已消失键的 agent。
 */
export function applyMcodeProviderEdit(
  doc: McodeDocument,
  input: AgentProviderInput
): {
  /** provider 现在所在的键（可能与 input.originalId 不同） */
  providerKey: string
} {
  const tree = asRecord(doc.custom_provider) ?? {}
  doc.custom_provider = tree as Record<string, McodeProviderRecord>

  const fromKey = input.originalId
  const toKey = input.id
  const existing = (fromKey ? asRecord(tree[fromKey]) : null) ?? {}
  const next: McodeProviderRecord = { ...existing }

  next.name = input.name || str(existing.name) || toKey
  if (input.protocol) next.api = input.protocol
  if (input.enabled !== undefined) next.enabled = input.enabled
  else if (next.enabled === undefined) next.enabled = true
  if (next.kind === undefined) next.kind = 'custom'

  const options = { ...(asRecord(existing.options) ?? {}) }
  if (input.baseUrl) options.baseURL = input.baseUrl
  else delete options.baseURL
  if (options.authMode === undefined) options.authMode = 'api-key'

  // 凭据语义对齐 kimi 的 REST 契约，也是掩码读-改-写风险唯一可能咬人的地方：
  // 空串清除、undefined 保留、其它替换。掩码预览绝不能走到这里 —— 渲染层只发
  // 用户新输入的值。
  if (input.apiKey !== undefined) {
    if (input.apiKey === '') delete options.apiKey
    else options.apiKey = input.apiKey
  }
  next.options = options as McodeProviderRecord['options']

  const models = { ...(asRecord(existing.models) ?? {}) }
  // 重命名要移动的 id 先扣住，等移动本身执行。
  const keep = new Set<string>()
  for (const model of input.models) {
    keep.add(model.id)
    if (model.originalId && model.originalId !== model.id) keep.add(model.originalId)
  }
  for (const key of Object.keys(models)) if (!keep.has(key)) delete models[key]
  for (const model of input.models) {
    const from = model.originalId && model.originalId !== model.id ? model.originalId : null
    const current = asRecord(from ? models[from] : models[model.id])
    const entry: McodeModelRecord = current ? { ...current } : {}
    applyModelFields(entry, model)
    if (from) {
      delete models[from]
      // mcode 把默认模型写成 `custom_provider:<provider>/<id>`。
      const pointer = str(doc.defaultModel)
      if (pointer) {
        const split = splitDefaultModel(pointer)
        if (split && split.providerKey === input.id && split.modelId === from) {
          doc.defaultModel = `custom_provider:${input.id}/${model.id}`
        }
      }
    }
    models[model.id] = entry
  }
  next.models = models as Record<string, McodeModelRecord>

  if (fromKey && fromKey !== toKey) {
    delete tree[fromKey]
    // 指针跟随 provider 移动，默认模型才能继续解析。
    const current = str(doc.defaultModel)
    if (current) {
      const split = splitDefaultModel(current)
      if (split && split.providerKey === fromKey) {
        doc.defaultModel = `custom_provider:${toKey}/${split.modelId}`
      }
    }
  }
  tree[toKey] = next

  return { providerKey: toKey }
}

/**
 * 删除一个 custom provider 并清掉指向它的指针。
 *
 * `defaultModel` 指着一个已删除的键是值得防止的失败：mcode 会让每个新会话都从
 * 无法解析的模型开始。
 */
export function removeMcodeProvider(doc: McodeDocument, providerKey: string): void {
  const tree = asRecord(doc.custom_provider)
  if (tree) {
    delete tree[providerKey]
    doc.custom_provider = tree as Record<string, McodeProviderRecord>
  }

  const current = str(doc.defaultModel)
  if (current) {
    const split = splitDefaultModel(current)
    if (split && split.providerKey === providerKey) delete doc.defaultModel
  }

  const nexus = asRecord(doc.nexus)
  const nexusModel = asRecord(nexus?.model)
  const nexusProvider = str(nexusModel?.providerID)
  if (nexusModel && nexusProvider === `custom_provider:${providerKey}`) {
    // 删键而不是赋 undefined：YAML 序列化 undefined 会留下 `key:`（null），
    // 而这里要的是「没有这个指针」。
    delete nexusModel.providerID
    delete nexusModel.modelID
  }
}
