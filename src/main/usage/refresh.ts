/**
 * 套餐刷新服务：主进程发起全部 provider 请求（渲染层 CSP 不允许直连外网），
 * 结果缓存到 <userData>/usage-cache.json，设置存 usage-settings.json，成功的
 * 全量刷新再把每账号一次观察写入 usage-snapshots.json（趋势页数据源）。
 *
 * 定时器必须 `unref()`：刷新只是后台维护，不能拖住应用退出。
 */

import { app, net } from 'electron'
import type { ParseContext, ProviderDef, UsageAccount, UsageCurrencyOverride, UsageLocale, UsageResult, UsageSettings, UsageState } from '../../shared/usage'
import { accountKey, mergeUsageSettings, sanitizeUsageCurrency, sanitizeUsageResults, sanitizeUsageSettings } from '../../shared/usage'
import type {
  AlertSource,
  UsageAlertChangedEvent,
  UsageAlertSettings,
  UsageAlertState
} from '../../shared/usage/alerts'
import { computeAccountKeyRenames, remapPlanOrder, remapResults, sanitizeUsageAlertSettings } from '../../shared/usage/alerts'
import type { AccountSnapshot } from '../../shared/usage/snapshots'
import {
  SNAPSHOT_DAYS_MAX,
  SNAPSHOT_KEY_MAX,
  SNAPSHOT_MAX_ACCOUNTS,
  clampSnapshotDays,
  snapshotCutoffMs
} from '../../shared/usage/snapshots'
import { getLanguage, tFor } from '../../shared/i18n'
import { Ipc } from '../../shared/ipc'
import { readJson, writeJson } from '../store'
import { broadcast } from '../broadcast'
import type { UsageAccountsStore } from './accountsStore'
import { UsageSnapshotsStore, defaultUsageSnapshotsPath, type SnapshotRecordInput } from './snapshots'
import { createAlertEngine, type AlertEngine, type AlertEngineInput } from './alertEngine'
import { getProvider } from './providers/registry'

const FETCH_TIMEOUT_MS = 15_000

export type UsageFetch = (url: string, init?: RequestInit) => Promise<Response>

export interface UsageServiceDeps {
  accountsStore: UsageAccountsStore
  /** 默认 net.fetch；测试注入本地假服务 */
  fetchImpl?: UsageFetch
  broadcastFn?: (channel: string, ...args: unknown[]) => void
  onChanged?: (state: UsageState) => void
  /**
   * Every alert state change (full set + the rows new this round) plus the
   * settings in force. The tray balloon and (P4b) the webhook push hook in
   * here; it is never called with a partial set. A throw is swallowed.
   */
  onAlertsChanged?: (event: UsageAlertChangedEvent, settings: UsageAlertSettings) => void
  onError?: (scope: string, error: unknown) => void
  now?: () => number
  userDataPath?: string
  cachePath?: string
  settingsPath?: string
  snapshotsPath?: string
  /** `<userData>/usage-alerts.json` */
  alertsPath?: string
  locale?: () => UsageLocale
  /**
   * Extra alert sources outside the provider pipeline (subscription cards, P7).
   * Read fresh on every derive round; a throw is swallowed and simply yields no
   * extra sources.
   */
  getExtraAlertSources?: (now: number) => readonly AlertSource[]
}

export interface UsageSchedulerState {
  intervalMs: number
  /** false = 定时器已 unref，不会吊住事件循环 */
  ref: boolean
}

interface UsageCacheFile {
  results: Record<string, UsageResult>
  lastRefreshAt?: number
}

function defaultFetch(url: string, init?: RequestInit): Promise<Response> {
  return net.fetch(url, init)
}

/** 只允许 http/https：适配器 URL 来自代码，但错误输入也不该被送出。 */
function assertHttpUrl(raw: string): void {
  const parsed = new URL(raw)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`usage: unsupported URL scheme ${parsed.protocol}`)
  }
}

/** headers 值只接受 string（适配器返回值不可信）。 */
function cleanHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

async function request(
  fetchImpl: UsageFetch,
  url: string,
  headers: Record<string, string>,
  init?: { method?: 'POST'; body?: string }
): Promise<Response> {
  assertHttpUrl(url)
  return fetchImpl(url, {
    headers: cleanHeaders(headers),
    ...(init?.method !== undefined ? { method: init.method } : {}),
    ...(init?.body !== undefined ? { body: init.body } : {}),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  })
}

/** 注入 parseResponse 的附加请求通道：仍是同一 transport，超时与协议校验一致。 */
function makeCtxFetch(fetchImpl: UsageFetch): NonNullable<ParseContext['fetch']> {
  return (url, headers, init) => request(fetchImpl, url, headers, init)
}

/**
 * 单个 provider 的一次拉取，语义对齐源项目 lib/query.ts：
 * buildRequest → preflight（skipPreflight 时给 {}）→ 401/403 映射 →
 * 非 200 `HTTP <code>` → 非对象 badJson → parseResponse。
 */
export async function fetchUsage(
  def: ProviderDef,
  cfg: {
    apiKey: string
    regionId?: string
    baseUrl?: string
    userId?: string
    currency?: UsageCurrencyOverride
  },
  locale: UsageLocale,
  fetchImpl: UsageFetch = defaultFetch,
  now: () => number = Date.now
): Promise<UsageResult> {
  if (!cfg.apiKey) return { status: 'unconfigured' }
  const errs = (key: string): string => tFor(locale, `usage.providerErrors.${key}`)
  const { url, headers } = def.buildRequest(cfg.apiKey, cfg.regionId)
  try {
    // 协议校验放在传输 try 之外，非 http(s) 必须作为配置错误暴露，而不是伪装成网络失败
    assertHttpUrl(url)
    let preflightJson: unknown = {}
    if (def.skipPreflight !== true) {
      let response: Response
      try {
        response = await request(fetchImpl, url, headers)
      } catch {
        return { status: 'error', error: errs('networkFailed') }
      }
      if (response.status === 401 || response.status === 403) {
        return {
          status: 'error',
          error: errs(def.id === 'opencode' ? 'keyNoGoSubscription' : 'keyInvalidNoPermission')
        }
      }
      if (response.status !== 200) {
        return { status: 'error', error: `HTTP ${response.status}` }
      }
      const json: unknown = await response.json().catch(() => null)
      if (json == null || typeof json !== 'object') {
        return { status: 'error', error: errs('badJson') }
      }
      preflightJson = json
    }

    const metrics = await def.parseResponse(preflightJson, {
      regionId: cfg.regionId,
      baseUrl: cfg.baseUrl,
      userId: cfg.userId,
      currency: cfg.currency,
      key: cfg.apiKey,
      fetch: makeCtxFetch(fetchImpl),
      locale
    })
    return { status: 'ok', metrics, fetchedAt: now() }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      status: 'error',
      error: /failed to fetch|networkerror|network request failed|load failed/i.test(message)
        ? errs('networkBlocked')
        : message
    }
  }
}

export function createUsageService(deps: UsageServiceDeps): {
  getState(): UsageState
  listAccounts(): UsageAccount[]
  saveAccount(input: unknown): UsageAccount
  deleteAccount(id: string): void
  refreshAll(): Promise<Record<string, UsageResult>>
  refreshAccount(id: string): Promise<UsageResult>
  testAccount(
    providerId: string,
    apiKey: string,
    regionId?: string,
    baseUrl?: string,
    userId?: string,
    currency?: string
  ): Promise<UsageResult>
  /** Snapshot history for the given PUBLIC account keys, mapped to stable ids. */
  getSnapshots(accountKeys: string[], days: number | null): Record<string, AccountSnapshot[]>
  setSettings(partial: unknown): UsageSettings
  getSchedulerState(): UsageSchedulerState | null
  /** Alert center state (never carries `newAlerts`: a hydrate must not replay). */
  getAlertState(): UsageAlertState
  getAlertSettings(): UsageAlertSettings
  markAlertRead(target: string | 'all'): UsageAlertState
  /**
   * Re-run the derive round with the current inputs (subscription card probes
   * call this after a successful probe so their windows join the alert set
   * without waiting for the next provider refresh). A no-op while the alert
   * master switch is off — the history stays as written.
   */
  rederiveAlerts(): void
  dispose(): void
} {
  const { accountsStore } = deps
  const dir = deps.userDataPath ?? app.getPath('userData')
  const cachePath = deps.cachePath ?? `${dir}/usage-cache.json`
  const settingsPath = deps.settingsPath ?? `${dir}/usage-settings.json`
  const fetchImpl = deps.fetchImpl ?? defaultFetch
  const broadcastFn = deps.broadcastFn ?? broadcast
  const now = deps.now ?? Date.now
  const locale = deps.locale ?? getLanguage
  const snapshots = new UsageSnapshotsStore(
    deps.snapshotsPath ?? defaultUsageSnapshotsPath(dir),
    now
  )
  const alertsPath = deps.alertsPath ?? defaultUsageAlertsPath(dir)

  const cached = readJson<UsageCacheFile>(cachePath)
  let results = sanitizeUsageResults(cached?.results)
  let lastRefreshAt =
    typeof cached?.lastRefreshAt === 'number' && Number.isFinite(cached.lastRefreshAt)
      ? cached.lastRefreshAt
      : undefined
  let settings = sanitizeUsageSettings(readJson(settingsPath))
  let timer: NodeJS.Timeout | undefined

  const alertEngine: AlertEngine = createAlertEngine({
    filePath: alertsPath,
    channel: Ipc.USAGE_ALERTS_CHANGED,
    broadcastFn: (channel, payload) => broadcastFn(channel, payload),
    ...(deps.onAlertsChanged !== undefined ? { onChanged: deps.onAlertsChanged } : {}),
    ...(deps.onError !== undefined ? { onError: deps.onError } : {}),
    now
  })

  /** provider id -> display name; alerts label an account even without a user label. */
  function providerNames(): Record<string, string> {
    const names: Record<string, string> = {}
    for (const account of accountsStore.listAccounts()) {
      const def = getProvider(account.providerId)
      if (def) names[account.providerId] = def.name
    }
    return names
  }

  /** Subscription-card windows (P7), read fresh each round; never throws. */
  function extraAlertSources(at: number): readonly AlertSource[] {
    if (!deps.getExtraAlertSources) return []
    try {
      return deps.getExtraAlertSources(at)
    } catch (error) {
      reportError('alerts-extra-sources', error)
      return []
    }
  }

  /** The current accounts/results as the alert engine sees them. */
  function alertInput(at: number): AlertEngineInput {
    return {
      accounts: accountsStore.listAccounts(),
      providerNames: providerNames(),
      results,
      now: at,
      extraSources: extraAlertSources(at)
    }
  }

  /** account.id → accountKey(providerId, index)，index 按同 provider 出现顺序。 */
  function keyById(accounts: UsageAccount[]): Map<string, string> {
    const counts = new Map<string, number>()
    const map = new Map<string, string>()
    for (const account of accounts) {
      const index = counts.get(account.providerId) ?? 0
      counts.set(account.providerId, index + 1)
      map.set(account.id, accountKey(account.providerId, index))
    }
    return map
  }

  function pruneResults(keys: Map<string, string>): void {
    const live = new Set(keys.values())
    for (const key of Object.keys(results)) {
      if (!live.has(key)) delete results[key]
    }
  }

  function reportError(scope: string, error: unknown): void {
    try {
      deps.onError?.(scope, error)
    } catch {
      // a reporter must never break the caller
    }
  }

  function persistCache(): void {
    try {
      writeJson(cachePath, { results, lastRefreshAt } satisfies UsageCacheFile)
    } catch {
      // 缓存写失败不影响内存里的结果，下一次刷新会重试
    }
  }

  function state(): UsageState {
    return {
      accounts: accountsStore.listAccounts(),
      results: { ...results },
      settings: { ...settings },
      lastRefreshAt
    }
  }
  function emit(): void {
    const snapshot = state()
    broadcastFn(Ipc.USAGE_CHANGED, snapshot)
    deps.onChanged?.(snapshot)
  }

  function applySchedule(): void {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    if (settings.refreshMinutes <= 0) return
    const intervalMs = settings.refreshMinutes * 60_000
    timer = setInterval(() => {
      void refreshAll()
    }, intervalMs)
    // 后台维护任务绝不能吊住应用退出
    timer.unref()
  }

  /** reconcile/replay account movement across results, alerts and plan order. */
  function applyKeyChange(before: UsageAccount[]): void {
    const after = accountsStore.listAccounts()
    const change = computeAccountKeyRenames(before, after)
    if (Object.keys(change.renames).length === 0 && change.removed.length === 0) {
      pruneResults(keyById(after))
      return
    }
    results = remapResults(results, change)
    pruneResults(keyById(after))
    if (Object.keys(change.renames).length > 0 || change.removed.length > 0) {
      const nextOrder = remapPlanOrder(settings.planOrder, change)
      if (nextOrder.join('\u0000') !== settings.planOrder.join('\u0000')) {
        settings = sanitizeUsageSettings({ ...settings, planOrder: nextOrder })
        try {
          writeJson(settingsPath, settings)
        } catch (error) {
          // The rename already happened in memory and on disk for the result
          // cache; a failed settings write must not swap a survivor's data back.
          reportError('settings-remap', error)
        }
      }
    }
    alertEngine.remap(change)
  }

  async function refreshAll(): Promise<Record<string, UsageResult>> {
    const accounts = accountsStore.listAccounts()
    const keys = keyById(accounts)
    pruneResults(keys)
    const language = locale()

    const jobs = accounts
      .filter((account) => account.enabled)
      .map(async (account) => {
        const key = keys.get(account.id)
        if (!key) return
        const def = getProvider(account.providerId)
        if (!def) {
          results[key] = { status: 'error', error: tFor(language, 'usage.providerErrors.unknownProvider') }
          return
        }
        const apiKey = accountsStore.getSecret(account.id)
        if (!apiKey) {
          results[key] = { status: 'unconfigured' }
          return
        }
        results[key] = await fetchUsage(
          def,
          {
            apiKey,
            regionId: account.regionId,
            baseUrl: account.baseUrl,
            userId: account.userId,
            currency: account.currency
          },
          language,
          fetchImpl,
          now
        )
      })
    // 单个账号失败已经在 fetchUsage 内变成 error 结果；allSettled 只兜意外抛错
    await Promise.allSettled(jobs)

    lastRefreshAt = now()
    persistCache()

    // Only a completed full refresh records history, and only for enabled
    // accounts whose result is a successful metric list. A failure,
    // `unconfigured`, a single-account refresh or a test must not fabricate an
    // observation; "no data" and "zero usage" are different facts.
    const snapshotEntries: SnapshotRecordInput[] = []
    for (const account of accounts) {
      if (!account.enabled) continue
      const key = keys.get(account.id)
      if (!key) continue
      const result = results[key]
      if (!result || result.status !== 'ok' || !Array.isArray(result.metrics)) continue
      snapshotEntries.push({
        accountId: account.id,
        metrics: result.metrics,
        at: result.fetchedAt ?? now()
      })
    }
    try {
      snapshots.recordMany(snapshotEntries)
    } catch {
      // Snapshot writes are best-effort and must never break the refresh,
      // the cache or the broadcast.
    }

    // Alerts derive from the settled result set. A failing alert store or
    // callback must not take the refresh down with it — the engine reports and
    // swallows, and the next round retries.
    try {
      alertEngine.derive(alertInput(now()), settings.alerts)
    } catch (error) {
      reportError('alerts', error)
    }

    emit()
    return { ...results }
  }

  async function refreshAccount(id: string): Promise<UsageResult> {
    const accounts = accountsStore.listAccounts()
    const keys = keyById(accounts)
    const account = accounts.find((a) => a.id === id)
    const key = account ? keys.get(account.id) : undefined
    const language = locale()
    if (!account || !key) {
      return { status: 'error', error: tFor(language, 'usage.providerErrors.accountMissing') }
    }
    const def = getProvider(account.providerId)
    if (!def) {
      return { status: 'error', error: tFor(language, 'usage.providerErrors.unknownProvider') }
    }
    const apiKey = accountsStore.getSecret(account.id)
    if (!apiKey) {
      const result: UsageResult = { status: 'unconfigured' }
      results[key] = result
      return result
    }
    // 单账号刷新只更新内存：不落缓存、不广播（调用方自己决定是否全量刷新）
    const result = await fetchUsage(
      def,
      {
        apiKey,
        regionId: account.regionId,
        baseUrl: account.baseUrl,
        userId: account.userId,
        currency: account.currency
      },
      language,
      fetchImpl,
      now
    )
    results[key] = result
    return result
  }

  async function testAccount(
    providerId: string,
    apiKey: string,
    regionId?: string,
    baseUrl?: string,
    userId?: string,
    currency?: string
  ): Promise<UsageResult> {
    const language = locale()
    const def = getProvider(providerId)
    if (!def) return { status: 'error', error: tFor(language, 'usage.providerErrors.unknownProvider') }
    // 不落盘、不写缓存、不广播
    return fetchUsage(
      def,
      { apiKey, regionId, baseUrl, userId, currency: sanitizeUsageCurrency(currency) },
      language,
      fetchImpl,
      now
    )
  }

  function saveAccount(input: unknown): UsageAccount {
    // Every account mutation goes through the rename pass: a provider change or
    // a new sibling shifts the public keys that results, alerts and the plan
    // order are filed under.
    const before = accountsStore.listAccounts()
    const account = accountsStore.saveAccount(input)
    const previous = before.find((a) => a.id === account.id)
    applyKeyChange(before)
    if (previous && previous.providerId !== account.providerId) {
      // The cached result describes a DIFFERENT provider's API: keeping it at
      // the new key would render the wrong numbers until the next refresh.
      const key = keyById(accountsStore.listAccounts()).get(account.id)
      if (key !== undefined) delete results[key]
    }
    persistCache()
    alertEngine.publish()
    emit()
    return account
  }

  function deleteAccount(id: string): void {
    const before = accountsStore.listAccounts()
    accountsStore.deleteAccount(id)
    // The stable id is the storage key, so deleting the account deletes its
    // snapshot history; the public key it freed is reclaimed below before any
    // survivor can inherit its cached result or alerts.
    snapshots.delete(id)
    applyKeyChange(before)
    persistCache()
    alertEngine.publish()
    emit()
  }

  /**
   * Snapshot history for the renderer.
   *
   * Input keys are the CURRENT public `accountKey(providerId, index)` values;
   * the store is keyed by the immutable account id. A key that no longer maps
   * to a live account (deleted / renumbered) is ignored rather than read from
   * whatever account now occupies that index — the whole reason the store does
   * not use the public key in the first place.
   */
  function getSnapshots(
    accountKeys: string[],
    days: number | null
  ): Record<string, AccountSnapshot[]> {
    const out: Record<string, AccountSnapshot[]> = {}
    if (!Array.isArray(accountKeys) || accountKeys.length === 0) return out
    const accounts = accountsStore.listAccounts()
    const byPublicKey = new Map<string, string>()
    for (const [id, key] of keyById(accounts)) byPublicKey.set(key, id)
    const span = days === null ? SNAPSHOT_DAYS_MAX : clampSnapshotDays(days)
    const cutoff = snapshotCutoffMs(span, now())
    const seen = new Set<string>()
    // IPC input is untrusted: cap the list and each key so a malformed caller
    // cannot make the main process walk an unbounded array.
    const limit = Math.min(accountKeys.length, SNAPSHOT_MAX_ACCOUNTS)
    for (let i = 0; i < limit; i++) {
      const raw = accountKeys[i]
      if (typeof raw !== 'string') continue
      const key = raw.trim()
      if (key.length === 0 || key.length > SNAPSHOT_KEY_MAX || seen.has(key)) continue
      seen.add(key)
      const id = byPublicKey.get(key)
      if (id === undefined) continue
      out[key] = snapshots.get(id).filter((snap) => snap.t >= cutoff)
    }
    return out
  }

  function setSettings(partial: unknown): UsageSettings {
    const next = sanitizeUsageSettings(mergeUsageSettings(settings, partial))
    const intervalChanged = next.refreshMinutes !== settings.refreshMinutes
    settings = next
    writeJson(settingsPath, settings)
    if (intervalChanged) applySchedule()
    // Broadcast the new settings BEFORE the alert derive. The renderer decides
    // whether to show a queued alert by reading `settings.alerts.enabled` at
    // drain time, so a re-enabled master must already be visible there when the
    // alert event lands; the old order (derive → emit) let a fresh notice be
    // dropped against the stale `false`. This is the only UsageState broadcast.
    emit()
    // Re-derive only when a value that changes the alert SET moved (master
    // switch or a threshold). Flipping `desktopPopup` must not replay alerts.
    try {
      alertEngine.applySettings(settings.alerts, alertInput(now()))
    } catch (error) {
      reportError('alerts-settings', error)
    }
    return { ...settings }
  }

  function getSchedulerState(): UsageSchedulerState | null {
    if (!timer) return null
    return {
      intervalMs: settings.refreshMinutes * 60_000,
      ref: typeof timer.hasRef === 'function' ? timer.hasRef() : true
    }
  }

  function getAlertState(): UsageAlertState {
    return alertEngine.getState()
  }

  function getAlertSettings(): UsageAlertSettings {
    return sanitizeUsageAlertSettings(settings.alerts)
  }

  function markAlertRead(target: string | 'all'): UsageAlertState {
    if (typeof target !== 'string') return alertEngine.getState()
    return alertEngine.markRead(target.trim().length === 0 ? 'all' : target)
  }

  function rederiveAlerts(): void {
    if (!settings.alerts.enabled) return
    try {
      alertEngine.derive(alertInput(now()), settings.alerts)
    } catch (error) {
      reportError('alerts-rederive', error)
    }
  }

  function dispose(): void {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    alertEngine.dispose()
  }

  pruneResults(keyById(accountsStore.listAccounts()))
  applySchedule()
  // Arm the restore timers for rows loaded from disk: a window can reset while
  // the app is closed, and the announcement is due as soon as it starts. No
  // derive here — the stored rows and their read state are left exactly as
  // written until a refresh settles.
  try {
    alertEngine.applySettings(settings.alerts, null)
  } catch (error) {
    reportError('alerts-startup', error)
  }

  return {
    getState: state,
    listAccounts: () => accountsStore.listAccounts(),
    saveAccount,
    deleteAccount,
    refreshAll,
    refreshAccount,
    testAccount,
    getSnapshots,
    setSettings,
    getSchedulerState,
    getAlertState,
    getAlertSettings,
    markAlertRead,
    rederiveAlerts,
    dispose
  }
}

export function defaultUsageCachePath(userDataPath: string): string {
  return `${userDataPath}/usage-cache.json`
}

export function defaultUsageSettingsPath(userDataPath: string): string {
  return `${userDataPath}/usage-settings.json`
}

export function defaultUsageAlertsPath(userDataPath: string): string {
  return `${userDataPath}/usage-alerts.json`
}
