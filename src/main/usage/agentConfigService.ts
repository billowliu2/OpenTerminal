import { resolveAgentLocation, type AgentId, type AgentLocationOptions } from './agentConfigPaths'
import { readSnapshot, writeSnapshot } from './agentConfigIo'
import { fetchProviderModels, type AgentFetch } from './agentModelList'
import { testProviderModel } from './agentModelTest'
import {
  applyKimiProviderEdit,
  parseKimiDocument,
  readKimiPayload,
  readKimiProviderEndpoint,
  removeKimiProvider,
  revealKimiKey,
  serializeKimiDocument
} from './kimiConfig'
import {
  applyMcodeProviderEdit,
  deriveProviderKey,
  parseMcodeDocument,
  readMcodePayload,
  readMcodeProviderEndpoint,
  removeMcodeProvider,
  revealMcodeKey,
  serializeMcodeDocument
} from './mcodeConfig'
import {
  applyOpencodeProviderEdit,
  parseOpencodeDocument,
  readOpencodePayload,
  readOpencodeProviderEndpoint,
  removeOpencodeProvider,
  revealOpencodeKey,
  serializeOpencodeDocument
} from './opencodeConfig'
import {
  KIMI_PROTOCOLS,
  MCODE_PROTOCOLS,
  OPENCODE_PACKAGES
} from '../../shared/usage/agentConfig'
import type {
  AgentConfigPayload,
  AgentKeyReveal,
  AgentModelListResult,
  AgentModelTestResult,
  AgentProviderInput,
  AgentWriteResult
} from '../../shared/usage/agentConfig'

/**
 * 智能体配置功能的编排层。
 *
 * 每个操作走同一条路 —— 定位文件、读快照、解析、变换、序列化、CAS 写回 —— 所以
 * 三家只在解析/写回对上不同。那张表就是下面的 `AgentOps`；本模块其余部分不对
 * agent 分支，也完全不知道 IPC。
 */

/** 超过这个大小的文件几乎不可能是我们该编辑的配置 */
const MAX_CONFIG_BYTES = 8 * 1024 * 1024

/** 用户看到的读取与保存之间文件被改过时的提示 */
const DRIFT_MESSAGE = '配置文件在本次编辑期间被外部修改，请刷新后重试'

/**
 * 不能出现在 provider 标识里的字符。
 *
 * kimi 把 provider 名当 TOML 表头（`[providers."Little Jochen"]`），名字里带引号、
 * 方括号或换行会产出 agent 解析不了的文档。其余两家各有约束；这个集合是各家
 * 都安全的安全交集。
 */
const FORBIDDEN_KEY_CHARS = /["'\\[\]{}\r\n\t]/

/** 请求构造器需要的 provider 端点与凭据 */
interface ProviderEndpoint {
  baseUrl?: string
  protocol: string
  apiKey?: string
  /**
   * provider 凭据可能来自的环境变量名。
   * 配置只命名变量而不持有值时存在，缺凭据时才能说出找过哪个名字。
   */
  credentialEnv?: string[]
}

/** 三家之间所有不同之处，收在一处 */
interface AgentOps {
  /** 解析文件；畸形输入抛解析器自己的错误 */
  parse(text: string): unknown
  /** 把文档投成 UI 消费的形状 */
  read(text: string, configPath: string, cliAvailable: boolean): AgentConfigPayload
  /** 文档序列化回文件文本 */
  serialize(doc: unknown): string
  /** 应用一次 provider 创建/更新（原地） */
  applyEdit(doc: unknown, input: AgentProviderInput): void
  /** 删除一个 provider 并清掉指向它的指针（原地） */
  removeProvider(doc: unknown, providerId: string): void
  /** 明文凭据，没有可揭示内容时为 null */
  revealKey(text: string, providerId: string): string | null
  /** 出站请求用的凭据与端点 */
  endpoint(text: string, providerId: string): ProviderEndpoint | null
  /** 该 agent 接受的协议值 */
  protocols: readonly string[]
  /**
   * 存储键是否由显示名派生而非调用方给出（mcode 的不可变 kebab id）。
   */
  derivesKey?: boolean
}

const OPS: Record<AgentId, AgentOps> = {
  kimi: {
    parse: parseKimiDocument,
    read: readKimiPayload,
    serialize: (doc) => serializeKimiDocument(doc as Parameters<typeof serializeKimiDocument>[0]),
    applyEdit: (doc, input) =>
      applyKimiProviderEdit(doc as Parameters<typeof applyKimiProviderEdit>[0], input),
    removeProvider: (doc, id) =>
      removeKimiProvider(doc as Parameters<typeof removeKimiProvider>[0], id),
    revealKey: revealKimiKey,
    endpoint: readKimiProviderEndpoint,
    protocols: KIMI_PROTOCOLS
  },
  mcode: {
    parse: parseMcodeDocument,
    read: readMcodePayload,
    serialize: (doc) => serializeMcodeDocument(doc as Parameters<typeof serializeMcodeDocument>[0]),
    applyEdit: (doc, input) => {
      const document = doc as Parameters<typeof applyMcodeProviderEdit>[0]
      // 创建一个 provider 意味着在这里选键：UI 只给显示名，键派生一次后不可变。
      const taken = new Set(Object.keys(document.custom_provider ?? {}))
      const resolved = input.originalId
        ? input
        : { ...input, id: deriveProviderKey(input.name || input.id, taken) }
      applyMcodeProviderEdit(document, resolved)
    },
    removeProvider: (doc, id) =>
      removeMcodeProvider(doc as Parameters<typeof removeMcodeProvider>[0], id),
    revealKey: revealMcodeKey,
    endpoint: readMcodeProviderEndpoint,
    protocols: MCODE_PROTOCOLS,
    derivesKey: true
  },
  opencode: {
    parse: parseOpencodeDocument,
    read: readOpencodePayload,
    serialize: (doc) =>
      serializeOpencodeDocument(doc as Parameters<typeof serializeOpencodeDocument>[0]),
    applyEdit: (doc, input) =>
      applyOpencodeProviderEdit(doc as Parameters<typeof applyOpencodeProviderEdit>[0], input),
    removeProvider: (doc, id) =>
      removeOpencodeProvider(doc as Parameters<typeof removeOpencodeProvider>[0], id),
    revealKey: revealOpencodeKey,
    endpoint: readOpencodeProviderEndpoint,
    protocols: OPENCODE_PACKAGES
  }
}

/** 测试缝：位置探测上下文与请求实现；生产不传，分别落到 process.env 与 net.fetch */
export interface AgentConfigServiceOptions {
  location?: AgentLocationOptions
  fetchImpl?: AgentFetch
}

/** 无法读取配置文件的 agent 的空载荷 */
function notInstalled(
  agent: AgentId,
  note: string,
  configPath: string | null,
  candidates: string[]
): AgentConfigPayload {
  return {
    agent,
    installed: false,
    configPath,
    revision: '',
    globals: {},
    providers: [],
    cliAvailable: false,
    note,
    candidates
  }
}

/** 读取一个 agent 的配置；失败时降级为未安装载荷 */
export async function readAgentConfig(
  agent: AgentId,
  options?: AgentConfigServiceOptions
): Promise<AgentConfigPayload> {
  const location = resolveAgentLocation(agent, options?.location)
  const cliAvailable = location.cliPaths.length > 0

  if (!location.configPath) {
    return notInstalled(agent, 'not-found', null, location.candidates)
  }

  const snapshot = await readSnapshot(location.configPath)
  if (!snapshot) return notInstalled(agent, 'unreadable', location.configPath, location.candidates)
  if (snapshot.text.length > MAX_CONFIG_BYTES) {
    return notInstalled(agent, 'too-large', location.configPath, location.candidates)
  }

  try {
    const payload = OPS[agent].read(snapshot.text, location.configPath, cliAvailable)
    // CAS 令牌就是这份载荷所派生文本的哈希。
    payload.revision = snapshot.hash
    payload.candidates = location.candidates
    return payload
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return {
      ...notInstalled(agent, 'parse-error', location.configPath, location.candidates),
      cliAvailable,
      // 解析器消息会指出出错行；它从不包含密钥。
      note: `parse-error: ${message}`
    }
  }
}

/**
 * 交出一个 provider 的明文凭据。
 *
 * 读取路径刻意只发掩码预览，所以明文按 provider 单独取，且只在用户要看时取。
 */
export async function revealAgentKey(
  agent: AgentId,
  providerId: string,
  options?: AgentConfigServiceOptions
): Promise<AgentKeyReveal> {
  const location = resolveAgentLocation(agent, options?.location)
  if (!location.configPath) return { ok: false, message: 'not-installed' }
  const snapshot = await readSnapshot(location.configPath)
  if (!snapshot) return { ok: false, message: 'unreadable' }

  try {
    const key = OPS[agent].revealKey(snapshot.text, providerId)
    if (!key) return { ok: false, message: 'no-key' }
    return { ok: true, key }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 询问一个已配置 provider 提供哪些模型。
 *
 * `override` 让编辑器用还没保存的值查询 —— 用户刚输入的 base URL 或刚粘贴的
 * 凭据 —— 所以「拉取模型」在 provider 尚未创建时也能用。调用方没给的内容从文件
 * 补齐，编辑既有 provider 因此不用重输密钥。
 */
export async function listAgentProviderModels(
  agent: AgentId,
  providerId: string,
  override?: { baseUrl?: string; apiKey?: string; protocol?: string },
  options?: AgentConfigServiceOptions
): Promise<AgentModelListResult> {
  let baseUrl = override?.baseUrl?.trim()
  let apiKey = override?.apiKey?.trim()
  let protocol = override?.protocol ?? ''
  let credentialEnv: string[] | undefined

  if (!baseUrl || !apiKey) {
    const location = resolveAgentLocation(agent, options?.location)
    if (location.configPath) {
      const snapshot = await readSnapshot(location.configPath)
      if (snapshot) {
        try {
          const endpoint = OPS[agent].endpoint(snapshot.text, providerId)
          if (endpoint) {
            baseUrl = baseUrl || endpoint.baseUrl
            apiKey = apiKey || endpoint.apiKey
            protocol = protocol || endpoint.protocol
            credentialEnv = endpoint.credentialEnv
          }
        } catch {
          // 文件读不了只意味着 override 必须自带全部信息
        }
      }
    }
  }

  if (!baseUrl) return { ok: false, message: '这个 Provider 没有可用的 Base URL' }
  if (!apiKey) {
    // 说出变量名是「用户知道要设什么」和「只被告知缺东西」的区别。
    return {
      ok: false,
      message:
        credentialEnv && credentialEnv.length > 0
          ? `环境变量 ${credentialEnv.join(' / ')} 未设置`
          : '这个 Provider 没有可用的凭据'
    }
  }

  try {
    return await fetchProviderModels(baseUrl, apiKey, protocol, options?.fetchImpl)
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 用一个最小真实请求探测模型。
 *
 * `modelId` 必须是 wire 名（记录自己的 `model` 字段），不是别名：kimi 里只要路由
 * 改写了名字两者就不同。凭据从配置文件读、只用于这一次调用、绝不回报给调用方。
 */
export async function testAgentModel(
  agent: AgentId,
  providerId: string,
  modelId: string,
  options?: AgentConfigServiceOptions
): Promise<AgentModelTestResult> {
  const wireName = modelId.trim()
  if (!wireName) return { ok: false, message: 'invalid model id' }

  const location = resolveAgentLocation(agent, options?.location)
  if (!location.configPath) return { ok: false, message: 'not-installed' }
  const snapshot = await readSnapshot(location.configPath)
  if (!snapshot) return { ok: false, message: 'unreadable' }

  try {
    const endpoint = OPS[agent].endpoint(snapshot.text, providerId)
    if (!endpoint) return { ok: false, message: '没有找到这个 Provider' }
    if (!endpoint.baseUrl) return { ok: false, message: '这个 Provider 没有可用的 Base URL' }
    if (!endpoint.apiKey) {
      return {
        ok: false,
        message:
          endpoint.credentialEnv && endpoint.credentialEnv.length > 0
            ? `环境变量 ${endpoint.credentialEnv.join(' / ')} 未设置`
            : '这个 Provider 没有可用的凭据'
      }
    }
    return await testProviderModel(
      endpoint.baseUrl,
      endpoint.apiKey,
      endpoint.protocol,
      wireName,
      options?.fetchImpl
    )
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}

/** 拒绝会产出 agent 加载不了的文件输入 */
function validateProviderInput(agent: AgentId, input: AgentProviderInput): string | null {
  if (!input.id.trim()) return 'provider id is empty'
  if (FORBIDDEN_KEY_CHARS.test(input.id)) {
    return 'provider name contains a character that cannot appear in a config key'
  }
  // opencode 用 `<provider>/<model>` 引用模型，provider id 里的斜杠会让引用有歧义。
  if (agent === 'opencode' && /[/\s]/.test(input.id)) {
    return 'provider id cannot contain a slash or whitespace'
  }
  if (input.protocol) {
    const allowed: readonly string[] = OPS[agent].protocols
    if (!allowed.includes(input.protocol)) return `unsupported protocol: ${input.protocol}`
  }
  if (input.baseUrl) {
    let parsed: URL
    try {
      parsed = new URL(input.baseUrl)
    } catch {
      return 'base url is not a valid URL'
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'base url must use http or https'
    }
  }
  for (const model of input.models) {
    if (!model.id.trim()) return 'model id is empty'
    if (FORBIDDEN_KEY_CHARS.test(model.id)) {
      return `model id contains an unsupported character: ${model.id}`
    }
    if (
      model.contextLimit !== undefined &&
      (!Number.isInteger(model.contextLimit) || model.contextLimit <= 0)
    ) {
      return `context limit must be a positive integer: ${model.id}`
    }
    if (
      model.outputLimit !== undefined &&
      (!Number.isInteger(model.outputLimit) || model.outputLimit <= 0)
    ) {
      return `output limit must be a positive integer: ${model.id}`
    }
  }
  return null
}

/** 共享的创建/更新路径 */
export async function saveAgentProvider(
  agent: AgentId,
  revision: string,
  input: AgentProviderInput,
  options?: AgentConfigServiceOptions
): Promise<AgentWriteResult> {
  const location = resolveAgentLocation(agent, options?.location)
  if (!location.configPath) return { ok: false, reason: 'missing', message: 'not-installed' }

  const invalid = validateProviderInput(agent, input)
  if (invalid) return { ok: false, reason: 'invalid', message: invalid }

  const snapshot = await readSnapshot(location.configPath)
  if (!snapshot) return { ok: false, reason: 'missing' }

  // 渲染层带回它读到的 revision。不匹配意味着那次读取后文件变了，编辑当场拒绝；
  // 写入本身还会再查一次，堵住本测试与 rename 之间的窗口。
  if (revision && revision !== snapshot.hash) {
    return { ok: false, reason: 'conflict', message: DRIFT_MESSAGE }
  }

  let nextText: string
  try {
    const doc = OPS[agent].parse(snapshot.text)
    OPS[agent].applyEdit(doc, input)
    nextText = OPS[agent].serialize(doc)
  } catch (e) {
    return { ok: false, reason: 'failed', message: e instanceof Error ? e.message : String(e) }
  }

  const outcome = await writeSnapshot(location.configPath, nextText, snapshot)
  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.reason,
      message:
        outcome.reason === 'conflict'
          ? DRIFT_MESSAGE
          : outcome.reason === 'missing'
            ? '配置文件不存在'
            : outcome.message
    }
  }
  return { ok: true, backupPath: outcome.backupPath }
}

/** 删除一个 provider 并清掉指向它的指针 */
export async function removeAgentProvider(
  agent: AgentId,
  revision: string,
  providerId: string,
  options?: AgentConfigServiceOptions
): Promise<AgentWriteResult> {
  const location = resolveAgentLocation(agent, options?.location)
  if (!location.configPath) return { ok: false, reason: 'missing', message: 'not-installed' }

  const snapshot = await readSnapshot(location.configPath)
  if (!snapshot) return { ok: false, reason: 'missing' }
  if (revision && revision !== snapshot.hash) {
    return { ok: false, reason: 'conflict', message: DRIFT_MESSAGE }
  }

  let nextText: string
  try {
    const doc = OPS[agent].parse(snapshot.text)
    OPS[agent].removeProvider(doc, providerId)
    nextText = OPS[agent].serialize(doc)
  } catch (e) {
    return { ok: false, reason: 'failed', message: e instanceof Error ? e.message : String(e) }
  }

  const outcome = await writeSnapshot(location.configPath, nextText, snapshot)
  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.reason,
      message:
        outcome.reason === 'conflict'
          ? DRIFT_MESSAGE
          : outcome.reason === 'missing'
            ? '配置文件不存在'
            : outcome.message
    }
  }
  return { ok: true, backupPath: outcome.backupPath }
}
