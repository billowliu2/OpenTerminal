import { create } from 'zustand'

import type {
  UsageAccount,
  UsageAccountInput,
  UsageAlertSettings,
  UsageProviderMeta,
  UsageResult,
  UsageSettings,
  UsageState
} from '@shared/usage'
import { USAGE_DEFAULT_SETTINGS } from '@shared/usage'
import type { UsageAlertItem } from '@shared/usage/alerts'
import { DEFAULT_USAGE_ALERT_SETTINGS } from '@shared/usage/alerts'
import {
  EMPTY_LOCAL_USAGE,
  parseTokscaleGraph,
  type LocalUsageSummary,
  type TokScanResult
} from '@shared/usage/localUsage'

export interface UsageStoreState {
  providers: UsageProviderMeta[]
  accounts: UsageAccount[]
  results: Record<string, UsageResult>
  settings: UsageSettings
  lastRefreshAt?: number
  /** Alert center rows (live + resolved history). */
  alerts: UsageAlertItem[]
  /** Live unread count as the main process computed it (resolved never counts). */
  unread: number
  /** True once the alert state + settings have been read at least once. */
  alertsHydrated: boolean
  /**
   * Local agent usage (P6): the aggregated view of the last scan. Starts as the
   * stable empty value, is replaced by the cache on hydration and by the real
   * figures after a scan. Resolved once in the store so the card and the trends
   * page read the same numbers.
   */
  localUsage: LocalUsageSummary
  /** A scan is currently running (the card's refresh button spins). */
  localScanning: boolean
  /** Last scan failure text (kept alongside data = stale, not empty). */
  localError: string
  /** True once the cached payload has been read at least once. */
  localHydrated: boolean
  /** True when the scan component exists on this platform/build. */
  localBinaryAvailable: boolean
  hydrated: boolean
  refreshing: boolean
  error: string
  hydrate: () => Promise<void>
  /** Load the cached local scan (first paint); never triggers a scan. */
  hydrateLocalUsage: () => Promise<void>
  /** Run one scan in the main process and fold it into `localUsage`. */
  scanLocalUsage: () => Promise<void>
  refresh: () => Promise<void>
  saveAccount: (input: UsageAccountInput) => Promise<UsageAccount>
  deleteAccount: (id: string) => Promise<void>
  setSettings: (partial: Partial<UsageSettings>) => Promise<UsageSettings>
  /** Mark one alert (`id`) or every alert (`'all'`) read. */
  markAlertsRead: (target: string | 'all') => Promise<void>
  /** Partial alert-settings patch; the main process deep-merges it. */
  setAlertSettings: (partial: Partial<UsageAlertSettings>) => Promise<UsageAlertSettings>
  clearError: () => void
}

/**
 * One subscription for the whole renderer: main broadcasts a complete
 * `UsageState` after every account/settings mutation and after a refresh, and
 * a complete alert set (`{alerts,newAlerts}`) whenever alerts change.
 *
 * Both listeners live at module level so opening the workspace twice cannot
 * stack them. The alert listener is a separate channel: a refresh updates rows
 * without touching the alert panel and a read action updates the alert panel
 * without rewriting the result rows.
 */
let unsubscribeUsageChanged: (() => void) | null = null
let unsubscribeAlertsChanged: (() => void) | null = null
let hydrateInFlight: Promise<void> | null = null
let refreshInFlight: Promise<void> | null = null
let localHydrateInFlight: Promise<void> | null = null
let localScanInFlight: Promise<void> | null = null

/** Rows the notification host still has to show (drained by the workspace). */
let pendingNewAlerts: UsageAlertItem[] = []

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

/**
 * Fold one IPC scan payload into the store's aggregated view.
 *
 * The parsing lives in the shared pure module so the card and the trends page
 * read the same figures; `now` is not injected here, the module anchors the
 * today/month buckets to the real local date.
 */
function applyLocalResult(result: TokScanResult | null): LocalUsageSummary {
  if (!result) return EMPTY_LOCAL_USAGE
  if (result.daily === undefined) {
    // No data at all: keep the stable empty value rather than a fresh object
    // (identity changes would re-render every pane on each failed scan).
    return EMPTY_LOCAL_USAGE
  }
  return parseTokscaleGraph({
    daily: result.daily,
    error: result.error,
    scannedAt: result.scannedAt,
    // The degraded-scan reporting travels with the payload: without it the
    // card could not say which clients were skipped and why.
    ...(result.skippedClients ? { skippedClients: result.skippedClients } : {}),
    ...(result.skippedDetails ? { skippedDetails: result.skippedDetails } : {})
  })
}

function applyState(
  set: (partial: Partial<UsageStoreState>) => void,
  state: UsageState
): void {
  set({
    accounts: state.accounts,
    results: state.results,
    settings: state.settings,
    lastRefreshAt: state.lastRefreshAt
  })
}

/**
 * Take the "new this round" list off the broadcast. The notification host
 * calls this once per event; a second call for the same payload gets nothing,
 * so a re-render cannot replay a popup. Resolved rows are never handed out.
 */
export function takePendingAlerts(): UsageAlertItem[] {
  const out = pendingNewAlerts
  pendingNewAlerts = []
  return out
}

/**
 * Subscribe both broadcast channels (idempotent). The alert channel is kept
 * separate from the usage-state channel: a refresh updates the rows without
 * rewriting the alert panel, and a read action updates the panel without
 * rewriting the result rows.
 */
function ensureSubscription(): void {
  if (unsubscribeUsageChanged === null && window.api?.onUsageChanged !== undefined) {
    unsubscribeUsageChanged = window.api.onUsageChanged((state) => {
      applyState(useUsageStore.setState, state)
    })
  }
  if (unsubscribeAlertsChanged === null && window.api?.onUsageAlertsChanged !== undefined) {
    unsubscribeAlertsChanged = window.api.onUsageAlertsChanged((event) => {
      if (!Array.isArray(event?.alerts)) return
      const fresh = Array.isArray(event.newAlerts)
        ? event.newAlerts.filter((item) => item.resolved !== true)
        : []
      if (fresh.length > 0) pendingNewAlerts = [...pendingNewAlerts, ...fresh]
      useUsageStore.setState({
        alerts: event.alerts,
        unread: event.alerts.filter((a) => !a.read && a.resolved !== true).length
      })
    })
  }
}

/** Detach the broadcast listeners (HMR / tests); hydrate() re-arms them. */
export function disposeUsageStore(): void {
  unsubscribeUsageChanged?.()
  unsubscribeUsageChanged = null
  unsubscribeAlertsChanged?.()
  unsubscribeAlertsChanged = null
  pendingNewAlerts = []
}

export const useUsageStore = create<UsageStoreState>((set) => {
  /** Pull the authoritative snapshot. Failures are left to the broadcast. */
  async function syncFromMain(): Promise<void> {
    const state = await window.api.usageGetState()
    applyState(set, state)
  }

  async function syncAlerts(): Promise<void> {
    const state = await window.api.usageAlertsGetState()
    set({
      alerts: Array.isArray(state?.alerts) ? state.alerts : [],
      unread: typeof state?.unread === 'number' ? state.unread : 0,
      alertsHydrated: true
    })
  }

  return {
    providers: [],
    accounts: [],
    results: {},
    settings: { ...USAGE_DEFAULT_SETTINGS, alerts: { ...DEFAULT_USAGE_ALERT_SETTINGS } },
    lastRefreshAt: undefined,
    alerts: [],
    unread: 0,
    alertsHydrated: false,
    localUsage: EMPTY_LOCAL_USAGE,
    localScanning: false,
    localError: '',
    localHydrated: false,
    localBinaryAvailable: true,
    hydrated: false,
    refreshing: false,
    error: '',

    hydrate: () => {
      if (hydrateInFlight) return hydrateInFlight
      ensureSubscription()
      hydrateInFlight = (async () => {
        try {
          const [providers, state, alertState, alertSettings] = await Promise.all([
            window.api.usageProviders(),
            window.api.usageGetState(),
            window.api.usageAlertsGetState(),
            window.api.usageAlertsSettingsGet()
          ])
          set({ providers, hydrated: true, error: '' })
          applyState(set, state)
          set({
            alerts: Array.isArray(alertState?.alerts) ? alertState.alerts : [],
            unread: typeof alertState?.unread === 'number' ? alertState.unread : 0,
            alertsHydrated: true,
            // The alert settings block and the usage state are the same file in
            // the main process; the dedicated read keeps them consistent even
            // when the state broadcast is delayed.
            settings: { ...state.settings, alerts: alertSettings }
          })
        } catch (error) {
          set({ hydrated: true, alertsHydrated: true, error: errorText(error) })
        } finally {
          hydrateInFlight = null
        }
      })()
      return hydrateInFlight
    },

    hydrateLocalUsage: () => {
      if (localHydrateInFlight) return localHydrateInFlight
      localHydrateInFlight = (async () => {
        try {
          const cached = await window.api.usageLocalGet()
          if (cached) {
            set((current) => ({
              // The cache is only a first paint: a scan that landed meanwhile
              // wins, so a slow cache read cannot roll the card backwards.
              localUsage: current.localScanning ? current.localUsage : applyLocalResult(cached),
              localBinaryAvailable: cached.binaryAvailable !== false,
              localError: cached.error ?? '',
              localHydrated: true
            }))
          } else {
            set({ localHydrated: true })
          }
        } catch (error) {
          set({ localHydrated: true, localError: errorText(error) })
        } finally {
          localHydrateInFlight = null
        }
      })()
      return localHydrateInFlight
    },

    scanLocalUsage: () => {
      if (localScanInFlight) return localScanInFlight
      set({ localScanning: true, localError: '' })
      localScanInFlight = (async () => {
        try {
          const result = await window.api.usageLocalScan()
          set({
            localUsage: applyLocalResult(result),
            localBinaryAvailable: result?.binaryAvailable !== false,
            localError: result?.error ?? '',
            localHydrated: true
          })
        } catch (error) {
          // A thrown scan is a real failure with no data behind it (the main
          // process resolves with cached data plus `error` instead).
          set({ localError: errorText(error), localHydrated: true })
        } finally {
          set({ localScanning: false })
          localScanInFlight = null
        }
      })()
      return localScanInFlight
    },

    refresh: () => {
      if (refreshInFlight) return refreshInFlight
      set({ refreshing: true, error: '' })
      refreshInFlight = (async () => {
        try {
          const results = await window.api.usageRefresh()
          // The broadcast carries lastRefreshAt/settings too; setting the
          // result map now keeps the rows correct even if the event is delayed.
          set({ results })
          await Promise.all([
            syncFromMain().catch(() => {
              // the USAGE_CHANGED broadcast is the fallback; a failed read here
              // must not turn a successful refresh into an error toast
            }),
            // The alert broadcast is authoritative, but a read here covers the
            // case where the panel was never hydrated.
            syncAlerts().catch(() => {})
          ])
        } catch (error) {
          const message = errorText(error)
          set({ error: message })
          throw error
        } finally {
          set({ refreshing: false })
          refreshInFlight = null
        }
      })()
      return refreshInFlight
    },

    saveAccount: async (input) => {
      try {
        const account = await window.api.usageSave(input)
        await Promise.all([
          syncFromMain().catch(() => {}),
          syncAlerts().catch(() => {})
        ])
        set({ error: '' })
        return account
      } catch (error) {
        const message = errorText(error)
        set({ error: message })
        throw error
      }
    },

    deleteAccount: async (id) => {
      try {
        await window.api.usageDelete(id)
        await Promise.all([
          syncFromMain().catch(() => {}),
          syncAlerts().catch(() => {})
        ])
        set({ error: '' })
      } catch (error) {
        const message = errorText(error)
        set({ error: message })
        throw error
      }
    },

    setSettings: async (partial) => {
      try {
        const settings = await window.api.usageSetSettings(partial)
        set({ settings, error: '' })
        await syncFromMain().catch(() => {})
        return settings
      } catch (error) {
        const message = errorText(error)
        set({ error: message })
        throw error
      }
    },

    markAlertsRead: async (target) => {
      try {
        const state = await window.api.usageAlertsRead(target)
        set({
          alerts: Array.isArray(state?.alerts) ? state.alerts : [],
          unread: typeof state?.unread === 'number' ? state.unread : 0,
          alertsHydrated: true,
          error: ''
        })
      } catch (error) {
        set({ error: errorText(error) })
        throw error
      }
    },

    setAlertSettings: async (partial) => {
      try {
        const alerts = await window.api.usageAlertsSettingsSet(partial)
        set((current) => ({
          settings: { ...current.settings, alerts },
          error: ''
        }))
        return alerts
      } catch (error) {
        set({ error: errorText(error) })
        throw error
      }
    },

    clearError: () => set({ error: '' })
  }
})
