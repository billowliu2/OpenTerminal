import { create } from 'zustand'

import type {
  QuotaOutcome,
  QuotaSnapshot,
  SubscriptionSettings
} from '@shared/usage/subscriptionCards'

/** One failure, kept beside the snapshot so a card can say what went wrong. */
export interface SubscriptionFailure {
  at: number
  reason: string | null
  detail: string | null
}

export interface SubscriptionStoreState {
  settings: SubscriptionSettings
  /** Last known-good readings; a failed probe never overwrites an entry. */
  snapshot: QuotaSnapshot
  /** Card key -> the most recent failed attempt (cleared on success). */
  failures: Record<string, SubscriptionFailure>
  /** Card key -> a probe is in flight. */
  probing: Record<string, boolean>
  /** A batch refresh of the enabled cards is running. */
  probingAll: boolean
  hydrated: boolean
  error: string
  hydrate: () => Promise<void>
  /** Persist enabled/order; returns the new public settings. */
  setSettings: (partial: Partial<Pick<SubscriptionSettings, 'enabled' | 'order'>>) => Promise<SubscriptionSettings>
  /** Toggle one card's enabled state (returns the new settings). */
  setEnabled: (cardKey: string, enabled: boolean) => Promise<SubscriptionSettings>
  /** Probe one card; `force` bypasses the main-process short cache. */
  probeCard: (cardKey: string, force?: boolean) => Promise<QuotaOutcome | null>
  /** Probe every enabled card (the main process caps concurrency at 2). */
  probeEnabled: (force?: boolean) => Promise<void>
  /** Encrypt and store a pasted credential, then probe that card again. */
  saveCredential: (cardKey: string, rawText: string) => Promise<{ ok: true } | { ok: false; reason: string }>
  /** Drop a stored credential and its cached reading. */
  clearCredential: (cardKey: string) => Promise<void>
  clearError: () => void
}

const EMPTY_SETTINGS: SubscriptionSettings = { enabled: [], order: [], credentials: {} }

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
  return String(error)
}

let hydrateInFlight: Promise<void> | null = null
let probeAllInFlight: Promise<void> | null = null

/**
 * Subscription-card store (P7b). Kept separate from `useUsageStore` because its
 * data comes from its own IPC channel and its own snapshot file; nothing here
 * touches the API-key account state.
 *
 * The snapshot is the paint-first record: `hydrate()` draws it immediately, and
 * a probe only replaces an entry when it produced a reading. A failure is
 * recorded in `failures` so the card can show the honest error next to the
 * (older) figures instead of blanking them.
 */
export const useSubscriptionStore = create<SubscriptionStoreState>((set, get) => ({
  settings: EMPTY_SETTINGS,
  snapshot: {},
  failures: {},
  probing: {},
  probingAll: false,
  hydrated: false,
  error: '',

  hydrate: () => {
    if (hydrateInFlight) return hydrateInFlight
    hydrateInFlight = (async () => {
      try {
        const state = await window.api.usageSubscriptionsGet()
        set({
          settings: state?.settings ?? EMPTY_SETTINGS,
          snapshot: state?.snapshot ?? {},
          hydrated: true,
          error: ''
        })
      } catch (error) {
        set({ hydrated: true, error: errorText(error) })
      } finally {
        hydrateInFlight = null
      }
    })()
    return hydrateInFlight
  },

  setSettings: async (partial) => {
    const settings = await window.api.usageSubscriptionsSetSettings(partial)
    set({ settings, error: '' })
    return settings
  },

  setEnabled: async (cardKey, enabled) => {
    const current = get().settings.enabled
    const next = enabled
      ? [...current.filter((key) => key !== cardKey), cardKey]
      : current.filter((key) => key !== cardKey)
    const settings = await get().setSettings({ enabled: next })
    if (enabled) void get().probeCard(cardKey, false)
    return settings
  },

  probeCard: async (cardKey, force) => {
    if (get().probing[cardKey]) return null
    set((state) => ({ probing: { ...state.probing, [cardKey]: true } }))
    try {
      const payload = await window.api.usageSubscriptionsProbe(cardKey, force === true)
      const result = payload?.result
      if (!result) return null
      set((state) => {
        const failures = { ...state.failures }
        let snapshot = state.snapshot
        if (result.available) {
          delete failures[cardKey]
          snapshot = { ...state.snapshot, [cardKey]: { at: payload.at, result } }
        } else {
          failures[cardKey] = {
            at: payload.at,
            reason: result.reason ?? null,
            detail: result.detail ?? null
          }
        }
        return { snapshot, failures }
      })
      return result
    } catch (error) {
      const at = Date.now()
      set((state) => ({
        failures: { ...state.failures, [cardKey]: { at, reason: 'probe-failed', detail: errorText(error) } }
      }))
      return null
    } finally {
      set((state) => {
        const probing = { ...state.probing }
        delete probing[cardKey]
        return { probing }
      })
    }
  },

  probeEnabled: (force) => {
    if (probeAllInFlight) return probeAllInFlight
    set({ probingAll: true })
    probeAllInFlight = (async () => {
      try {
        const keys = get().settings.enabled
        // The main process caps concurrency at 2 and caches results for a
        // couple of minutes, so a plain fan-out is safe here.
        await Promise.all(keys.map((key) => get().probeCard(key, force === true)))
      } finally {
        set({ probingAll: false })
        probeAllInFlight = null
      }
    })()
    return probeAllInFlight
  },

  saveCredential: async (cardKey, rawText) => {
    try {
      const result = await window.api.usageSubscriptionsSetCredential(cardKey, rawText)
      if (result.ok) {
        // The saved credential drops the cached reading; re-probe right away so
        // the card either paints the new figures or the new honest reason.
        set((state) => {
          const snapshot = { ...state.snapshot }
          delete snapshot[cardKey]
          return { snapshot, error: '' }
        })
        await get().hydrate()
        void get().probeCard(cardKey, true)
      }
      return result
    } catch (error) {
      return { ok: false, reason: errorText(error) }
    }
  },

  clearCredential: async (cardKey) => {
    await window.api.usageSubscriptionsClearCredential(cardKey)
    set((state) => {
      const snapshot = { ...state.snapshot }
      delete snapshot[cardKey]
      const failures = { ...state.failures }
      delete failures[cardKey]
      return { snapshot, failures, error: '' }
    })
    await get().hydrate()
  },

  clearError: () => set({ error: '' })
}))
