import type { ParseContext, ProviderDef } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

export const stepfun: ProviderDef = {
  id: 'stepfun',
  name: 'StepFun',
  taglineKey: 'usage.providers.stepfun.tagline',
  logo: 'stepfun-avatar',
  docsUrl: 'https://platform.stepfun.com/docs/overview/quickstart',
  keyUrl: 'https://platform.stepfun.com/api-key',
  buildRequest(key) {
    return {
      url: 'https://api.stepfun.com/v1/accounts',
      headers: { Authorization: `Bearer ${key}` }
    }
  },
  async parseResponse(json, ctx?: ParseContext) {
    // 账户端点返回单个 CNY 数字，接口容忍字符串数字
    const raw = (json as { balance?: unknown }).balance
    const amount =
      typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseFloat(raw) : Number.NaN
    if (!Number.isFinite(amount)) {
      throw new Error(tFor(ctx?.locale ?? 'zh-CN', 'usage.providerErrors.keyOrShapeChanged'))
    }
    return [
      {
        id: 'stepfun-balance',
        label: tFor(ctx?.locale ?? 'zh-CN', 'usage.provider.balanceLabel', { currency: 'CNY' }),
        kind: 'balance',
        remaining: Math.round(amount * 100) / 100,
        unit: 'CNY',
        detail: []
      }
    ]
  }
}
