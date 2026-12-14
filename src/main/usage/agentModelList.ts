import type { AgentModelListResult } from '../../shared/usage/agentConfig'
import { sanitizeScanError } from './scanError'

/**
 * 询问 provider 提供哪些模型。
 *
 * 这件事在 provider 之间毫无统一性：OpenAI 兼容网关回 `GET {base}/models` 的
 * `{data:[…]}`，Anthropic 形状相同但用 `x-api-key` 而不是 bearer token，base URL
 * 还可能已经带了 `/v1` 段。与其猜一次，不如走一张短候选表，保留第一个能解析的
 * 应答 —— 成功的 URL 会回报，UI 因此能展示实际查询了哪里。
 */

/** 主进程默认走 Electron 的 net.fetch（无 CORS，也不经渲染层） */
export type AgentFetch = (url: string, init?: RequestInit) => Promise<Response>

async function defaultFetch(url: string, init?: RequestInit): Promise<Response> {
  // 惰性 import：本模块其余部分要能在纯 Node 下加载（离线测试直接驱动它）。
  const { net } = await import('electron')
  return net.fetch(url, init)
}

/** Anthropic 风格端点收 `x-api-key`；其余走 bearer token */
function isAnthropicProtocol(protocol: string): boolean {
  return protocol === 'anthropic' || protocol === 'anthropic-messages'
}

interface AuthStyle {
  headers: Record<string, string>
}

/**
 * 呈现凭据的方式，最可能的在前。
 *
 * 声明的协议只是提示：网关可以在 chat 端点说 Anthropic 的消息格式，却用 bearer
 * token 认证它的模型列表（stepfun 的 `step_plan` 正是如此）。所以两种风格都会
 * 尝试，按协议暗示排序。
 */
function authStyles(apiKey: string, protocol: string): AuthStyle[] {
  const anthropicStyle: AuthStyle = {
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
  }
  const bearerStyle: AuthStyle = { headers: { Authorization: `Bearer ${apiKey}` } }
  return isAnthropicProtocol(protocol) ? [anthropicStyle, bearerStyle] : [bearerStyle, anthropicStyle]
}

/**
 * 值得尝试的 URL，最具体的在前。
 *
 * base 已经以版本段（`…/v1`）结尾时只追加 `/models`；否则先试 `/models` 再试
 * `/v1/models`，因为 DeepSeek 这类网关两者都接受，而部分代理只实现了前者。
 */
function candidateModelUrls(baseUrl: string): string[] {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (!base) return []
  if (/\/v\d+$/i.test(base)) return [`${base}/models`]
  return [`${base}/models`, `${base}/v1/models`]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 从常见网关返回的形状里抽出模型 id */
function extractModelIds(payload: unknown): string[] {
  const ids = new Set<string>()
  const push = (entry: unknown): void => {
    if (typeof entry === 'string') {
      if (entry.trim()) ids.add(entry.trim())
      return
    }
    const record = asRecord(entry)
    if (!record) return
    for (const key of ['id', 'name', 'model', 'model_name']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) {
        ids.add(value.trim())
        return
      }
    }
  }

  if (Array.isArray(payload)) payload.forEach(push)
  else {
    const record = asRecord(payload)
    if (record) {
      for (const key of ['data', 'models', 'result', 'items']) {
        const list = record[key]
        if (Array.isArray(list)) list.forEach(push)
      }
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b))
}

/** 在消息抵达 UI 前剥掉一切像凭据的内容 */
export function sanitize(text: string): string {
  return sanitizeScanError(text)
}

/** 从网关的错误信封里读出错误消息 */
export function errorDetail(payload: unknown, status: number): string {
  const record = asRecord(payload)
  const error = asRecord(record?.error)
  const message =
    (typeof error?.message === 'string' && error.message) ||
    (typeof record?.message === 'string' && record.message) ||
    (typeof record?.error === 'string' && record.error) ||
    ''
  return message ? sanitize(message) : `HTTP ${status}`
}

/**
 * 查询一个 provider 的模型列表。
 *
 * 请求在主进程发出，所以没有 CORS 预检，凭据也不离开本机 —— 放进 header、用掉、
 * 丢掉。任何候选都到不了时以 `ok:false` resolve 而非抛错：不暴露模型列表的
 * provider 是正常情况，不是异常状态。
 */
export async function fetchProviderModels(
  baseUrl: string,
  apiKey: string,
  protocol: string,
  fetchImpl: AgentFetch = defaultFetch
): Promise<AgentModelListResult> {
  const urls = candidateModelUrls(baseUrl)
  if (urls.length === 0) return { ok: false, message: 'no base url configured' }
  if (!apiKey) return { ok: false, message: 'provider has no stored credential' }

  const styles = authStyles(apiKey, protocol)

  let lastMessage = 'request failed'
  for (const url of urls) {
    for (const style of styles) {
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: style.headers,
          redirect: 'error',
          signal: AbortSignal.timeout(12_000)
        })
        const text = await response.text()
        if (!response.ok) {
          let parsed: unknown = null
          try {
            parsed = JSON.parse(text)
          } catch {
            // 非 JSON 错误体：状态码本身就是有用信息
          }
          lastMessage = errorDetail(parsed, response.status)
          // 404 说明路径错了、不是凭据错了，换认证风格只会重复同样的落空 —— 换下
          // 一个 URL。其它（401/403…）值得换风格再试。
          if (response.status === 404) break
          continue
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          lastMessage = 'response was not JSON'
          continue
        }
        const models = extractModelIds(parsed)
        if (models.length === 0) {
          lastMessage = 'no models in the response'
          continue
        }
        return { ok: true, models, usedUrl: url }
      } catch (e) {
        const name = e instanceof Error ? e.name : ''
        lastMessage =
          name === 'TimeoutError'
            ? 'request timed out'
            : sanitize(e instanceof Error ? e.message : String(e))
        // 端点不可达，另一种认证风格帮不上忙。
        break
      }
    }
  }
  return { ok: false, message: lastMessage }
}
