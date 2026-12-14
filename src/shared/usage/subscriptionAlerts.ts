/**
 * Subscription-card quota windows as alert input (P7a).
 *
 * The official subscription cards sit outside the provider pipeline: each card
 * probes on its own and the only shared record is the main process's
 * last-known-good snapshot. This module turns that snapshot into the metrics
 * `deriveAlerts(..., extraSources)` reads, so the alert center, the tray
 * balloon and the webhook push see a subscription window the same way they see
 * an account's plan window.
 *
 * PURE module (type-only imports plus the two sibling pure modules, with the
 * explicit `.ts` extension the direct-load tests need). No clock of its own:
 * `now` is always an input, so the age check is deterministic.
 *
 * Label policy: this module has no dictionary. Windows carry an English label
 * taken from a fixed table, and the alert row persists that text — the same
 * contract the provider alerts use (`windowLabel` is display text captured at
 * derive time). A card renders its own localized labels from the structured
 * keys the summarizers emit.
 */

import type { AlertMetricLike, AlertSource } from './alerts'
// The explicit `.ts` extension is deliberate: `tests/usage-subscription-cards.mjs`
// loads this file directly through Node's type stripping, and Node's ESM
// resolver does not add extensions. tsc raises TS5097 for the extension and
// nothing else.
// @ts-expect-error TS5097 — see above
import { ANTIGRAVITY_FLAVOURS, SUBSCRIPTION_CARDS } from './subscriptionCards.ts'
// @ts-expect-error TS5097 — see above
import { summarizeSubscriptionCard } from './subscriptionSummarizers.ts'

/**
 * A snapshot older than this is not a reading. The cards re-probe only while
 * their page is open, so a user who stays elsewhere leaves the snapshot
 * standing; a day-old percentage would announce a window that has since rolled
 * over several times. The per-window `resetsAt` check in the engine covers the
 * short windows; this bounds the weekly and monthly ones.
 */
export const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60_000

/** One snapshot entry: when it was fetched and what the probe returned. */
export interface QuotaSnapshotEntryLike {
  at: number
  result: { available: boolean; body?: string; reason?: string; detail?: string; installed?: boolean | null }
}

export type QuotaSnapshotLike = Record<string, QuotaSnapshotEntryLike>

/**
 * English window labels for the alert rows. Kept small on purpose: only the
 * label keys the summarizers emit are listed, and an unknown key falls back to
 * the key itself rather than an empty string.
 */
const WINDOW_LABELS: Record<string, string> = {
  rolling: '5h',
  weekly: 'Weekly',
  monthly: 'Monthly',
  generic: 'Quota',
  fiveHour: '5h',
  sevenDay: '7d',
  sevenDayOpus: '7d Opus',
  sevenDaySonnet: '7d Sonnet',
  scoped: 'Scoped',
  geminiPro: 'Gemini Pro',
  geminiFlash: 'Gemini Flash',
  geminiFlashLite: 'Gemini Flash Lite',
  billing: 'Billing period',
  monthTotal: 'Monthly total',
  monthCode: 'Monthly code',
  other: 'Other',
  cursorTotal: 'Cursor total',
  cursorAuto: 'Cursor Auto',
  cursorApi: 'Cursor API',
  copilotPremium: 'Premium requests',
  copilotChat: 'Chat',
  clineFiveHour: '5h',
  clineWeekly: 'Weekly',
  clineMonthly: 'Monthly',
  jetbrainsMonthly: 'Monthly',
  windsurfDaily: 'Daily',
  windsurfWeekly: 'Weekly',
  windsurfMessages: 'Messages',
  windsurfFlow: 'Flow actions',
  kiroMonthly: 'Monthly',
  kiloCredits: 'Credits',
  kiloPass: 'Kilo Pass',
  ali5h: '5h',
  aliWeekly: 'Weekly',
  aliMonthly: 'Monthly',
  factoryFiveHour: '5h',
  factoryWeekly: 'Weekly',
  factoryMonthly: 'Monthly',
  factoryCoreFiveHour: 'Core 5h',
  factoryCoreWeekly: 'Core weekly',
  factoryCoreMonthly: 'Core monthly',
  factoryStandard: 'Standard',
  factoryPremium: 'Premium',
  devinDaily: 'Daily',
  devinWeekly: 'Weekly',
  ampFree: 'Amp Free',
  ampSubscriptionOther: 'Subscription',
  ampSubscriptionOrb: 'Orb',
  credits: 'Credits'
}

/** Translate one structured label key into the text an alert row carries. */
export function subscriptionWindowLabel(labelKey: string, labelText?: string, labelValue?: number): string {
  if (labelKey === 'hoursLabel') return `${labelValue ?? 0}h`
  if (labelKey === 'daysLabel') return `${labelValue ?? 0}d`
  if (labelText != null && labelText !== '') return labelText
  return WINDOW_LABELS[labelKey] ?? labelKey
}

/**
 * Antigravity's three clients share one allowance, so they must raise one
 * alert — three identical rows would triple every notification.
 */
const ANTIGRAVITY_AGENT_NAME = 'Antigravity'
const ANTIGRAVITY_KEYS: readonly string[] = Object.values(ANTIGRAVITY_FLAVOURS).map((f) => f.key)

function agentName(key: string): string {
  return SUBSCRIPTION_CARDS.find((card) => card.key === key)?.name ?? key
}

function percentMetric(id: string, label: string, percent: number, resetsAt: number | null): AlertMetricLike {
  return {
    id,
    label,
    kind: 'percent',
    percent,
    ...(resetsAt != null ? { resetsAt } : {})
  }
}

/**
 * Metrics for one card's outcome. A card with no percentage window contributes
 * nothing (balance-only cards have no reset point to alert on, and the alert
 * engine's low-balance family is currency-scoped — a subscription card's credits
 * are a different unit, so claiming a currency here would be a lie).
 */
function metricsFor(cardKey: string, result: QuotaSnapshotEntryLike['result']): AlertMetricLike[] {
  const view = summarizeSubscriptionCard(cardKey, result)
  if (!view.available) return []
  const metrics: AlertMetricLike[] = []
  for (const window of view.windows) {
    const label = subscriptionWindowLabel(window.labelKey, window.labelText, window.labelValue)
    // Antigravity reports what is LEFT; the engine and every other card speak
    // in used percentages.
    const percent = window.remaining === true ? 100 - window.percent : window.percent
    metrics.push(percentMetric(window.id, label, percent, window.resetsAt))
  }
  return metrics
}

/**
 * One source for the freshest enabled-and-fresh Antigravity slot. A disabled
 * card must not speak — its slot may even belong to another account, because
 * the IDE keeps its own login.
 */
function antigravitySource(
  snapshot: QuotaSnapshotLike,
  enabled: ReadonlySet<string>,
  now: number
): AlertSource | null {
  let newest: QuotaSnapshotEntryLike | null = null
  for (const key of ANTIGRAVITY_KEYS) {
    if (!enabled.has(key)) continue
    const entry = snapshot[key]
    if (!entry || entry.result.available !== true) continue
    if (!Number.isFinite(entry.at) || now - entry.at > SNAPSHOT_MAX_AGE_MS) continue
    if (!newest || entry.at > newest.at) newest = entry
  }
  if (!newest) return null
  const view = summarizeSubscriptionCard('antigravity', newest.result)
  if (!view.available) return null
  const metrics: AlertMetricLike[] = []
  for (const window of view.windows) {
    const group = window.groupId ?? 'other'
    const label = `${group} · ${subscriptionWindowLabel(window.labelKey, window.labelText, window.labelValue)}`
    metrics.push(percentMetric(window.id, label, 100 - window.percent, window.resetsAt))
  }
  return { key: 'antigravity', agentName: ANTIGRAVITY_AGENT_NAME, metrics }
}

/**
 * Alert sources for every enabled subscription card with a fresh reading.
 * `enabled` is the user's card list: a disabled card keeps its snapshot slot
 * but must not keep raising alerts from it.
 */
export function subscriptionAlertSources(
  snapshot: QuotaSnapshotLike,
  enabled: ReadonlySet<string>,
  now: number
): AlertSource[] {
  const sources: AlertSource[] = []
  let antigravityHandled = false
  for (const key of Object.keys(snapshot)) {
    if (!enabled.has(key)) continue
    const entry = snapshot[key]
    if (!entry || entry.result.available !== true) continue
    if (!Number.isFinite(entry.at) || now - entry.at > SNAPSHOT_MAX_AGE_MS) continue
    if (ANTIGRAVITY_KEYS.includes(key)) {
      if (antigravityHandled) continue
      antigravityHandled = true
      const source = antigravitySource(snapshot, enabled, now)
      if (source) sources.push(source)
      continue
    }
    // Qoder reports credits with no reset point: it could raise "usage high"
    // but could never say when the window recovers, and a row with no reset
    // never resolves. Skipped rather than half-wired (same rule as the source
    // project).
    if (key === 'qoder') continue
    const metrics = metricsFor(key, entry.result)
    if (metrics.length === 0) continue
    sources.push({ key, agentName: agentName(key), metrics })
  }
  return sources
}
