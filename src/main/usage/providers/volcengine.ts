import type { ParseContext, ProviderDef, UsageLocale, UsageMetric } from '../../../shared/usage'
import { tFor } from '../../../shared/i18n'

/**
 * 火山方舟（Ark）Coding Plan / Agent Plan 额度。
 *
 * 鉴权用账号的原始 AK/SK，而不是 Bearer 推理 key —— 网关对推理 key 回
 * 400 InvalidAuthorization。账号的 apiKey 字段以 "AK:SK" 承载两个值。
 *
 * 签名沿用 cc-switch 已验证的 SigV4 变体：SignedHeaders 顺序
 * host;x-date;x-content-sha256;content-type，算法串 "HMAC-SHA256"，
 * scope 后缀 "request"，kDate = HMAC(SK, date)（没有 AWS4 前缀）。
 * 签名是异步 WebCrypto，所以提取放在 parseResponse，buildRequest 只发占位。
 */

const HOST = 'ark.cn-beijing.volcengineapi.com'
const DEFAULT_REGION = 'cn-beijing'

interface ArkTier {
  Level?: string
  Type?: string
  Period?: string
  Label?: string
  Window?: string
  Percent?: number
  UsedPercent?: number
  UsagePercent?: number
  ResetTimestamp?: number
  ResetTime?: number
}

/** Ark 接口把数字报成字符串（"123.45"），也容忍真数字；返回第一个可解析值。 */
function num(...vals: unknown[]): number | undefined {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
  }
  return undefined
}

async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function hmacBytes(key: Uint8Array | ArrayBuffer, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(data))
  return new Uint8Array(sig)
}

async function hmacHexString(key: Uint8Array, data: string): Promise<string> {
  const bytes = await hmacBytes(key, data)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 火山变体固定的 SignedHeaders 顺序 */
const SIGNED_HEADERS = 'host;x-date;x-content-sha256;content-type'

async function buildArkRequest(
  action: string,
  ak: string,
  sk: string,
  region: string,
  fetchFn: (url: string, headers: Record<string, string>) => Promise<Response>
): Promise<Response> {
  const now = new Date()
  const amzDate = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}T${String(now.getUTCHours()).padStart(2, '0')}${String(now.getUTCMinutes()).padStart(2, '0')}${String(now.getUTCSeconds()).padStart(2, '0')}Z`
  const dateStamp = amzDate.slice(0, 8)
  const bodyHash = await sha256Hex('')

  const canonicalQuery = `Action=${action}&Region=${region}&Version=2024-01-01`
  const canonicalHeaders = `host:${HOST}\nx-date:${amzDate}\nx-content-sha256:${bodyHash}\ncontent-type:application/json; charset=utf-8\n`
  const canonicalRequest = `POST\n/\n${canonicalQuery}\n${canonicalHeaders}\n${SIGNED_HEADERS}\n${bodyHash}`
  const scope = `${dateStamp}/${region}/ark/request`
  const stringToSign = `HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256Hex(canonicalRequest)}`

  const kDate = await hmacBytes(new TextEncoder().encode(sk), dateStamp)
  const kRegion = await hmacBytes(kDate, region)
  const kService = await hmacBytes(kRegion, 'ark')
  const kSigning = await hmacBytes(kService, 'request')
  const signature = await hmacHexString(kSigning, stringToSign)

  const authorization = `HMAC-SHA256 Credential=${ak}/${dateStamp}/${region}/ark/request, SignedHeaders=${SIGNED_HEADERS}, Signature=${signature}`

  return fetchFn(`https://${HOST}/?${canonicalQuery}`, {
    'X-Date': amzDate,
    'X-Content-Sha256': bodyHash,
    'Content-Type': 'application/json; charset=utf-8',
    Authorization: authorization
  })
}

function isAuthError(json: unknown): boolean {
  const code = (
    (json as { ResponseMetadata?: { Error?: { Code?: string } } })?.ResponseMetadata?.Error?.Code ?? ''
  ).toLowerCase()
  return /auth|signature|accessdenied|unauthorized|forbidden|credential|token/.test(code)
}

/** 优先尝试 GetAFPUsage（Agent Plan），订阅了才返回指标。 */
async function tryAfp(
  fetchFn: (u: string, h: Record<string, string>) => Promise<Response>,
  ak: string,
  sk: string,
  region: string,
  locale: UsageLocale
): Promise<UsageMetric[] | null> {
  const res = await buildArkRequest('GetAFPUsage', ak, sk, region, fetchFn)
  const json = (await res.json().catch(() => ({}))) as {
    ResponseMetadata?: { Error?: { Code?: string; Message?: string } }
    Result?: {
      PlanType?: string
      AFPFiveHour?: { Quota?: number | string; Used?: number | string; ResetTime?: number }
      AFPDaily?: { Quota?: number | string; Used?: number | string; ResetTime?: number }
      AFPWeekly?: { Quota?: number | string; Used?: number | string; ResetTime?: number }
      AFPMonthly?: { Quota?: number | string; Used?: number | string; ResetTime?: number }
    }
  } | null
  if (isAuthError(json)) throw new Error(tFor(locale, 'usage.providerErrors.volcSignature'))
  const plan = json?.Result
  if (!plan) return null
  // 未订阅：所有窗口 quota <= 0
  const anyActive = [plan.AFPFiveHour?.Quota, plan.AFPDaily?.Quota, plan.AFPWeekly?.Quota, plan.AFPMonthly?.Quota].some(
    (q) => (num(q) ?? 0) > 0
  )
  if (!anyActive) return null

  const mk = (
    id: string,
    label: string,
    win: { Quota?: number | string; Used?: number | string; ResetTime?: number } | undefined
  ): UsageMetric | null => {
    const quota = num(win?.Quota)
    if (!win || quota == null || quota <= 0) return null
    const used = num(win.Used) ?? 0
    return {
      id,
      label,
      kind: 'percent',
      percent: Math.min(100, (used / quota) * 100),
      used,
      total: quota,
      // 文档说 AFP ResetTime 已是 epoch 毫秒
      resetsAt: win.ResetTime != null ? win.ResetTime : undefined
    }
  }
  const out: UsageMetric[] = []
  const five = mk('volc-afp-5h', tFor(locale, 'usage.windows.fiveHour'), plan.AFPFiveHour)
  if (five) out.push(five)
  // AFPDaily 参与上面的订阅判定，但不渲染：共享窗口表没有日窗口标签
  const week = mk('volc-afp-week', tFor(locale, 'usage.windows.weeklyPlan'), plan.AFPWeekly)
  if (week) out.push(week)
  const month = mk('volc-afp-month', tFor(locale, 'usage.windows.monthly'), plan.AFPMonthly)
  if (month) out.push(month)
  return out.length > 0 ? out : null
}

/** 次优先：GetCodingPlanUsage（Coding Plan）。 */
async function tryCodingPlan(
  fetchFn: (u: string, h: Record<string, string>) => Promise<Response>,
  ak: string,
  sk: string,
  region: string,
  locale: UsageLocale
): Promise<UsageMetric[]> {
  const res = await buildArkRequest('GetCodingPlanUsage', ak, sk, region, fetchFn)
  const json = (await res.json().catch(() => ({}))) as {
    ResponseMetadata?: { Error?: { Code?: string; Message?: string } }
    Result?: { QuotaUsage?: ArkTier[]; Usages?: ArkTier[]; Details?: ArkTier[] }
  }
  if (isAuthError(json)) throw new Error(tFor(locale, 'usage.providerErrors.volcSignature'))
  const tiers: ArkTier[] = json.Result?.QuotaUsage ?? json.Result?.Usages ?? json.Result?.Details ?? []
  const out: UsageMetric[] = []
  for (let i = 0; i < tiers.length; i++) {
    const tier = tiers[i]
    // 同样有字符串数字
    const pct = Math.min(100, Math.max(0, num(tier.Percent, tier.UsedPercent, tier.UsagePercent) ?? 0))
    const level = String(tier.Level ?? tier.Type ?? tier.Period ?? tier.Label ?? tier.Window ?? '').toLowerCase()
    const label =
      level.includes('session') || level.includes('5h')
        ? tFor(locale, 'usage.windows.fiveHour')
        : level.includes('weekly')
          ? tFor(locale, 'usage.windows.weeklyPlan')
          : level.includes('monthly')
            ? tFor(locale, 'usage.windows.monthly')
            : (tier.Level ?? tFor(locale, 'usage.windows.planQuota'))
    const reset = num(tier.ResetTimestamp, tier.ResetTime)
    out.push({
      id: `volc-cp-${i}`,
      label,
      kind: 'percent',
      percent: pct,
      resetsAt: reset != null ? (reset < 1e12 ? reset * 1000 : reset) : undefined
    })
  }
  if (out.length === 0) throw new Error(tFor(locale, 'usage.providerErrors.volcNoWindows'))
  return out
}

export const volcengine: ProviderDef = {
  id: 'volcengine',
  name: 'Volcengine Ark',
  taglineKey: 'usage.providers.volcengine.tagline',
  logo: 'volcengine-ark',
  regions: [{ id: 'cn-beijing', label: 'cn-beijing', baseUrl: 'https://ark.cn-beijing.volcengineapi.com' }],
  docsUrl: 'https://www.volcengine.com/docs/82379/1540833',
  keyUrl: 'https://console.volcengine.com/iam/keymanage/',
  buildRequest() {
    // 真实请求在 parseResponse 内发出（异步 SigV4 签名）；占位只满足传输契约
    return { url: `https://${HOST}/`, headers: {} }
  },
  skipPreflight: true,
  async parseResponse(_json, ctx?: ParseContext) {
    const fetchFn = ctx?.fetch
    if (!fetchFn) return []
    const locale = ctx?.locale ?? 'zh-CN'
    // apiKey 槽位承载 "AK:SK"（见模块注释）
    const raw = (ctx?.key ?? '').trim()
    const sep = raw.indexOf(':')
    if (sep <= 0) throw new Error(tFor(locale, 'usage.providerErrors.volcCredFormat'))
    const ak = raw.slice(0, sep)
    const sk = raw.slice(sep + 1)

    const afp = await tryAfp(fetchFn, ak, sk, DEFAULT_REGION, locale)
    if (afp && afp.length > 0) return afp
    return tryCodingPlan(fetchFn, ak, sk, DEFAULT_REGION, locale)
  }
}
