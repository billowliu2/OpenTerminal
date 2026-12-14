/**
 * Alert center view model (P4): filtering, relative time and threshold drafts.
 *
 * Deliberately import-free — `tests/usage-alerts.mjs` loads this file directly
 * with Node's type stripping, so the shapes below are structural subsets of
 * `src/shared/usage/alerts.ts` and passing the real rows needs no cast.
 */

export interface AlertRowLike {
  id: string
  read: boolean
  resolved?: boolean
  firstSeenAt: number
}

export type AlertFilter = 'all' | 'unread'

/**
 * Rows the list shows. The unread filter excludes resolved history: a resolved
 * row is display-only and can never be "unread", so listing it under a filter
 * the user chose to see what still needs attention would be a lie.
 */
export function visibleAlerts<T extends AlertRowLike>(items: readonly T[], filter: AlertFilter): T[] {
  if (filter === 'all') return [...items]
  return items.filter((item) => !item.read && item.resolved !== true)
}

export interface AlertRelativeTime {
  unit: 'now' | 'minute' | 'hour' | 'day'
  value: number
}

/**
 * Age of a row, floored to whole units. A timestamp slightly in the future
 * (clock skew) reads as "just now" rather than negative time; a non-finite
 * timestamp has no age at all.
 */
export function alertAgo(firstSeenAt: number, now: number): AlertRelativeTime | null {
  if (!Number.isFinite(firstSeenAt) || !Number.isFinite(now)) return null
  const seconds = Math.floor(Math.max(0, now - firstSeenAt) / 1000)
  if (seconds < 60) return { unit: 'now', value: 0 }
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return { unit: 'minute', value: minutes }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return { unit: 'hour', value: hours }
  return { unit: 'day', value: Math.floor(hours / 24) }
}

/**
 * Parse a threshold draft. Returns null for an empty / non-numeric field, so
 * the caller writes nothing at all — clearing a field must not write the lower
 * bound just because `Number('')` is 0.
 */
export function parseThresholdInput(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : null
}

/** Whether a parsed value differs from what is stored (avoids a pointless write). */
export function thresholdChanged(next: number | null, current: number): boolean {
  return next !== null && Number.isFinite(current) && next !== current
}
