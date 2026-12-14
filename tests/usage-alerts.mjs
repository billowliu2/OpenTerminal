/**
 * Alert engine self-test (usage-alerts.mjs).
 *
 * The pure half of P4 — `src/shared/usage/alerts.ts` + `alertText.ts` +
 * the renderer's `alertsViewModel.ts`, all loaded directly through Node's
 * native type stripping (no bundle, no Electron):
 *
 *   - the three rules (window-reset / high-usage / low-balance) with their
 *     exact boundaries, the stale-window guard and the exhausted-window rule;
 *   - threshold clamping, per-field fallback, currency normalization;
 *   - merge semantics: firstSeenAt/read survive, lastSeenAt is re-stamped, a
 *     cleared condition becomes 48h resolved history, a loading/error account
 *     keeps its rows;
 *   - newAlertsFor (never resolved, resolved→live counts as new);
 *   - markRead / markAllRead / markReadMany, unreadCount, restoredAlertId;
 *   - the two-stage account-key rename: alerts, cached results and the plan
 *     order move with the surviving account, a deleted key never inherits;
 *   - alertText formatting for all four languages.
 *
 * Run: node tests/usage-alerts.mjs  (must exit 0)
 */
import {
  DEFAULT_USAGE_ALERT_SETTINGS,
  DEFAULT_USAGE_ALERT_THRESHOLDS,
  USAGE_ALERT_LOW_BALANCE_MAX,
  USAGE_ALERT_RESOLVED_RETENTION_MS,
  applyMarkRead,
  computeAccountKeyRenames,
  deriveAlerts,
  markAllRead,
  markRead,
  markReadMany,
  newAlertsFor,
  remapAlertItems,
  remapPlanOrder,
  remapResults,
  resolveThresholds,
  restoredAlertId,
  sanitizeAlertItems,
  sanitizeUsageAlertSettings,
  unreadCount
} from '../src/shared/usage/alerts.ts'
import {
  alertDetail,
  alertLine,
  alertTitle,
  formatAlertAmount,
  formatAlertCompact,
  formatAlertCountdown
} from '../src/shared/usage/alertText.ts'
// The i18n core imports its dictionaries as directories, which Node's ESM
// resolver refuses; the usage namespace files themselves are import-free, so
// the test builds the same fallback chain from them directly.
import zhCN from '../src/shared/i18n/dicts/zh-CN/usage.ts'
import zhTW from '../src/shared/i18n/dicts/zh-TW/usage.ts'
import en from '../src/shared/i18n/dicts/en/usage.ts'
import ja from '../src/shared/i18n/dicts/ja/usage.ts'
import { alertAgo, parseThresholdInput, thresholdChanged, visibleAlerts } from '../src/renderer/src/usage/alertsViewModel.ts'

const DICTS = { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja }

/** Same lookup + fallback chain as `tFor` in src/shared/i18n/index.ts. */
function tFor(lang, key, params) {
  const dict = DICTS[lang] ?? DICTS['zh-CN']
  const raw = Object.prototype.hasOwnProperty.call(dict, key)
    ? dict[key]
    : Object.prototype.hasOwnProperty.call(DICTS['zh-CN'], key)
      ? DICTS['zh-CN'][key]
      : key
  if (!params) return raw
  return raw.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])))
}

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const eq = (actual, expected, msg) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  ok(a === e, `${a === e ? '' : `got ${a}, want ${e} — `}${msg}`)
}

const NOW = Date.parse('2026-12-13T12:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN

const ACCOUNTS = [
  { id: 'a1', providerId: 'alpha', label: 'Work', enabled: true },
  { id: 'a2', providerId: 'alpha', enabled: true },
  { id: 'b1', providerId: 'beta', enabled: true }
]
const PROVIDER_NAMES = { alpha: 'Alpha', beta: 'Beta' }

const percent = (value, extra = {}) => ({ id: 'w', label: '5h', kind: 'percent', percent: value, ...extra })
const balance = (remaining, unit) => ({ id: 'bal', label: 'Balance', kind: 'balance', remaining, unit })

function derive({ accounts = ACCOUNTS, results, thresholds, stored = [], extraSources, at = NOW } = {}) {
  return deriveAlerts({
    accounts,
    providerNames: PROVIDER_NAMES,
    results,
    thresholds: thresholds ?? DEFAULT_USAGE_ALERT_THRESHOLDS,
    stored,
    now: at,
    ...(extraSources !== undefined ? { extraSources } : {})
  })
}

// ---- 1. thresholds -------------------------------------------------------------
console.log('thresholds:')
eq(resolveThresholds(undefined), DEFAULT_USAGE_ALERT_THRESHOLDS, 'unknown input falls back to the factory defaults')
eq(
  resolveThresholds({ resetSoonMin: 1, highUsagePct: 999, lowBalance: { CNY: -5, usd: 2 } }),
  { resetSoonMin: 5, highUsagePct: 100, lowBalance: { CNY: 5, USD: 2, HKD: 5, TWD: 30 } },
  'values clamp (5–720, 50–100, ≥0) and a lowercase currency key is upper-cased'
)
eq(
  resolveThresholds({ resetSoonMin: 'soon', highUsagePct: null, lowBalance: [] }),
  DEFAULT_USAGE_ALERT_THRESHOLDS,
  'wrong types fall back per field instead of wiping the block'
)
eq(
  resolveThresholds({ lowBalance: { CNY: 99_999_999 } }).lowBalance.CNY,
  USAGE_ALERT_LOW_BALANCE_MAX,
  'a balance floor is capped at 1e6'
)
eq(
  resolveThresholds({ lowBalance: { XYZ: 1 } }).lowBalance,
  DEFAULT_USAGE_ALERT_THRESHOLDS.lowBalance,
  'an unknown currency is ignored, never added to the table'
)
eq(
  resolveThresholds({ resetSoonMin: 10.6 }).resetSoonMin,
  11,
  'a fractional minute rounds to the nearest integer'
)

// ---- 2. settings sanitizer -----------------------------------------------------
console.log('settings:')
eq(sanitizeUsageAlertSettings(undefined), DEFAULT_USAGE_ALERT_SETTINGS, 'defaults: enabled/popup/balloon on, push off')
eq(
  sanitizeUsageAlertSettings({ enabled: 'false', desktopPopup: false, pushEnabled: true }).enabled,
  true,
  'a string is not a boolean — enabled stays at its default'
)
const partialSettings = sanitizeUsageAlertSettings({ enabled: false })
ok(
  partialSettings.desktopPopup === true && partialSettings.thresholds.highUsagePct === 90,
  'one bad/unknown field never resets the others'
)

// ---- 3. the three rules -------------------------------------------------------
console.log('derive: high-usage / window-reset / low-balance:')
const high = derive({ results: { 'alpha-0': { status: 'ok', metrics: [percent(95)] } } })
eq(high.length, 1, '95% at the default 90 threshold raises exactly one row')
eq(high[0].id, 'alpha-0:high-usage:w', 'the id is accountKey:kind:metricId')
eq([high[0].kind, high[0].level, high[0].pct], ['high-usage', 'warning', 95], 'below 100% is a warning row')
eq(high[0].agentName, 'Work', 'a user label names the account')

const atThreshold = derive({ results: { 'alpha-0': { status: 'ok', metrics: [percent(90)] } } })
eq(atThreshold.length, 1, 'exactly at the threshold fires (>=)')
const belowThreshold = derive({ results: { 'alpha-0': { status: 'ok', metrics: [percent(89.9)] } } })
eq(belowThreshold.length, 0, 'a hair below the threshold does not fire')

const exhausted = derive({ results: { 'alpha-0': { status: 'ok', metrics: [percent(100)] } } })
eq(exhausted[0].level, 'danger', '100% escalates to danger')

const unnamed = derive({ results: { 'alpha-1': { status: 'ok', metrics: [percent(95)] } } })
eq(unnamed[0].agentName, 'Alpha 2', 'no label -> provider name + 1-based ordinal')

const resetSoon = derive({
  results: { 'alpha-0': { status: 'ok', metrics: [percent(42, { resetsAt: NOW + 30 * MIN, label: '5h window' })] } }
})
eq([resetSoon.length, resetSoon[0].kind, resetSoon[0].level], [1, 'window-reset', 'info'], 'inside the horizon raises window-reset')
eq([resetSoon[0].resetInMin, resetSoon[0].windowLabel], [30, '5h window'], 'the row carries the minutes and the window label')

eq(
  derive({ results: { 'alpha-0': { status: 'ok', metrics: [percent(42, { resetsAt: NOW + 120 * MIN })] } } }).length,
  0,
  'beyond the 60-minute horizon nothing fires'
)
eq(
  derive({ results: { 'alpha-0': { status: 'ok', metrics: [percent(95, { resetsAt: NOW + 30 * MIN })] } } })
    .map((a) => a.kind)
    .sort(),
  ['high-usage', 'window-reset'],
  'a window below 100% inside the horizon raises both rows (source parity)'
)
eq(
  derive({ results: { 'alpha-0': { status: 'ok', metrics: [percent(100, { resetsAt: NOW + 30 * MIN })] } } }).map(
    (a) => a.kind
  ),
  ['high-usage'],
  'an exhausted window is announced once, by high-usage'
)

const low = derive({ results: { 'alpha-0': { status: 'ok', metrics: [balance(3, 'CNY')] } } })
eq([low.length, low[0].kind, low[0].balance, low[0].currency], [1, 'low-balance', 3, 'CNY'], 'a CNY balance at/below 5 raises low-balance')
eq(
  derive({ results: { 'alpha-0': { status: 'ok', metrics: [balance(1, 'RMB')] } } })[0].id,
  'alpha-0:low-balance:bal',
  'RMB normalizes to the CNY floor'
)
eq(
  derive({ results: { 'alpha-0': { status: 'ok', metrics: [balance(1.5, '$')] } } }).length,
  0,
  'a $ balance of 1.5 is above the USD floor of 1'
)
eq(
  derive({ results: { 'alpha-0': { status: 'ok', metrics: [balance(0.5, '$')] } } })[0].currency,
  '$',
  'the reported unit is kept verbatim on the row (display normalizes it)'
)
eq(
  derive({ results: { 'alpha-0': { status: 'ok', metrics: [balance(1, 'EUR')] } } }).length,
  0,
  'a currency with no configured floor never fires'
)

// ---- 4. stale windows ---------------------------------------------------------
console.log('derive: stale windows:')
const stale = derive({
  results: {
    'alpha-0': { status: 'ok', metrics: [percent(100, { resetsAt: NOW - 5 * MIN })] }
  }
})
eq(stale.length, 0, 'a reset point in the past suppresses high-usage (the percentage is no longer actionable)')
const staleSoon = derive({
  results: { 'alpha-0': { status: 'ok', metrics: [percent(50, { resetsAt: NOW - 5 * MIN })] } }
})
eq(staleSoon.length, 0, 'and window-reset')

// ---- 5. extra sources (P7 seam) ----------------------------------------------
console.log('derive: extra sources:')
const extra = [{ key: 'claude', agentName: 'Claude Code', metrics: [percent(100, { resetsAt: NOW + 2 * HOUR })] }]
const withExtra = derive({ results: {}, extraSources: extra })
eq([withExtra.length, withExtra[0].id, withExtra[0].accountKey], [1, 'claude:high-usage:w', 'claude'], 'an extra source raises rows under its own key')
ok(extra.length === 1, 'the caller array is not mutated')

// ---- 6. merge semantics -------------------------------------------------------
console.log('derive: merge / retention:')
const storedRow = (over = {}) => ({
  id: 'alpha-0:high-usage:w',
  level: 'warning',
  accountKey: 'alpha-0',
  agentName: 'Work',
  kind: 'high-usage',
  metricId: 'w',
  windowLabel: '5h',
  pct: 96,
  firstSeenAt: NOW - 72 * HOUR,
  lastSeenAt: NOW - 72 * HOUR,
  read: false,
  ...over
})

const kept = derive({
  results: { 'alpha-0': { status: 'ok', metrics: [percent(97)] } },
  stored: [storedRow({ read: true })]
})
eq(kept[0].firstSeenAt, NOW - 72 * HOUR, 'a surviving row keeps firstSeenAt')
eq(kept[0].read, true, 'and keeps its read flag')
eq(kept[0].lastSeenAt, NOW, 'lastSeenAt is re-stamped every round')
eq(kept[0].pct, 97, 'the metric payload refreshes')

const resolvedFresh = derive({
  results: { 'alpha-0': { status: 'ok', metrics: [percent(40)] } },
  stored: [storedRow({ firstSeenAt: NOW - 72 * HOUR, lastSeenAt: NOW - 1 * HOUR })]
})
eq(resolvedFresh[0].resolved, true, 'a cleared condition is kept as resolved history')
eq(resolvedFresh[0].firstSeenAt, NOW - 72 * HOUR, 'history keeps the original first sighting')

const expired = derive({
  results: { 'alpha-0': { status: 'ok', metrics: [percent(40)] } },
  stored: [storedRow({ firstSeenAt: NOW - 100 * HOUR, lastSeenAt: NOW - 49 * HOUR })]
})
eq(expired.length, 0, `a row last seen more than ${USAGE_ALERT_RESOLVED_RETENTION_MS / HOUR}h ago disappears`)

const legacy = derive({
  results: { 'alpha-0': { status: 'ok', metrics: [percent(40)] } },
  stored: [storedRow({ firstSeenAt: NOW - 10 * HOUR, lastSeenAt: undefined })]
})
eq(legacy[0]?.resolved, true, 'a legacy row without lastSeenAt falls back to firstSeenAt')

for (const status of ['loading', 'error']) {
  const held = derive({
    results: { 'alpha-0': { status } },
    stored: [storedRow({ firstSeenAt: NOW - 100 * HOUR, lastSeenAt: NOW - 100 * HOUR })]
  })
  eq([held.length, held[0]?.resolved], [1, undefined], `a ${status} account keeps its rows unresolved`)
}

const stillLive = derive({
  results: { 'alpha-0': { status: 'ok', metrics: [percent(95)] } },
  stored: [storedRow({ firstSeenAt: NOW - 100 * HOUR, lastSeenAt: NOW - 100 * HOUR })]
})
eq(stillLive[0]?.resolved, undefined, 'a still-live alert never ages out')

const unknownProvider = derive({ results: { 'ghost-0': { status: 'ok', metrics: [percent(99)] } } })
eq(unknownProvider.length, 0, 'a result with no matching account raises nothing (unknown providers are skipped)')
const disabled = derive({
  accounts: [{ id: 'a1', providerId: 'alpha', enabled: false }],
  results: { 'alpha-0': { status: 'ok', metrics: [percent(99)] } }
})
eq(disabled.length, 0, 'a disabled account contributes no metrics')

// ---- 7. newAlertsFor ----------------------------------------------------------
console.log('newAlertsFor:')
const live = { id: 'x', level: 'warning', accountKey: 'alpha-0', agentName: 'A', kind: 'high-usage', firstSeenAt: NOW, lastSeenAt: NOW, read: false }
const resolved = { ...live, id: 'y', resolved: true }
eq(newAlertsFor([], [live, resolved]).map((a) => a.id), ['x'], 'first sight counts; a resolved row never does')
eq(newAlertsFor([{ ...live }], [{ ...live }]).length, 0, 'a row already known live is not new again')
eq(
  newAlertsFor([{ ...live, id: 'y', resolved: true }], [{ ...live, id: 'y' }]).map((a) => a.id),
  ['y'],
  'resolved -> live counts as new (the popup edge)'
)

// ---- 8. read state / unread / restore id --------------------------------------
console.log('read state:')
const rows = [live, resolved, { ...live, id: 'z', read: true }]
eq(unreadCount(rows), 1, 'unread counts live unread rows only')
eq(unreadCount(markAllRead(rows)), 0, 'markAllRead clears the badge')
ok(markAllRead(rows) !== rows, 'markAllRead returns a new array')
eq(markRead(rows, 'x').find((a) => a.id === 'x').read, true, 'markRead flips one row')
eq(
  markReadMany(rows, ['x', 'z'])
    .filter((a) => a.read)
    .map((a) => a.id)
    .sort(),
  ['x', 'z'],
  'markReadMany flips a batch in one pass and leaves the rest alone'
)
eq(applyMarkRead(rows, 'all').every((a) => a.read), true, 'applyMarkRead(all) marks everything')
eq(applyMarkRead(rows, 'x').filter((a) => a.read).length, 2, 'applyMarkRead(id) marks one more')
eq(restoredAlertId('alpha-0', 'w', 1234), 'alpha-0:window-restored:w:1234', 'the restore id carries the reset point')

// ---- 9. sanitizeAlertItems ---------------------------------------------------
console.log('sanitizeAlertItems:')
eq(sanitizeAlertItems(null), [], 'null -> empty')
eq(sanitizeAlertItems({ alerts: [live] })[0]?.id, 'x', 'a store envelope is accepted')
eq(sanitizeAlertItems([{ id: 'a' }, { ...live, level: 'nope' }, { ...live, firstSeenAt: 'x' }]), [], 'rows missing a core invariant are dropped')
const legacyRow = sanitizeAlertItems([{ ...live, lastSeenAt: undefined }])[0]
eq(legacyRow.lastSeenAt, NOW, 'a legacy row without lastSeenAt falls back to firstSeenAt')
eq(sanitizeAlertItems([live, { ...live }]).length, 1, 'duplicate ids collapse')
eq(sanitizeAlertItems([{ ...live, agentName: 'x'.repeat(500) }])[0].agentName.length, 160, 'over-long strings are cut')

// ---- 10. account-key rename (two stages) --------------------------------------
console.log('rename:')
const three = [
  { id: 'a1', providerId: 'alpha', enabled: true },
  { id: 'a2', providerId: 'alpha', enabled: true }
]
const afterDelete = [{ id: 'a2', providerId: 'alpha', enabled: true }]
const change = computeAccountKeyRenames(three, afterDelete)
eq(change, { renames: { 'alpha-1': 'alpha-0' }, removed: ['alpha-0'] }, 'deleting the first sibling renumbers the second and frees alpha-0')

const rowsBefore = [
  storedRow({ id: 'alpha-0:high-usage:w', accountKey: 'alpha-0', read: true, firstSeenAt: NOW - HOUR }),
  storedRow({ id: 'alpha-1:high-usage:w', accountKey: 'alpha-1', read: false, firstSeenAt: NOW - 2 * HOUR })
]
const rowsAfter = remapAlertItems(rowsBefore, change)
eq(rowsAfter.length, 1, 'the deleted account row is dropped, not renamed onto the survivor key')
eq(rowsAfter[0].id, 'alpha-0:high-usage:w', 'the survivor moves to the freed key')
eq([rowsAfter[0].accountKey, rowsAfter[0].firstSeenAt], ['alpha-0', NOW - 2 * HOUR], 'and keeps its own firstSeenAt (never the deleted row\'s)')

const resultsBefore = { 'alpha-0': { status: 'ok', metrics: [balance(1, 'CNY')] }, 'alpha-1': { status: 'ok', metrics: [balance(99, 'CNY')] } }
const resultsAfter = remapResults(resultsBefore, change)
eq(Object.keys(resultsAfter), ['alpha-0'], 'the freed key holds exactly one result')
eq(resultsAfter['alpha-0'].metrics[0].remaining, 99, 'and it is the survivor\'s, not the deleted account\'s')

eq(remapPlanOrder(['alpha-1', 'alpha-0', 'beta-0'], change), ['alpha-0', 'beta-0'], 'planOrder follows the survivor and drops the removed key')

const addedSibling = computeAccountKeyRenames(three.slice(0, 1), three)
eq(addedSibling, { renames: {}, removed: [] }, 'appending a sibling moves nothing')
const providerChange = computeAccountKeyRenames([{ id: 'a1', providerId: 'alpha', enabled: true }], [{ id: 'a1', providerId: 'beta', enabled: true }])
eq(providerChange, { renames: { 'alpha-0': 'beta-0' }, removed: [] }, 'changing the provider is a rename, not a removal')

// ---- 11. alertText ------------------------------------------------------------
console.log('alertText:')
const tr = (lang) => (key, params) => tFor(lang, key, params)
for (const lang of ['zh-CN', 'zh-TW', 'en', 'ja']) {
  const title = alertTitle({ ...live, windowLabel: 'W', pct: 95 }, tr(lang))
  ok(title.includes('95') && title.length > 5, `${lang}: the high-usage title carries the percentage`)
  ok(!title.includes('usage.alerts.'), `${lang}: no raw key leaks into the title`)
}
eq(alertTitle({ ...live, pct: 95 }, tr('en')), 'A - quota 95% used', 'no window -> the generic title')
eq(alertTitle({ ...live, id: 'r', kind: 'window-restored', windowLabel: 'Weekly' }, tr('en')), 'A - Weekly restored', 'the restored title names the window')
eq(alertTitle({ ...live, kind: 'low-balance' }, tr('zh-CN')), 'A - 余额较低', 'the low-balance title needs only the account')

const exhaustedRow = { ...live, pct: 100, used: 500, total: 500, resetsAt: NOW + 2 * HOUR }
eq(alertDetail(exhaustedRow, tr('zh-CN'), NOW), '已用完，2 小时 0 分后重置', 'an exhausted window shows the recovery countdown')
eq(alertDetail({ ...exhaustedRow, resetsAt: NOW - HOUR }, tr('zh-CN'), NOW), '500 / 500 tokens 已使用', 'after the reset instant the used/total figures return')
eq(alertDetail({ ...live, kind: 'window-reset', resetInMin: 30 }, tr('en'), NOW), 'resets in 30 min', 'window-reset detail')
eq(
  alertDetail({ ...live, kind: 'low-balance', balance: 3.5, currency: 'CNY' }, tr('en'), NOW),
  'Balance: ¥3.5',
  'low-balance detail with the currency symbol'
)
eq(alertDetail({ ...live, kind: 'low-balance', balance: 3, currency: 'HKD' }, tr('en'), NOW), 'Balance: HK$3', 'HKD symbol')
eq(alertDetail({ ...live, kind: 'low-balance', balance: 3, currency: 'EUR' }, tr('en'), NOW), 'Balance: EUR 3', 'an unknown currency renders its code')
eq(alertDetail({ ...live, kind: 'high-usage', pct: 95 }, tr('en'), NOW), null, 'no payload -> no detail line')
eq(alertLine(exhaustedRow, tr('en'), NOW), 'A - quota 100% used — Exhausted, resets in 2 h 0 m', 'alertLine joins title and detail')

eq(formatAlertCountdown(undefined, NOW, tr('en')), '', 'no reset instant -> empty countdown')
eq(formatAlertCountdown(NOW - 1, NOW, tr('en')), 'resetting soon', 'a past instant reads as resetting soon')
eq(formatAlertCountdown(NOW + 20_000, NOW, tr('en')), 'within 1 min', 'under a minute')
eq(formatAlertCountdown(NOW + 30 * MIN, NOW, tr('en')), 'resets in 30 min', 'minutes')
eq(formatAlertCountdown(NOW + 90 * MIN, NOW, tr('en')), 'resets in 1 h 30 m', 'hours')
eq(formatAlertCountdown(NOW + 50 * HOUR, NOW, tr('en')), 'resets in 2 d 2 h', 'days')
eq(formatAlertAmount(1234.5), '1,234.5', 'thousands separator, up to two decimals')
eq(formatAlertAmount(-0.25), '-0.25', 'negatives keep their sign')
eq(formatAlertAmount(Number.NaN), '', 'non-finite -> empty')
eq(formatAlertCompact(1500), '2K', 'compact thousands (rounded)')
eq(formatAlertCompact(2_500_000), '2.5M', 'compact millions')

// ---- 12. renderer view model -------------------------------------------------
console.log('alertsViewModel:')
eq(visibleAlerts([live, resolved, { ...live, id: 'z', read: true }], 'all').length, 3, 'the all filter keeps history')
eq(visibleAlerts([live, resolved, { ...live, id: 'z', read: true }], 'unread').map((a) => a.id), ['x'], 'the unread filter excludes resolved and read rows')
eq(alertAgo(NOW - 30_000, NOW), { unit: 'now', value: 0 }, 'under a minute reads as just now')
eq(alertAgo(NOW + 5_000, NOW), { unit: 'now', value: 0 }, 'clock skew reads as just now, never negative')
eq(alertAgo(NOW - 90 * MIN, NOW), { unit: 'hour', value: 1 }, 'whole hours')
eq(alertAgo(Number.NaN, NOW), null, 'a corrupt timestamp has no age')
eq(parseThresholdInput('  '), null, 'an empty draft parses to null')
eq(parseThresholdInput('abc'), null, 'a non-numeric draft parses to null')
eq(parseThresholdInput(' 12 '), 12, 'a padded number parses')
eq(thresholdChanged(null, 5), false, 'nothing to write for an empty draft')
eq(thresholdChanged(5, 5), false, 'an unchanged value is not written again')
eq(thresholdChanged(6, 5), true, 'a real change is written')

// ---- 13. settings deep-merge (usage.ts) ---------------------------------------
console.log('settings merge:')
const { mergeUsageSettings, sanitizeUsageSettings } = await import('../src/shared/usage.ts')
const base = sanitizeUsageSettings({ displayMode: 'no-cache', planOrder: ['alpha-0'] })
const merged = sanitizeUsageSettings(
  mergeUsageSettings(base, { alerts: { desktopPopup: false } })
)
eq(merged.displayMode, 'no-cache', 'an alerts-only patch keeps displayMode')
eq(JSON.stringify(merged.planOrder), '["alpha-0"]', 'and keeps planOrder')
eq(merged.alerts.desktopPopup, false, 'the channel switch applies')
eq(merged.alerts.thresholds.lowBalance.CNY, 5, 'and the balance floors survive')
const mergedLow = sanitizeUsageSettings(
  mergeUsageSettings(base, { alerts: { thresholds: { lowBalance: { USD: 3 } } } })
)
eq(mergedLow.alerts.thresholds.lowBalance, { CNY: 5, USD: 3, HKD: 5, TWD: 30 }, 'a partial lowBalance patch keeps the other currencies')
eq(mergedLow.alerts.desktopPopup, true, 'and keeps the channel switches')

if (failed > 0) {
  console.error(`FAILED: ${failed} assertion(s)`)
  process.exit(1)
}
console.log('usage-alerts: all assertions passed')
