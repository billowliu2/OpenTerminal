/**
 * 智能体配置契约（P5）：主进程与渲染层共用的纯模块。
 *
 * 三家智能体的配置文件共享词汇但不共享拼写：kimi 写 `type = "openai_responses"`，
 * mcode 写 `api = "openai-responses"`，opencode 直接写 npm 包名；推理档位一家叫
 * `support_efforts`、一家叫 `thinking.effortOptions`、一家叫 `variants`。归一化
 * 全部发生在主进程，UI 只在展示/编辑具体值时按 agent 分支。
 *
 * 本文件不得 import 任何 Node/Electron 模块：`tests/usage-agent-paths.mjs` 用
 * Node 原生类型剥离直接加载它。
 */

export type AgentId = 'kimi' | 'mcode' | 'opencode'

/** 展示顺序与身份 */
export const AGENT_IDS: readonly AgentId[] = ['kimi', 'mcode', 'opencode'] as const

/** 把 IPC 传入的 agent id 收敛到已知值 */
export function toAgentId(value: unknown): AgentId {
  return value === 'mcode' || value === 'opencode' ? value : 'kimi'
}

/** kimi 的 `[providers.<name>].type` 接受值 */
export const KIMI_PROTOCOLS = ['openai', 'anthropic', 'openai_responses', 'google-genai', 'kimi'] as const

/** mcode 的 `custom_provider.<id>.api` 接受值 */
export const MCODE_PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const

/**
 * opencode 的 `provider.<id>.npm` 接受值。
 *
 * opencode 不声明协议 —— 包名本身就是协议 —— 所以这张表同时充当它的协议选择器。
 */
export const OPENCODE_PACKAGES = [
  '@ai-sdk/openai-compatible',
  '@ai-sdk/anthropic',
  '@ai-sdk/openai',
  '@ai-sdk/google'
] as const

/** 模型可声明的输入模态；`text` 恒存在 */
export const MODEL_MODALITIES = ['text', 'image', 'video', 'audio', 'pdf'] as const

/**
 * 本质是模态标记的能力位。
 *
 * kimi 把输入模态和 `tool_use` 这类行为标记塞进同一个 `capabilities`，
 * 而 mcode 有独立的 `modalities.input`。读取时拆开、写回时合回，编辑器才能按
 * 概念各给一组复选框。
 */
export const MODALITY_CAPABILITIES: Record<string, string> = {
  image_in: 'image',
  video_in: 'video',
  audio_in: 'audio'
}

/**
 * 编辑器提供的推理档位。
 *
 * 三家都不校验固定枚举 —— 接受集合由模型自己声明 —— 所以这里只是复选框的起点。
 * 配置里已有的档位由 UI 合并进来，写入路径只存用户选中的集合。
 *
 * 它同时是档位**存储**的规范顺序（由弱到强）。这并非装饰：三家都按配置里的
 * 顺序渲染档位（opencode 的 `variants` 就是插入顺序），所以顺序即语义，
 * {@link orderEfforts} 保证它不会退化成点击顺序。
 */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * 不在强度轴上、但会出现在同一列表里的状态，以及它们排序时的名次。
 *
 * kimi 的引擎把档位类型写成 `'off' | 'on' | string`：`off` = 关闭思考
 * （仅当模型没有 `always_thinking` 时合法），`on` = 思考但不分级。若与档位一起
 * 排名，"off" 会被排到 max 之上 —— 关闭开关跑到选择器最强端 —— 所以给它们固定
 * 位置：off 在所有档位之前，on 紧随其后。
 */
const EFFORT_STATE_RANK: Record<string, number> = { off: -2, on: -1 }

/** 已知档位的强度名次；未知档位排最后 */
const EFFORT_RANK = new Map<string, number>([
  ...Object.entries(EFFORT_STATE_RANK),
  ...EFFORT_LEVELS.map((level, index): [string, number] => [level, index])
])

/**
 * 把档位排成强度顺序：`off`、`on`，然后是 {@link EFFORT_LEVELS} 由弱到强。
 *
 * 所有「档位变成存储序列」的地方都要用：读取路径让 UI 显示语义顺序，三家写入
 * 路径保证文件里永远是规范顺序。
 *
 * 不认识的档位排在已知档位之后，彼此保持相对顺序（`sort` 稳定）。这是这里唯一的
 * 判断：接受集合由模型声明，所以陌生名字按「比已知都强」处理 —— 对在 max 之上
 * 新增 `ultra` 的厂商正确，对发明新非档位状态的厂商错误；已知非档位状态因此
 * 枚举在 {@link EFFORT_STATE_RANK}。
 */
export function orderEfforts(levels: readonly string[]): string[] {
  const unknown = EFFORT_LEVELS.length
  const rank = (level: string): number => EFFORT_RANK.get(level) ?? unknown
  return [...levels].sort((a, b) => rank(a) - rank(b))
}

/**
 * 模型思考可控性。
 *
 * `switchable` / `forced_on` / `forced_off` / `hidden` 来自 mcode；kimi 用能力位
 * 表达同一件事，主进程把它折进前三个值，UI 只读一个字段。
 */
export type ThinkingMode = 'switchable' | 'forced_on' | 'forced_off' | 'hidden' | 'unknown'

export interface AgentModel {
  /**
   * 裸模型 id，按 provider 作用域 —— 用户输入的值，也是
   * {@link AgentModelInput.id} 回报的值。kimi 在文件里把模型别名成
   * `<provider>/<id>`，而 id 自身可能含斜杠
   * （`deepseek/deepseek-v4.1-flash`），所以只有第一个斜杠是分隔符。
   */
  id: string
  /** 配置文件里的完整键（mcode 的 id 与 alias 相同） */
  alias: string
  /** 上游 wire model 名（`model` 字段）；缺省等于 id */
  model: string
  displayName: string
  /**
   * 配置文件里是否带显式 display name。
   *
   * false 表示上面的 `displayName` 只是渲染回退值 —— 写回会新增一个文件从没有过
   * 的字段，所以除非用户真的改了它，编辑路径跳过。
   */
  displayNameExplicit: boolean
  /** 所属 provider id（按 agent 归一后的形式） */
  providerId: string
  contextLimit?: number
  inputLimit?: number
  outputLimit?: number
  /** 仅行为标记（tool_use / thinking / always_thinking / …） */
  capabilities: string[]
  /** 模型接受的输入模态；`text` 恒存在 */
  inputModalities: string[]
  /** 可选推理档位，升序；空表示不接受档位 */
  supportEfforts: string[]
  defaultEffort?: string
  offEffort?: string
  reasoningKey?: string
  thinkingMode: ThinkingMode
}

export interface AgentProvider {
  /** 配置里的 provider 键（kimi 的 section 名 / mcode `custom_provider:` 后的键） */
  id: string
  name: string
  /** 文件里存的原始协议字符串 */
  protocol: string
  baseUrl?: string
  /** 是否已有凭据 —— 明文永远不会主动下发 */
  hasKey: boolean
  /** 掩码预览（前 4 + 后 4），不点「显示」也能安全渲染 */
  maskedKey?: string
  /** 仅 mcode：`enabled` 开关 */
  enabled?: boolean
  /** true = UI 不得当作普通用户 provider 处理 */
  readOnly?: boolean
  /** 只读原因，供 UI 解释 */
  readOnlyReason?: string
  models: AgentModel[]
}

/** 一个可编辑的 provider/全局设置，按 agent 取用 */
export interface AgentGlobals {
  /** `default_model` / `defaultModel` */
  defaultModel?: string
  /** `default_provider`（仅 kimi） */
  defaultProvider?: string
  /** `default_permission_mode`（仅 kimi） */
  defaultPermissionMode?: string
  /** `permissionMode`（仅 mcode） */
  permissionMode?: string
  /** 仅 mcode：持久化的默认 variant */
  defaultModelVariant?: string
}

export interface AgentConfigPayload {
  agent: AgentId
  /** 没找到该 agent 的配置文件时为 false */
  installed: boolean
  /** payload 读自的绝对路径 */
  configPath: string | null
  /** 写回时原样带回的 CAS 令牌；未安装时为空串 */
  revision: string
  globals: AgentGlobals
  providers: AgentProvider[]
  /** 磁盘上探测到的 CLI 入口 —— 决定是否提供校验/测试入口 */
  cliAvailable: boolean
  /** 降级读取（缺文件、解析失败）的人类可读说明 */
  note?: string
  /** 未安装时展示探测过的候选目录，让人知道该把文件放哪 */
  candidates?: string[]
}

/** 一次写回的结果，形状面向 UI 直接展示 */
export interface AgentWriteResult {
  ok: boolean
  /** 覆盖前生成的备份文件 */
  backupPath?: string
  /** 机器可读的失败类型 */
  reason?: 'conflict' | 'missing' | 'invalid' | 'failed'
  /** 人类可读细节（绝不含密钥） */
  message?: string
}

/** 密钥揭示响应：恰好一个 provider 的明文凭据 */
export interface AgentKeyReveal {
  ok: boolean
  key?: string
  message?: string
}

/** 询问 provider 提供哪些模型的结果 */
export interface AgentModelListResult {
  ok: boolean
  /** 去重排序后的模型 id；ok 时存在 */
  models?: string[]
  /** 产出结果的端点，供 UI 展示实际查询了哪里 */
  usedUrl?: string
  /** 人类可读失败原因，绝不含凭据 */
  message?: string
}

/**
 * 通过一个已配置模型发最小请求的结果。
 *
 * 这是真实调用，不是配置检查：消耗少量 token，只在用户显式点击时发出。
 */
export interface AgentModelTestResult {
  ok: boolean
  /** 往返毫秒数 */
  ms?: number
  /** 请求真正完成时的 HTTP 状态 */
  status?: number
  /** 失败原因，或成功时应答的端点 */
  message?: string
}

/** 创建/更新写回接受的 provider 载荷 */
export interface AgentProviderInput {
  /** 编辑时的现有 provider id；创建时 undefined */
  originalId?: string
  id: string
  name: string
  protocol: string
  baseUrl?: string
  /**
   * 凭据语义，对齐 kimi 的 REST 契约：
   *   undefined = 保留已存值，'' = 清除，其它 = 替换。
   */
  apiKey?: string
  enabled?: boolean
  /** 保留/创建的模型 id；顺序会保留进文件 */
  models: AgentModelInput[]
}

export interface AgentModelInput {
  id: string
  /**
   * 要写入的 display name。用户没真改就不要传：读取路径用 wire 名回退渲染，
   * 把回退值写回去会给记录平白加一个 `display_name`。空串 = 清除已存值。
   */
  displayName?: string
  /**
   * 该模型今天存储时的 id，仅当用户重命名时存在。模型 id 是记录在配置文件里的
   * 键，所以重命名是一次移动 —— 旧键删除、记录写到新键下、所有指针同步改写。
   * 没有它，写入路径只能看到「一个不认识的 id」，无法区分重命名与删除。
   */
  originalId?: string
  model?: string
  contextLimit?: number
  outputLimit?: number
  /** 行为标记；undefined 表示保留已存集合 */
  capabilities?: string[]
  /** 输入模态（含 `text`）；undefined 表示保留已存集合 */
  inputModalities?: string[]
  supportEfforts?: string[]
  defaultEffort?: string
  offEffort?: string
  reasoningKey?: string
}

/**
 * 两个列表成员相同（忽略顺序）时为 true。
 *
 * 写入路径用它判断一次编辑是否真改了这个数组：重写相同集合只会无意义地重排文件。
 * 档位列表的顺序有意义，所以刻意不用于档位 —— 那些用 {@link sameSequence}
 * 与规范顺序比较。
 */
export function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((value) => set.has(value))
}

/** 两个列表项与顺序都相同 */
export function sameSequence(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/** 掩码展示凭据：前 4 + 后 4，中间省略 */
export function maskKey(key: string): string {
  const trimmed = key.trim()
  if (trimmed.length <= 12) return trimmed.length > 0 ? `${trimmed.slice(0, 2)}****` : ''
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`
}

/** 运行时收窄 —— IPC 载荷按策略一律视为不可信输入 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string')
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * 类似 {@link optionalString}，但保留空串。
 *
 * 用于「undefined = 保留，'' = 清除」的字段：把 '' 折成 undefined 会把一次
 * 有意的清除变成空操作。
 */
function optionalEffort(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseModel(raw: unknown): AgentModel | null {
  if (!isRecord(raw)) return null
  const id = optionalString(raw.id)
  if (!id) return null
  return {
    id,
    alias: optionalString(raw.alias) ?? id,
    model: optionalString(raw.model) ?? id,
    displayName: optionalString(raw.displayName) ?? id,
    displayNameExplicit: raw.displayNameExplicit === true,
    providerId: optionalString(raw.providerId) ?? '',
    contextLimit: optionalNumber(raw.contextLimit),
    inputLimit: optionalNumber(raw.inputLimit),
    outputLimit: optionalNumber(raw.outputLimit),
    capabilities: isStringArray(raw.capabilities) ? raw.capabilities : [],
    inputModalities: isStringArray(raw.inputModalities) ? raw.inputModalities : ['text'],
    supportEfforts: isStringArray(raw.supportEfforts) ? raw.supportEfforts : [],
    defaultEffort: optionalString(raw.defaultEffort),
    offEffort: optionalString(raw.offEffort),
    reasoningKey: optionalString(raw.reasoningKey),
    thinkingMode: (optionalString(raw.thinkingMode) as ThinkingMode | undefined) ?? 'unknown'
  }
}

function parseProvider(raw: unknown): AgentProvider | null {
  if (!isRecord(raw)) return null
  const id = optionalString(raw.id)
  if (!id) return null
  const models = Array.isArray(raw.models)
    ? raw.models.map(parseModel).filter((m): m is AgentModel => m !== null)
    : []
  return {
    id,
    name: optionalString(raw.name) ?? id,
    protocol: optionalString(raw.protocol) ?? '',
    baseUrl: optionalString(raw.baseUrl),
    hasKey: raw.hasKey === true,
    maskedKey: optionalString(raw.maskedKey),
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : undefined,
    readOnly: raw.readOnly === true,
    readOnlyReason: optionalString(raw.readOnlyReason),
    models
  }
}

/**
 * 校验 `agentConfig:read` 的结果。
 *
 * 渲染层不盲信桥接层：畸形载荷降级成明确的未安装空态，而不是让页面崩溃。
 */
export function parseAgentConfigPayload(agent: AgentId, raw: unknown): AgentConfigPayload {
  const empty: AgentConfigPayload = {
    agent,
    installed: false,
    configPath: null,
    revision: '',
    globals: {},
    providers: [],
    cliAvailable: false,
    note: 'invalid-payload'
  }
  if (!isRecord(raw)) return empty

  const providers = Array.isArray(raw.providers)
    ? raw.providers.map(parseProvider).filter((p): p is AgentProvider => p !== null)
    : []
  const globalsRaw = isRecord(raw.globals) ? raw.globals : {}

  return {
    agent,
    installed: raw.installed === true,
    configPath: optionalString(raw.configPath) ?? null,
    revision: optionalString(raw.revision) ?? '',
    globals: {
      defaultModel: optionalString(globalsRaw.defaultModel),
      defaultProvider: optionalString(globalsRaw.defaultProvider),
      defaultPermissionMode: optionalString(globalsRaw.defaultPermissionMode),
      permissionMode: optionalString(globalsRaw.permissionMode),
      defaultModelVariant: optionalString(globalsRaw.defaultModelVariant)
    },
    providers,
    cliAvailable: raw.cliAvailable === true,
    note: optionalString(raw.note),
    // Tolerate a partially malformed list: one bad element must not hide the
    // directories that are readable.
    candidates: Array.isArray(raw.candidates)
      ? raw.candidates.filter((p): p is string => typeof p === 'string' && p.length > 0)
      : undefined
  }
}

/**
 * 在载荷抵达文件层之前校验一次 `agentConfig:save`。
 *
 * IPC 输入即使来自自家渲染层也是不可信的：旧构建、恶意扩展或未来重构都可能
 * 送来主进程不应执行的结构。返回 null 而非抛错，调用方回一个普通失败结果。
 */
export function parseProviderInput(raw: unknown): AgentProviderInput | null {
  if (!isRecord(raw)) return null
  const id = optionalString(raw.id)
  const name = optionalString(raw.name)
  if (!id || !name) return null

  const models: AgentModelInput[] = []
  if (Array.isArray(raw.models)) {
    for (const entry of raw.models) {
      if (!isRecord(entry)) continue
      const modelId = optionalString(entry.id)
      if (!modelId) continue
      models.push({
        id: modelId,
        originalId: optionalString(entry.originalId),
        displayName: optionalString(entry.displayName),
        model: optionalString(entry.model),
        contextLimit: optionalNumber(entry.contextLimit),
        outputLimit: optionalNumber(entry.outputLimit),
        capabilities: isStringArray(entry.capabilities) ? entry.capabilities : undefined,
        inputModalities: isStringArray(entry.inputModalities) ? entry.inputModalities : undefined,
        supportEfforts: isStringArray(entry.supportEfforts) ? entry.supportEfforts : undefined,
        // 这里 '' 是真实指令（「删除已存默认值」），必须穿过校验 —— optionalString
        // 会把它变成 undefined，而所有适配器都把 undefined 读作「保留已存值」。
        defaultEffort: optionalEffort(entry.defaultEffort),
        offEffort: optionalEffort(entry.offEffort),
        reasoningKey: optionalString(entry.reasoningKey)
      })
    }
  }

  return {
    originalId: optionalString(raw.originalId),
    id,
    name,
    protocol: optionalString(raw.protocol) ?? '',
    baseUrl: optionalString(raw.baseUrl),
    // 只接受真实字符串：undefined 表示「保留已存凭据」，绝不由掩码预览合成。
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : undefined,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : undefined,
    models
  }
}

/** 所有 provider 的模型总数 —— 折叠摘要行使用 */
export function countModels(providers: AgentProvider[]): number {
  return providers.reduce((sum, p) => sum + p.models.length, 0)
}

/** 按自由文本筛选 provider 与其模型（id、名称、base url、模型 id） */
export function filterProviders(providers: AgentProvider[], query: string): AgentProvider[] {
  const q = query.trim().toLowerCase()
  if (!q) return providers
  const out: AgentProvider[] = []
  for (const provider of providers) {
    const providerHit =
      provider.id.toLowerCase().includes(q) ||
      provider.name.toLowerCase().includes(q) ||
      (provider.baseUrl ?? '').toLowerCase().includes(q)
    const models = provider.models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.alias.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q)
    )
    if (providerHit) out.push(provider)
    else if (models.length > 0) out.push({ ...provider, models })
  }
  return out
}
