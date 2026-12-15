/**
 * Usage contract self-test (usage-contract.mjs).
 *
 * `src/shared/usage.ts` is the seam every side of the plans workspace shares:
 * the main-process stores, the provider adapters and (later) the renderer. The
 * tables below pin the sanitizers that stand between untrusted JSON / IPC input
 * and the rest of the app:
 *
 *   - account input: strings are trimmed, label/regionId/userId cut at 60,
 *     baseUrl cut at 200, enabled defaults to true, an empty/absent apiKey
 *     means "keep the stored key";
 *   - settings: refreshMinutes is a strict whitelist (0/5/15/30/60/240) and a
 *     currency must be three uppercase letters — anything else falls back;
 *   - cached results: unknown statuses, unparsable metrics and bogus timestamps
 *     are dropped instead of being rendered.
 *
 * Direct .ts import (no esbuild bundle): the module only has type-only imports,
 * which Node's own type stripping erases. Run: node tests/usage-contract.mjs
 */
import {
  UNLIMITED_KEY,
  USAGE_DEFAULT_SETTINGS,
  USAGE_PLAN_ORDER_MAX,
  USAGE_REFRESH_MINUTES,
  accountKey,
  mergeUsageSettings,
  sanitizePlanOrder,
  sanitizeUsageAccountInput,
  sanitizeUsageResults,
  sanitizeUsageSettings
} from '../src/shared/usage.ts'
import { DEFAULT_USAGE_ALERT_SETTINGS } from '../src/shared/usage/alerts.ts'

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}

// ---- 1. constants + result key -------------------------------------------------
ok(USAGE_DEFAULT_SETTINGS.refreshMinutes === 30, 'default refreshMinutes is 30')
ok(USAGE_DEFAULT_SETTINGS.displayCurrency === 'CNY', 'default displayCurrency is CNY')
ok(JSON.stringify(USAGE_DEFAULT_SETTINGS.planOrder) === '[]', 'default planOrder is empty')
ok(USAGE_DEFAULT_SETTINGS.displayMode === 'all', 'default displayMode is all')
ok(
  USAGE_REFRESH_MINUTES.join(',') === '0,5,15,30,60,240',
  'refresh whitelist is 0/5/15/30/60/240'
)
ok(UNLIMITED_KEY === 'unlimited', 'unlimited sentinel is a stable token, not a translated word')
ok(accountKey('deepseek', 2) === 'deepseek-2', 'accountKey joins provider id and index')

// ---- 2. account input sanitizer ------------------------------------------------
const accountCases = [
  [
    { providerId: ' deepseek ', id: ' a ', enabled: false, label: '  work  ', apiKey: '  sk-1  ' },
    { id: 'a', providerId: 'deepseek', enabled: false, label: 'work', apiKey: 'sk-1' },
    'trims strings and keeps an explicit enabled=false'
  ],
  [
    { providerId: 'kimi' },
    { id: '', providerId: 'kimi', enabled: true },
    'enabled defaults to true; omitted id becomes an empty string (new account)'
  ],
  [
    { providerId: 'kimi', apiKey: '   ' },
    { id: '', providerId: 'kimi', enabled: true },
    'a whitespace-only apiKey is treated as absent (keep the stored key)'
  ],
  [
    { providerId: 'kimi', label: '  ', regionId: '  ', apiKey: 42 },
    { id: '', providerId: 'kimi', enabled: true },
    'blank label/region and a non-string key are dropped'
  ],
  [
    { providerId: 7, id: null, enabled: 'no' },
    { id: '', providerId: '', enabled: true },
    'non-string ids collapse to empty strings; only false disables'
  ],
  [
    { providerId: 'x', label: 'L'.repeat(80), regionId: 'R'.repeat(80) },
    { id: '', providerId: 'x', enabled: true, label: 'L'.repeat(60), regionId: 'R'.repeat(60) },
    'label and regionId are truncated at 60'
  ],
  [
    { providerId: 'newapi', baseUrl: '  https://relay.example.com/v1  ', userId: '  42  ' },
    { id: '', providerId: 'newapi', enabled: true, baseUrl: 'https://relay.example.com/v1', userId: '42' },
    'gateway baseUrl/userId are trimmed and kept'
  ],
  [
    { providerId: 'newapi', baseUrl: '   ', userId: 42 },
    { id: '', providerId: 'newapi', enabled: true },
    'blank/non-string baseUrl and userId leave no key at all'
  ],
  [
    { providerId: 'newapi', baseUrl: 'u'.repeat(260), userId: 'i'.repeat(80) },
    { id: '', providerId: 'newapi', enabled: true, baseUrl: 'u'.repeat(200), userId: 'i'.repeat(60) },
    'baseUrl is cut at 200 and userId at 60'
  ],
  [
    { providerId: 'newapi', currency: '  CNY  ' },
    { id: '', providerId: 'newapi', enabled: true, currency: 'CNY' },
    'currency override accepts CNY after trimming'
  ],
  [
    { providerId: 'newapi', currency: 'USD' },
    { id: '', providerId: 'newapi', enabled: true, currency: 'USD' },
    'currency override accepts USD'
  ],
  [
    { providerId: 'newapi', currency: 'EUR' },
    { id: '', providerId: 'newapi', enabled: true },
    'an unsupported currency override is dropped'
  ],
  [
    { providerId: 'newapi', currency: 'cny' },
    { id: '', providerId: 'newapi', enabled: true },
    'a lowercase currency override is dropped'
  ],
  [
    { providerId: 'newapi', currency: 42 },
    { id: '', providerId: 'newapi', enabled: true },
    'a non-string currency override is dropped'
  ],
  [
    { providerId: 'newapi', currency: '   ' },
    { id: '', providerId: 'newapi', enabled: true },
    'a blank currency override leaves no key at all'
  ],
  [
    null,
    { id: '', providerId: '', enabled: true },
    'null input yields the empty shape instead of throwing'
  ]
]
for (const [input, expected, msg] of accountCases) {
  const out = sanitizeUsageAccountInput(input)
  ok(JSON.stringify(out) === JSON.stringify(expected), msg)
}
ok(
  !('apiKey' in sanitizeUsageAccountInput({ providerId: 'x' })),
  'absent apiKey stays absent (undefined ≠ empty string)'
)

// ---- 3. settings sanitizer -----------------------------------------------------
const settingsCases = [
  [{ refreshMinutes: 5, displayCurrency: 'USD' }, { refreshMinutes: 5, displayCurrency: 'USD' }, 'accepts whitelisted values'],
  [{ refreshMinutes: 240, displayCurrency: 'JPY' }, { refreshMinutes: 240, displayCurrency: 'JPY' }, 'accepts the top interval'],
  [{ refreshMinutes: 0, displayCurrency: 'EUR' }, { refreshMinutes: 0, displayCurrency: 'EUR' }, '0 means manual-only'],
  [{ refreshMinutes: 7 }, { refreshMinutes: 30, displayCurrency: 'CNY' }, '7 is not whitelisted -> default'],
  [{ refreshMinutes: 60 }, { refreshMinutes: 60, displayCurrency: 'CNY' }, '60 is whitelisted'],
  [{ refreshMinutes: '30' }, { refreshMinutes: 30, displayCurrency: 'CNY' }, 'a numeric string is not a number'],
  [{ refreshMinutes: NaN }, { refreshMinutes: 30, displayCurrency: 'CNY' }, 'NaN -> default'],
  [{ displayCurrency: 'usd' }, { refreshMinutes: 30, displayCurrency: 'CNY' }, 'lowercase currency -> CNY'],
  [{ displayCurrency: 'US' }, { refreshMinutes: 30, displayCurrency: 'CNY' }, 'two letters -> CNY'],
  [{ displayCurrency: 'USDX' }, { refreshMinutes: 30, displayCurrency: 'CNY' }, 'four letters -> CNY'],
  [{ displayCurrency: 123 }, { refreshMinutes: 30, displayCurrency: 'CNY' }, 'non-string currency -> CNY'],
  [{ refreshMinutes: 15, displayCurrency: 'usd' }, { refreshMinutes: 15, displayCurrency: 'CNY' }, 'fields fall back independently'],
  [undefined, { refreshMinutes: 30, displayCurrency: 'CNY' }, 'missing input -> defaults']
]
for (const [input, expected, msg] of settingsCases) {
  const out = sanitizeUsageSettings(input)
  ok(
    JSON.stringify(out) ===
      JSON.stringify({ ...expected, planOrder: [], displayMode: 'all', alerts: DEFAULT_USAGE_ALERT_SETTINGS }),
    msg
  )
}

// Alerts block wiring: defaults, per-field fallback, deep merge.
ok(
  JSON.stringify(USAGE_DEFAULT_SETTINGS.alerts) === JSON.stringify(DEFAULT_USAGE_ALERT_SETTINGS),
  'the usage defaults carry the alert defaults (one source, no copy)'
)
const alertsInput = sanitizeUsageSettings({
  alerts: { enabled: false, desktopPopup: 'no', thresholds: { resetSoonMin: 1, lowBalance: { USD: 2 } } }
})
ok(alertsInput.alerts.enabled === false, 'an explicit enabled=false survives')
ok(alertsInput.alerts.desktopPopup === true, 'a non-boolean channel switch falls back to its default')
ok(alertsInput.alerts.thresholds.resetSoonMin === 5, 'a threshold is clamped through the shared sanitizer')
ok(
  JSON.stringify(alertsInput.alerts.thresholds.lowBalance) === '{"CNY":5,"USD":2,"HKD":5,"TWD":30}',
  'a partial lowBalance table keeps the other currencies'
)
const mergedSettings = sanitizeUsageSettings(
  mergeUsageSettings(sanitizeUsageSettings({ refreshMinutes: 15, planOrder: ['a-0'] }), {
    alerts: { trayBalloon: false }
  })
)
ok(mergedSettings.refreshMinutes === 15, 'a channel patch keeps refreshMinutes')
ok(JSON.stringify(mergedSettings.planOrder) === '["a-0"]', 'and planOrder')
ok(mergedSettings.alerts.thresholds.lowBalance.HKD === 5, 'and the balance floors')
const mergedLow = sanitizeUsageSettings(
  mergeUsageSettings(mergedSettings, { alerts: { thresholds: { lowBalance: { TWD: 12 } } } })
)
ok(mergedLow.alerts.thresholds.lowBalance.TWD === 12, 'a currency patch applies')
ok(mergedLow.alerts.thresholds.lowBalance.USD === 1, 'and keeps the others')
ok(mergedLow.alerts.trayBalloon === false, 'and keeps the channel switches')
ok(mergedLow.alerts.thresholds.resetSoonMin === 60, 'and the scalar thresholds')

// ---- 3b. plan order sanitizer ---------------------------------------------------
const orderCases = [
  [undefined, [], 'missing order -> empty list'],
  [null, [], 'null order -> empty list'],
  ['deepseek-0,kimi-0', [], 'a string is not a key list'],
  [{ 0: 'a' }, [], 'an object is not a key list'],
  [['b', 'a'], ['b', 'a'], 'a string array survives in order'],
  [['  b  ', '', '   ', 42, null, 'a'], ['b', 'a'], 'trims, drops blanks and non-strings'],
  [['a', 'a', 'b', 'a'], ['a', 'b'], 'duplicate keys collapse to their first slot'],
  [['k'.repeat(129), 'ok'], ['ok'], 'over-long keys are dropped']
]
for (const [input, expected, msg] of orderCases) {
  ok(JSON.stringify(sanitizePlanOrder(input)) === JSON.stringify(expected), msg)
}
const tooMany = Array.from({ length: USAGE_PLAN_ORDER_MAX + 50 }, (_, i) => `k-${i}`)
ok(
  sanitizePlanOrder(tooMany).length === USAGE_PLAN_ORDER_MAX,
  'the order is capped at USAGE_PLAN_ORDER_MAX'
)

ok(sanitizeUsageSettings({ displayMode: 'no-cache' }).displayMode === 'no-cache', 'displayMode accepts no-cache')
ok(sanitizeUsageSettings({ displayMode: 'weird' }).displayMode === 'all', 'an invalid displayMode falls back to all')
ok(sanitizeUsageSettings({ displayMode: 42 }).displayMode === 'all', 'a non-string displayMode falls back to all')
ok(sanitizeUsageSettings({ refreshMinutes: 5, displayMode: 'no-cache' }).refreshMinutes === 5, 'displayMode does not disturb refreshMinutes')

const withOrder = sanitizeUsageSettings({ refreshMinutes: 5, planOrder: ['kimi-1', 'deepseek-0'] })
ok(
  withOrder.refreshMinutes === 5 &&
    withOrder.displayCurrency === 'CNY' &&
    JSON.stringify(withOrder.planOrder) === '["kimi-1","deepseek-0"]',
  'settings keep a valid planOrder alongside the other fields'
)
ok(
  JSON.stringify(
    sanitizeUsageSettings({ refreshMinutes: 15, planOrder: ['a', 'a', null] }).planOrder
  ) === '["a"]',
  'settings sanitize the planOrder instead of trusting the file'
)

// ---- 4. cached results sanitizer ----------------------------------------------
const rawResults = {
  'deepseek-0': {
    status: 'ok',
    fetchedAt: 123,
    metrics: [
      { id: 'm1', label: 'Balance', kind: 'balance', remaining: 3, unit: 'CNY', detail: [{ label: 'Top up', value: 2 }] },
      { id: 'm2', label: 'Bad kind', kind: 'mystery' },
      { id: '', label: 'No id', kind: 'percent' },
      { id: 'm3', label: 'Bad percent', kind: 'percent', percent: '90' }
    ]
  },
  'kimi-0': { status: 'error', error: 'nope' },
  'siliconflow-0': { status: 'loading' },
  'bogus-0': { status: 'exploded' },
  'null-0': null,
  'extra-0': { status: 'unconfigured', metrics: 'not-an-array', fetchedAt: 'soon' }
}
const results = sanitizeUsageResults(rawResults)
ok(Object.keys(results).sort().join(',') === 'deepseek-0,extra-0,kimi-0', 'keeps only known statuses (loading is dropped)')
ok(results['deepseek-0'].metrics.length === 2, 'unparsable metrics are dropped, parsable ones kept')
ok(results['deepseek-0'].metrics[0].detail[0].value === 2, 'balance detail rows survive')
ok(!('detail' in results['deepseek-0'].metrics[1]) || results['deepseek-0'].metrics[1].detail.length === 0, 'invalid metric kept only after repair')
ok(results['deepseek-0'].fetchedAt === 123, 'finite fetchedAt survives')
ok(results['kimi-0'].error === 'nope', 'error text survives')
ok(!('metrics' in results['extra-0']), 'non-array metrics are dropped')
ok(results['extra-0'].fetchedAt === undefined, 'non-numeric fetchedAt is dropped')
ok(JSON.stringify(sanitizeUsageResults([])) === '{}', 'an array is not a result map')
ok(JSON.stringify(sanitizeUsageResults(null)) === '{}', 'null -> empty map')

if (failed > 0) {
  console.error(`FAILED: ${failed} assertion(s)`)
  process.exit(1)
}
console.log('usage-contract: all assertions passed')
