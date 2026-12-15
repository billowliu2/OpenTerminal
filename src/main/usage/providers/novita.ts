import type { ParseContext, ProviderDef } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

export const novita: ProviderDef = {
  id: 'novita',
  name: 'Novita',
  taglineKey: 'usage.providers.novita.tagline',
  logo: 'novita-color',
  docsUrl: 'https://novita.ai/docs/get-started/quickstart',
  keyUrl: 'https://novita.ai/dashboard/key',
  buildRequest(key) {
    return {
      url: 'https://api.novita.ai/v3/user/balance',
      headers: { Authorization: `Bearer ${key}` }
    }
  },
  async parseResponse(json, ctx?: ParseContext) {
    const locale = ctx?.locale ?? 'zh-CN'
    // availableBalance 以 0.0001 USD 为单位，必须缩放
    const raw = (json as { availableBalance?: unknown }).availableBalance
    const units =
      typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseFloat(raw) : Number.NaN
    if (!Number.isFinite(units)) {
      throw new Error(tFor(locale, 'usage.providerErrors.keyOrShapeChanged'))
    }
    return [
      {
        id: 'novita-balance',
        label: tFor(locale, 'usage.provider.balanceLabel', { currency: 'USD' }),
        kind: 'balance',
        remaining: Math.round((units / 10_000) * 100) / 100,
        unit: 'USD',
        detail: []
      }
    ]
  }
}
