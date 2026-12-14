import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'

import {
  maskKey,
  MODALITY_CAPABILITIES,
  orderEfforts,
  sameMembers,
  sameSequence
} from '../../shared/usage/agentConfig'
import type {
  AgentConfigPayload,
  AgentGlobals,
  AgentModel,
  AgentProvider,
  AgentProviderInput
} from '../../shared/usage/agentConfig'

/**
 * kimi（`~/.kimi-code/config.toml`）读写。
 *
 * 文件是扁平的 TOML，本功能触碰三段：
 *
 *   [providers.<name>]          type / base_url / api_key / custom_headers
 *   [models."<provider>/<id>"]  每个模型别名一条记录
 *   default_model / default_provider / default_permission_mode（顶层）
 *
 * 其余（`[experimental]`、`[[hooks]]`、`[thinking]`、`[model_overrides]`）原样
 * 带过：整份文档解析成一个对象，只改被寻址的子树，未知键因此天然保留。
 *
 * 实测往返：`smol-toml` 重新序列化真实的 591 行文件 100% 行字节一致，所以一次
 * 编辑呈现为一行 diff。
 */

/** 本模块理解的 config.toml 局部形状 */
interface KimiModelRecord {
  model?: unknown
  provider?: unknown
  display_name?: unknown
  max_context_size?: unknown
  max_input_size?: unknown
  max_output_size?: unknown
  capabilities?: unknown
  support_efforts?: unknown
  default_effort?: unknown
  off_effort?: unknown
  reasoning_key?: unknown
  [key: string]: unknown
}

interface KimiProviderRecord {
  type?: unknown
  base_url?: unknown
  api_key?: unknown
  api_key_env?: unknown
  custom_headers?: unknown
  [key: string]: unknown
}

export interface KimiDocument {
  default_model?: unknown
  default_provider?: unknown
  default_permission_mode?: unknown
  providers?: Record<string, KimiProviderRecord>
  models?: Record<string, KimiModelRecord>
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

/** 解析 config.toml；畸形输入抛解析器自己的错误 */
export function parseKimiDocument(text: string): KimiDocument {
  const parsed = parseToml(text)
  const record = asRecord(parsed)
  if (!record) throw new Error('config.toml did not parse to a table')
  return record as KimiDocument
}

/** 文档序列化回 TOML 文本 */
export function serializeKimiDocument(doc: KimiDocument): string {
  return stringifyToml(doc as Record<string, unknown>)
}

/**
 * 由 kimi 的能力位推导思考模式。
 *
 * kimi 没有显式 `thinking_config.mode`；同样的三种状态由 `capabilities` 加
 * 是否存在档位列表表达。
 */
function thinkingModeOf(
  capabilities: string[],
  supportEfforts: string[]
): AgentModel['thinkingMode'] {
  if (capabilities.includes('always_thinking')) return 'forced_on'
  if (capabilities.includes('thinking')) return supportEfforts.length > 0 ? 'switchable' : 'forced_on'
  if (supportEfforts.length > 0) return 'switchable'
  return 'forced_off'
}

/** 模态标记 → kimi 存储的能力位 */
const MODALITY_TO_CAPABILITY: Record<string, string> = {
  image: 'image_in',
  video: 'video_in',
  audio: 'audio_in'
}

/**
 * 把 kimi 的单个 `capabilities` 数组拆成模态与行为。
 *
 * `text` 是隐含的而非声明式的，所以模态列表里恒存在，即使数组只字未提输入种类。
 */
function splitCapabilities(rawCapabilities: string[]): {
  capabilities: string[]
  inputModalities: string[]
} {
  const inputModalities = ['text']
  const capabilities: string[] = []
  for (const flag of rawCapabilities) {
    const modality = MODALITY_CAPABILITIES[flag]
    if (modality) inputModalities.push(modality)
    else capabilities.push(flag)
  }
  return { capabilities, inputModalities }
}

/** 两个列表合回文件存储的单个数组 */
function joinCapabilities(inputModalities: string[], capabilities: string[]): string[] {
  const out: string[] = []
  for (const modality of inputModalities) {
    const flag = MODALITY_TO_CAPABILITY[modality]
    if (flag) out.push(flag)
  }
  for (const capability of capabilities) if (!out.includes(capability)) out.push(capability)
  return out
}

function toModel(key: string, raw: KimiModelRecord, providerId: string): AgentModel {
  const { capabilities, inputModalities } = splitCapabilities(strArray(raw.capabilities))
  // 存成数组，所以顺序就是 UI 与 agent 展示的档位阶梯。
  const supportEfforts = orderEfforts(strArray(raw.support_efforts))
  // 只有第一个斜杠分隔 provider 与 id：mcode 式路由的模型 id 自身可能含斜杠
  // （`command-goat/deepseek/x-flash`）。
  const slash = key.indexOf('/')
  const bareId = slash >= 0 ? key.slice(slash + 1) : key
  return {
    id: bareId,
    alias: key,
    // 别名键与 wire 名常常不同（路由会改写），所以记录自己的 `model` 优先。
    model: str(raw.model) ?? bareId,
    displayName: str(raw.display_name) ?? str(raw.model) ?? key,
    displayNameExplicit: str(raw.display_name) !== undefined,
    providerId: str(raw.provider) ?? providerId,
    contextLimit: num(raw.max_context_size),
    inputLimit: num(raw.max_input_size),
    outputLimit: num(raw.max_output_size),
    capabilities,
    inputModalities,
    supportEfforts,
    defaultEffort: str(raw.default_effort),
    offEffort: str(raw.off_effort),
    reasoningKey: str(raw.reasoning_key),
    thinkingMode: thinkingModeOf(capabilities, supportEfforts)
  }
}

/** provider 记录 + 其模型 → 共享形状 */
function toProvider(id: string, raw: KimiProviderRecord, models: AgentModel[]): AgentProvider {
  const inlineKey = str(raw.api_key)
  const envName = str(raw.api_key_env)
  // 仅由环境变量命名的凭据只有在变量真设置时才算「存在」：UI 用它判断 provider
  // 能否被查询，声明了却未设置的变量会让它一直看起来就绪，直到请求失败。
  const envValue = envName ? process.env[envName]?.trim() : undefined
  const masked = inlineKey ? maskKey(inlineKey) : envName ? `env:${envName}` : undefined
  return {
    id,
    name: id,
    protocol: str(raw.type) ?? '',
    baseUrl: str(raw.base_url),
    hasKey: Boolean(inlineKey) || Boolean(envValue),
    maskedKey: masked,
    models
  }
}

/**
 * 从配置文本构建 IPC 载荷。
 *
 * 模型按每条记录自己的 `provider` 字段分组，而不是按别名前缀 —— 这与
 * `kimi provider list` 的报告一致：别名为 `opencode-go/gpt-5.6-luna`、记录写着
 * `provider = "opencode-go-responses"` 的模型归到后者。指向不存在
 * `[providers.*]` 段落的别名落进合成分组，可见而非静默丢弃。
 */
export function readKimiPayload(
  text: string,
  configPath: string,
  cliAvailable: boolean
): AgentConfigPayload {
  const doc = parseKimiDocument(text)
  const providerRecords = asRecord(doc.providers) ?? {}
  const modelRecords = asRecord(doc.models) ?? {}

  const byProvider = new Map<string, AgentModel[]>()
  for (const id of Object.keys(providerRecords)) byProvider.set(id, [])

  const orphaned: AgentModel[] = []
  for (const [key, raw] of Object.entries(modelRecords)) {
    const record = asRecord(raw) as KimiModelRecord | null
    if (!record) continue
    const prefix = key.includes('/') ? key.slice(0, key.indexOf('/')) : ''
    const owner = str(record.provider) ?? prefix
    const model = toModel(key, record, owner)
    const bucket = byProvider.get(owner)
    if (bucket) bucket.push(model)
    else orphaned.push(model)
  }

  const providers: AgentProvider[] = Object.entries(providerRecords)
    .map(([id, raw]) =>
      toProvider(id, (asRecord(raw) ?? {}) as KimiProviderRecord, byProvider.get(id) ?? [])
    )
    .sort((a, b) => a.name.localeCompare(b.name))

  if (orphaned.length > 0) {
    providers.push({
      id: '__unlinked__',
      name: '未关联的模型',
      protocol: '',
      hasKey: false,
      readOnly: true,
      readOnlyReason: '这些模型的 provider 字段没有对应的 [providers.*] 段落',
      models: orphaned
    })
  }

  const globals: AgentGlobals = {
    defaultModel: str(doc.default_model),
    defaultProvider: str(doc.default_provider),
    defaultPermissionMode: str(doc.default_permission_mode)
  }

  return {
    agent: 'kimi',
    installed: true,
    configPath,
    revision: '',
    globals,
    providers,
    cliAvailable
  }
}

/** 单个 provider 的明文凭据，供揭示动作使用 */
export function revealKimiKey(text: string, providerId: string): string | null {
  const doc = parseKimiDocument(text)
  const record = asRecord(asRecord(doc.providers)?.[providerId])
  if (!record) return null
  return str(record.api_key) ?? null
}

/**
 * 单个 provider 的端点与凭据，供模型列表请求使用。
 *
 * 凭据可能写在文件里，也可能由 `api_key_env` 命名给运行时读取 —— 后者在这里
 * 解析，用户无需重输密钥。
 */
export function readKimiProviderEndpoint(
  text: string,
  providerId: string
): { baseUrl?: string; protocol: string; apiKey?: string; credentialEnv?: string[] } | null {
  const doc = parseKimiDocument(text)
  const record = asRecord(asRecord(doc.providers)?.[providerId])
  if (!record) return null
  const envName = str(record.api_key_env)
  const apiKey = str(record.api_key) ?? (envName ? process.env[envName]?.trim() : undefined)
  return {
    baseUrl: str(record.base_url),
    protocol: str(record.type) ?? '',
    apiKey,
    // 下发给调用方，缺凭据时才能说出找过哪个变量。
    credentialEnv: envName ? [envName] : undefined
  }
}

/**
 * 把一个 provider 的创建/更新应用到文档（原地修改）。
 *
 * provider id 不可变：重命名段落要同步改每个模型别名键与每个 `provider` 字段，
 * 半途失败会留下悬空别名，只在请求时才暴露。所以 UI 只提供显示名编辑，
 * `input.id` 就是段落键。
 */
export function applyKimiProviderEdit(doc: KimiDocument, input: AgentProviderInput): void {
  const providers = asRecord(doc.providers) ?? {}
  doc.providers = providers as Record<string, KimiProviderRecord>
  const models = asRecord(doc.models) ?? {}
  doc.models = models as Record<string, KimiModelRecord>

  const existing = asRecord(providers[input.id]) ?? {}
  const next: KimiProviderRecord = { ...existing }

  if (input.protocol) next.type = input.protocol
  if (input.baseUrl) next.base_url = input.baseUrl
  else delete next.base_url

  // 凭据语义对齐 kimi 自己的 REST 契约：undefined 保留、空串清除、其它替换。
  if (input.apiKey !== undefined) {
    if (input.apiKey === '') {
      delete next.api_key
      delete next.api_key_env
    } else {
      next.api_key = input.apiKey
      delete next.api_key_env
    }
  }

  providers[input.id] = next

  // 对账模型列表。调用方留 undefined 的字段保留已存值，编辑器因此只发送用户真
  // 改过的内容；不再列出的 id 删除 —— 但重命名马上要移动的旧 id 先保留。
  const keep = new Set<string>()
  for (const model of input.models) {
    keep.add(`${input.id}/${model.id}`)
    if (model.originalId && model.originalId !== model.id) keep.add(`${input.id}/${model.originalId}`)
  }
  for (const key of Object.keys(models)) {
    const record = asRecord(models[key])
    if (!record) continue
    if (str(record.provider) !== input.id) continue
    if (!keep.has(key)) delete models[key]
  }

  for (const model of input.models) {
    const key = `${input.id}/${model.id}`
    const previousKey =
      model.originalId && model.originalId !== model.id ? `${input.id}/${model.originalId}` : null
    const existingModel = asRecord(previousKey ? models[previousKey] : models[key])
    const nextModel: KimiModelRecord = existingModel
      ? { ...existingModel }
      : { model: model.model ?? model.id, provider: input.id }

    // wire 名恰好等于旧 id 的裸别名跟随重命名；指向不同上游名的保持原样。
    if (previousKey && str(nextModel.model) === model.originalId) nextModel.model = model.id
    if (previousKey) {
      delete models[previousKey]
      // 默认模型指针必须跟随记录，而不是悬空。
      if (str(doc.default_model) === previousKey) doc.default_model = key
    }

    if (model.model !== undefined) nextModel.model = model.model
    if (model.displayName !== undefined) {
      if (model.displayName) nextModel.display_name = model.displayName
      else delete nextModel.display_name
    }
    if (model.contextLimit !== undefined) {
      if (model.contextLimit > 0) nextModel.max_context_size = model.contextLimit
      else delete nextModel.max_context_size
    }
    if (model.outputLimit !== undefined) {
      if (model.outputLimit > 0) nextModel.max_output_size = model.outputLimit
      else delete nextModel.max_output_size
    }
    if (model.inputModalities !== undefined || model.capabilities !== undefined) {
      // 两半都可能单独发送，未触碰的一半从记录里读回，而不是静默丢弃。
      const stored = splitCapabilities(strArray(nextModel.capabilities))
      const combined = joinCapabilities(
        model.inputModalities ?? stored.inputModalities,
        model.capabilities ?? stored.capabilities
      )
      const current = strArray(nextModel.capabilities)
      // 未变的集合原样保留，只改了别处的编辑不会重排数组。
      if (!sameMembers(current, combined)) {
        if (combined.length > 0) nextModel.capabilities = combined
        else delete nextModel.capabilities
      }
    }
    if (model.supportEfforts !== undefined) {
      const ladder = orderEfforts(model.supportEfforts)
      // 档位顺序有意义，未变但顺序不同的集合仍要重写 —— 这正是这里的目的。
      if (!sameSequence(strArray(nextModel.support_efforts), ladder)) {
        if (ladder.length > 0) nextModel.support_efforts = ladder
        else delete nextModel.support_efforts
      }
    }
    if (model.defaultEffort !== undefined) {
      if (model.defaultEffort) nextModel.default_effort = model.defaultEffort
      else delete nextModel.default_effort
    }
    if (model.offEffort !== undefined) {
      if (model.offEffort) nextModel.off_effort = model.offEffort
      else delete nextModel.off_effort
    }
    models[key] = nextModel
  }
}

/**
 * 删除 provider 及所有指向它的内容。
 *
 * 悬空指针是最该处理的失败模式：`default_model` 指向被删除的别名会让每个新会话
 * 都从引擎解析不了的模型开始，所以指针在同一次写入里清掉。
 */
export function removeKimiProvider(doc: KimiDocument, providerId: string): void {
  const providers = asRecord(doc.providers)
  const models = asRecord(doc.models)

  if (models) {
    for (const [key, raw] of Object.entries(models)) {
      const record = asRecord(raw)
      if (!record) continue
      const owner = str(record.provider) ?? (key.includes('/') ? key.slice(0, key.indexOf('/')) : '')
      if (owner === providerId || key.startsWith(`${providerId}/`)) delete models[key]
    }
    doc.models = models as Record<string, KimiModelRecord>
  }

  if (providers) {
    delete providers[providerId]
    doc.providers = providers as Record<string, KimiProviderRecord>
  }

  if (str(doc.default_provider) === providerId) delete doc.default_provider
  const defaultModel = str(doc.default_model)
  if (defaultModel && defaultModel.startsWith(`${providerId}/`)) delete doc.default_model
}
