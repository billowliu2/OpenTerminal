import type { ParseContext, ProviderDef, UsageLocale, UsageMetric } from '../../../shared/usage'
import { UNLIMITED_KEY } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/**
 * NewAPI / OneAPI 自建中转站：钱包额度 + 可选订阅窗口。
 *
 * 凭据是网页后台的「访问令牌」（控制台 → 个人设置 → 生成/查看访问令牌），
 * **不是** sk- 推理 key：`/api/user/self` 只认后台令牌，还要带 `New-Api-User`
 * 头（后台用户 id）。推理 key 打到这里会被判 401。
 *
 * 站点是自建的、域名不固定，所以账号必须填 baseUrl；skipPreflight 让真实
 * 请求都在 parseResponse 内经 ctx.fetch 发出：
 *
 *   GET {base}/api/user/self          钱包：quota（剩余）/ used_quota（已用）
 *   GET {base}/api/status             折算率 quota_per_unit 与币种符号
 *   GET {base}/api/subscription/self  订阅窗口（可选：没开订阅的站点 404）
 *
 * 额度字段是「额度单位」，要除以 quota_per_unit 才是金额；该折算率只随站点
 * 配置变，模块级缓存 5 分钟，避免每次刷新都多打一个请求。
 */

/** /api/status 不可用时的折算率与币种：NewAPI 出厂默认值 */
const DEFAULT_QUOTA_PER_UNIT = 500000
const DEFAULT_CURRENCY_SYMBOL = '$'
const STATUS_TTL_MS = 5 * 60 * 1000
/** 缓存键是归一后的站点地址；账号数量级很小，仍设上限防畸形输入堆积 */
const STATUS_CACHE_MAX = 64
/** 订阅条目上限：畸形载荷不能把一次解析变成无界循环 */
const SUBSCRIPTION_CAP = 50

interface StatusInfo {
  quotaPerUnit: number
  /** 已归一成 ISO 码或原样符号 */
  currency: string
}

const statusCache = new Map<string, { at: number; info: StatusInfo }>()

const FALLBACK_STATUS: StatusInfo = {
  quotaPerUnit: DEFAULT_QUOTA_PER_UNIT,
  currency: normalizeCurrency(DEFAULT_CURRENCY_SYMBOL)
}

/** 站点自定义币种是显示符号；已知符号归一成 ISO 码，未知符号原样保留 */
function normalizeCurrency(symbol: string): string {
  const s = symbol.trim()
  if (s === '' || s === '$') return 'USD'
  if (s === '¥' || s === '￥') return 'CNY'
  // 通用货币符 ¤ = 站点没配法币，按「配额」显示，不挂 $/¥
  if (s === '¤') return 'credits'
  // 别谎报币种：未知符号原样当 unit，趋势页会为它单独成行而不是并进 USD
  return s
}

/** 账号级币种覆盖：只认 CNY/USD，其余（含自动）回退站点归一结果 */
function resolveCurrency(override: unknown, fallback: string): string {
  return override === 'CNY' || override === 'USD' ? override : fallback
}

/**
 * 站点地址归一：去空白 → 去尾部斜杠 → 剥一层尾部 /v1。
 *
 * 用户通常从「接口地址」一栏复制推理地址（`https://host/v1`），这里剥掉
 * /v1 属于便利兼容；管理端点挂在站点根上，多带 /v1 会 404。
 */
function normalizeBase(raw: string | undefined): string {
  let base = (raw ?? '').trim().replace(/\/+$/, '')
  base = base.replace(/\/v1$/i, '')
  return base.replace(/\/+$/, '')
}

/** 只接受绝对 http(s) 地址；其它一律当「没填」，避免把传输层内部错误泄给用户 */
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

/** NewAPI 把额度/时间报成数字或数字字符串，两种都收 */
function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** epoch 数字（秒或毫秒）/ 数字串 / 日期串 → epoch ms；非法返回 undefined */
function epochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const raw = value.trim()
    if (/^\d+(\.\d+)?$/.test(raw)) {
      const parsed = Number(raw)
      if (!Number.isFinite(parsed)) return undefined
      return parsed < 1e12 ? parsed * 1000 : parsed
    }
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

type FetchFn = NonNullable<ParseContext['fetch']>

interface JsonResponse {
  status: number
  body: unknown
}

async function getJson(fetchFn: FetchFn, url: string, headers: Record<string, string>): Promise<JsonResponse> {
  const res = await fetchFn(url, headers)
  const status = res.status
  const body = res.ok ? await res.json().catch(() => null) : null
  return { status, body }
}

/**
 * 折算率 + 币种。任何失败（404 / 网络 / 解析）都回退出厂默认值，绝不遮住
 * 钱包本身；失败不入缓存，否则一次抖动会把默认值钉死 5 分钟。
 */
async function readStatus(fetchFn: FetchFn, base: string): Promise<StatusInfo> {
  const cached = statusCache.get(base)
  if (cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.info
  try {
    const res = await getJson(fetchFn, `${base}/api/status`, { Accept: 'application/json' })
    if (res.status !== 200) return FALLBACK_STATUS
    const data = objOf(objOf(res.body)?.data)
    if (!data) return FALLBACK_STATUS
    const qpu = num(data.quota_per_unit)
    const symbol = typeof data.custom_currency_symbol === 'string' ? data.custom_currency_symbol : ''
    const info: StatusInfo = {
      quotaPerUnit: qpu != null && qpu > 0 ? qpu : DEFAULT_QUOTA_PER_UNIT,
      currency: normalizeCurrency(symbol)
    }
    statusCache.set(base, { at: Date.now(), info })
    if (statusCache.size > STATUS_CACHE_MAX) {
      const oldest = statusCache.keys().next()
      if (!oldest.done) statusCache.delete(oldest.value)
    }
    return info
  } catch {
    return FALLBACK_STATUS
  }
}

/**
 * 订阅窗口（可选面）。没开订阅的站点 404、半死站点超时、形状变化 —— 一律
 * 返回空数组：钱包行照常显示，多一条订阅行不值得让整卡报错。
 */
async function readSubscriptions(
  fetchFn: FetchFn,
  base: string,
  headers: Record<string, string>,
  info: StatusInfo,
  locale: UsageLocale
): Promise<UsageMetric[]> {
  try {
    const res = await getJson(fetchFn, `${base}/api/subscription/self`, headers)
    if (res.status !== 200) return []
    const list = objOf(res.body)?.data
    if (!Array.isArray(list)) return []

    const metrics: UsageMetric[] = []
    list.slice(0, SUBSCRIPTION_CAP).forEach((raw, index) => {
      const entry = objOf(raw)
      if (!entry) return
      // 有的版本把订阅字段平铺在条目上，有的包一层 subscription
      const sub = objOf(entry.subscription) ?? entry
      const totalUnits = num(sub.amount_total)
      if (totalUnits == null) return
      const total = totalUnits / info.quotaPerUnit
      const used = Math.max(0, num(sub.amount_used) ?? 0) / info.quotaPerUnit
      const percent = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 0
      const resetsAt = epochMs(sub.next_reset_time)
      metrics.push({
        id: `newapi-subscription-${index}`,
        label: tFor(locale, 'usage.metric.subscription'),
        kind: 'percent',
        percent,
        used,
        total,
        remaining: Math.max(0, total - used),
        unit: info.currency,
        ...(resetsAt !== undefined ? { resetsAt } : {})
      })
    })
    return metrics
  } catch {
    return []
  }
}

export const newapi: ProviderDef = {
  id: 'newapi',
  name: 'NewAPI / OneAPI',
  taglineKey: 'usage.providers.newapi.tagline',
  logo: 'newapi',
  docsUrl: 'https://docs.newapi.pro/',
  keyUrl: 'https://github.com/Calcium-Ion/new-api',
  requiresBaseUrl: true,
  requiresUserId: true,
  supportsCurrencyOverride: true,
  buildRequest() {
    // skipPreflight 下不会被请求；此处不能抛错，否则异常会逃出错误分类
    return { url: 'https://newapi.invalid/', headers: {} }
  },
  skipPreflight: true,
  async parseResponse(_json, ctx?: ParseContext) {
    const locale = ctx?.locale ?? 'zh-CN'
    const key = (ctx?.key ?? '').trim()
    const userId = (ctx?.userId ?? '').trim()
    const base = normalizeBase(ctx?.baseUrl)
    const fetchFn = ctx?.fetch

    if (!isHttpBase(base)) throw new Error(tFor(locale, 'usage.providers.newapi.missingBaseUrl'))
    if (userId === '') throw new Error(tFor(locale, 'usage.providers.newapi.missingUserId'))
    if (!fetchFn) return []

    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${key}`,
      'New-Api-User': userId
    }

    let self: JsonResponse
    try {
      self = await getJson(fetchFn, `${base}/api/user/self`, headers)
    } catch {
      throw new Error(tFor(locale, 'usage.providerErrors.networkFailed'))
    }
    if (self.status === 401 || self.status === 403) {
      // 凭证分两半（令牌 + 用户 id），任一不对都是 401，文案就不猜是哪一半
      throw new Error(tFor(locale, 'usage.providerErrors.keyInvalid'))
    }
    if (self.status !== 200) throw new Error(`HTTP ${self.status}`)

    const selfBody = objOf(self.body)
    if (selfBody?.success === false) {
      // 站点自己的 message（「无效的访问令牌」等）比通用文案有用
      const message = typeof selfBody.message === 'string' ? selfBody.message.trim() : ''
      throw new Error(message !== '' ? message : tFor(locale, 'usage.providers.newapi.badResponse'))
    }
    const data = objOf(selfBody?.data)
    if (!data) throw new Error(tFor(locale, 'usage.providers.newapi.badResponse'))

    const info = await readStatus(fetchFn, base)
    // 手选 CNY/USD 优先于站点符号；自动时沿用站点归一结果（¤ → credits）
    const currency = resolveCurrency(ctx?.currency, info.currency)
    const effective: StatusInfo = currency === info.currency ? info : { ...info, currency }
    // 订阅行在前、钱包行在后：卡片先列窗口，再给余额
    const metrics = await readSubscriptions(fetchFn, base, headers, effective, locale)

    const quotaUnits = num(data.quota)
    const usedUnits = num(data.used_quota)
    if (quotaUnits !== undefined || usedUnits !== undefined) {
      const remaining = (quotaUnits ?? 0) / info.quotaPerUnit
      const used = (usedUnits ?? 0) / info.quotaPerUnit
      const label = tFor(locale, 'usage.metric.walletBalance')
      if (remaining === 0 && used === 0) {
        // 0/0 在某些站点表示无限额度；伪造一个 0 余额会让人以为额度用光了
        metrics.push({
          id: 'newapi-wallet',
          label,
          kind: 'percent',
          percent: 0,
          unit: UNLIMITED_KEY
        })
      } else {
        metrics.push({
          id: 'newapi-wallet',
          label,
          kind: 'balance',
          remaining,
          used,
          total: remaining + used,
          unit: effective.currency
        })
      }
    }

    if (metrics.length === 0) throw new Error(tFor(locale, 'usage.providers.newapi.badResponse'))
    return metrics
  }
}
