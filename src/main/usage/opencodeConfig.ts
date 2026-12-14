import { maskKey, orderEfforts, sameSequence } from '../../shared/usage/agentConfig'
import type {
  AgentConfigPayload,
  AgentGlobals,
  AgentModel,
  AgentModelInput,
  AgentProvider,
  AgentProviderInput
} from '../../shared/usage/agentConfig'

/**
 * opencode（`~/.config/opencode/opencode.json`）读写。
 *
 * 存在两代格式，都必须理解：
 *
 *   v1：provider.<id>.npm       + provider.<id>.options.{apiKey,baseURL}
 *   v2：providers.<id>.package  + providers.<id>.settings.{apiKey,baseURL}
 *
 * 已安装的构建（v2.0.10）仍读 v1 形状 —— `opencode models` 会列出 `provider`
 * 里定义的每个 provider —— 所以本模块按文件已有的形状写，不做迁移。
 *
 * 模型字段也在代内漂移：输入媒体旧条目写 `modalities.input`、新条目写
 * `capabilities.input`；推理档位写成命名 `variants`（每个是请求体补丁）而不是
 * 档位数组。读取时归一，写回时保持记录已有的拼写。
 *
 * 格式：整份文档解析后以 2 空格缩进重新序列化。对真实的 485 行文件实测代价是
 * 15 行 diff —— 一个紧凑数组被展开、末尾空行被去掉 —— 因为
 * `JSON.stringify` 会把数组逐元素换行。
 */

/** 凭据引用形如 `{env:NAME}`，不是密钥 */
const ENV_REFERENCE = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/

/**
 * 模型声明了上下文窗口却没有输出上限时补写的输出预算 —— opencode 自己对
 * 两者都未声明的模型使用的回退值。
 */
const OPENCODE_DEFAULT_OUTPUT_TOKENS = 16_384

export interface OpencodeModelRecord {
  name?: unknown
  id?: unknown
  modelID?: unknown
  limit?: { context?: unknown; input?: unknown; output?: unknown }
  modalities?: { input?: unknown; output?: unknown }
  capabilities?: { input?: unknown; output?: unknown }
  attachment?: unknown
  reasoning?: unknown
  tool_call?: unknown
  /** 映射（等级 → 补丁，v1）或 `{id, …}` 条目数组（v2） */
  variants?: Record<string, unknown> | unknown[]
  [key: string]: unknown
}

export interface OpencodeProviderRecord {
  name?: unknown
  npm?: unknown
  package?: unknown
  env?: unknown
  options?: Record<string, unknown>
  settings?: Record<string, unknown>
  models?: Record<string, OpencodeModelRecord>
  [key: string]: unknown
}

export interface OpencodeDocument {
  provider?: Record<string, OpencodeProviderRecord>
  providers?: Record<string, OpencodeProviderRecord>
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

/**
 * 剥掉 JSONC 注释，同时尊重字符串字面量。
 *
 * opencode 接受 `.jsonc`，但 `JSON.parse` 不认识注释。逐字符扫描：字符串内
 * （含转义）原样保留，所以 `https://…` 里的 `//` 不会被误删；字符串外的 `//`
 * 到行尾、块注释整段丢弃。注释替换为空格以保持行列位置，解析错误信息里的
 * 位置因此仍对得上原文件。
 */
export function stripJsonComments(text: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' '
        i += 1
      }
      if (i < text.length) out += '\n'
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      out += '  '
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' '
        i += 1
      }
      if (i < text.length) {
        out += '  '
        i += 1
      }
      continue
    }
    out += ch
  }
  return out
}

/** 解析 opencode.json（JSONC 注释会被剥掉）；畸形输入抛解析器自己的错误 */
export function parseOpencodeDocument(text: string): OpencodeDocument {
  const parsed = JSON.parse(stripJsonComments(text)) as unknown
  const record = asRecord(parsed)
  if (!record) throw new Error('opencode.json did not parse to an object')
  return record as OpencodeDocument
}

/** 带末尾换行序列化，匹配文件自己的结尾 */
export function serializeOpencodeDocument(doc: OpencodeDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`
}

/** 文件使用的 provider 映射，不论哪一代写的 */
function providerMap(doc: OpencodeDocument): {
  key: 'provider' | 'providers'
  map: Record<string, OpencodeProviderRecord>
} {
  if (doc.provider !== undefined) {
    return {
      key: 'provider',
      map: (asRecord(doc.provider) ?? {}) as Record<string, OpencodeProviderRecord>
    }
  }
  return {
    key: 'providers',
    map: (asRecord(doc.providers) ?? {}) as Record<string, OpencodeProviderRecord>
  }
}

/** provider 存放运行时包与设置的位置，按代取 */
function optionsKey(record: OpencodeProviderRecord): 'options' | 'settings' {
  return record.settings !== undefined && record.options === undefined ? 'settings' : 'options'
}

/** 两种拼写下声明的输入媒体 */
function inputModalitiesOf(record: OpencodeModelRecord): string[] {
  const declared = strArray(asRecord(record.modalities)?.input)
  if (declared.length > 0) return declared
  const newer = strArray(asRecord(record.capabilities)?.input)
  return newer.length > 0 ? newer : ['text']
}

/**
 * 行为标记。
 *
 * 这里的 `thinking` 表示「模型会推理」；opencode 没有独立的 always-on 标记，
 * 推理档位在 `variants` 里。
 */
function capabilitiesOf(record: OpencodeModelRecord): string[] {
  const out: string[] = []
  if (record.tool_call === true) out.push('tool_use')
  if (record.reasoning === true) out.push('thinking')
  return out
}

/**
 * 模型声明的档位阶梯，不论记录用哪种拼写。
 *
 * 存在两种形状：映射（`{none: {body}, …}`，已安装构建写出的）与
 * `{id, …}` 条目数组（v2 原生）。只读映射会让数组形状的记录看起来没有任何
 * 档位，保存时再删掉整个字段 —— 真正丢掉每个 variant 的 body。
 */
function variantLevels(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((entry) => str(asRecord(entry)?.id))
      .filter((id): id is string => id !== undefined)
  }
  return Object.keys(asRecord(raw) ?? {})
}

/** 记录是否把 variants 写成数组而不是映射 */
function usesVariantArray(raw: unknown): boolean {
  return Array.isArray(raw)
}

function toModel(id: string, raw: OpencodeModelRecord): AgentModel {
  const limit = asRecord(raw.limit) ?? {}
  const variants = raw.variants
  return {
    id,
    alias: id,
    model: str(raw.modelID) ?? str(raw.id) ?? id,
    displayName: str(raw.name) ?? id,
    displayNameExplicit: str(raw.name) !== undefined,
    providerId: '',
    contextLimit: num(limit.context),
    inputLimit: num(limit.input),
    outputLimit: num(limit.output),
    capabilities: capabilitiesOf(raw),
    inputModalities: inputModalitiesOf(raw),
    // opencode 用名字表达推理档位，所以 variant 的键就是阶梯。文件自己的键序
    // 才是它选择器渲染的顺序，所以乱序在这里归一，写回时按规范顺序。
    supportEfforts: orderEfforts(variantLevels(variants)),
    thinkingMode: thinkingModeOf(raw)
  }
}

/** opencode 没有显式模式；有 variant 列表即意味着可切换 */
function thinkingModeOf(record: OpencodeModelRecord): AgentModel['thinkingMode'] {
  if (record.reasoning === true) return 'switchable'
  return variantLevels(record.variants).length > 0 ? 'switchable' : 'unknown'
}

/**
 * 单个 provider 的凭据状态。
 *
 * opencode 从两个地方解析凭据，真实配置里两者都常见：字面 `apiKey`（它本身也可
 * 以是 `{env:NAME}` 引用），或 provider 级 `env` 列表 —— 一组运行时依次尝试的
 * 环境变量名。只处理前者会让每个声明 `env: […]` 的 provider 看起来没有凭据。
 */
function credentialOf(record: OpencodeProviderRecord): { hasKey: boolean; maskedKey?: string } {
  const holder = asRecord(record[optionsKey(record)]) ?? {}
  const direct = str(holder.apiKey)
  if (direct) {
    const envReference = ENV_REFERENCE.exec(direct)
    // `{env:NAME}` 是运行时解析的引用，不是存储的密钥。
    if (envReference) return { hasKey: true, maskedKey: `env:${envReference[1]}` }
    return { hasKey: true, maskedKey: maskKey(direct) }
  }

  const names = strArray(record.env)
  if (names.length > 0) {
    // 展示运行时真正会解析的名字，回退到第一个候选，让未设置的变量也可见。
    const resolved = names.find((name) => (process.env[name] ?? '').trim().length > 0)
    return { hasKey: Boolean(resolved), maskedKey: `env:${resolved ?? names[0]}` }
  }
  return { hasKey: false }
}

function toProvider(id: string, raw: OpencodeProviderRecord, models: AgentModel[]): AgentProvider {
  const holder = asRecord(raw[optionsKey(raw)]) ?? {}
  const credential = credentialOf(raw)
  return {
    id,
    name: str(raw.name) ?? id,
    protocol: str(raw.npm) ?? str(raw.package) ?? '',
    baseUrl: str(holder.baseURL),
    hasKey: credential.hasKey,
    maskedKey: credential.maskedKey,
    models
  }
}

/**
 * 从配置文本构建 IPC 载荷。
 *
 * 内置目录 provider（openai、openrouter …）不在文件里，因此不展示 —— 这个界面
 * 面向用户在这里定义或覆盖的 provider。
 */
export function readOpencodePayload(
  text: string,
  configPath: string,
  cliAvailable: boolean
): AgentConfigPayload {
  const doc = parseOpencodeDocument(text)
  const { map } = providerMap(doc)

  const providers: AgentProvider[] = Object.entries(map)
    .map(([id, raw]) => {
      const record = (asRecord(raw) ?? {}) as OpencodeProviderRecord
      const models = Object.entries(asRecord(record.models) ?? {}).map(([mid, mraw]) =>
        toModel(mid, (asRecord(mraw) ?? {}) as OpencodeModelRecord)
      )
      return toProvider(id, record, models)
    })
    .sort((a, b) => a.name.localeCompare(b.name))

  const globals: AgentGlobals = {
    defaultModel: str(doc.model)
  }

  return {
    agent: 'opencode',
    installed: true,
    configPath,
    revision: '',
    globals,
    providers,
    cliAvailable
  }
}

/** 单个 provider 的明文凭据，供揭示动作使用（env 引用时为 null） */
export function revealOpencodeKey(text: string, providerId: string): string | null {
  const doc = parseOpencodeDocument(text)
  const { map } = providerMap(doc)
  const record = asRecord(map[providerId])
  if (!record) return null
  const value = str(asRecord(record[optionsKey(record as OpencodeProviderRecord)])?.apiKey)
  if (!value || ENV_REFERENCE.test(value)) return null
  return value
}

/** 单个 provider 的端点与凭据，供模型列表请求使用 */
export function readOpencodeProviderEndpoint(
  text: string,
  providerId: string
): { baseUrl?: string; protocol: string; apiKey?: string; credentialEnv?: string[] } | null {
  const doc = parseOpencodeDocument(text)
  const { map } = providerMap(doc)
  const record = map[providerId]
  if (!record) return null
  const holder = asRecord(record[optionsKey(record)]) ?? {}
  const raw = str(holder.apiKey)
  const reference = raw ? ENV_REFERENCE.exec(raw) : null
  const names = strArray(record.env)

  let apiKey = reference ? process.env[reference[1]]?.trim() : raw
  if (!apiKey) {
    // provider 级 env 列表：运行时依次尝试每个名字。
    for (const name of names) {
      const value = process.env[name]?.trim()
      if (value) {
        apiKey = value
        break
      }
    }
  }

  const pkg = str(record.npm) ?? str(record.package) ?? ''
  return {
    baseUrl: str(holder.baseURL),
    // 包名的两种拼写含义相同。
    protocol: pkg.includes('anthropic') ? 'anthropic' : 'openai',
    apiKey,
    // 下发给调用方，缺凭据时才能说出找过哪些变量。
    credentialEnv: reference ? [reference[1]] : names.length > 0 ? names : undefined
  }
}

/** 把编辑器的字段合并进一条模型记录（原地修改） */
function applyModelFields(entry: OpencodeModelRecord, model: AgentModelInput): void {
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

  // opencode 用一个 schema 校验每个模型，其 `limit` 要求 `context` 与 `output`
  // 同时存在；只有其中一个的模型校验失败，而且失败不局限于该模型 —— opencode
  // 会丢弃整个 provider（"skipped malformed recognized value"），它下面所有模型
  // 从选择器消失。这里（编辑器的主字段）只有上下文窗口是常态，所以输出时补齐
  // 这一对，补不齐就整个删掉：缺失 `limit` 合法，半填不合法。
  const limit = asRecord(entry.limit)
  if (limit) {
    const context = typeof limit.context === 'number' && limit.context > 0 ? limit.context : 0
    const output = typeof limit.output === 'number' && limit.output > 0 ? limit.output : 0
    if (context > 0 && output > 0) {
      // 已经完整
    } else if (context > 0) {
      limit.output = OPENCODE_DEFAULT_OUTPUT_TOKENS
    } else {
      delete entry.limit
    }
  }

  if (model.inputModalities !== undefined) {
    // 保持记录已有的拼写。
    const usesCapabilities = entry.capabilities !== undefined && entry.modalities === undefined
    const holder = usesCapabilities
      ? { ...(asRecord(entry.capabilities) ?? {}) }
      : { ...(asRecord(entry.modalities) ?? {}) }
    holder.input = model.inputModalities.length > 0 ? [...model.inputModalities] : ['text']
    if (!Array.isArray(holder.output)) holder.output = ['text']
    if (usesCapabilities) entry.capabilities = holder
    else entry.modalities = holder
    entry.attachment = model.inputModalities.some((m) => m !== 'text')
  }

  if (model.capabilities !== undefined) {
    entry.tool_call = model.capabilities.includes('tool_use')
    const reasons =
      model.capabilities.includes('thinking') || model.capabilities.includes('always_thinking')
    entry.reasoning = reasons
    if (reasons) {
      const interleaved = asRecord(entry.interleaved)
      if (interleaved === null) entry.interleaved = { field: 'reasoning_content' }
    }
  }

  if (model.supportEfforts !== undefined) {
    // 每个档位变成一个补丁请求体的 variant，这是 opencode 表达推理档位的方式。
    // 对象的键就是用户看到的阶梯，所以按强度顺序插入 —— 编辑器发点击顺序，
    // 旧文件可能是任何顺序。
    //
    // 记录已有的拼写保持：数组形状的 v2 记录保留其 `{id, …}` 条目（按 id 匹配，
    // 所以 variant 的其余字段存活），映射形状保留键。
    const stored = entry.variants
    const arrayShape = usesVariantArray(stored)
    const byId = new Map<string, unknown>()
    const byLevel = asRecord(stored) ?? {}
    for (const variant of Array.isArray(stored) ? stored : []) {
      const record = asRecord(variant)
      const id = str(record?.id)
      if (record && id) byId.set(id, record)
    }
    /** 某个档位已有的条目，没有则给一个全新补丁 */
    const patchFor = (level: string): unknown =>
      (arrayShape ? byId.get(level) : byLevel[level]) ?? { body: { reasoning_effort: level } }

    const ladder = orderEfforts(model.supportEfforts)
    if (ladder.length === 0) {
      // 没有档位就没有 variants：字段删除，而不是留一个空容器。
      delete entry.variants
    } else if (!sameSequence(variantLevels(stored), ladder)) {
      // 已按此顺序持有这些档位的存储阶梯保持不动，未改它的编辑因此不产生 diff。
      entry.variants = arrayShape
        ? ladder.map((level) => {
            const existing = byId.get(level)
            return existing ? { ...existing, id: level } : { id: level, body: { reasoning_effort: level } }
          })
        : Object.fromEntries(ladder.map((level) => [level, patchFor(level)]))
    }
  }
}

/** 把一个 provider 的创建/更新应用到文档（原地修改） */
export function applyOpencodeProviderEdit(
  doc: OpencodeDocument,
  input: AgentProviderInput
): void {
  const { key, map } = providerMap(doc)
  const existing = asRecord(map[input.id]) ?? {}
  const next: OpencodeProviderRecord = { ...existing }

  next.name = input.name || str(existing.name) || input.id
  if (input.protocol) {
    if (existing.package !== undefined && existing.npm === undefined) next.package = input.protocol
    else next.npm = input.protocol
  }

  const holderKey = optionsKey(existing as OpencodeProviderRecord)
  const holder = { ...(asRecord(existing[holderKey]) ?? {}) }
  if (input.baseUrl) holder.baseURL = input.baseUrl
  else delete holder.baseURL

  // 与其它 agent 相同的凭据契约：undefined 保留、'' 清除、值替换。
  // `{env:NAME}` 引用和其它文本一样存储。
  if (input.apiKey !== undefined) {
    if (input.apiKey === '') delete holder.apiKey
    else holder.apiKey = input.apiKey
  }
  next[holderKey] = holder

  const models = { ...(asRecord(existing.models) ?? {}) }
  // 重命名要移动的 id 先扣住，等移动本身执行。
  const keep = new Set<string>()
  for (const model of input.models) {
    keep.add(model.id)
    if (model.originalId && model.originalId !== model.id) keep.add(model.originalId)
  }
  for (const id of Object.keys(models)) if (!keep.has(id)) delete models[id]
  for (const model of input.models) {
    const from = model.originalId && model.originalId !== model.id ? model.originalId : null
    const current = asRecord(from ? models[from] : models[model.id])
    const entry: OpencodeModelRecord = current ? { ...current } : {}
    applyModelFields(entry, model)
    if (from) {
      delete models[from]
      // 顶层默认模型写成 `provider/id`。
      if (str(doc.model) === `${input.id}/${from}`) doc.model = `${input.id}/${model.id}`
    }
    models[model.id] = entry
  }
  next.models = models as Record<string, OpencodeModelRecord>

  map[input.id] = next
  doc[key] = map
}

/**
 * 删除一个 provider，并在默认模型指向它时清掉指针。
 *
 * opencode 把默认模型写成 `provider/model`，所以指针检查是 provider id 的前缀匹配。
 */
export function removeOpencodeProvider(doc: OpencodeDocument, providerId: string): void {
  const { key, map } = providerMap(doc)
  delete map[providerId]
  doc[key] = map

  const current = str(doc.model)
  if (current && current.startsWith(`${providerId}/`)) delete doc.model
}
