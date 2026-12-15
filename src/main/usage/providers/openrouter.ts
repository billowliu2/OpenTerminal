import type { ParseContext, ProviderDef } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

export const openrouter: ProviderDef = {
  id: 'openrouter',
  name: 'OpenRouter',
  taglineKey: 'usage.providers.openrouter.tagline',
  logo: 'openrouter-color',
  docsUrl: 'https://openrouter.ai/docs/api-reference/get-credits',
  keyUrl: 'https://openrouter.ai/settings/keys',
  buildRequest(key) {
    return {
      url: 'https://openrouter.ai/api/v1/credits',
      headers: { Authorization: `Bearer ${key}` }
    }
  },
  async parseResponse(json, ctx?: ParseContext) {
    const locale = ctx?.locale ?? 'zh-CN'
    const data = (json as { data?: { total_credits?: number; total_usage?: number } }).data
    if (!data || typeof data.total_credits !== 'number') {
      throw new Error(tFor(locale, 'usage.providerErrors.keyOrShapeChanged'))
    }
    const usage = typeof data.total_usage === 'number' ? data.total_usage : 0
    return [
      {
        id: 'openrouter-balance',
        label: tFor(locale, 'usage.provider.balanceLabel', { currency: 'USD' }),
        kind: 'balance',
        remaining: Math.round((data.total_credits - usage) * 100) / 100,
        unit: 'USD',
        detail: [
          { label: tFor(locale, 'usage.provider.usageSpent'), value: usage },
          { label: tFor(locale, 'usage.provider.totalToppedUp'), value: data.total_credits }
        ]
      }
    ]
  }
}
