import { errorDetail, sanitize, type AgentFetch } from './agentModelList'
import type { AgentModelTestResult } from '../../shared/usage/agentConfig'

/**
 * 通过一个已配置模型发最小请求，看它是否应答。
 *
 * 这是真实调用，不是配置检查 —— 只在显式点击时发出，消耗少量 token。请求刻意是
 * 协议允许的最小内容，因为要回答的是「这个模型到底会不会应答」，不是「它好不好」。
 *
 * 端点形状并不统一，所以沿用在模型列表里用过的策略：一张短路径候选表，加上两种
 * 凭据风格，停在第一个拿到应答的尝试。
 */

/** 探测可能发出的请求，按值得尝试的顺序 */
interface Attempt {
  url: string
  headers: Record<string, string>
  body: string
}

/** 足够慢网关，又不至于让人以为卡死 */
const TIMEOUT_MS = 20_000

/** 每次探测的输出预算 —— 足够让推理模型不被直接拒绝 */
const MAX_OUTPUT_TOKENS = 16

function isAnthropic(protocol: string): boolean {
  return protocol === 'anthropic' || protocol === 'anthropic-messages'
}

function isResponses(protocol: string): boolean {
  return protocol === 'openai_responses' || protocol === 'openai-responses'
}

/**
 * 候选请求，最可能的在前。
 *
 * base URL 可能带或不带版本段，网关也可能无论说什么消息格式都用任意一种风格
 * 认证，所以两个轴都走一遍。
 */
function buildAttempts(
  baseUrl: string,
  apiKey: string,
  protocol: string,
  modelId: string
): Attempt[] {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (!base) return []
  const versioned = /\/v\d+$/i.test(base)
  const anthropic = isAnthropic(protocol)
  const responses = isResponses(protocol)

  const paths = anthropic
    ? versioned
      ? ['/messages']
      : ['/v1/messages', '/messages']
    : responses
      ? versioned
        ? ['/responses']
        : ['/v1/responses', '/responses']
      : versioned
        ? ['/chat/completions']
        : ['/v1/chat/completions', '/chat/completions']

  const payload = anthropic
    ? { model: modelId, max_tokens: MAX_OUTPUT_TOKENS, messages: [{ role: 'user', content: 'ping' }] }
    : responses
      ? { model: modelId, input: 'ping', max_output_tokens: MAX_OUTPUT_TOKENS }
      : {
          model: modelId,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: MAX_OUTPUT_TOKENS
        }
  const body = JSON.stringify(payload)

  const jsonHeaders = { 'content-type': 'application/json' }
  const credentialHeaders: Record<string, string>[] = anthropic
    ? [
        { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', ...jsonHeaders },
        { Authorization: `Bearer ${apiKey}`, ...jsonHeaders }
      ]
    : [
        { Authorization: `Bearer ${apiKey}`, ...jsonHeaders },
        { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', ...jsonHeaders }
      ]

  const attempts: Attempt[] = []
  for (const path of paths) {
    for (const headers of credentialHeaders) {
      attempts.push({ url: `${base}${path}`, headers, body })
    }
  }
  return attempts
}

/**
 * 探测一个模型。
 *
 * 2xx 就算能用，不论回了什么 —— 截断或空的补全仍然证明凭据、端点与模型 id 都
 * 被接受。其它都是失败，网关自己的措辞会下发给用户（剥掉凭据形状的内容），因为
 * 它通常是最可操作的信息。
 */
export async function testProviderModel(
  baseUrl: string,
  apiKey: string,
  protocol: string,
  modelId: string,
  fetchImpl?: AgentFetch
): Promise<AgentModelTestResult> {
  const attempts = buildAttempts(baseUrl, apiKey, protocol, modelId)
  if (attempts.length === 0) return { ok: false, message: 'no base url configured' }
  if (!apiKey) return { ok: false, message: 'provider has no stored credential' }

  const doFetch: AgentFetch =
    fetchImpl ??
    (async (url, init) => {
      const { net } = await import('electron')
      return net.fetch(url, init)
    })

  const started = Date.now()
  let lastMessage = 'request failed'
  let lastStatus: number | undefined
  /**
   * The first non-404 failure, kept for the final report.
   *
   * The candidate walk tries a versioned path and an unversioned one; when the
   * first answers "401 wrong key" and the second only 404s, reporting the 404
   * ("no route") hides the one actionable fact. The first informative status
   * therefore wins over a later "path not found".
   */
  let bestMessage: string | undefined
  let bestStatus: number | undefined

  for (const attempt of attempts) {
    try {
      const response = await doFetch(attempt.url, {
        method: 'POST',
        headers: attempt.headers,
        body: attempt.body,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
      const text = await response.text()
      if (response.ok) {
        return { ok: true, ms: Date.now() - started, status: response.status, message: attempt.url }
      }
      let parsed: unknown = null
      try {
        parsed = JSON.parse(text)
      } catch {
        // 非 JSON 错误体仍然带状态码
      }
      lastMessage = errorDetail(parsed, response.status)
      lastStatus = response.status
      if (response.status !== 404 && bestStatus === undefined) {
        bestStatus = response.status
        bestMessage = lastMessage
      }
      // 404 说明路径错，而不是凭据错，换认证风格只会重复同样的落空 —— 换下一个路径。
      if (response.status === 404) continue
      // 401/403 通常意味着另一种凭据风格才对，但 400/422 是请求体本身被拒 ——
      // 换 header 重试没有意义。
      if (response.status === 400 || response.status === 422) break
    } catch (e) {
      const name = e instanceof Error ? e.name : ''
      lastMessage =
        name === 'TimeoutError'
          ? `no response within ${TIMEOUT_MS / 1000}s`
          : sanitize(e instanceof Error ? e.message : String(e))
      break
    }
  }

  if (bestStatus !== undefined) {
    return { ok: false, ms: Date.now() - started, status: bestStatus, message: bestMessage }
  }
  return { ok: false, ms: Date.now() - started, status: lastStatus, message: lastMessage }
}
