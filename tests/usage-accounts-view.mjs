/**
 * Accounts view-model self-test (usage-accounts-view.mjs).
 *
 * `src/renderer/src/usage/accountsViewModel.ts` is the pure half of the P1b
 * accounts page: grouping/ordering, the result-key contract and relative time.
 * It has no imports on purpose, so this test loads the TypeScript source
 * directly through Node's type stripping.
 *
 * Pinned here:
 *
 *   - groups only contain providers that have accounts, sorted by display
 *     name; accounts keep their incoming order;
 *   - resultKey is `${providerId}-${sameProviderIndex}` (matches accountKey in
 *     src/shared/usage.ts), numbering restarts per provider;
 *   - a missing label falls back to the 1-based ordinal; duplicate labels stay
 *     separate rows with distinct keys;
 *   - an unknown provider still shows up (named by its id) instead of vanishing;
 *   - formatResultSummary maps every UsageStatus to a stable kind + textKey,
 *     keeps the provider error text, and summarizes the first usable metric;
 *   - formatAgo collapses <60s to "now" and handles non-finite timestamps,
 *     clock skew and each minute/hour/day boundary.
 *
 * Run: node tests/usage-accounts-view.mjs   (must exit 0)
 */
import {
  formatAgo,
  formatResultSummary,
  groupAccounts
} from '../src/renderer/src/usage/accountsViewModel.ts'

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const eq = (actual, expected, msg) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(same, msg)
  if (!same) console.log(`    actual:   ${JSON.stringify(actual)}\n    expected: ${JSON.stringify(expected)}`)
}

const providers = [
  { id: 'zeta', name: 'Zeta AI' },
  { id: 'alpha', name: 'Alpha Cloud' },
  { id: 'beta', name: 'Beta Labs' }
]
const account = (id, providerId, extra = {}) => ({
  id,
  providerId,
  enabled: true,
  hasKey: true,
  ...extra
})

// ---- 1. grouping, ordering and filtering --------------------------------------
const accounts = [
  account('a1', 'beta', { label: 'work' }),
  account('a2', 'alpha'),
  account('a3', 'beta'),
  account('a4', 'unknown-provider', { label: 'mystery' })
]
const groups = groupAccounts(providers, accounts)
eq(
  groups.map((g) => g.provider.name),
  ['Alpha Cloud', 'Beta Labs', 'unknown-provider'],
  'groups are sorted by provider name and only include providers with accounts'
)
ok(
  !groups.some((g) => g.provider.id === 'zeta'),
  'a provider without accounts is not listed'
)
eq(
  groups[1].accounts.map((entry) => entry.account.id),
  ['a1', 'a3'],
  'accounts keep their incoming order inside a provider'
)
ok(
  groups[1].provider.name === 'Beta Labs',
  'known provider metadata wins over the id fallback'
)
ok(
  groups[2].provider.name === 'unknown-provider',
  'an unknown provider still appears (named by its id)'
)

// ---- 2. result keys + ordinals ------------------------------------------------
eq(
  groups[1].accounts.map((entry) => entry.resultKey),
  ['beta-0', 'beta-1'],
  'result keys number per provider starting at 0'
)
eq(
  groups[0].accounts[0].resultKey,
  'alpha-0',
  'numbering restarts for the next provider'
)
eq(
  groups[1].accounts.map((entry) => entry.index),
  [0, 1],
  'index is 0-based within the provider'
)
eq(
  groups[1].accounts.map((entry) => entry.ordinal),
  [1, 2],
  'ordinal is 1-based within the provider'
)

// ---- 3. display names ---------------------------------------------------------
eq(
  groups[0].accounts[0].displayName,
  { kind: 'default', ordinal: 1 },
  'a missing label falls back to the account ordinal'
)
eq(
  groups[1].accounts[0].displayName,
  { kind: 'label', value: 'work' },
  'a saved label is trimmed and used as-is'
)
const duplicateLabels = groupAccounts(
  providers,
  [account('d1', 'alpha', { label: 'same' }), account('d2', 'alpha', { label: 'same' })]
)
eq(
  duplicateLabels[0].accounts.map((entry) => entry.resultKey),
  ['alpha-0', 'alpha-1'],
  'duplicate labels remain separate rows with distinct result keys'
)
eq(
  duplicateLabels[0].accounts.map((entry) => entry.displayName),
  [
    { kind: 'label', value: 'same' },
    { kind: 'label', value: 'same' }
  ],
  'duplicate labels are not deduplicated'
)
eq(groupAccounts(providers, []), [], 'no accounts -> no groups')

// ---- 4. result summaries ------------------------------------------------------
eq(
  formatResultSummary(undefined),
  { kind: 'idle', textKey: 'usage.accounts.result.idle' },
  'missing result -> idle'
)
eq(
  formatResultSummary({ status: 'loading' }),
  { kind: 'loading', textKey: 'usage.accounts.result.loading' },
  'loading -> loading'
)
eq(
  formatResultSummary({ status: 'unconfigured' }),
  { kind: 'unconfigured', textKey: 'usage.accounts.result.unconfigured' },
  'unconfigured -> unconfigured'
)
eq(
  formatResultSummary({ status: 'error', error: '  HTTP 401  ' }),
  { kind: 'error', textKey: 'usage.accounts.result.error', errorText: 'HTTP 401' },
  'error text is trimmed and preserved'
)
eq(
  formatResultSummary({ status: 'error', error: '   ' }),
  { kind: 'error', textKey: 'usage.accounts.result.error' },
  'blank error text is omitted, the status stays error'
)
eq(
  formatResultSummary({
    status: 'ok',
    metrics: [{ id: 'm', label: 'Weekly', kind: 'percent', percent: 42.5 }]
  }),
  {
    kind: 'ok',
    textKey: 'usage.accounts.result.ok',
    metric: { label: 'Weekly', value: '42.5%' }
  },
  'ok summarizes the first percent metric'
)
eq(
  formatResultSummary({
    status: 'ok',
    metrics: [{ id: 'm', label: 'Balance', kind: 'balance', remaining: 12.5, total: 100, unit: 'CNY' }]
  }),
  {
    kind: 'ok',
    textKey: 'usage.accounts.result.ok',
    metric: { label: 'Balance', value: '12.5 / 100 CNY' }
  },
  'ok summarizes a balance with its total and unit'
)
eq(
  formatResultSummary({
    status: 'ok',
    metrics: [{ id: 'm', label: 'Expires', kind: 'expiry', expiresAt: Date.UTC(2026, 0, 2, 3, 4) }]
  }),
  {
    kind: 'ok',
    textKey: 'usage.accounts.result.ok',
    metric: { label: 'Expires', value: '2026-01-02' }
  },
  'ok formats an expiry as an ISO date'
)
eq(
  formatResultSummary({ status: 'ok', metrics: [] }),
  { kind: 'ok', textKey: 'usage.accounts.result.ok' },
  'ok without metrics still reports success, just without a metric line'
)
eq(
  formatResultSummary({
    status: 'ok',
    metrics: [
      { id: 'bad', label: '', kind: 'percent', percent: 10 },
      { id: 'good', label: 'Second', kind: 'percent', percent: 7 }
    ]
  }),
  {
    kind: 'ok',
    textKey: 'usage.accounts.result.ok',
    metric: { label: 'Second', value: '7%' }
  },
  'an unusable first metric is skipped'
)

// ---- 5. relative time ---------------------------------------------------------
const now = Date.UTC(2026, 5, 1, 12, 0, 0)
eq(formatAgo(undefined, now), null, 'missing fetchedAt -> null')
eq(formatAgo(Number.NaN, now), null, 'NaN fetchedAt -> null')
eq(formatAgo(Number.POSITIVE_INFINITY, now), null, 'Infinity fetchedAt -> null')
eq(formatAgo('1700000000000', now), null, 'a string is not a timestamp')
eq(formatAgo(now + 5_000, now), { unit: 'now', value: 0 }, 'future timestamp (clock skew) -> now')
eq(formatAgo(now, now), { unit: 'now', value: 0 }, 'just now -> now')
eq(formatAgo(now - 59_000, now), { unit: 'now', value: 0 }, '59s -> now')
eq(formatAgo(now - 60_000, now), { unit: 'minute', value: 1 }, '60s -> 1 minute')
eq(formatAgo(now - 3_599_000, now), { unit: 'minute', value: 59 }, '59m59s -> 59 minutes')
eq(formatAgo(now - 3_600_000, now), { unit: 'hour', value: 1 }, '1h -> 1 hour')
eq(formatAgo(now - 86_399_000, now), { unit: 'hour', value: 23 }, '23h59m59s -> 23 hours')
eq(formatAgo(now - 86_400_000, now), { unit: 'day', value: 1 }, '24h -> 1 day')
eq(formatAgo(now - 3 * 86_400_000, now), { unit: 'day', value: 3 }, '3 days -> 3 days')

if (failed > 0) {
  console.error(`\n${failed} usage-accounts-view assertion(s) failed`)
  process.exit(1)
}
console.log('\nusage-accounts-view: all assertions passed')
