import type { ParseContext, ProviderDef, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

interface ZenWindow {
  status?: string
  percent?: number
  resetsAt?: string
}

const WINDOWS = [
  { key: 'rolling', dictKey: 'rolling' as const },
  { key: 'weekly', dictKey: 'weekly' as const },
  { key: 'monthly', dictKey: 'monthly' as const }
]

export const opencode: ProviderDef = {
  id: 'opencode',
  name: 'OpenCode Zen Go',
  taglineKey: 'usage.providers.opencode.tagline',
  logo: 'opencode',
  docsUrl: 'https://opencode.ai/docs/zen/',
  keyUrl: 'https://opencode.ai/zh/zen',
  buildRequest(key) {
    return {
      url: 'https://opencode.ai/zen/go/v1/usage',
      headers: { Authorization: `Bearer ${key}` }
    }
  },
  async parseResponse(json, ctx?: ParseContext) {
    const locale = ctx?.locale ?? 'zh-CN'
    const usage = (json as { usage?: Record<string, ZenWindow> }).usage
    if (!usage || typeof usage !== 'object') {
      throw new Error(tFor(locale, 'usage.providerErrors.missingField', { field: 'usage' }))
    }
    const metrics: UsageMetric[] = []
    for (const w of WINDOWS) {
      const win = usage[w.key]
      if (!win || typeof win.percent !== 'number') continue
      const label =
        win.status === 'rate-limited'
          ? `${tFor(locale, `usage.windows.${w.dictKey}`)}${tFor(locale, 'usage.windows.rateLimited')}`
          : tFor(locale, `usage.windows.${w.dictKey}`)
      metrics.push({
        id: `opencode-${w.key}`,
        label,
        kind: 'percent',
        percent: win.percent,
        resetsAt: win.resetsAt ? Date.parse(win.resetsAt) : undefined
      })
    }
    if (metrics.length === 0) throw new Error(tFor(locale, 'usage.providerErrors.noQuotaData'))
    return metrics
  }
}
