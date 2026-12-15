/**
 * 套餐工作区契约：账号、指标、结果、设置与 provider 适配器接口。
 *
 * 纯类型 + 无副作用纯函数，主进程与渲染层共用；渲染层不打包适配器，
 * 只按主进程下发的元数据渲染。密钥永不出现在这些类型里（只有 hasKey）。
 */

import type { Language } from './i18n'
// The explicit `.ts` extension is deliberate: `tests/usage-contract.mjs` loads
// this file directly through Node's type stripping, and Node's ESM resolver
// does not add extensions. tsc raises TS5097 for the extension and nothing
// else, so the directive silences it — the import still resolves and stays
// fully typed. `usage/alerts.ts` itself stays import-free.
// @ts-expect-error TS5097 — see above
import { DEFAULT_USAGE_ALERT_SETTINGS, sanitizeUsageAlertSettings, type UsageAlertSettings } from './usage/alerts.ts'

export type { UsageAlertLevel, UsageAlertKind, UsageAlertItem, UsageAlertSettings, UsageAlertState, UsageAlertThresholds, UsageAlertChangedEvent } from './usage/alerts.ts'

export type UsageLocale = Language

export type UsageMetricKind = 'percent' | 'balance' | 'expiry'
export type UsageStatus = 'idle' | 'loading' | 'ok' | 'error' | 'unconfigured'

/** 源项目用 `unit` 作为「无限额度」哨兵；渲染层按它切换整条绿色进度条。 */
export const UNLIMITED_KEY = 'unlimited'

export interface UsageProviderRegion {
  id: string
  label: string
  baseUrl: string
}

/** 渲染层可见的 provider 元数据：没有适配器实现，只有展示所需字段。 */
export interface UsageProviderMeta {
  id: string
  name: string
  regions?: UsageProviderRegion[]
  docsUrl: string
  keyUrl: string
  /** 副标题的 i18n key，由渲染层 t() 展开。 */
  taglineKey: string
  /** 品牌图标 slug（渲染层 logos.tsx 的 PROVIDER_ICONS）；缺省画字母块。 */
  logo?: string
  /** 自建网关类 provider：账号必须填站点根地址，渲染层据此显示输入框。 */
  requiresBaseUrl?: boolean
  /** 需要额外的用户 ID（newapi 的 New-Api-User 请求头）。 */
  requiresUserId?: boolean
  /** 账号可手选币种覆盖站点符号（目前仅 NewAPI/OneAPI）。 */
  supportsCurrencyOverride?: boolean
}

/** 账号级币种覆盖：只允许人民币 / 美元，缺省 = 跟随站点符号。 */
export type UsageCurrencyOverride = 'CNY' | 'USD'

export interface UsageAccount {
  id: string
  providerId: string
  label?: string
  regionId?: string
  /** 自建网关的站点根地址（非机密，可公开下发）。 */
  baseUrl?: string
  /** 网关账号的用户 ID（非机密）。 */
  userId?: string
  /** 手动指定该账号金额的显示币种；缺省跟随站点配置。 */
  currency?: UsageCurrencyOverride
  enabled: boolean
  /** 是否已存密钥；密钥本身只在主进程。 */
  hasKey: boolean
}

/** 新建 / 更新账号的输入：apiKey 省略或空串 = 保留旧密钥。 */
export interface UsageAccountInput extends Omit<UsageAccount, 'hasKey'> {
  apiKey?: string
}

export interface UsageMetric {
  id: string
  label: string
  kind: UsageMetricKind
  /** kind=percent：已用百分比 0–100 */
  percent?: number
  /** kind=balance：剩余额度 */
  remaining?: number
  used?: number
  total?: number
  /** 余额明细行，如充值 / 赠送 */
  detail?: { label: string; value: number }[]
  unit?: string
  /** 重置时间（epoch ms） */
  resetsAt?: number
  /** kind=expiry：到期时间（epoch ms） */
  expiresAt?: number
}

export interface UsageResult {
  status: UsageStatus
  metrics?: UsageMetric[]
  error?: string
  fetchedAt?: number
}

export interface UsageSettings {
  /** 刷新间隔分钟，0 = 仅手动 */
  refreshMinutes: number
  /** 跨账号余额汇总币种（大写三位） */
  displayCurrency: string
  /** 套餐卡拖拽顺序：稳定 key 列表（providerId-index），未知 key 由读取侧忽略 */
  planOrder: string[]
  /** 趋势页 token 显示口径：全部 token，或不含 cache 的 input + output */
  displayMode: 'all' | 'no-cache'
  /** 告警开关、通知方式与阈值（P4）；随 usage-settings.json 持久化 */
  alerts: UsageAlertSettings
}

export interface UsageState {
  accounts: UsageAccount[]
  /** key = accountKey(providerId, index) */
  results: Record<string, UsageResult>
  settings: UsageSettings
  lastRefreshAt?: number
}

/** 刷新间隔白名单；不在表内一律回落到默认值。 */
export const USAGE_REFRESH_MINUTES: readonly number[] = [0, 5, 15, 30, 60, 240]

export const USAGE_DEFAULT_SETTINGS: UsageSettings = {
  refreshMinutes: 30,
  displayCurrency: 'CNY',
  planOrder: [],
  displayMode: 'all',
  alerts: DEFAULT_USAGE_ALERT_SETTINGS
}

/** 套餐卡顺序上限：21 家 × 多账号远达不到，超出视为损坏输入。 */
export const USAGE_PLAN_ORDER_MAX = 500
/** 单个 key 的长度上限（provider id + 序号，正常 < 60）。 */
const PLAN_ORDER_KEY_MAX = 128

/** 结果键：同一 provider 下按账号出现顺序编号，与源项目一致。 */
export function accountKey(providerId: string, index: number): string {
  return `${providerId}-${index}`
}

export interface ParseContext {
  regionId?: string
  /** 当前账号的站点根地址 / 用户 ID（自建网关类适配器在 parseResponse 里拼请求） */
  baseUrl?: string
  userId?: string
  /** 账号级币种覆盖（NewAPI/OneAPI）；缺省或非法值由适配器回退站点符号 */
  currency?: UsageCurrencyOverride
  /** 当前账号的明文密钥，仅供适配器在主进程内追加请求时复用 */
  key?: string
  /**
   * 主进程注入的请求通道（已带超时与 URL 校验）。
   * 适配器不得自行 net.fetch —— POST 只有 GraphQL 类端点会用。
   * `headers` 由适配器全权决定（Bearer / 厂商自定义头），method 仍限 GET/POST。
   */
  fetch?: (
    url: string,
    headers: Record<string, string>,
    init?: { method?: 'POST'; body?: string }
  ) => Promise<Response>
  locale?: UsageLocale
}

/** 适配器描述：主进程唯一持有实现。 */
export interface ProviderDef extends UsageProviderMeta {
  /** true = buildRequest 只是占位，真实（签名）请求在 parseResponse 内发出 */
  skipPreflight?: boolean
  buildRequest(key: string, regionId?: string): { url: string; headers: Record<string, string> }
  parseResponse(json: unknown, ctx?: ParseContext): Promise<UsageMetric[]>
}

function truncate(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

/** 账号级币种覆盖清洗：只接受 CNY / USD（去空白后精确匹配），其余一律丢弃。 */
export function sanitizeUsageCurrency(raw: unknown): UsageCurrencyOverride | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  return value === 'CNY' || value === 'USD' ? value : undefined
}

/** 渲染层 / IPC 传入的账号数据一律过这里，存储层不再重复修补。 */
export function sanitizeUsageAccountInput(raw: unknown): UsageAccountInput {
  const src = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out: UsageAccountInput = {
    id: typeof src.id === 'string' ? src.id.trim() : '',
    providerId: typeof src.providerId === 'string' ? src.providerId.trim() : '',
    enabled: src.enabled !== false
  }
  const label = truncate(src.label, 60)
  if (label !== undefined) out.label = label
  const regionId = truncate(src.regionId, 60)
  if (regionId !== undefined) out.regionId = regionId
  const baseUrl = truncate(src.baseUrl, 200)
  if (baseUrl !== undefined) out.baseUrl = baseUrl
  const userId = truncate(src.userId, 60)
  if (userId !== undefined) out.userId = userId
  const currency = sanitizeUsageCurrency(src.currency)
  if (currency !== undefined) out.currency = currency
  const apiKey = typeof src.apiKey === 'string' ? src.apiKey.trim() : ''
  if (apiKey.length > 0) out.apiKey = apiKey
  return out
}

/**
 * 顺序数组来自设置文件 / IPC，一律过滤：只留非空字符串、去首尾空白、
 * 去重（重复 key 的排序没有定义）、限长并截断到上限。失信输入回退空数组。
 */
export function sanitizePlanOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const key = item.trim()
    if (key.length === 0 || key.length > PLAN_ORDER_KEY_MAX || seen.has(key)) continue
    seen.add(key)
    out.push(key)
    if (out.length >= USAGE_PLAN_ORDER_MAX) break
  }
  return out
}

export function sanitizeUsageSettings(raw: unknown): UsageSettings {
  const src = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const minutes = src.refreshMinutes
  const refreshMinutes =
    typeof minutes === 'number' && USAGE_REFRESH_MINUTES.includes(minutes)
      ? minutes
      : USAGE_DEFAULT_SETTINGS.refreshMinutes
  const currency = src.displayCurrency
  const displayCurrency =
    typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)
      ? currency
      : USAGE_DEFAULT_SETTINGS.displayCurrency
  const displayMode = src.displayMode === 'no-cache' ? 'no-cache' : 'all'
  return {
    refreshMinutes,
    displayCurrency,
    planOrder: sanitizePlanOrder(src.planOrder),
    displayMode,
    alerts: sanitizeUsageAlertSettings(src.alerts)
  }
}

/**
 * Merge a settings patch onto the current settings.
 *
 * `alerts` is deep-merged one level for its booleans and one more for
 * `thresholds.lowBalance`: a patch that flips `desktopPopup` must not reset the
 * four balance floors, and a patch that changes `lowBalance.CNY` must keep the
 * other currencies. Everything else keeps the existing shallow behavior.
 */
export function mergeUsageSettings(current: UsageSettings, patch: unknown): unknown {
  const src = patch !== null && typeof patch === 'object' ? (patch as Record<string, unknown>) : {}
  const out: Record<string, unknown> = { ...current, ...src }
  if (src.alerts !== null && typeof src.alerts === 'object') {
    const currentAlerts = current.alerts
    const nextAlerts = src.alerts as Record<string, unknown>
    const merged: Record<string, unknown> = { ...currentAlerts, ...nextAlerts }
    if (nextAlerts.thresholds !== null && typeof nextAlerts.thresholds === 'object') {
      const currentThresholds = currentAlerts.thresholds
      const nextThresholds = nextAlerts.thresholds as Record<string, unknown>
      const mergedThresholds: Record<string, unknown> = { ...currentThresholds, ...nextThresholds }
      if (nextThresholds.lowBalance !== null && typeof nextThresholds.lowBalance === 'object') {
        mergedThresholds.lowBalance = {
          ...currentThresholds.lowBalance,
          ...(nextThresholds.lowBalance as Record<string, unknown>)
        }
      }
      merged.thresholds = mergedThresholds
    }
    out.alerts = merged
  }
  return out
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function sanitizeMetric(raw: unknown): UsageMetric | null {
  if (raw === null || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  if (typeof m.id !== 'string' || m.id.length === 0) return null
  if (typeof m.label !== 'string') return null
  if (m.kind !== 'percent' && m.kind !== 'balance' && m.kind !== 'expiry') return null
  const metric: UsageMetric = { id: m.id, label: m.label, kind: m.kind }
  const percent = finiteNumber(m.percent)
  if (percent !== undefined) metric.percent = percent
  const remaining = finiteNumber(m.remaining)
  if (remaining !== undefined) metric.remaining = remaining
  const used = finiteNumber(m.used)
  if (used !== undefined) metric.used = used
  const total = finiteNumber(m.total)
  if (total !== undefined) metric.total = total
  const resetsAt = finiteNumber(m.resetsAt)
  if (resetsAt !== undefined) metric.resetsAt = resetsAt
  const expiresAt = finiteNumber(m.expiresAt)
  if (expiresAt !== undefined) metric.expiresAt = expiresAt
  if (typeof m.unit === 'string' && m.unit.length > 0) metric.unit = m.unit
  if (Array.isArray(m.detail)) {
    const detail = m.detail
      .map((row) => {
        if (row === null || typeof row !== 'object') return null
        const r = row as Record<string, unknown>
        const value = finiteNumber(r.value)
        if (typeof r.label !== 'string' || value === undefined) return null
        return { label: r.label, value }
      })
      .filter((row): row is { label: string; value: number } => row !== null)
    if (detail.length > 0) metric.detail = detail
  }
  return metric
}

/** 缓存文件是不可信输入：状态/指标/时间戳逐项校验，坏条目丢弃。 */
export function sanitizeUsageResults(raw: unknown): Record<string, UsageResult> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, UsageResult> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue
    const r = value as Record<string, unknown>
    const status = r.status
    if (status !== 'idle' && status !== 'ok' && status !== 'error' && status !== 'unconfigured') {
      continue
    }
    const result: UsageResult = { status }
    if (Array.isArray(r.metrics)) {
      const metrics = r.metrics
        .map(sanitizeMetric)
        .filter((metric): metric is UsageMetric => metric !== null)
      if (metrics.length > 0) result.metrics = metrics
    }
    if (typeof r.error === 'string' && r.error.length > 0) result.error = r.error
    const fetchedAt = finiteNumber(r.fetchedAt)
    if (fetchedAt !== undefined) result.fetchedAt = fetchedAt
    out[key] = result
  }
  return out
}
