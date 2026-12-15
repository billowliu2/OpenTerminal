import type { ParseContext, ProviderDef, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/**
 * GitHub Copilot 套餐额度。
 *
 * 凭证是编辑器自己保存的 Copilot OAuth token（github-copilot hosts.json 里的
 * `github.com.oauth_token`，`gho_…`），作为账号 key 粘贴。内部端点要求编辑器
 * 身份，所以复现 Copilot 扩展发送的同款头。
 *
 * `quota_snapshots.*.percent_remaining` 是「剩余」；本应用统一渲染已用百分比，
 * 在这里恰好反转一次。
 */

const COPILOT_USER_URL = 'https://api.github.com/copilot_internal/user'

interface CopilotBody {
  copilot_plan?: unknown
  quota_reset_date?: unknown
  quota_snapshots?: {
    premium_interactions?: { percent_remaining?: unknown; remaining?: unknown; entitlement?: unknown }
    chat?: { percent_remaining?: unknown }
  }
}

function remaining(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null
}

function isoToMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

export const copilot: ProviderDef = {
  id: 'copilot',
  name: 'GitHub Copilot',
  taglineKey: 'usage.providers.copilot.tagline',
  logo: 'copilot-color',
  docsUrl: 'https://docs.github.com/copilot/managing-copilot/monitoring-usage-and-entitlements',
  keyUrl: 'https://github.com/settings/copilot',
  buildRequest(key) {
    return {
      url: COPILOT_USER_URL,
      headers: {
        Authorization: `token ${key.trim()}`,
        'Editor-Version': 'vscode/1.96.2',
        'User-Agent': 'GitHubCopilotChat/0.26.7',
        'X-Github-Api-Version': '2025-04-01',
        Accept: 'application/json'
      }
    }
  },
  async parseResponse(json, ctx?: ParseContext) {
    const locale = ctx?.locale ?? 'zh-CN'
    const body = json as CopilotBody
    if (!body || typeof body !== 'object') throw new Error(tFor(locale, 'usage.providerErrors.badResponse'))

    const resetsAt = isoToMs(body.quota_reset_date)
    const metrics: UsageMetric[] = []
    const windows: Array<[string, string, unknown]> = [
      ['copilot-premium', tFor(locale, 'usage.windows.copilotPremium'), body.quota_snapshots?.premium_interactions?.percent_remaining],
      ['copilot-chat', tFor(locale, 'usage.windows.copilotChat'), body.quota_snapshots?.chat?.percent_remaining]
    ]
    for (const [id, label, raw] of windows) {
      const left = remaining(raw)
      if (left == null) continue
      metrics.push({ id, label, kind: 'percent', percent: 100 - left, resetsAt })
    }
    if (metrics.length === 0) throw new Error(tFor(locale, 'usage.providerErrors.noWindows'))
    return metrics
  }
}
