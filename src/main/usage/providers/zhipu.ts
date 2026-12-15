import type { ParseContext, ProviderDef, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/**
 * GLM Coding Plan（open.bigmodel.cn）与 Z.ai Coding Plan（api.z.ai）两个站点
 * 回答同一监控端点、同一载荷，共用解析器，差异只在主机、品牌与链接。
 */
const MONITOR_PATH = '/api/monitor/usage/quota/limit'
const ZHIPU_MONITOR_URL = `https://open.bigmodel.cn${MONITOR_PATH}`
const ZAI_MONITOR_URL = `https://api.z.ai${MONITOR_PATH}`

/** 用量接口把原始 key 直接放进 Authorization（没有 Bearer 前缀）。 */
function monitorRequest(url: string, key: string): { url: string; headers: Record<string, string> } {
  return { url, headers: { Authorization: key, 'Accept-Language': 'en-US,en' } }
}

interface ZhipuLimit {
  type?: string
  unit?: number
  percentage?: number
  nextResetTime?: number
  remaining?: number
  currentValue?: number
  usage?: number
}

/**
 * 单项已用百分比。percentage 是文档字段，但监控接口曾漏发它而仍然给出
 * currentValue / usage 计数——回退到比例，避免「额度耗尽」被读成「无数据」。
 */
function usedPercent(limit: ZhipuLimit): number | null {
  if (typeof limit.percentage === 'number' && Number.isFinite(limit.percentage)) {
    return limit.percentage
  }
  const used = limit.currentValue
  const total = limit.usage
  if (typeof used !== 'number' || !Number.isFinite(used)) return null
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return null
  return Math.round((used / total) * 100)
}

async function parseCodingPlanQuota(json: unknown, ctx?: ParseContext): Promise<UsageMetric[]> {
  const locale = ctx?.locale ?? 'zh-CN'
  const body = json as {
    success?: boolean
    msg?: string
    code?: number
    data?: { level?: string; limits?: ZhipuLimit[] }
  }
  if (body.success !== true || !body.data?.limits) {
    // msg 是服务端自己的文本（数据，不是我们的文案）；只有回退走 providerErrors
    throw new Error(
      body.msg ??
        (body.code === 401
          ? tFor(locale, 'usage.providerErrors.keyExpiredOrInvalid')
          : tFor(locale, 'usage.providerErrors.queryFailed'))
    )
  }
  const plan = (body.data.level ?? '').toUpperCase()
  const metrics: UsageMetric[] = []
  // TOKENS_LIMIT: unit=3 → 5h 窗口，unit=6 → 周窗口；旧套餐只有一个
  const tokenLimits = body.data.limits
    .filter((l) => l.type === 'TOKENS_LIMIT' || l.type === 'CREDIT_LIMIT')
    .sort((a, b) => (a.unit ?? 0) - (b.unit ?? 0))
  const windowNames =
    tokenLimits.length > 1
      ? [tFor(locale, 'usage.windows.fiveHour'), tFor(locale, 'usage.windows.weeklyPlan')]
      : [tFor(locale, 'usage.windows.planQuota')]
  tokenLimits.forEach((l, i) => {
    const percent = usedPercent(l)
    if (percent == null) return
    metrics.push({
      id: `zhipu-tokens-${i}`,
      label: plan ? `${plan} · ${windowNames[i]}` : windowNames[i],
      kind: 'percent',
      percent,
      used: typeof l.currentValue === 'number' ? l.currentValue : undefined,
      total: typeof l.usage === 'number' ? l.usage : undefined,
      resetsAt: typeof l.nextResetTime === 'number' ? l.nextResetTime : undefined
    })
  })
  // TIME_LIMIT: MCP 每月调用数
  const mcp = body.data.limits.find((l) => l.type === 'TIME_LIMIT')
  if (mcp && typeof mcp.currentValue === 'number') {
    metrics.push({
      id: 'zhipu-mcp',
      label: tFor(locale, 'usage.windows.mcpMonthly'),
      kind: 'percent',
      percent: mcp.usage ? (mcp.currentValue / mcp.usage) * 100 : 0,
      used: mcp.currentValue,
      total: mcp.usage,
      unit: `${mcp.currentValue} / ${mcp.usage ?? '?'}`,
      resetsAt: typeof mcp.nextResetTime === 'number' ? mcp.nextResetTime : undefined
    })
  }
  if (metrics.length === 0) throw new Error(tFor(locale, 'usage.providerErrors.noQuotaData'))
  return metrics
}

export const zhipu: ProviderDef = {
  id: 'zhipu',
  name: 'GLM Coding Plan',
  taglineKey: 'usage.providers.zhipu.tagline',
  logo: 'zhipu-color',
  docsUrl: 'https://docs.bigmodel.cn/cn/coding-plan/usage-notes',
  keyUrl: 'https://bigmodel.cn/console/coding-plan',
  buildRequest: (key) => monitorRequest(ZHIPU_MONITOR_URL, key),
  parseResponse: parseCodingPlanQuota
}

export const zai: ProviderDef = {
  id: 'zai',
  name: 'Z.ai Coding Plan',
  taglineKey: 'usage.providers.zai.tagline',
  logo: 'zai',
  docsUrl: 'https://docs.z.ai/devpack/overview',
  keyUrl: 'https://z.ai/manage-apikey',
  buildRequest: (key) => monitorRequest(ZAI_MONITOR_URL, key),
  parseResponse: parseCodingPlanQuota
}
