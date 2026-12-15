import type { ParseContext, ProviderDef, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/**
 * Warp AI 用量（用户自己的 API key，`wk-…`）。
 *
 * 注意：这把 key 不是只读的 —— 同一个凭证可以发起计费 agent 运行，所以
 * 文案要引导用户使用专用短效 key，绝不要主账号 key。
 *
 * 端点（未公开的 GraphQL，请求形状对齐 CodexBar 的 WarpUsageFetcher）：
 * POST https://app.warp.dev/graphql/v2?op=GetRequestLimitInfo，query 在 JSON
 * body 里。端点只接受 POST（GET 会被 Web SPA 应答），所以请求在 parseResponse
 * 内通过 ctx.fetch 的 POST 覆盖发出，并 skipPreflight。
 *
 * Warp 边缘会拒绝带浏览器 Origin 的请求，所以适配器声明应用自己的 origin
 * （与 Cursor 声明 cursor.com 同理）。主进程会原样带上该头。
 */

const GRAPHQL_URL = 'https://app.warp.dev/graphql/v2?op=GetRequestLimitInfo'
/** 边缘限流器要求 UA 匹配官方客户端模式 */
const WARP_UA = 'Warp/1.0'
/** 恶意载荷不能把加赠求和变成无界扫描 */
const GRANTS_CAP = 64

interface WarpLimitInfo {
  isUnlimited?: unknown
  nextRefreshTime?: unknown
  requestLimit?: unknown
  requestsUsedSinceLastRefresh?: unknown
}

interface WarpGrant {
  requestCreditsGranted?: unknown
  requestCreditsRemaining?: unknown
  expiration?: unknown
}

const GRAPHQL_QUERY = `query GetRequestLimitInfo($requestContext: RequestContext!) {
  user(requestContext: $requestContext) {
    __typename
    ... on UserOutput {
      user {
        requestLimitInfo {
          isUnlimited
          nextRefreshTime
          requestLimit
          requestsUsedSinceLastRefresh
        }
        bonusGrants {
          requestCreditsGranted
          requestCreditsRemaining
          expiration
        }
        workspaces {
          bonusGrantsInfo {
            grants {
              requestCreditsGranted
              requestCreditsRemaining
              expiration
            }
          }
        }
      }
    }
  }
}`

function objOf(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 整数计数；proto 风格载荷可能把整数报成字符串 */
function intOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  return null
}

/** epoch 数字或 ISO 串 → epoch ms；否则 null */
function toEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string' && value.trim() !== '' && !/^\s*\d+(\.\d+)?\s*$/.test(value)) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? (parsed < 1e12 ? parsed * 1000 : parsed) : null
  }
  return null
}

/** 汇总加赠（用户级 + 工作区级）成一个池 */
function bonusPool(grants: WarpGrant[]): { granted: number; remaining: number; expiresAt: number | null } {
  let granted = 0
  let remaining = 0
  let expiresAt: number | null = null
  for (const grant of grants.slice(0, GRANTS_CAP)) {
    const size = intOf(grant.requestCreditsGranted)
    const left = intOf(grant.requestCreditsRemaining)
    if (size == null || size < 0 || left == null || left < 0 || left > size) continue
    granted += size
    remaining += left
    if (left > 0) {
      const expiry = toEpochMs(grant.expiration)
      if (expiry != null && (expiresAt == null || expiry < expiresAt)) expiresAt = expiry
    }
  }
  return { granted, remaining, expiresAt }
}

export const warp: ProviderDef = {
  id: 'warp',
  name: 'Warp',
  taglineKey: 'usage.providers.warp.tagline',
  logo: 'warp',
  docsUrl: 'https://docs.warp.dev/reference/cli/api-keys',
  keyUrl: 'https://docs.warp.dev/reference/cli/api-keys',
  // POST 请求在 parseResponse 内发出；GET 预检无法携带 GraphQL body
  skipPreflight: true,
  buildRequest() {
    return { url: GRAPHQL_URL, headers: {} }
  },
  async parseResponse(_json, ctx?: ParseContext) {
    const fetchFn = ctx?.fetch
    const key = (ctx?.key ?? '').trim()
    const locale = ctx?.locale ?? 'zh-CN'
    if (!fetchFn) return []
    if (!key) throw new Error(tFor(locale, 'usage.providerErrors.keyInvalid'))

    const variables = {
      requestContext: {
        clientContext: {},
        osContext: { category: 'windows', name: 'windows', version: '10.0' }
      }
    }

    let res: Response
    try {
      res = await fetchFn(
        GRAPHQL_URL,
        {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-warp-client-id': 'warp-app',
          'x-warp-os-category': 'windows',
          'x-warp-os-name': 'windows',
          'x-warp-os-version': '10.0',
          'User-Agent': WARP_UA,
          // 刻意声明：边缘拒绝的是浏览器 Origin，应用自己的 origin 才是合法客户端身份
          Origin: 'https://app.warp.dev'
        },
        {
          method: 'POST',
          body: JSON.stringify({ query: GRAPHQL_QUERY, variables, operationName: 'GetRequestLimitInfo' })
        }
      )
    } catch {
      throw new Error(tFor(locale, 'usage.providerErrors.networkFailed'))
    }
    if (res.status === 401 || res.status === 403) throw new Error(tFor(locale, 'usage.providerErrors.keyInvalid'))
    if (!res.ok) throw new Error(`HTTP ${res.status}`)

    const json = objOf(await res.json().catch(() => null))
    if (!json) throw new Error(tFor(locale, 'usage.providerErrors.badResponse'))
    // GraphQL 级错误走 HTTP 200：按服务端消息失败，绝不从错误载荷里编出额度
    const errors = Array.isArray(json.errors) ? json.errors : []
    if (errors.length > 0) {
      const message = objOf(errors[0])?.['message']
      throw new Error(
        typeof message === 'string' && message !== ''
          ? message
          : tFor(locale, 'usage.providerErrors.queryFailed')
      )
    }
    const data = objOf(json.data)
    const user = objOf(data?.['user'])
    // user 是 union：错误分支只带 __typename，没有数字
    if (user?.['__typename'] !== 'UserOutput') throw new Error(tFor(locale, 'usage.providerErrors.queryFailed'))
    const inner = objOf(user['user'])
    const limitInfo = objOf(inner?.['requestLimitInfo']) as WarpLimitInfo | null
    if (!limitInfo) throw new Error(tFor(locale, 'usage.providerErrors.badResponse'))

    const metrics: UsageMetric[] = []
    const unlimited = limitInfo.isUnlimited === true
    const limit = intOf(limitInfo.requestLimit)
    const used = intOf(limitInfo.requestsUsedSinceLastRefresh)
    const resetsAt = toEpochMs(limitInfo.nextRefreshTime) ?? undefined
    if (unlimited) {
      // 无限套餐也给一行：0% 保留进度条，但不声称已消耗额度
      metrics.push({ id: 'warp-requests', label: tFor(locale, 'usage.windows.warpMonthlyRequests'), kind: 'percent', percent: 0 })
    } else if (limit != null && limit > 0 && used != null && used >= 0) {
      metrics.push({
        id: 'warp-requests',
        label: tFor(locale, 'usage.windows.warpMonthlyRequests'),
        kind: 'percent',
        percent: Math.min(100, Math.max(0, (used / limit) * 100)),
        used,
        total: limit,
        resetsAt
      })
    }

    // 加赠 credits：用户级 + 工作区级两个池合并（Warp 先扣月请求，再扣加赠；
    // 两池并排展示，绝不合并成一个百分比）
    const grantsRaw = inner?.['bonusGrants']
    const userGrants = Array.isArray(grantsRaw) ? (grantsRaw as WarpGrant[]) : []
    const workspaces = objOf(inner?.['workspaces'])
    const bonusGrantsInfo = objOf(workspaces?.['bonusGrantsInfo'])
    const workspaceGrants = Array.isArray(bonusGrantsInfo?.['grants'])
      ? (bonusGrantsInfo['grants'] as WarpGrant[])
      : []
    const pool = bonusPool([...userGrants, ...workspaceGrants])
    if (pool.granted > 0 || pool.remaining > 0) {
      // bonusPool 已过滤 remaining > granted 的条目，所以 granted === 0 只可能是
      // granted === remaining === 0，被上面的 guard 排除，不需要 : 100 分支
      const percent = Math.min(
        100,
        Math.max(0, ((pool.granted - pool.remaining) / Math.max(1, pool.granted)) * 100)
      )
      metrics.push({
        id: 'warp-bonus',
        label: tFor(locale, 'usage.windows.warpBonusCredits'),
        kind: 'percent',
        percent,
        used: pool.granted - pool.remaining,
        total: pool.granted,
        resetsAt: pool.expiresAt ?? undefined
      })
    }

    if (metrics.length === 0) throw new Error(tFor(locale, 'usage.providerErrors.noWindows'))
    return metrics
  }
}
