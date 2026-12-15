import type { ParseContext, ProviderDef, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/**
 * Command Code GOAT 适配器。
 *
 * 鉴权用账号 API key（`user_…`，CLI 存在 ~/.commandcode/auth.json 的那个），
 * 不是会话 cookie。`/alpha/` 家族接受 Bearer，并返回套餐卡所需全部数据：
 *
 *   GET /alpha/billing/credits       → credit 余额 + 5h/周窗口
 *   GET /alpha/billing/subscriptions → 套餐 id/状态 + 计费周期
 *   GET /alpha/usage/summary         → 累计花费 / token / 调用数
 *
 * 逐请求明细端点（/internal/usage）只认 cookie，刻意不查：套餐页只需余额与
 * 窗口，要求 cookie 会让添加账号变得非常麻烦。
 *
 * 三个请求都在 parseResponse 内经 ctx.fetch 并发发出，buildRequest 只发占位。
 */

const BASE = 'https://api.commandcode.ai'

/** 该接口把数字报成字符串 */
function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

interface CreditsBody {
  credits?: Record<string, unknown>
  windowLimits?: {
    fiveHour?: { used?: unknown; cap?: unknown; resetAt?: unknown }
    weekly?: { used?: unknown; cap?: unknown; resetAt?: unknown }
  }
}

interface SubscriptionsBody {
  data?: {
    status?: unknown
    currentPeriodEnd?: unknown
  }
}

/** 一个 windowLimit 条目 → 百分比指标；窗口缺失/为空时返回 null */
function windowMetric(
  id: string,
  label: string,
  win: { used?: unknown; cap?: unknown; resetAt?: unknown } | undefined
): UsageMetric | null {
  const cap = num(win?.cap)
  if (!win || cap == null || cap <= 0) return null
  const used = num(win.used) ?? 0
  const reset = num(win.resetAt)
  return {
    id,
    label,
    kind: 'percent',
    percent: Math.min(100, (used / cap) * 100),
    used,
    total: cap,
    // resetAt 可能是 epoch ms（较大）或 epoch 秒
    resetsAt: reset != null ? (reset < 1e12 ? reset * 1000 : reset) : undefined
  }
}

export const commandcode: ProviderDef = {
  id: 'commandcode',
  name: 'Command Code GOAT',
  taglineKey: 'usage.providers.commandcode.tagline',
  logo: 'commandcode-avatar',
  docsUrl: 'https://commandcode.ai/docs',
  keyUrl: 'https://commandcode.ai/settings/keys',
  buildRequest() {
    // 真实请求在 parseResponse 内（三端点扇出）；占位只满足传输契约
    return { url: `${BASE}/alpha/billing/credits`, headers: {} }
  },
  skipPreflight: true,
  async parseResponse(_json, ctx?: ParseContext) {
    const fetchFn = ctx?.fetch
    const key = (ctx?.key ?? '').trim()
    const locale = ctx?.locale ?? 'zh-CN'
    if (!fetchFn) return []
    if (!key) throw new Error(tFor(locale, 'usage.providerErrors.keyInvalid'))

    const auth = { Authorization: `Bearer ${key}`, Accept: 'application/json' }
    const get = (path: string): Promise<Response> => fetchFn(`${BASE}${path}`, auth)

    let creditsRes: Response
    try {
      creditsRes = await get('/alpha/billing/credits')
    } catch {
      throw new Error(tFor(locale, 'usage.providerErrors.networkFailed'))
    }
    if (creditsRes.status === 401 || creditsRes.status === 403) {
      throw new Error(tFor(locale, 'usage.providerErrors.keyInvalid'))
    }
    if (!creditsRes.ok) throw new Error(`HTTP ${creditsRes.status}`)

    const creditsBody = (await creditsRes.json().catch(() => null)) as CreditsBody | null
    if (!creditsBody || typeof creditsBody !== 'object') {
      throw new Error(tFor(locale, 'usage.providerErrors.badResponse'))
    }

    // 累计汇总只是附加信息：失败绝不能遮住卡片核心的余额与窗口
    const summaryBody = await get('/alpha/usage/summary')
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)

    // 订阅同理：没有到期行卡片依然完整，失败降级为不显示
    const subsBody = await get('/alpha/billing/subscriptions')
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)

    const credits = (creditsBody.credits ?? creditsBody) as Record<string, unknown>
    const metrics: UsageMetric[] = []

    // 主 credit 余额（月度 + 购买 + 免费合并成一个数）
    const balance =
      num(credits.monthlyCredits) ??
      num(credits.credits) ??
      num(credits.balance) ??
      num(credits.remainingCredits) ??
      num(credits.availableCredits)
    if (balance != null) {
      const details: { label: string; value: number }[] = []
      const purchased = num(credits.purchasedCredits)
      if (purchased != null) details.push({ label: tFor(locale, 'usage.provider.topUpBalance'), value: purchased })
      const free = num(credits.freeCredits)
      if (free != null) details.push({ label: tFor(locale, 'usage.provider.grantBalance'), value: free })
      metrics.push({
        id: 'commandcode-credits',
        label: tFor(locale, 'usage.provider.balanceLabel', { currency: 'USD' }),
        kind: 'balance',
        remaining: balance,
        unit: 'USD',
        detail: details
      })
    }

    // 额度窗口对齐 CLI 自己的展示（5h 滚动 + 周）
    const five = windowMetric('commandcode-5h', tFor(locale, 'usage.windows.fiveHour'), creditsBody.windowLimits?.fiveHour)
    if (five) metrics.push(five)
    const weekly = windowMetric(
      'commandcode-week',
      tFor(locale, 'usage.windows.weeklyPlan'),
      creditsBody.windowLimits?.weekly
    )
    if (weekly) metrics.push(weekly)

    // 订阅周期结束（ISO 字符串）。只有 active 订阅的续费日期才有意义；
    // canceled / past-due / trialing 显示「到期」会误导。
    const subs = subsBody as SubscriptionsBody | null
    const periodEnd = subs?.data?.currentPeriodEnd
    const expiresAt =
      typeof periodEnd === 'string' && subs?.data?.status === 'active'
        ? (() => {
            const parsed = Date.parse(periodEnd)
            return Number.isNaN(parsed) ? undefined : parsed
          })()
        : undefined
    if (expiresAt != null) {
      metrics.push({
        id: 'commandcode-expiry',
        label: tFor(locale, 'usage.provider.planExpiry'),
        kind: 'expiry',
        expiresAt
      })
    }

    // 累计数据成为余额指标的明细行
    const summary = summaryBody as Record<string, unknown> | null
    const totalCost = num(summary?.totalCost)
    const totalCalls = num(summary?.totalCount)
    if (balance != null && (totalCost != null || totalCalls != null)) {
      const bal = metrics[0]
      if (bal?.kind === 'balance') {
        bal.detail = bal.detail ?? []
        if (totalCost != null) bal.detail.push({ label: tFor(locale, 'usage.provider.lifetimeCost'), value: totalCost })
        if (totalCalls != null) bal.detail.push({ label: tFor(locale, 'usage.provider.lifetimeCalls'), value: totalCalls })
      }
    }

    if (metrics.length === 0) throw new Error(tFor(locale, 'usage.providerErrors.noWindows'))
    return metrics
  }
}
