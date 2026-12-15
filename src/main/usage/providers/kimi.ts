import type { ParseContext, ProviderDef, UsageLocale, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/** Kimi Code 订阅额度面：5 小时 / 周窗口，按套餐额度的百分比上报。 */
const KIMI_CODE_USAGES_URL = 'https://api.kimi.com/coding/v1/usages'

interface BalanceBody {
  code?: number
  data?: { available_balance?: number; voucher_balance?: number; cash_balance?: number }
}

/**
 * Kimi / Moonshot 适配器：Moonshot 平台余额 + Kimi Code 套餐窗口。
 *
 * 两个站点是独立账号（各有独立余额主机与币种），套餐端点两边相同。
 * 余额与订阅额度是两套独立凭证：Moonshot 平台 key 只出余额，Kimi Code
 * token 会被余额端点以 401 拒绝。余额能答就以余额为主；被拒时用套餐额度
 * 兜底，而不是笼统报「key 无效」。
 *
 * 与多数适配器不同，这里用 skipPreflight 自己发余额请求：共享传输层会在
 * parseResponse 之前把 401/403 变成通用错误，而那正是需要区分的情况。
 */
function kimiDef(site: 'cn' | 'intl'): ProviderDef {
  const intl = site === 'intl'
  const id = intl ? 'kimi-intl' : 'kimi'
  const currency = intl ? 'USD' : 'CNY'
  const taglineId = intl ? 'kimi-intl' : 'kimi'
  const def: ProviderDef = {
    id,
    name: intl ? 'Kimi / Moonshot Intl' : 'Kimi / Moonshot',
    taglineKey: `usage.providers.${taglineId}.tagline`,
    logo: 'kimi-color',
    // 两个站点共用一个控制台：platform.moonshot.cn 会跳到这里
    docsUrl: 'https://platform.kimi.com/docs/api/balance',
    keyUrl: 'https://platform.kimi.com/console/api-keys',
    buildRequest(key) {
      return {
        url: `https://api.moonshot.${intl ? 'ai' : 'cn'}/v1/users/me/balance`,
        headers: { Authorization: `Bearer ${key}` }
      }
    },
    // 余额请求由 parseResponse 通过同一个构建器发出，见模块注释
    skipPreflight: true,
    async parseResponse(json, ctx?: ParseContext) {
      const locale = ctx?.locale ?? 'zh-CN'
      const err = (key: string): string => tFor(locale, `usage.providerErrors.${key}`)
      const key = ctx?.key
      const fetchFn = ctx?.fetch

      let balance: BalanceBody | null = null
      let httpStatus = 0
      // 调用方递进来的非空载荷就地解析（保持适配器可独立使用）；
      // 经传输层时载荷为空（skipPreflight），余额请求在这里发出。
      const handed = json as BalanceBody | null
      if (handed && typeof handed === 'object' && Object.keys(handed).length > 0) {
        balance = handed
        httpStatus = 200
      } else if (fetchFn) {
        try {
          const req = def.buildRequest(key ?? '')
          const res = await fetchFn(req.url, req.headers)
          httpStatus = res.status
          if (res.ok) balance = (await res.json().catch(() => null)) as BalanceBody | null
        } catch {
          // 传输层失败（离线等）：状态保持 0，没有响应体
        }
      } else {
        return []
      }

      const d = balance?.data
      if (balance && balance.code === 0 && d) {
        if (typeof d.available_balance !== 'number') {
          throw new Error(err('badResponse'))
        }
        const metric: UsageMetric = {
          id: 'kimi-available',
          label: tFor(locale, 'usage.provider.availableBalance'),
          kind: 'balance',
          remaining: d.available_balance,
          unit: currency,
          detail: [
            { label: tFor(locale, 'usage.provider.cashBalance'), value: d.cash_balance ?? 0 },
            { label: tFor(locale, 'usage.provider.voucherBalance'), value: d.voucher_balance ?? 0 }
          ]
        }
        const metrics: UsageMetric[] = [metric]

        // 套餐窗口是可选面（同一 API key 镜像）：失败不影响上面余额
        if (fetchFn) {
          try {
            metrics.push(...(await fetchKimiPlan(fetchFn, key, planLabels(locale))))
          } catch {
            // 套餐端点不可用 / 过期：余额照常显示
          }
        }
        return metrics
      }

      // 平台余额不可用：同一 key 可能仍是 Kimi Code 订阅凭证，额度才是有用的
      if (fetchFn) {
        try {
          const planMetrics = await fetchKimiPlan(fetchFn, key, planLabels(locale))
          if (planMetrics.length > 0) return planMetrics
        } catch {
          // 继续走下面的可操作诊断
        }
      }

      if (
        httpStatus === 401 ||
        httpStatus === 403 ||
        (balance != null && typeof balance.code === 'number' && balance.code !== 0)
      ) {
        throw new Error(err('kimiWrongSurface'))
      }
      if (httpStatus === 0) throw new Error(err('networkFailed'))
      if (httpStatus !== 200) throw new Error(`HTTP ${httpStatus}`)
      throw new Error(err('badResponse'))
    }
  }
  return def
}

export const kimi = kimiDef('cn')
export const kimiIntl = kimiDef('intl')

function planLabels(locale: UsageLocale): {
  fiveHour: string
  weekly: string
  monthTotal: string
  monthCode: string
} {
  return {
    fiveHour: tFor(locale, 'usage.windows.fiveHour'),
    weekly: tFor(locale, 'usage.windows.weeklyPlan'),
    monthTotal: tFor(locale, 'usage.windows.monthly'),
    monthCode: tFor(locale, 'usage.windows.planQuota')
  }
}

/**
 * Kimi Code 套餐窗口：parseResponse 两条分支共用（成功路径追加到余额，
 * 凭证被拒路径用作兜底视图）。端点报的是套餐额度的百分比。
 */
async function fetchKimiPlan(
  fetchFn: (url: string, headers: Record<string, string>) => Promise<Response>,
  key: string | undefined,
  labels: { fiveHour: string; weekly: string; monthTotal: string; monthCode: string }
): Promise<UsageMetric[]> {
  const res = await fetchFn(KIMI_CODE_USAGES_URL, {
    Authorization: `Bearer ${key ?? ''}`,
    Accept: 'application/json'
  })
  if (!res.ok) return []
  const body = (await res.json()) as {
    usages?: unknown
    limits?: unknown
    usage?: { limit?: number | string; remaining?: number | string; resetTime?: number | string }
  }
  const asNum = (v: unknown): number | undefined => {
    const n = typeof v === 'string' ? Number(v) : v
    return typeof n === 'number' && Number.isFinite(n) ? n : undefined
  }
  const resetAt = (v: unknown): number | undefined => {
    // 新版是 ISO-8601 字符串，旧版是 epoch 数字
    if (typeof v === 'string' && !/^\d+$/.test(v)) {
      const ms = Date.parse(v)
      return Number.isFinite(ms) ? ms : undefined
    }
    const n = asNum(v)
    if (n == null) return undefined
    // 秒或毫秒：小于 1e12 视为秒
    return n < 1e12 ? n * 1000 : n
  }
  const metrics: UsageMetric[] = []

  // 新「quota model」：usages.{limit_5h,limit_7d,limit_month_total,limit_month_code}
  // 各带 0–1 的 used_ratio；存在时优先，旧字段仅作回退。
  const usages = body.usages
  if (usages && typeof usages === 'object') {
    const map: Array<[string, string, string]> = [
      ['limit_5h', 'kimi-plan-5h', labels.fiveHour],
      ['limit_7d', 'kimi-plan-weekly', labels.weekly],
      ['limit_month_total', 'kimi-plan-month-total', labels.monthTotal],
      ['limit_month_code', 'kimi-plan-month-code', labels.monthCode]
    ]
    const u = usages as Record<string, unknown>
    for (const [key_, id, label] of map) {
      const entry = u[key_]
      if (!entry || typeof entry !== 'object') continue
      const e = entry as Record<string, unknown>
      const ratio = asNum(e.used_ratio)
      if (ratio == null) continue
      // 比例大于 1 说明已经是百分比
      const percent = ratio <= 1 ? ratio * 100 : ratio
      metrics.push({
        id,
        label,
        kind: 'percent',
        percent: Math.min(100, Math.max(0, percent)),
        resetsAt: resetAt(e.reset_time ?? e.resetTime)
      })
    }
    if (metrics.length > 0) return metrics
  }

  // 线上观察到的形状：limits: [{ detail: {...} }]（数组）——数组与对象两种都容错
  const limitDetails: (number | string | undefined)[] = []
  const limitRemainings: (number | string | undefined)[] = []
  const limitResets: (number | string | undefined)[] = []
  const rawLimits = body.limits
  if (Array.isArray(rawLimits)) {
    for (const item of rawLimits) {
      const d = (
        item as { detail?: { limit?: number | string; remaining?: number | string; resetTime?: number | string } }
      )?.detail
      if (!d) continue
      limitDetails.push(d.limit)
      limitRemainings.push(d.remaining)
      limitResets.push(d.resetTime)
    }
  } else if (rawLimits && typeof rawLimits === 'object') {
    const d = (
      rawLimits as { detail?: { limit?: number | string; remaining?: number | string; resetTime?: number | string } }
    ).detail
    if (d) {
      limitDetails.push(d.limit)
      limitRemainings.push(d.remaining)
      limitResets.push(d.resetTime)
    }
  }
  limitDetails.forEach((limitRaw, i) => {
    const limit = asNum(limitRaw)
    const remaining = asNum(limitRemainings[i])
    if (limit == null || limit <= 0) return
    const used = Math.max(0, limit - (remaining ?? limit))
    metrics.push({
      id: `kimi-plan-5h-${i}`,
      label: labels.fiveHour,
      kind: 'percent',
      percent: Math.min(100, (used / limit) * 100),
      used,
      total: limit,
      resetsAt: resetAt(limitResets[i])
    })
  })
  const weekly = body.usage
  if (weekly) {
    const limit = asNum(weekly.limit)
    const remaining = asNum(weekly.remaining)
    if (limit != null && limit > 0) {
      const used = Math.max(0, limit - (remaining ?? limit))
      metrics.push({
        id: 'kimi-plan-weekly',
        label: labels.weekly,
        kind: 'percent',
        percent: Math.min(100, (used / limit) * 100),
        used,
        total: limit,
        resetsAt: resetAt(weekly.resetTime)
      })
    }
  }
  return metrics
}
