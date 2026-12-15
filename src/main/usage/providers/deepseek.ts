import type { ParseContext, ProviderDef, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

export const deepseek: ProviderDef = {
  id: 'deepseek',
  name: 'DeepSeek',
  taglineKey: 'usage.providers.deepseek.tagline',
  logo: 'deepseek-color',
  docsUrl: 'https://api-docs.deepseek.com/api/get-user-balance/',
  keyUrl: 'https://platform.deepseek.com/api_keys',
  buildRequest(key) {
    return {
      url: 'https://api.deepseek.com/user/balance',
      headers: { Authorization: `Bearer ${key}` }
    }
  },
  async parseResponse(json, ctx?: ParseContext) {
    // 直接调用 parseResponse（测试 / SSR）时没有 locale，回退 zh-CN
    const locale = ctx?.locale ?? 'zh-CN'
    const body = json as {
      is_available?: boolean
      balance_infos?: {
        currency?: string
        total_balance?: string
        granted_balance?: string
        topped_up_balance?: string
      }[]
    }
    const infos = body.balance_infos
    if (!Array.isArray(infos) || infos.length === 0) {
      throw new Error(tFor(locale, 'usage.providerErrors.keyOrShapeChanged'))
    }
    return infos.map((info, i): UsageMetric => {
      const currency = info.currency ?? ''
      const total = Number(info.total_balance)
      return {
        id: `deepseek-${currency || i}`,
        label: currency
          ? tFor(locale, 'usage.provider.balanceLabel', { currency })
          : tFor(locale, 'usage.provider.balanceLabelFallback'),
        kind: 'balance',
        remaining: Number.isFinite(total) ? total : undefined,
        unit: currency,
        detail: [
          { label: tFor(locale, 'usage.provider.topUpBalance'), value: Number(info.topped_up_balance) || 0 },
          { label: tFor(locale, 'usage.provider.grantBalance'), value: Number(info.granted_balance) || 0 }
        ]
      }
    })
  }
}
