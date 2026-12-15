import type { ParseContext, ProviderDef, UsageMetric } from '../../../shared/usage'
import { UNLIMITED_KEY } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/** 每个站点的固定事实：两家站点是独立账号，各算一个 provider。 */
interface MiniMaxSite {
  id: string
  name: string
  /** 编码套餐端点所在的开方平台 API 主机 */
  baseUrl: string
  /** 端点要求带控制台 Referer，否则拒绝 */
  referer: string
  docsUrl: string
  keyUrl: string
}

const MINIMAX_SITES = {
  cn: {
    id: 'minimax',
    name: 'MiniMax Token Plan',
    baseUrl: 'https://api.minimax.cn',
    referer: 'https://platform.minimax.cn/',
    docsUrl: 'https://platform.minimax.cn/docs/m-plan/faq',
    keyUrl: 'https://platform.minimax.cn/console/keys'
  },
  intl: {
    id: 'minimax-intl',
    name: 'MiniMax Token Plan Intl',
    baseUrl: 'https://www.minimax.io',
    referer: 'https://platform.minimaxi.com/',
    docsUrl: 'https://platform.minimax.io/docs/m-plan/faq',
    keyUrl: 'https://platform.minimax.io/console/keys'
  }
} as const satisfies Record<'cn' | 'intl', MiniMaxSite>

/**
 * 真实端点：/v1/api/openplatform/coding_plan/remains，需 Referer，订阅 key 鉴权。
 *   - `*_remaining_percent` 就是剩余百分比
 *   - `*_usage_count` 不可靠，用 remaining_percent 反推用量
 *
 * 主面板只渲染 3 个独立指标（对齐 minimax-status 官方 UI）：
 *   1. 套餐 · 5h 额度 = general 的 current_interval_*
 *   2. 套餐 · 周额度 = general 的 current_weekly_*
 *   3. 视频赠送 = video 的 current_weekly_*（独立子额度）
 */
const MAIN_MODEL_KEY = 'general'
const EXTRA_MODEL_KEY = 'video'

interface ParsedModel {
  modelName: string
  intervalTotal: number | null
  intervalRemainingPercent: number | null
  intervalRemainsMs: number | null
  weeklyTotal: number | null
  weeklyRemainingPercent: number | null
  weeklyRemainsMs: number | null
}

function parseModel(m: Record<string, unknown>): ParsedModel | null {
  const modelName = typeof m.model_name === 'string' ? m.model_name : ''
  const intervalTotal = typeof m.current_interval_total_count === 'number' ? m.current_interval_total_count : null
  const intervalRemainingPercent =
    typeof m.current_interval_remaining_percent === 'number' ? m.current_interval_remaining_percent : null
  const intervalRemainsMs = typeof m.remains_time === 'number' ? m.remains_time : null
  const weeklyTotal = typeof m.current_weekly_total_count === 'number' ? m.current_weekly_total_count : null
  const weeklyRemainingPercent =
    typeof m.current_weekly_remaining_percent === 'number' ? m.current_weekly_remaining_percent : null
  const weeklyRemainsMs = typeof m.weekly_remains_time === 'number' ? m.weekly_remains_time : null
  if (intervalRemainingPercent == null && weeklyRemainingPercent == null) return null
  return {
    modelName,
    intervalTotal,
    intervalRemainingPercent,
    intervalRemainsMs,
    weeklyTotal,
    weeklyRemainingPercent,
    weeklyRemainsMs
  }
}

function buildMetric(
  prefix: string,
  label: string,
  total: number | null,
  remainingPercent: number | null,
  remainsMs: number | null,
  now: number,
  opts?: { unlimited?: boolean }
): UsageMetric | undefined {
  if (remainingPercent == null) return undefined

  // 无限额度判定（沿用 minimax-status 的宽松版）：weekly 的 total=0 视为无限
  const isUnlimited = opts?.unlimited === true && total === 0

  const remaining = Math.max(0, Math.min(100, remainingPercent))
  const usedPercent = Math.round(100 - remaining)
  const remainingCount = typeof total === 'number' && total > 0 ? Math.round((total * remaining) / 100) : null
  // 无限窗口把哨兵写进 unit；计数窗口留空 unit 并给出 used/total
  return {
    id: prefix,
    label,
    kind: 'percent',
    percent: usedPercent,
    unit: isUnlimited ? UNLIMITED_KEY : undefined,
    used: !isUnlimited && remainingCount != null ? remainingCount : undefined,
    total: !isUnlimited && typeof total === 'number' ? total : undefined,
    resetsAt: remainsMs != null && remainsMs > 0 ? now + remainsMs : undefined
  }
}

export function isUnlimitedMetric(m: { unit?: string }): boolean {
  return m.unit === UNLIMITED_KEY
}

function toEpochMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000
  if (typeof v === 'string') {
    const parsed = Date.parse(v)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

/** 异步拉套餐到期时间；失败静默返回 undefined，主卡片照常渲染。 */
async function fetchExpiry(ctx: ParseContext, key: string, site: MiniMaxSite): Promise<number | undefined> {
  if (!ctx.fetch) return undefined
  try {
    const url =
      `${site.baseUrl}/v1/api/openplatform/charge/combo/cycle_audio_resource_package` +
      `?biz_line=2&cycle_type=1&resource_package_type=7`
    const res = await ctx.fetch(url, {
      Authorization: `Bearer ${key}`,
      Referer: site.referer,
      Accept: 'application/json'
    })
    if (!res.ok) return undefined
    // 形状漂移：订阅块曾在 data 信封下，线上又回顶层；两种都接受
    const json = (await res.json()) as {
      data?: { current_subscribe?: Record<string, unknown> }
      current_subscribe?: Record<string, unknown>
    }
    const sub = json.data?.current_subscribe ?? json.current_subscribe
    return toEpochMs(sub?.current_subscribe_end_time_ts ?? sub?.current_subscribe_end_time)
  } catch {
    return undefined
  }
}

async function parseMinimaxQuota(
  json: unknown,
  ctx: ParseContext | undefined,
  site: MiniMaxSite
): Promise<UsageMetric[]> {
  const locale = ctx?.locale ?? 'zh-CN'
  const body = json as {
    base_resp?: { status_code?: number; status_msg?: string }
    model_remains?: unknown[]
  }
  const base = body.base_resp
  if (!base || typeof base.status_code !== 'number') {
    throw new Error(tFor(locale, 'usage.providerErrors.missingField', { field: 'base_resp' }))
  }
  if (base.status_code !== 0) {
    // status_msg 是服务端自己的文本（数据）；只有合成的回退走 providerErrors
    const msg = base.status_msg ?? tFor(locale, 'usage.providerErrors.errorCode', { code: base.status_code })
    throw new Error(
      base.status_code === 1004 || base.status_code === 2049
        ? tFor(locale, 'usage.providerErrors.keyInvalidWithReason', { message: msg })
        : msg
    )
  }
  const rawList = Array.isArray(body.model_remains)
    ? (body.model_remains as Array<Record<string, unknown>>)
    : []
  if (rawList.length === 0) throw new Error(tFor(locale, 'usage.providerErrors.noModelRemains'))
  const now = Date.now()

  const main = rawList.find((m) => m.model_name === MAIN_MODEL_KEY)
  const extra = rawList.find((m) => m.model_name === EXTRA_MODEL_KEY)

  const intervals: UsageMetric[] = []

  // 1. 套餐 · 5h 额度（general 的 5h 窗口，永不算无限）
  if (main) {
    const pm = parseModel(main)
    if (pm) {
      const m = buildMetric(
        'minimax-5h',
        tFor(locale, 'usage.windows.fiveHour'),
        pm.intervalTotal,
        pm.intervalRemainingPercent,
        pm.intervalRemainsMs,
        now,
        { unlimited: false }
      )
      if (m) intervals.push(m)
    }
  }

  // 2. 套餐 · 周/月额度（general 的 weekly，total=0 视为无限）
  if (main) {
    const pm = parseModel(main)
    if (pm) {
      const m = buildMetric(
        'minimax-weekly',
        tFor(locale, 'usage.windows.weeklyPlan'),
        pm.weeklyTotal,
        pm.weeklyRemainingPercent,
        pm.weeklyRemainsMs,
        now,
        { unlimited: true }
      )
      if (m) intervals.push(m)
    }
  }

  // 3. 视频赠送（video 的 weekly 字段，独立子额度，永不算无限）
  if (extra) {
    const pm = parseModel(extra)
    if (pm) {
      const m = buildMetric(
        'minimax-video-bonus',
        tFor(locale, 'usage.windows.videoWeekly'),
        pm.weeklyTotal,
        pm.weeklyRemainingPercent,
        pm.weeklyRemainsMs,
        now,
        { unlimited: false }
      )
      if (m) intervals.push(m)
    }
  }

  if (intervals.length === 0) {
    throw new Error(tFor(locale, 'usage.providerErrors.subscriptionUnparsed'))
  }

  if (ctx?.fetch && ctx.key) {
    const expiresAt = await fetchExpiry(ctx, ctx.key, site)
    if (expiresAt) {
      intervals.push({
        id: 'minimax-expiry',
        label: tFor(locale, 'usage.provider.planExpiry'),
        kind: 'expiry',
        expiresAt
      })
    }
  }
  return intervals
}

function minimaxDef(site: MiniMaxSite): ProviderDef {
  return {
    id: site.id,
    name: site.name,
    taglineKey: `usage.providers.${site.id}.tagline`,
    logo: 'MiniMax-color',
    docsUrl: site.docsUrl,
    keyUrl: site.keyUrl,
    buildRequest(key) {
      return {
        url: `${site.baseUrl}/v1/api/openplatform/coding_plan/remains`,
        headers: {
          Authorization: `Bearer ${key}`,
          Referer: site.referer,
          Accept: 'application/json'
        }
      }
    },
    parseResponse: (json, ctx) => parseMinimaxQuota(json, ctx, site)
  }
}

export const minimax = minimaxDef(MINIMAX_SITES.cn)
export const minimaxIntl = minimaxDef(MINIMAX_SITES.intl)
