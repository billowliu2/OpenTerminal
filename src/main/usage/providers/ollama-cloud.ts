import type { ParseContext, ProviderDef, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/**
 * Ollama Cloud 适配器。
 *
 * Ollama Cloud 按订阅（Free/Pro/Max）计费，不按 token，所以没有余额数字；
 * 唯一用量面是 GET https://ollama.com/api/usage（Bearer API key），返回：
 *
 *   activity.cost / period / models → 近期花费（通常 0）
 *   limits.session.usage → 5h 滚动窗口，已用比例 0..1
 *   limits.weekly.usage  → 7 天滚动窗口，已用比例 0..1
 *
 * 接口不给上限也不给重置时间；重置节奏是全局固定的（ollama/ollama#12532）：
 * session 为对齐 epoch 的 5h，weekly 为 7 天、带 4 天 epoch 偏移 —— 本地推算。
 */

const BASE = 'https://ollama.com'
const SESSION_PERIOD_S = 18_000 // 5 小时
const WEEKLY_PERIOD_S = 604_800 // 7 天
const WEEKLY_EPOCH_OFFSET_S = 4 * 86_400

function sessionResetAt(nowSec: number): number {
  return nowSec + (SESSION_PERIOD_S - (nowSec % SESSION_PERIOD_S))
}

function weeklyResetAt(nowSec: number): number {
  return nowSec + (WEEKLY_PERIOD_S - ((nowSec - WEEKLY_EPOCH_OFFSET_S) % WEEKLY_PERIOD_S))
}

interface UsageBody {
  activity?: { cost?: unknown; period?: unknown }
  limits?: {
    session?: { usage?: unknown }
    weekly?: { usage?: unknown }
  }
}

/** 接口报 0..1 比例；有些载荷已经写成百分比 */
function ratio(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n)) return undefined
  return n <= 1 ? n : n / 100
}

export const ollamaCloud: ProviderDef = {
  id: 'ollama-cloud',
  name: 'Ollama Cloud',
  taglineKey: 'usage.providers.ollama-cloud.tagline',
  logo: 'ollama-avatar',
  docsUrl: 'https://docs.ollama.com/cloud',
  keyUrl: 'https://ollama.com/settings/keys',
  buildRequest(key) {
    return {
      url: `${BASE}/api/usage`,
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }
    }
  },
  async parseResponse(json, ctx?: ParseContext) {
    const locale = ctx?.locale ?? 'zh-CN'
    const body = json as UsageBody
    if (body == null || typeof body !== 'object') {
      throw new Error(tFor(locale, 'usage.providerErrors.badResponse'))
    }

    const limits = body.limits ?? {}
    const session = ratio(limits.session?.usage)
    const weekly = ratio(limits.weekly?.usage)
    if (session == null && weekly == null) {
      throw new Error(tFor(locale, 'usage.providerErrors.noWindows'))
    }

    const nowSec = Math.floor(Date.now() / 1000)
    const metrics: UsageMetric[] = []
    if (session != null) {
      metrics.push({
        id: 'ollama-session',
        label: tFor(locale, 'usage.windows.fiveHour'),
        kind: 'percent',
        percent: Math.min(100, session * 100),
        resetsAt: sessionResetAt(nowSec) * 1000
      })
    }
    if (weekly != null) {
      metrics.push({
        id: 'ollama-weekly',
        label: tFor(locale, 'usage.windows.weeklyPlan'),
        kind: 'percent',
        percent: Math.min(100, weekly * 100),
        resetsAt: weeklyResetAt(nowSec) * 1000
      })
    }

    // 订阅套餐没有余额；接口报出近期花费时作为上下文展示（通常 0.00）
    const cost = typeof body.activity?.cost === 'number' ? body.activity.cost : undefined
    if (cost != null) {
      metrics.push({
        id: 'ollama-activity-cost',
        label: tFor(locale, 'usage.provider.recentSpend'),
        kind: 'balance',
        remaining: cost,
        unit: 'USD',
        detail: []
      })
    }
    return metrics
  }
}
