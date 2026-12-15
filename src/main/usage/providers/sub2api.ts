import type { ParseContext, ProviderDef, UsageLocale, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/**
 * Sub2API 自建网关：`GET {base}/v1/usage` 一次返回该 key 的全部额度面。
 *
 * 凭据就是网关签发的推理 key（`sk-…`，与调 `/v1/chat/completions` 的那把是同一把），
 * 站点自建、域名不固定，所以账号必须填 baseUrl。skipPreflight：真实请求在
 * parseResponse 内经 ctx.fetch 发出，这样 401 与「不像 Sub2API」才能分开报。
 *
 * 响应形状（字段名随版本略有出入，数字一律兼容数字串）：
 *
 *   { isValid, mode: 'quota' | 'unrestricted',
 *     quota: { limit, used, remaining },
 *     rate_limits: [{ window: '5h' | '1d' | '7d', limit, used, remaining, reset_at }],
 *     subscription: { daily_usage_usd, daily_limit_usd, weekly_*, monthly_* },
 *     balance }
 *
 * 行顺序：额度总窗口 → 限流窗口 → 订阅窗口（仅 unrestricted）→ 余额兜底。
 */

/** 限流窗口的窗口标签：只认这三个已知长度，其余用响应里的 token 原样当标签 */
const WINDOW_LABEL_KEYS: Record<string, string> = {
  '5h': 'usage.windows.rolling',
  '1d': 'usage.metric.daily',
  '7d': 'usage.windows.weekly'
}

const RATE_LIMIT_CAP = 20

/** 站点地址归一：去空白 → 去尾斜杠 → 剥一层尾部 /v1（调用方常直接填推理地址） */
function normalizeBase(raw: string | undefined): string {
  let base = (raw ?? '').trim().replace(/\/+$/, '')
  base = base.replace(/\/v1$/i, '')
  return base.replace(/\/+$/, '')
}

function isHttpBase(base: string): boolean {
  if (base === '' || !/^https?:\/\//i.test(base)) return false
  try {
    const parsed = new URL(base)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function objOf(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** RFC3339 的 reset_at → epoch ms；解析不出来就不显示倒计时 */
function epochFromDate(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Date.parse(value.trim())
  return Number.isFinite(parsed) ? parsed : undefined
}

function percentOf(used: number, limit: number): number {
  return limit > 0 ? Math.min(100, Math.max(0, (used / limit) * 100)) : 0
}

/**
 * 窗口标签：已知长度走词条；未知长度（如 `30d`）用响应里的 token 原样显示 ——
 * 冒充「每日额度」会读错，补上 `usage.metric.window` 后把这里换成它就是一行。
 */
function rateLimitLabel(locale: UsageLocale, window: unknown): string {
  const token = typeof window === 'string' ? window.trim() : ''
  const key = WINDOW_LABEL_KEYS[token]
  if (key) return tFor(locale, key)
  // 标签直接来自响应：只放行短 token，畸形载荷不能往界面上塞长串
  if (/^[0-9a-zA-Z._-]{1,12}$/.test(token)) return token
  return tFor(locale, 'usage.metric.daily')
}

export const sub2api: ProviderDef = {
  id: 'sub2api',
  name: 'Sub2API',
  taglineKey: 'usage.providers.sub2api.tagline',
  logo: 'sub2api',
  docsUrl: 'https://github.com/Wei-Shaw/sub2api',
  // 自建站点：key 在用户自己的网关后台「令牌」页创建
  keyUrl: 'https://github.com/Wei-Shaw/sub2api',
  requiresBaseUrl: true,
  buildRequest() {
    // skipPreflight 下不会被请求；此处不能抛错，否则异常会逃出错误分类
    return { url: 'https://sub2api.invalid/', headers: {} }
  },
  skipPreflight: true,
  async parseResponse(_json, ctx?: ParseContext) {
    const locale = ctx?.locale ?? 'zh-CN'
    const key = (ctx?.key ?? '').trim()
    const base = normalizeBase(ctx?.baseUrl)
    const fetchFn = ctx?.fetch

    if (!isHttpBase(base)) throw new Error(tFor(locale, 'usage.providers.sub2api.missingBaseUrl'))
    if (!fetchFn) return []

    let res: Response
    try {
      res = await fetchFn(`${base}/v1/usage`, {
        Accept: 'application/json',
        Authorization: `Bearer ${key}`
      })
    } catch {
      throw new Error(tFor(locale, 'usage.providerErrors.networkFailed'))
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(tFor(locale, 'usage.providers.sub2api.keyInvalid'))
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)

    const body = objOf(await res.json().catch(() => null))
    if (body?.isValid === false) throw new Error(tFor(locale, 'usage.providers.sub2api.keyInvalid'))
    // 没有 mode = 这个地址不是 Sub2API（可能填成了别的站点根路径）
    const mode = typeof body?.mode === 'string' ? body.mode.trim() : ''
    if (!body || mode === '') throw new Error(tFor(locale, 'usage.providers.sub2api.notGateway'))

    const metrics: UsageMetric[] = []

    // 1) 额度总窗口
    const quota = objOf(body.quota)
    const quotaLimit = num(quota?.limit)
    if (quotaLimit !== undefined && quotaLimit > 0) {
      const used = Math.max(0, num(quota?.used) ?? 0)
      metrics.push({
        id: 'sub2api-quota',
        label: tFor(locale, 'usage.metric.quota'),
        kind: 'percent',
        percent: percentOf(used, quotaLimit),
        used,
        total: quotaLimit,
        remaining: num(quota?.remaining) ?? Math.max(0, quotaLimit - used),
        unit: 'USD'
      })
    }

    // 2) 限流窗口（5h / 日 / 周）
    const rateLimits = body.rate_limits
    if (Array.isArray(rateLimits)) {
      rateLimits.slice(0, RATE_LIMIT_CAP).forEach((raw, index) => {
        const item = objOf(raw)
        const limit = num(item?.limit)
        if (!item || limit === undefined || limit <= 0) return
        const used = Math.max(0, num(item.used) ?? 0)
        const resetsAt = epochFromDate(item.reset_at)
        metrics.push({
          id: `sub2api-rate-${index}`,
          label: rateLimitLabel(locale, item.window),
          kind: 'percent',
          percent: percentOf(used, limit),
          used,
          total: limit,
          remaining: num(item.remaining) ?? Math.max(0, limit - used),
          unit: 'USD',
          ...(resetsAt !== undefined ? { resetsAt } : {})
        })
      })
    }

    // 3) 订阅窗口：只有 unrestricted 模式才按日/周/月下发
    if (mode === 'unrestricted') {
      const sub = objOf(body.subscription)
      const windows: Array<[string, string, string]> = [
        ['daily', 'sub2api-daily', 'usage.metric.daily'],
        ['weekly', 'sub2api-weekly', 'usage.windows.weekly'],
        ['monthly', 'sub2api-monthly', 'usage.windows.monthly']
      ]
      for (const [prefix, id, labelKey] of windows) {
        const limit = num(sub?.[`${prefix}_limit_usd`])
        const usedRaw = num(sub?.[`${prefix}_usage_usd`])
        // 用量与上限都要有，缺一半的下发不是可用窗口
        if (limit === undefined || usedRaw === undefined || limit <= 0) continue
        const used = Math.max(0, usedRaw)
        metrics.push({
          id,
          label: tFor(locale, labelKey),
          kind: 'percent',
          percent: percentOf(used, limit),
          used,
          total: limit,
          remaining: Math.max(0, limit - used),
          unit: 'USD'
        })
      }
    }

    // 4) 没有任何窗口时退回余额（先 balance，再 remaining）
    if (metrics.length === 0) {
      const balance = num(body.balance) ?? num(body.remaining)
      if (balance !== undefined) {
        metrics.push({
          id: 'sub2api-balance',
          label: tFor(locale, 'usage.metric.walletBalance'),
          kind: 'balance',
          remaining: balance,
          unit: 'USD'
        })
      }
    }

    if (metrics.length === 0) throw new Error(tFor(locale, 'usage.providers.sub2api.noUsage'))
    return metrics
  }
}
