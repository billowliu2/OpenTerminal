import type { ParseContext, ProviderDef } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/**
 * SiliconFlow 两个站点是独立账号、独立余额，各自固定主机与结算币种。
 * 只有主机、币种与链接不同，响应形状一致。
 */
function siliconflowDef(site: 'cn' | 'intl'): ProviderDef {
  const intl = site === 'intl'
  const id = intl ? 'siliconflow-intl' : 'siliconflow'
  // 中国站结算 CNY，国际站结算 USD
  const currency = intl ? 'USD' : 'CNY'
  return {
    id,
    name: intl ? 'SiliconFlow Intl' : 'SiliconFlow',
    taglineKey: `usage.providers.${id}.tagline`,
    logo: 'siliconcloud-color',
    // 中国站文档已不提供 API 参考，改指向现有的快速开始
    docsUrl: intl
      ? 'https://docs.siliconflow.com/cn/api-reference/userinfo/get-user-info'
      : 'https://docs.siliconflow.cn/cn/userguide/quickstart',
    keyUrl: intl ? 'https://cloud.siliconflow.com/account/ak' : 'https://cloud.siliconflow.cn/account/ak',
    buildRequest(key) {
      return {
        url: `https://api.siliconflow.${intl ? 'com' : 'cn'}/v1/user/info`,
        headers: { Authorization: `Bearer ${key}` }
      }
    },
    async parseResponse(json, ctx?: ParseContext) {
      const locale = ctx?.locale ?? 'zh-CN'
      const body = json as {
        code?: number
        data?: { balance?: string; chargeBalance?: string; totalBalance?: string }
      }
      if (body.code !== 20000 || !body.data) {
        throw new Error(
          body.code === 20012
            ? tFor(locale, 'usage.providerErrors.keyExpiredOrInvalid')
            : tFor(locale, 'usage.providerErrors.queryFailed')
        )
      }
      const d = body.data
      const total = Number(d.totalBalance)
      if (!Number.isFinite(total)) {
        throw new Error(tFor(locale, 'usage.providerErrors.missingField', { field: 'totalBalance' }))
      }
      return [
        {
          id: 'siliconflow-total',
          label: tFor(locale, 'usage.provider.totalBalanceLabel', { currency }),
          kind: 'balance',
          remaining: total,
          unit: currency,
          detail: [
            { label: tFor(locale, 'usage.provider.grantBalance'), value: Number(d.balance) || 0 },
            { label: tFor(locale, 'usage.provider.topUpBalance'), value: Number(d.chargeBalance) || 0 }
          ]
        }
      ]
    }
  }
}

export const siliconflow = siliconflowDef('cn')
export const siliconflowIntl = siliconflowDef('intl')
