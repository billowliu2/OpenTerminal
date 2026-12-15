import type { ParseContext, ProviderDef, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/** Cursor 面板自己调用的用量汇总端点。 */
const USAGE_URL = 'https://cursor.com/api/usage-summary'
/** 兜底 UA：端点按客户端身份放行，不只看 token。 */
const CURSOR_UA = 'cursor-agent/2026.07.07'

interface CursorUsageBody {
  is_unlimited?: unknown
  billing_cycle_end?: unknown
  individual_usage?: {
    plan?: {
      total_percent_used?: unknown
      auto_percent_used?: unknown
      api_percent_used?: unknown
    }
    on_demand?: { enabled?: unknown; used?: unknown }
  }
  team_usage?: { on_demand?: { used?: unknown } }
}

function pct(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null
}

/** JWT payload → JSON；WorkOS 签发的是无 padding 的 base64url。 */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const payload = token.split('.')[1]
  if (!payload) return null
  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const parsed: unknown = JSON.parse(atob(padded))
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Web 面板用编辑器 OAuth token 拼出 `WorkosCursorSessionToken` cookie
 * （`<accountId>::<token>`，百分号编码），而不是 Authorization 头。accountId
 * 是 JWT `sub` 最后一个 `|` 之后的尾巴。
 *
 * 只有主进程能发 Cookie 头（net.fetch）；浏览器 fetch 规范禁止，所以这个
 * 适配器天然仅桌面端可用。
 */
function sessionCookie(token: string): string | null {
  const claims = decodeJwtPayload(token)
  const sub = typeof claims?.sub === 'string' ? claims.sub : ''
  const accountId = sub.split('|').pop() ?? ''
  if (!accountId) return null
  return `WorkosCursorSessionToken=${accountId}%3A%3A${token}`
}

function isoToMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export const cursor: ProviderDef = {
  id: 'cursor',
  name: 'Cursor',
  taglineKey: 'usage.providers.cursor.tagline',
  logo: 'cursor-color',
  docsUrl: 'https://cursor.com/dashboard?tab=usage',
  keyUrl: 'https://cursor.com/dashboard?tab=usage',
  // 需要派生头与本地化错误路径，请求在 parseResponse 内发出
  skipPreflight: true,
  buildRequest() {
    return { url: USAGE_URL, headers: {} }
  },
  async parseResponse(_json, ctx?: ParseContext) {
    const fetchFn = ctx?.fetch
    const key = (ctx?.key ?? '').trim()
    const locale = ctx?.locale ?? 'zh-CN'
    if (!fetchFn) return []
    if (!key) throw new Error(tFor(locale, 'usage.providerErrors.keyInvalid'))
    const cookie = sessionCookie(key)
    if (!cookie) throw new Error(tFor(locale, 'usage.providerErrors.cursorTokenShape'))

    let res: Response
    try {
      res = await fetchFn(USAGE_URL, {
        Cookie: cookie,
        'User-Agent': CURSOR_UA,
        Accept: 'application/json',
        Origin: 'https://cursor.com'
      })
    } catch {
      throw new Error(tFor(locale, 'usage.providerErrors.networkFailed'))
    }
    if (res.status === 401 || res.status === 403) throw new Error(tFor(locale, 'usage.providerErrors.keyInvalid'))
    if (!res.ok) throw new Error(`HTTP ${res.status}`)

    const body = (await res.json().catch(() => null)) as CursorUsageBody | null
    if (!body || typeof body !== 'object') throw new Error(tFor(locale, 'usage.providerErrors.badResponse'))

    const metrics: UsageMetric[] = []
    const resetsAt = isoToMs(body.billing_cycle_end)
    // 与面板英文复述一致，这些是「已用百分比」，不要反转
    const windows: Array<[string, string, unknown]> = [
      ['cursor-total', tFor(locale, 'usage.windows.cursorTotal'), body.individual_usage?.plan?.total_percent_used],
      ['cursor-auto', tFor(locale, 'usage.windows.cursorAuto'), body.individual_usage?.plan?.auto_percent_used],
      ['cursor-api', tFor(locale, 'usage.windows.cursorApi'), body.individual_usage?.plan?.api_percent_used]
    ]
    for (const [id, label, raw] of windows) {
      const used = pct(raw)
      if (used == null) continue
      metrics.push({
        id,
        label,
        kind: 'percent',
        percent: body.is_unlimited === true ? 0 : used,
        resetsAt
      })
    }
    if (metrics.length === 0) throw new Error(tFor(locale, 'usage.providerErrors.noWindows'))
    return metrics
  }
}
