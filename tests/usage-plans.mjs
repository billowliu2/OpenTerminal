/**
 * Plans view-model self-test (usage-plans.mjs).
 *
 * `src/renderer/src/usage/plansViewModel.ts` is the pure half of the P2 plans
 * page. It imports nothing on purpose, so this test loads the TypeScript source
 * directly through Node's type stripping.
 *
 * Pinned here:
 *
 *   - only enabled accounts with a key produce a card, while the account index
 *     still counts every account of the provider (same numbering as
 *     AccountsView / accountKey);
 *   - percent / balance / expiry extraction, the unlimited sentinel, balance
 *     detail rows, and the attention threshold boundary (89 vs 90);
 *   - missing / loading / error / unconfigured / idle results never invent
 *     windows, balances or expiry dates;
 *   - applyPlanOrder keeps saved keys first and unknown keys last (stable);
 *   - mergeVisibleOrder reorders only visible slots, ignores unknown/duplicate
 *     keys and never drops hidden cards; moveKey handles every bad index;
 *   - countdown/expiry boundaries and invalid timestamps degrade to `none`
 *     without negative values or NaN;
 *   - UsageWorkspace puts plans first in USAGE_TABS and defaults to plans.
 *
 * Run: node tests/usage-plans.mjs   (must exit 0)
 */
import { readFileSync } from 'node:fs'
import {
  applyPlanOrder,
  buildPlanCards,
  currencySymbol,
  formatAmount,
  formatCompactNumber,
  formatCountdown,
  formatExpiry,
  mergeVisibleOrder,
  moveKey,
  PLAN_ATTENTION_PCT
} from '../src/renderer/src/usage/plansViewModel.ts'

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

const NOW = 1_700_000_000_000
const DAY = 24 * 60 * 60 * 1000

// ---- 1. card extraction ---------------------------------------------------------
const providers = [
  { id: 'alpha', name: 'Alpha AI', taglineKey: 'usage.providers.alpha.tagline' },
  { id: 'beta', name: 'Beta Cloud' }
]
const account = (id, providerId, extra = {}) => ({
  id,
  providerId,
  enabled: true,
  hasKey: true,
  ...extra
})
const accounts = [
  account('a0', 'alpha', { label: '  work  ' }),
  account('a1', 'alpha', { enabled: false }),
  account('a2', 'alpha', { hasKey: false }),
  account('a3', 'alpha', { label: 'personal' }),
  account('b0', 'beta'),
  // Unknown provider: the source only walks the provider registry, so this
  // account must not become a card.
  account('g0', 'ghost')
]
const results = {
  'alpha-0': {
    status: 'ok',
    fetchedAt: NOW,
    metrics: [
      {
        id: 'p5',
        label: '5h window',
        kind: 'percent',
        percent: 89.4,
        resetsAt: NOW + 2 * 60 * 60 * 1000,
        used: 894,
        total: 1000
      },
      // Unlimited is flagged by the unit sentinel, not by the percentage.
      { id: 'pw', label: 'Weekly', kind: 'percent', percent: 0, unit: 'unlimited' },
      // A balance metric stamped unlimited is not a balance.
      { id: 'bx', label: 'Skip me', kind: 'balance', remaining: 0, unit: 'unlimited' },
      {
        id: 'b1',
        label: 'Balance',
        kind: 'balance',
        remaining: 12.346,
        unit: 'CNY',
        detail: [
          { label: 'Top up', value: 10 },
          { label: 'Grant', value: 2.346 }
        ]
      },
      { id: 'e1', label: 'Expiry', kind: 'expiry', expiresAt: NOW + 3 * DAY }
    ]
  },
  'alpha-3': { status: 'loading' },
  'beta-0': { status: 'error', error: 'HTTP 500' },
  'ghost-0': { status: 'ok', metrics: [] },
  'alpha-1': { status: 'ok', metrics: [{ id: 'x', label: 'Disabled', kind: 'percent', percent: 99 }] }
}
const cards = buildPlanCards(providers, accounts, results, PLAN_ATTENTION_PCT)
eq(cards.map((card) => card.key), ['alpha-0', 'alpha-3', 'beta-0'], 'only enabled + keyed accounts, in provider order')
eq(cards.map((card) => card.status), ['ok', 'loading', 'error'], 'result status is carried through')

const work = cards[0]
ok(work.providerId === 'alpha' && work.providerName === 'Alpha AI', 'provider identity is copied')
ok(work.label === 'work' && work.accountName === 'work', 'a label is trimmed and used as the account name')
ok(work.ordinal === 1, 'the first account is ordinal 1')
ok(work.taglineKey === 'usage.providers.alpha.tagline', 'the provider tagline key is available for filler text')
eq(work.windows.map((w) => w.id), ['p5', 'pw'], 'only percent metrics with a usable percent become windows')
ok(work.windows[0].label === '5h window' && work.windows[0].pct === 89.4, 'window label and raw percent survive')
ok(work.windows[0].used === 894 && work.windows[0].total === 1000, 'used/total survive')
ok(work.windows[0].resetsAt === NOW + 2 * 60 * 60 * 1000, 'resetsAt survives')
ok(work.windows[1].unlimited === true, 'the unlimited sentinel flags the window')
ok(work.windows[1].resetsAt === null && work.windows[1].used === null, 'missing window fields become null')
ok(work.balance !== null && work.balance.amount === 12.346 && work.balance.currency === 'CNY', 'the first usable balance wins')
eq(work.balance.details, [{ label: 'Top up', value: 10 }, { label: 'Grant', value: 2.346 }], 'balance detail rows survive in order')
ok(work.expiresAt === NOW + 3 * DAY, 'the first usable expiry timestamp survives')
ok(work.attention === false, '89.4% is below the 90 threshold')
ok(work.fetchedAt === NOW, 'fetchedAt is carried through')

const loading = cards[1]
ok(loading.ordinal === 4 && loading.accountName === 'personal', 'the index counts disabled/key-less accounts (same numbering as AccountsView)')
ok(loading.windows.length === 0 && loading.balance === null && loading.expiresAt === null, 'loading never invents data')

const failedCard = cards[2]
ok(failedCard.accountName === 'Beta Cloud 1', 'an unlabelled account falls back to "<provider> <ordinal>"')
ok(failedCard.error === 'HTTP 500', 'the provider error text survives')
ok(failedCard.windows.length === 0 && failedCard.balance === null && failedCard.expiresAt === null, 'error never invents data')

// ---- 2. non-ok / missing statuses ------------------------------------------------
const statusProviders = [{ id: 'gamma', name: 'Gamma' }]
const statusAccounts = [
  account('s0', 'gamma'),
  account('s1', 'gamma'),
  account('s2', 'gamma'),
  account('s3', 'gamma')
]
const statusResults = {
  'gamma-0': { status: 'loading' },
  'gamma-1': { status: 'unconfigured' },
  'gamma-2': { status: 'idle' },
  'gamma-3': {
    status: 'ok',
    metrics: [
      { id: 'bad', label: 'Bad percent', kind: 'percent', percent: Number.NaN },
      { id: 'b', label: 'Balance', kind: 'balance', remaining: 3, unit: 'USD' },
      { id: 'e', label: 'Expiry', kind: 'expiry' }
    ]
  }
}
const statusCards = buildPlanCards(statusProviders, statusAccounts, statusResults)
eq(statusCards.map((card) => card.status), ['loading', 'unconfigured', 'idle', 'ok'], 'unknown/missing results degrade to unconfigured')
const missing = buildPlanCards(statusProviders, statusAccounts, {})
eq(missing.map((card) => card.status), ['unconfigured', 'unconfigured', 'unconfigured', 'unconfigured'], 'an empty result map yields unconfigured cards')
const repaired = statusCards[3]
ok(repaired.windows.length === 0, 'a NaN percent is not turned into a window')
ok(repaired.balance !== null && repaired.balance.amount === 3, 'a usable balance still renders')
ok(repaired.expiresAt === null, 'an expiry without a timestamp is ignored')

// ---- 3. attention boundary -----------------------------------------------------
const attentionProvider = [{ id: 'att', name: 'Att' }]
const attentionAccounts = [account('a', 'att'), account('b', 'att')]
const attentionResults = {
  'att-0': { status: 'ok', metrics: [{ id: 'p', label: 'P', kind: 'percent', percent: 89 }] },
  'att-1': { status: 'ok', metrics: [{ id: 'p', label: 'P', kind: 'percent', percent: 90 }] }
}
const attentionCards = buildPlanCards(attentionProvider, attentionAccounts, attentionResults)
eq(attentionCards.map((card) => card.attention), [false, true], 'attention flips exactly at 90')
const customThreshold = buildPlanCards(attentionProvider, attentionAccounts, attentionResults, 50)
eq(customThreshold.map((card) => card.attention), [true, true], 'a caller-supplied threshold is honoured')
const badThreshold = buildPlanCards(attentionProvider, attentionAccounts, attentionResults, Number.NaN)
eq(badThreshold.map((card) => card.attention), [false, true], 'a non-finite threshold falls back to 90')

// ---- 4. unlimited balance is not a balance --------------------------------------
const unlimitedCards = buildPlanCards(
  [{ id: 'u', name: 'Unlimited' }],
  [account('u0', 'u')],
  {
    'u-0': {
      status: 'ok',
      metrics: [{ id: 'b', label: 'Balance', kind: 'balance', remaining: 0, unit: 'unlimited' }]
    }
  }
)
ok(unlimitedCards[0].balance === null, 'a balance metric stamped unlimited is skipped')
ok(unlimitedCards[0].windows.length === 0, 'a balance-only result has no windows')

// ---- 5. applyPlanOrder ---------------------------------------------------------
const orderCards = [{ key: 'a' }, { key: 'b' }, { key: 'c' }, { key: 'd' }]
eq(applyPlanOrder(orderCards, []).map((card) => card.key), ['a', 'b', 'c', 'd'], 'an empty order keeps the natural order')
eq(applyPlanOrder(orderCards, ['c', 'a']).map((card) => card.key), ['c', 'a', 'b', 'd'], 'known keys come first; unknown keys stay in natural order behind them')
eq(applyPlanOrder(orderCards, ['zzz', 'a']).map((card) => card.key), ['a', 'b', 'c', 'd'], 'an unknown persisted key is ignored')
eq(applyPlanOrder(orderCards, ['b', 'b', 'a']).map((card) => card.key), ['b', 'a', 'c', 'd'], 'a duplicated persisted key has one deterministic rank')
eq(applyPlanOrder(orderCards, ['d', 'c', 'b', 'a']).map((card) => card.key), ['d', 'c', 'b', 'a'], 'a full order is applied verbatim')
const original = orderCards.map((card) => card.key)
applyPlanOrder(orderCards, ['d', 'c', 'b', 'a'])
eq(orderCards.map((card) => card.key), original, 'applyPlanOrder does not mutate its input')

// ---- 6. mergeVisibleOrder ------------------------------------------------------
const full = ['a', 'b', 'c', 'd', 'e']
eq(
  mergeVisibleOrder(full, ['e', 'a', 'c']),
  ['e', 'b', 'a', 'd', 'c'],
  'a filtered drag reorders visible slots only; hidden cards keep their slots'
)
eq(
  mergeVisibleOrder(full, ['c', 'a']),
  ['c', 'b', 'a', 'd', 'e'],
  'a short visible order leaves the remaining slots untouched'
)
eq(
  mergeVisibleOrder(full, ['x', 'c', 'a']),
  ['c', 'b', 'a', 'd', 'e'],
  'a visible key not present in the full order is ignored'
)
eq(
  mergeVisibleOrder(full, ['c', 'c', 'a']),
  ['c', 'b', 'a', 'd', 'e'],
  'duplicate visible keys do not consume two slots'
)
eq(mergeVisibleOrder(full, []), full, 'an empty visible order is a no-op')
eq(mergeVisibleOrder([], ['a']), [], 'an empty full order stays empty')

// ---- 7. moveKey ----------------------------------------------------------------
eq(moveKey(['a', 'b', 'c', 'd'], 0, 2), ['b', 'c', 'a', 'd'], 'move forward')
eq(moveKey(['a', 'b', 'c', 'd'], 3, 0), ['d', 'a', 'b', 'c'], 'move to the front')
eq(moveKey(['a', 'b', 'c', 'd'], 1, 1), ['a', 'b', 'c', 'd'], 'same index is a no-op')
eq(moveKey(['a', 'b'], -1, 0), ['a', 'b'], 'a negative source is rejected')
eq(moveKey(['a', 'b'], 0, 2), ['a', 'b'], 'an out-of-range target is rejected')
eq(moveKey(['a', 'b'], 1.5, 0), ['a', 'b'], 'a non-integer index is rejected')
const moveSource = ['a', 'b']
const moved = moveKey(moveSource, 0, 1)
ok(moved !== moveSource, 'moveKey returns a new array')
eq(moveSource, ['a', 'b'], 'moveKey does not mutate its input')

// ---- 8. countdown --------------------------------------------------------------
eq(formatCountdown(null, NOW), { kind: 'none' }, 'missing resetsAt -> none')
eq(formatCountdown(0, NOW), { kind: 'none' }, 'zero resetsAt -> none')
eq(formatCountdown(Number.NaN, NOW), { kind: 'none' }, 'NaN resetsAt -> none')
eq(formatCountdown(NOW + 1, Number.NaN), { kind: 'none' }, 'a non-finite now -> none')
eq(formatCountdown(NOW, NOW), { kind: 'resetting' }, 'a timestamp equal to now is resetting')
eq(formatCountdown(NOW - 60_000, NOW), { kind: 'resetting' }, 'a past timestamp never goes negative')
eq(formatCountdown(NOW + 59_999, NOW), { kind: 'withinMinute' }, 'under a minute -> withinMinute')
eq(formatCountdown(NOW + 60_000, NOW), { kind: 'minutes', minutes: 1 }, 'one minute -> minutes')
eq(formatCountdown(NOW + 59 * 60_000, NOW), { kind: 'minutes', minutes: 59 }, '59 minutes stays in minutes')
eq(formatCountdown(NOW + 60 * 60_000, NOW), { kind: 'hoursMinutes', hours: 1, minutes: 0 }, 'one hour -> hoursMinutes')
eq(
  formatCountdown(NOW + (23 * 60 + 59) * 60_000, NOW),
  { kind: 'hoursMinutes', hours: 23, minutes: 59 },
  '23h59m stays in hoursMinutes'
)
eq(formatCountdown(NOW + 24 * 60 * 60_000, NOW), { kind: 'daysHours', days: 1, hours: 0 }, 'one day -> daysHours')
eq(
  formatCountdown(NOW + (49 * 60 + 30) * 60_000, NOW),
  { kind: 'daysHours', days: 2, hours: 1 },
  '49h30m -> 2 days 1 hour'
)
const countdownValues = [
  formatCountdown(NOW + 90 * 60_000, NOW),
  formatCountdown(NOW - 1, NOW),
  formatCountdown(NOW + 123 * 60_000, NOW)
].flatMap((value) => Object.values(value).filter((part) => typeof part === 'number'))
ok(countdownValues.every((value) => value >= 0), 'countdown values are never negative')

// ---- 9. expiry ----------------------------------------------------------------
eq(formatExpiry(null, NOW), { kind: 'none' }, 'missing expiresAt -> none')
eq(formatExpiry(Number.NaN, NOW), { kind: 'none' }, 'NaN expiresAt -> none')
eq(formatExpiry(NOW + 8 * DAY + 1000, NOW), { kind: 'inDays', days: 9, tone: 'foreground' }, 'more than a week is neutral')
eq(formatExpiry(NOW + 7 * DAY, NOW), { kind: 'inDays', days: 7, tone: 'warning' }, 'seven days is the warning window')
eq(formatExpiry(NOW + 60 * 60_000, NOW), { kind: 'inDays', days: 1, tone: 'warning' }, 'under a day still rounds up to 1')
eq(formatExpiry(NOW, NOW), { kind: 'today', tone: 'warning' }, 'now -> today')
eq(formatExpiry(NOW - DAY, NOW), { kind: 'overdue', days: 1, tone: 'danger' }, 'one day past -> overdue')
eq(formatExpiry(NOW - 2 * DAY, NOW), { kind: 'overdue', days: 2, tone: 'danger' }, 'two days past -> overdue 2')

// ---- 10. amount / symbol / compact helpers ------------------------------------
eq(formatAmount(12.344), '12.34', 'amounts round to two decimals')
eq(formatAmount(12.346), '12.35', 'amounts round up past the second decimal')
eq(formatAmount(1234.5), '1,234.5', 'thousands are grouped, trailing zeros trimmed')
eq(formatAmount(0), '0', 'zero renders as 0')
eq(formatAmount(-2.5), '-2.5', 'negative balances keep their sign')
eq(formatAmount(Number.NaN), '', 'non-finite amounts render as an empty string')
eq(currencySymbol('CNY'), '¥', 'CNY symbol')
eq(currencySymbol('usd'), '$', 'the currency lookup is case-insensitive')
eq(currencySymbol('HKD'), 'HK$', 'HKD symbol')
eq(currencySymbol('TWD'), 'NT$', 'TWD symbol')
eq(currencySymbol('EUR'), 'EUR ', 'unknown codes render as-is')
eq(currencySymbol('credits'), '', 'credits (NewAPI generic ¤) render no fiat symbol')
eq(formatCompactNumber(999), '999', 'small numbers stay whole')
eq(formatCompactNumber(1500), '2K', 'thousands are rounded (source parity)')
eq(formatCompactNumber(1_500_000), '1.5M', 'millions keep two decimals when needed')
eq(formatCompactNumber(2_000_000_000), '2B', 'billions keep two decimals when needed')
eq(formatCompactNumber(Number.NaN), '', 'non-finite compact values render as an empty string')

// ---- 11. workspace tab order and default -------------------------------------
{
  const src = readFileSync(new URL('../src/renderer/src/usage/UsageWorkspace.tsx', import.meta.url), 'utf8')
  const tabsBlock = src.slice(src.indexOf('const USAGE_TABS'), src.indexOf('export function UsageWorkspace'))
  eq(
    [...tabsBlock.matchAll(/value: '([a-z]+)'/g)].map((m) => m[1]),
    ['plans', 'accounts', 'trends', 'alerts', 'agents'],
    'USAGE_TABS puts plans first, followed by accounts'
  )
  ok(src.includes("useState<UsageTab>('plans')"), 'UsageWorkspace defaults to plans tab')
}

if (failed > 0) {
  console.error(`FAILED: ${failed} assertion(s)`)
  process.exit(1)
}
console.log('usage-plans: all assertions passed')
