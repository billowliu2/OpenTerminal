import { randomUUID } from 'node:crypto'

import type { UsageAlertItem, UsageAlertSettings } from '../../shared/usage/alerts'
import { alertLine } from '../../shared/usage/alertText'
import {
  PUSH_RESEND_INTERVAL_MS,
  isPushChannelId,
  isPushCredentialComplete,
  sanitizePushError,
  type PushChannelId,
  type PushSendResult
} from '../../shared/usage/push'
import type { UsagePushStore } from './pushStore'
import type { WebhookSender } from './webhookSend'

/**
 * Background alert push engine (P4b).
 *
 * The alert engine hands over the FULL current set after every change; this
 * module offers every still-unread row to every configured channel. Details
 * that matter:
 *
 *  - master semantics: nothing is sent unless `alerts.enabled` AND
 *    `alerts.pushEnabled` are both on, and resolved history never counts;
 *  - each channel applies its own 4h cooldown per `${channel}:${alertId}`, so a
 *    flapping metric cannot spam a group while a persistent condition is
 *    re-pushed once the window lapses;
 *  - a failed auto-push backs that channel off for 30 minutes — hammering a
 *    throttled platform only extends its penalty window — and a success clears
 *    the backoff;
 *  - channels fail independently; a batch chain serializes overlapping offers
 *    so two runs can never both read an empty cooldown table and double-send;
 *  - an hourly unref()'ed timer re-offers the current unread set, so a
 *    persistent alert recovers after its cooldown even when `refreshMinutes`
 *    is 0 and no refresh will produce another event;
 *  - the manual test bypasses cooldown and backoff and never writes them.
 */

export interface PushEngineDeps {
  store: UsagePushStore
  send: WebhookSender
  /** Current-language translator (`tFor(getLanguage(), …)` in production). */
  translate: (key: string, params?: Record<string, string | number>) => string
  now?: () => number
  /** Seams for tests; the default timer is unref()'ed. */
  setIntervalFn?: (fn: () => void, ms: number) => NodeJS.Timeout
  clearIntervalFn?: (timer: NodeJS.Timeout) => void
  resendIntervalMs?: number
  /** The hourly pass reads the live set through these. */
  getAlerts?: () => UsageAlertItem[]
  getAlertSettings?: () => UsageAlertSettings
  onError?: (scope: string, error: unknown) => void
  newId?: () => string
}

export interface PushEngine {
  /** Offer the current alert set; resolves when this batch finished. */
  offerAlerts(alerts: readonly UsageAlertItem[], settings: UsageAlertSettings): Promise<void>
  /** Manual test: bypasses cooldown/backoff and does not write either table. */
  testChannel(channel: unknown): Promise<PushSendResult>
  getResendTimerState(): { intervalMs: number; ref: boolean } | null
  dispose(): void
}

export function createPushEngine(deps: PushEngineDeps): PushEngine {
  const now = deps.now ?? Date.now
  const newId = deps.newId ?? randomUUID
  const setIntervalFn =
    deps.setIntervalFn ??
    ((fn: () => void, ms: number): NodeJS.Timeout => {
      const timer = setInterval(fn, ms)
      timer.unref()
      return timer
    })
  const clearIntervalFn = deps.clearIntervalFn ?? ((timer: NodeJS.Timeout): void => clearInterval(timer))

  /** Serializes batches: a later offer reads the cooldown rows the earlier wrote. */
  let chain: Promise<unknown> = Promise.resolve()

  function report(scope: string, error: unknown): void {
    try {
      deps.onError?.(scope, error)
    } catch {
      // a reporter must never break the caller
    }
  }

  function enqueue(run: () => Promise<void>): Promise<void> {
    const next = chain.then(run, run)
    chain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  function logAttempt(
    channel: PushChannelId,
    ok: boolean,
    isTest: boolean,
    count: number,
    error?: string
  ): void {
    try {
      deps.store.appendLog({
        id: newId(),
        ts: now(),
        channel,
        ok,
        isTest,
        count,
        ...(ok ? {} : { error: sanitizePushError(error) ?? 'unknown-error' })
      })
    } catch (err) {
      // A log write failure must not turn a delivered alert into an error.
      report('log', err)
    }
  }

  async function pushBatch(items: readonly UsageAlertItem[]): Promise<void> {
    const channels = deps.store.usableChannels()
    if (channels.length === 0) return
    const title = deps.translate('usage.alerts.notifyTitle')
    const at = now()

    for (const { channel, cred } of channels) {
      // Failure backoff first: a recently-failed channel rests quietly.
      if (deps.store.isBackedOff(channel, at)) continue
      const fresh = items.filter((alert) => deps.store.canPush(channel, alert.id, at))
      if (fresh.length === 0) continue
      // The body covers exactly what this channel is about to send — other
      // channels may be on a different cooldown phase for the same batch.
      const body = fresh.map((alert) => alertLine(alert, deps.translate, at)).join('\n')
      let result: PushSendResult
      try {
        result = await deps.send(channel, cred, title, body)
      } catch (error) {
        result = {
          ok: false,
          status: 0,
          error: sanitizePushError(error instanceof Error ? error.message : String(error)) ?? 'send-failed'
        }
      }
      const spentAt = now()
      logAttempt(channel, result.ok, false, fresh.length, result.error)
      try {
        if (result.ok) {
          deps.store.recordSuccess(channel, fresh.map((alert) => alert.id), spentAt)
        } else {
          deps.store.recordFailure(channel, spentAt)
        }
      } catch (error) {
        // The log already records the attempt; a table write failure only
        // means the next round may repeat it.
        report('persist', error)
      }
    }
  }

  async function offerAlerts(
    alerts: readonly UsageAlertItem[],
    settings: UsageAlertSettings
  ): Promise<void> {
    if (!settings || settings.enabled !== true || settings.pushEnabled !== true) return
    const items = Array.isArray(alerts)
      ? alerts.filter((alert) => alert && alert.read !== true && alert.resolved !== true)
      : []
    if (items.length === 0) return
    await enqueue(() => pushBatch(items))
  }

  async function testChannel(channel: unknown): Promise<PushSendResult> {
    if (!isPushChannelId(channel)) return { ok: false, status: 0, error: 'invalid-channel' }
    const cred = deps.store.getCredential(channel)
    if (!cred || !isPushCredentialComplete(channel, cred)) {
      return { ok: false, status: 0, error: 'not-configured' }
    }
    const title = deps.translate('usage.push.testMessageTitle')
    const body = deps.translate('usage.push.testMessageBody')
    let result: PushSendResult
    try {
      result = await deps.send(channel, cred, title, body)
    } catch (error) {
      result = {
        ok: false,
        status: 0,
        error: sanitizePushError(error instanceof Error ? error.message : String(error)) ?? 'send-failed'
      }
    }
    // Deliberately no cooldown/backoff write: a manual probe is not evidence
    // that the automatic path should wait or rest.
    logAttempt(channel, result.ok, true, 1, result.error)
    return result
  }

  const intervalMs = deps.resendIntervalMs ?? PUSH_RESEND_INTERVAL_MS
  let timer: NodeJS.Timeout | undefined
  if (intervalMs > 0) {
    timer = setIntervalFn(() => {
      try {
        const alerts = deps.getAlerts?.() ?? []
        const settings = deps.getAlertSettings?.()
        if (!settings) return
        void offerAlerts(alerts, settings).catch((error) => report('resend', error))
      } catch (error) {
        report('resend-tick', error)
      }
    }, intervalMs)
  }

  return {
    offerAlerts,
    testChannel,
    getResendTimerState: () =>
      timer === undefined
        ? null
        : { intervalMs, ref: typeof timer.hasRef === 'function' ? timer.hasRef() : true },
    dispose: () => {
      if (timer !== undefined) {
        clearIntervalFn(timer)
        timer = undefined
      }
    }
  }
}
