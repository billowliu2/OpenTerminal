/**
 * Alert wording (P4). One mapping feeds the alert center, the in-app
 * notification and the tray balloon, and (P4b) the webhook push — so a wording
 * change lands everywhere at once and the main process never keeps a second
 * copy of these strings.
 *
 * PURE module, no runtime imports: `translator` is injected. The main process
 * passes `t` / `tFor(lang, …)` from the shared i18n core, the renderer passes
 * the same, and `tests/usage-alerts.mjs` passes a lookup over the real
 * dictionaries. Strings are produced at call time, so a language switch is live.
 */

import type { UsageAlertItem } from './alerts'

/** `(key, params) => text`, matching the shared i18n `t` signature. */
export type AlertTranslator = (key: string, params?: Record<string, string | number>) => string

/** Alert text keys. Kept here so the four dictionaries stay in lockstep. */
export const ALERT_TEXT_KEYS = {
  titleWindowReset: 'usage.alerts.titleWindowReset',
  titleWindowResetWindow: 'usage.alerts.titleWindowResetWindow',
  titleWindowRestored: 'usage.alerts.titleWindowRestored',
  titleWindowRestoredWindow: 'usage.alerts.titleWindowRestoredWindow',
  titleHighUsage: 'usage.alerts.titleHighUsage',
  titleHighUsageWindow: 'usage.alerts.titleHighUsageWindow',
  titleLowBalance: 'usage.alerts.titleLowBalance',
  detailResetSoon: 'usage.alerts.detailResetSoon',
  detailExhausted: 'usage.alerts.detailExhausted',
  detailUsed: 'usage.alerts.detailUsed',
  detailBalance: 'usage.alerts.detailBalance',
  countdownResetting: 'usage.alerts.countdownResetting',
  countdownWithin1Min: 'usage.alerts.countdownWithin1Min',
  countdownMinutes: 'usage.alerts.countdownMinutes',
  countdownHoursMinutes: 'usage.alerts.countdownHoursMinutes',
  countdownDaysHours: 'usage.alerts.countdownDaysHours'
} as const

/** Up to two decimals, thousands separated; non-finite input -> ''. */
export function formatAlertAmount(value: number): string {
  if (!Number.isFinite(value)) return ''
  const rounded = Math.round(value * 100) / 100
  const negative = rounded < 0
  const fixed = Math.abs(rounded).toFixed(2)
  const [integer, fraction] = fixed.split('.')
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const trimmed = fraction.replace(/0+$/, '')
  const body = trimmed.length > 0 ? `${grouped}.${trimmed}` : grouped
  return negative ? `-${body}` : body
}

/** Symbol for the four rule currencies; an unknown code renders as `CODE `. */
export function alertCurrencySymbol(code: string): string {
  const trimmed = typeof code === 'string' ? code.trim() : ''
  switch (trimmed.toUpperCase()) {
    case 'CNY':
      return '¥'
    case 'USD':
      return '$'
    case 'HKD':
      return 'HK$'
    case 'TWD':
      return 'NT$'
    default:
      return trimmed.length > 0 ? `${trimmed} ` : ''
  }
}

function trimZeros(fixed: string): string {
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed
}

/** Compact number for used/total figures (K/M/B). */
export function formatAlertCompact(value: number): string {
  if (!Number.isFinite(value)) return ''
  const abs = Math.abs(value)
  if (abs >= 1e9) return `${trimZeros((value / 1e9).toFixed(2))}B`
  if (abs >= 1e6) return `${trimZeros((value / 1e6).toFixed(2))}M`
  if (abs >= 1e3) return `${Math.round(value / 1e3)}K`
  return `${Math.round(value)}`
}

/**
 * Countdown to a reset instant. Returns the empty string when there is no reset
 * time; a past instant reads as "resetting soon" (the derive round turns that
 * window into history on its next pass).
 */
export function formatAlertCountdown(
  resetsAt: number | undefined,
  now: number,
  translator: AlertTranslator
): string {
  if (resetsAt === undefined || !Number.isFinite(resetsAt)) return ''
  const diffMs = resetsAt - now
  if (diffMs <= 0) return translator(ALERT_TEXT_KEYS.countdownResetting)
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return translator(ALERT_TEXT_KEYS.countdownWithin1Min)
  if (minutes < 60) return translator(ALERT_TEXT_KEYS.countdownMinutes, { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return translator(ALERT_TEXT_KEYS.countdownHoursMinutes, { h: hours, m: minutes % 60 })
  }
  const days = Math.floor(hours / 24)
  return translator(ALERT_TEXT_KEYS.countdownDaysHours, { d: days, h: hours % 24 })
}

/** Row title: account, window (when known) and the numeric fact that fired. */
export function alertTitle(alert: UsageAlertItem, translator: AlertTranslator): string {
  const name = alert.agentName
  const window = typeof alert.windowLabel === 'string' ? alert.windowLabel.trim() : ''
  if (alert.kind === 'window-reset') {
    return window.length > 0
      ? translator(ALERT_TEXT_KEYS.titleWindowResetWindow, { name, window })
      : translator(ALERT_TEXT_KEYS.titleWindowReset, { name })
  }
  if (alert.kind === 'window-restored') {
    return window.length > 0
      ? translator(ALERT_TEXT_KEYS.titleWindowRestoredWindow, { name, window })
      : translator(ALERT_TEXT_KEYS.titleWindowRestored, { name })
  }
  if (alert.kind === 'high-usage') {
    const pct = alert.pct ?? 0
    return window.length > 0
      ? translator(ALERT_TEXT_KEYS.titleHighUsageWindow, { name, window, pct })
      : translator(ALERT_TEXT_KEYS.titleHighUsage, { name, pct })
  }
  return translator(ALERT_TEXT_KEYS.titleLowBalance, { name })
}

/**
 * Kind-specific detail line, or null when the payload is missing.
 *
 * An exhausted window (> = 100%) says when it comes back while that reset is
 * still ahead; once past, the used/total figures take over so a row kept as
 * history cannot keep promising a reset that already happened.
 */
export function alertDetail(
  alert: UsageAlertItem,
  translator: AlertTranslator,
  now: number
): string | null {
  if (alert.kind === 'window-reset' && alert.resetInMin != null) {
    return translator(ALERT_TEXT_KEYS.detailResetSoon, { m: alert.resetInMin })
  }
  if (alert.kind === 'high-usage') {
    if ((alert.pct ?? 0) >= 100 && alert.resetsAt != null && alert.resetsAt > now) {
      return translator(ALERT_TEXT_KEYS.detailExhausted, {
        countdown: formatAlertCountdown(alert.resetsAt, now, translator)
      })
    }
    if (alert.used != null && alert.total != null) {
      return translator(ALERT_TEXT_KEYS.detailUsed, {
        used: formatAlertCompact(alert.used),
        total: formatAlertCompact(alert.total)
      })
    }
  }
  if (alert.kind === 'low-balance' && alert.balance != null && alert.currency != null) {
    return translator(ALERT_TEXT_KEYS.detailBalance, {
      amount: `${alertCurrencySymbol(alert.currency)}${formatAlertAmount(alert.balance)}`
    })
  }
  return null
}

/** One line for a balloon / push body: title, then detail when there is one. */
export function alertLine(
  alert: UsageAlertItem,
  translator: AlertTranslator,
  now: number
): string {
  const detail = alertDetail(alert, translator, now)
  const title = alertTitle(alert, translator)
  return detail === null ? title : `${title} — ${detail}`
}
