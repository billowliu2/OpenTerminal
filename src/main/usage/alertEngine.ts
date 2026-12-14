/**
 * Alert engine (P4): derives the alert set after every full refresh, owns the
 * persisted store and the window-restored timers.
 *
 * The main process is the only writer. `usage-alerts.json` is written with the
 * shared atomic `writeJson`, and a failed write must never break the refresh,
 * the cache or the broadcast — the in-memory set stays authoritative for the
 * session and the next round retries.
 *
 * Timers: one `setTimeout` per (account, window, reset point). They are
 * `unref()`-ed (a background announcement must not hold the process open), a
 * delay beyond setTimeout's 32-bit ceiling wakes halfway and re-arms, and the
 * announcement lands one second after the reset point so a fast clock cannot
 * announce a window that has not recovered.
 */

import type { UsageAlertChangedEvent, UsageAlertItem, UsageAlertSettings, UsageAlertState } from '../../shared/usage/alerts'
import {
  applyMarkRead,
  deriveAlerts,
  newAlertsFor,
  restoredAlertId,
  sanitizeAlertItems,
  unreadCount,
  type AlertAccountLike,
  type AlertResultLike,
  type AlertSource,
  type UsageAccountKeyChange
} from '../../shared/usage/alerts'
import { remapAlertItems } from '../../shared/usage/alerts'
import { readJson, writeJson } from '../store'

/** setTimeout's 32-bit delay ceiling; a longer delay fires at once. */
export const ALERT_MAX_TIMER_MS = 2 ** 31 - 1
/** Announce a reset one beat after the reset instant (clock skew guard). */
export const ALERT_RESTORE_GRACE_MS = 1_000

const STORE_VERSION = 1

export interface AlertEngineInput {
  accounts: readonly AlertAccountLike[]
  /** provider id -> display name (brand name, never translated). */
  providerNames: Record<string, string>
  results: Record<string, AlertResultLike | undefined>
  /** Extra sources (subscription cards, P7). */
  extraSources?: readonly AlertSource[]
  now: number
}

export interface AlertEngineDeps {
  /** `<userData>/usage-alerts.json` */
  filePath: string
  /** main -> renderer broadcast (`USAGE_ALERTS_CHANGED`). */
  broadcastFn: (channel: string, payload: UsageAlertChangedEvent) => void
  /**
   * Side-channel hook for the tray balloon and (P4b) the webhook push. Receives
   * the FULL alert set (not just the new rows) and the current settings on every
   * change. A throw here is logged-by-nobody and swallowed — never breaks a
   * refresh.
   */
  onChanged?: (event: UsageAlertChangedEvent, settings: UsageAlertSettings) => void
  onError?: (scope: string, error: unknown) => void
  now?: () => number
  /** Timer seam for tests (defaults to the globals, always unref-ed). */
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout
  clearTimer?: (timer: NodeJS.Timeout) => void
  /** How the runtime emits `USAGE_ALERTS_CHANGED`; injected so the channel name
   *  stays in the shared IPC table instead of this module importing it. */
  channel: string
}

export interface AlertEngine {
  getState(): UsageAlertState
  markRead(target: string | 'all'): UsageAlertState
  /** Derive after a completed full refresh. Persists + broadcasts. */
  derive(input: AlertEngineInput, settings: UsageAlertSettings): UsageAlertChangedEvent
  /**
   * Settings changed. `enabled` and `thresholds` re-derive from the supplied
   * current input (resolved→live still applies, history is not re-announced);
   * the channel booleans alone never re-derive or re-announce.
   */
  applySettings(settings: UsageAlertSettings, input: AlertEngineInput | null): void
  /** Move stored rows after accounts were added/removed/renumbered. */
  remap(change: UsageAccountKeyChange): void
  /** Broadcast the current set with no new rows (after an account mutation). */
  publish(): void
  dispose(): void
}

/**
 * How a restore timer for `delayMs` should be armed. Extracted so the 32-bit
 * boundary is testable without waiting: a delay that fits (plus the grace) is
 * one shot; a longer one wakes halfway and re-arms with the remaining time.
 */
export function planRestoreTimer(delayMs: number): { kind: 'fire' | 'wake'; ms: number } {
  const total = delayMs + ALERT_RESTORE_GRACE_MS
  if (total <= ALERT_MAX_TIMER_MS) return { kind: 'fire', ms: total }
  return { kind: 'wake', ms: Math.max(1, Math.floor(ALERT_MAX_TIMER_MS / 2)) }
}

/** A restored row for a high-usage alert, or null when it cannot be built. */
export function buildRestoredAlert(alert: UsageAlertItem, now: number): UsageAlertItem | null {
  if (alert.metricId === undefined || alert.resetsAt === undefined) return null
  return {
    id: restoredAlertId(alert.accountKey, alert.metricId, alert.resetsAt),
    level: 'info',
    accountKey: alert.accountKey,
    agentName: alert.agentName,
    kind: 'window-restored',
    metricId: alert.metricId,
    ...(alert.windowLabel !== undefined ? { windowLabel: alert.windowLabel } : {}),
    resetsAt: alert.resetsAt,
    firstSeenAt: now,
    lastSeenAt: now,
    read: false
  }
}

/**
 * Close the rows that described a window as still pending and append the
 * restored row. Pure: the engine persists the result.
 */
export function applyRestoredAlert(items: readonly UsageAlertItem[], restored: UsageAlertItem): UsageAlertItem[] {
  if (items.some((item) => item.id === restored.id)) return [...items]
  const next = items.map((item) =>
    (item.kind === 'high-usage' || item.kind === 'window-reset') &&
    item.resolved !== true &&
    item.accountKey === restored.accountKey &&
    item.metricId === restored.metricId
      ? { ...item, resolved: true }
      : item
  )
  next.push(restored)
  return next
}

interface AlertStoreFile {
  version?: number
  alerts?: unknown
}

export function createAlertEngine(deps: AlertEngineDeps): AlertEngine {
  const now = deps.now ?? Date.now
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number): NodeJS.Timeout => {
      const timer = setTimeout(fn, ms)
      timer.unref()
      return timer
    })
  const clearTimer = deps.clearTimer ?? ((timer: NodeJS.Timeout): void => clearTimeout(timer))

  const stored = readJson<AlertStoreFile>(deps.filePath)
  let alerts: UsageAlertItem[] = sanitizeAlertItems(stored?.alerts ?? stored ?? [])
  let settings: UsageAlertSettings | null = null
  /** Restore id -> armed timer (either the one-shot or the half-way wake). */
  const timers = new Map<string, NodeJS.Timeout>()

  function report(scope: string, error: unknown): void {
    try {
      deps.onError?.(scope, error)
    } catch {
      // a reporter must never break the caller
    }
  }

  function persist(): void {
    try {
      writeJson(deps.filePath, { version: STORE_VERSION, alerts })
    } catch (error) {
      // The in-memory set stays authoritative; the next round retries.
      report('persist', error)
    }
  }

  function state(): UsageAlertState {
    return { alerts: [...alerts], unread: unreadCount(alerts) }
  }

  function clearTimers(): void {
    for (const timer of timers.values()) clearTimer(timer)
    timers.clear()
  }

  function emit(event: UsageAlertChangedEvent): void {
    try {
      deps.broadcastFn(deps.channel, event)
    } catch (error) {
      report('broadcast', error)
    }
    if (settings === null) return
    try {
      deps.onChanged?.(event, settings)
    } catch (error) {
      report('onChanged', error)
    }
  }

  function clearTimerFor(id: string): void {
    const timer = timers.get(id)
    if (timer === undefined) return
    clearTimer(timer)
    timers.delete(id)
  }

  /**
   * Arm one restore timer for `alert`. The map key is the restored id, so
   * re-arming the same (window, reset point) never doubles an announcement and
   * rebuilding the set after every derive does not reset the target instant.
   */
  function armRestore(alert: UsageAlertItem, at: number): void {
    const restored = buildRestoredAlert(alert, at)
    if (restored === null) return
    if (alerts.some((item) => item.id === restored.id)) return
    if (timers.has(restored.id)) return
    const delay = (alert.resetsAt ?? 0) - at
    if (delay <= 0) return
    const plan = planRestoreTimer(delay)
    if (plan.kind === 'wake') {
      const timer = setTimer(() => {
        timers.delete(restored.id)
        try {
          armRestore(alert, now())
        } catch (error) {
          report('restore-rearm', error)
        }
      }, plan.ms)
      timers.set(restored.id, timer)
      return
    }
    const timer = setTimer(() => {
      timers.delete(restored.id)
      try {
        fireRestore(alert)
      } catch (error) {
        report('restore', error)
      }
    }, plan.ms)
    timers.set(restored.id, timer)
  }

  /** Announce a recovered window: write the row, close the pending rows, publish. */
  function fireRestore(source: UsageAlertItem): void {
    const at = now()
    const restored = buildRestoredAlert(source, at)
    if (restored === null) return
    const next = applyRestoredAlert(alerts, restored)
    if (next.length === alerts.length) return
    alerts = next
    persist()
    emit({ alerts: [...alerts], newAlerts: [restored] })
  }

  /** Drop timers whose (window, reset point) is no longer pending. */
  function reconcileTimers(at: number): void {
    const desired = new Set<string>()
    for (const alert of alerts) {
      if (alert.kind !== 'high-usage' || alert.resolved === true) continue
      if (alert.resetsAt == null || alert.metricId === undefined) continue
      if (alert.resetsAt <= at) continue
      const id = restoredAlertId(alert.accountKey, alert.metricId, alert.resetsAt)
      if (alerts.some((item) => item.id === id)) continue
      desired.add(id)
    }
    for (const id of [...timers.keys()]) {
      if (!desired.has(id)) clearTimerFor(id)
    }
  }

  function armAllTimers(at: number): void {
    reconcileTimers(at)
    for (const alert of alerts) {
      if (alert.kind !== 'high-usage' || alert.resolved === true) continue
      if (alert.resetsAt == null || alert.metricId === undefined) continue
      if (alert.resetsAt <= at) continue
      armRestore(alert, at)
    }
  }

  function derive(input: AlertEngineInput, nextSettings: UsageAlertSettings): UsageAlertChangedEvent {
    settings = nextSettings
    if (!nextSettings.enabled) {
      // Master off: keep history and read state, stop every timer, publish the
      // unchanged set (a stale renderer must still see history, and nothing may
      // count as new).
      clearTimers()
      const event: UsageAlertChangedEvent = { alerts: [...alerts], newAlerts: [] }
      emit(event)
      return event
    }
    const previous = alerts
    const merged = deriveAlerts({
      accounts: input.accounts,
      providerNames: input.providerNames,
      results: input.results,
      stored: previous,
      thresholds: nextSettings.thresholds,
      now: input.now,
      ...(input.extraSources !== undefined ? { extraSources: input.extraSources } : {})
    })
    const newAlerts = newAlertsFor(previous, merged)
    alerts = merged
    persist()
    armAllTimers(input.now)
    const event: UsageAlertChangedEvent = { alerts: [...alerts], newAlerts }
    emit(event)
    return event
  }

  function applySettings(next: UsageAlertSettings, input: AlertEngineInput | null): void {
    const previous = settings
    settings = next
    const masterChanged = previous === null || previous.enabled !== next.enabled
    const thresholdsChanged =
      previous === null || JSON.stringify(previous.thresholds) !== JSON.stringify(next.thresholds)
    if (thresholdsChanged || masterChanged) {
      if (!next.enabled) {
        clearTimers()
        return
      }
      if (input !== null) {
        derive(input, next)
        return
      }
      armAllTimers(now())
      return
    }
    // Channel booleans only: nothing to re-derive and nothing to re-announce.
  }

  function markRead(target: string | 'all'): UsageAlertState {
    const next = applyMarkRead(alerts, target)
    const changed = next.some((item, i) => item !== alerts[i])
    alerts = next
    if (changed) {
      persist()
      emit({ alerts: [...alerts], newAlerts: [] })
    }
    return state()
  }

  function remap(change: UsageAccountKeyChange): void {
    if (Object.keys(change.renames).length === 0 && change.removed.length === 0) return
    // The timers point at the old accountKey: rebuilding from the remapped rows
    // is the only way an announcement keeps targeting the right account.
    clearTimers()
    alerts = remapAlertItems(alerts, change)
    persist()
    // Re-arm from the new keys. Without this a renamed survivor would keep its
    // row but lose the "window restored" announcement until the next refresh.
    if (settings === null || settings.enabled) armAllTimers(now())
  }

  function publish(): void {
    emit({ alerts: [...alerts], newAlerts: [] })
  }

  function dispose(): void {
    clearTimers()
  }

  return { getState: state, markRead, derive, applySettings, remap, publish, dispose }
}
