/**
 * Subscription-card view model (P7b) self-test.
 *
 * Loads the TypeScript sources directly through Node's type stripping — no
 * bundle, no Electron, no network:
 *
 *   - `visibleSubscriptionCards` / `reorderSubscriptionCard` /
 *     `moveSubscriptionCard`: enabled filtering, saved order, hidden cards keep
 *     their slots, every bad index is a no-op;
 *   - `subscriptionCardStatus`: probing wins, exhaustion → danger, the 80% /
 *     20%-remaining attention bands, the 24h age cutoff, and an unavailable
 *     view never becoming `ok`;
 *   - the i18n mapping: window/balance label keys resolve to real dictionary
 *     entries, vendor-supplied names win, `hoursLabel`/`daysLabel` carry `{n}`,
 *     `http-*` carries `{status}` and an unknown reason degrades honestly;
 *   - the four dictionaries: identical key sets, no empty strings, and every
 *     window/balance key the summarizers can emit is present (this is the
 *     automated sweep — adding a vendor window without a translation fails
 *     here instead of rendering a raw key).
 *
 * Run: node tests/usage-subscriptions-view.mjs  (must exit 0)
 */
import {
  SUBSCRIPTION_CARDS,
  SUBSCRIPTION_CARD_KEYS,
  SUBSCRIPTION_CARD_KEYS as ALL_KEYS
} from '../src/shared/usage/subscriptionCards.ts'
import {
  summarizeCodexQuota,
  summarizeAntigravityQuota,
  summarizeClaudeQuota,
  summarizeGeminiQuota,
  summarizeGrokQuota,
  summarizeTraeQuota,
  summarizeKimiQuota,
  summarizeCursorQuota,
  summarizeCopilotQuota,
  summarizeSessionQuota,
  summarizeQoderQuota,
  summarizeFactoryQuota,
  summarizeDevinQuota,
  summarizeAmpQuota,
  summarizeOpendesignQuota,
  summarizeSubscriptionCard
} from '../src/shared/usage/subscriptionSummarizers.ts'
import {
  SUBSCRIPTION_ATTENTION_EXHAUSTED_PCT,
  SUBSCRIPTION_ATTENTION_PCT,
  SUBSCRIPTION_BALANCE_LABEL_KEYS,
  SUBSCRIPTION_NAMED_WINDOW_KEY,
  SUBSCRIPTION_REASON_KEYS,
  SUBSCRIPTION_SNAPSHOT_STALE_MS,
  SUBSCRIPTION_WINDOW_LABEL_KEYS,
  applyVisibleSubscriptionOrder,
  isManualCard,
  manualCredentialKind,
  moveSubscriptionCard,
  needsCredential,
  reorderSubscriptionCard,
  subscriptionBalanceLabel,
  subscriptionCardStatus,
  subscriptionReasonLabel,
  subscriptionDetailLabel,
  subscriptionReasonSlug,
  subscriptionWindowLabel,
  visibleSubscriptionCards
} from '../src/renderer/src/usage/subscriptionsViewModel.ts'
import zhCN from '../src/shared/i18n/dicts/zh-CN/usage.ts'
import zhTW from '../src/shared/i18n/dicts/zh-TW/usage.ts'
import en from '../src/shared/i18n/dicts/en/usage.ts'
import ja from '../src/shared/i18n/dicts/ja/usage.ts'
import { readFileSync } from 'node:fs'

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
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const DICTS = { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja }
const T = (key, vars) => {
  const raw = zhCN[key]
  if (raw === undefined) return key
  if (!vars) return raw
  return raw.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])))
}

const settingsOf = (enabled, order = []) => ({ enabled, order })

// ---- 1. visible cards ----------------------------------------------------------
console.log('[visible] enabled filtering + saved order')
{
  const all = [...SUBSCRIPTION_CARD_KEYS]
  eq(visibleSubscriptionCards(settingsOf([])).length, 0, 'nothing enabled yields no visible card')

  const firstThree = all.slice(0, 3)
  const visible = visibleSubscriptionCards(settingsOf(firstThree))
  eq(visible.map((c) => c.key), firstThree, 'an empty order keeps registry order')

  const reversed = [...firstThree].reverse()
  const saved = visibleSubscriptionCards(settingsOf(firstThree, reversed))
  eq(saved.map((c) => c.key), reversed, 'the saved order wins over registry order')

  const withHidden = visibleSubscriptionCards(settingsOf(firstThree, [all[5], all[0]]))
  eq(
    withHidden.map((c) => c.key),
    [all[0], ...firstThree.filter((k) => k !== all[0])],
    'saved keys first, remaining enabled keys appended in registry order'
  )

  const junk = visibleSubscriptionCards(settingsOf(['nope', ...firstThree, firstThree[0]]))
  eq(junk.map((c) => c.key), firstThree, 'unknown / duplicate enabled keys are dropped')

  ok(
    visibleSubscriptionCards(settingsOf(all)).length === SUBSCRIPTION_CARDS.length,
    'every card can be enabled at once'
  )
  ok(ALL_KEYS.length === 25, 'the registry really is 25 cards')
}

// ---- 2. drag / keyboard reorder ------------------------------------------------
console.log('[order] drag + keyboard move, hidden slots untouched')
{
  const enabled = ['codex', 'claude', 'gemini']
  const hidden = ['cursor', 'copilot']
  // Full order with hidden cards interleaved between the visible ones.
  const order = ['codex', 'cursor', 'claude', 'copilot', 'gemini']
  const settings = settingsOf(enabled, order)

  const dragged = reorderSubscriptionCard(settings, 'gemini', 'codex')
  // The merge returns the FULL order (every registry card), with the visible
  // ones taking their new slots and hidden ones staying put.
  eq(dragged.slice(0, 5), ['gemini', 'cursor', 'codex', 'copilot', 'claude'], 'drop on the first card moves it to the front')
  ok(dragged.length === ALL_KEYS.length, 'the merged order still lists every card')

  const merged = visibleSubscriptionCards({ enabled, order: dragged })
  eq(merged.map((c) => c.key), ['gemini', 'codex', 'claude'], 'the visible grid follows the merged order')

  const hiddenSlots = dragged.filter((key) => hidden.includes(key))
  eq(hiddenSlots, ['cursor', 'copilot'], 'hidden cards keep their relative order')

  const same = reorderSubscriptionCard(settings, 'codex', 'codex')
  eq(same, order, 'dropping a card on itself is a no-op')

  const unknown = reorderSubscriptionCard(settings, 'amp', 'codex')
  eq(unknown, order, 'an unknown source key is a no-op')

  // moveSubscriptionCard boundaries
  eq(moveSubscriptionCard(settings, 'codex', -1), order, 'moving the first card up does nothing')
  eq(moveSubscriptionCard(settings, 'gemini', 1), order, 'moving the last card down does nothing')
  eq(moveSubscriptionCard(settings, 'codex', 0), order, 'delta 0 does nothing')
  eq(moveSubscriptionCard(settings, 'codex', 1.5), order, 'a non-integer delta does nothing')
  eq(moveSubscriptionCard(settings, 'amp', 1), order, 'a card that is not visible does nothing')

  const down = moveSubscriptionCard(settings, 'codex', 1)
  eq(visibleSubscriptionCards({ enabled, order: down }).map((c) => c.key), ['claude', 'codex', 'gemini'], 'move down swaps neighbours')

  const up = moveSubscriptionCard(settings, 'gemini', -1)
  eq(visibleSubscriptionCards({ enabled, order: up }).map((c) => c.key), ['codex', 'gemini', 'claude'], 'move up swaps neighbours')

  // A newly enabled card has no saved slot yet; merging must append it after
  // the last visible slot instead of dropping it.
  const appended = applyVisibleSubscriptionOrder(settings, ['claude', 'gemini', 'codex', 'kimi'])
  eq(
    visibleSubscriptionCards({ enabled: [...enabled, 'kimi'], order: appended }).map((c) => c.key),
    ['claude', 'gemini', 'codex', 'kimi'],
    'a freshly enabled card lands after the last visible card'
  )
  ok(
    appended.filter((key) => hidden.includes(key)).length === 2,
    'appending a new card does not drop hidden slots'
  )
}

// ---- 3. status derivation ------------------------------------------------------
console.log('[status] probing / exhaustion / attention bands / staleness')
{
  const view = (windows, balances = [], extra = {}) => ({
    available: true,
    reason: null,
    plan: null,
    windows,
    balances,
    resetCredits: null,
    expiresAt: null,
    detail: null,
    installed: null,
    stale: false,
    ...extra
  })
  const win = (percent, remaining = false) => ({
    id: 'w',
    labelKey: 'weekly',
    percent,
    resetsAt: null,
    ...(remaining ? { remaining: true } : {})
  })

  const fresh = subscriptionCardStatus(view([win(10)]), NOW - MINUTE, false, NOW)
  eq(fresh.status, 'ok', 'a low reading is ok')
  ok(fresh.attention === false && fresh.stale === false, 'a low fresh reading is neither attention nor stale')

  const high = subscriptionCardStatus(view([win(SUBSCRIPTION_ATTENTION_PCT)]), NOW, false, NOW)
  eq(high.status, 'warning', `exactly ${SUBSCRIPTION_ATTENTION_PCT}% used is a warning`)
  ok(high.attention === true, 'the attention flag is set at the boundary')

  const under = subscriptionCardStatus(view([win(SUBSCRIPTION_ATTENTION_PCT - 1)]), NOW, false, NOW)
  eq(under.status, 'ok', 'one point under the threshold is ok')

  const spent = subscriptionCardStatus(view([win(100)]), NOW, false, NOW)
  eq(spent.status, 'danger', '100% used is danger')

  // Antigravity reports REMAINING, so its bands invert.
  const lowRemaining = subscriptionCardStatus(
    view([win(SUBSCRIPTION_ATTENTION_EXHAUSTED_PCT, true)]),
    NOW,
    false,
    NOW
  )
  eq(lowRemaining.status, 'warning', `a remaining reading at ${SUBSCRIPTION_ATTENTION_EXHAUSTED_PCT}% is a warning`)
  const noRemaining = subscriptionCardStatus(view([win(0, true)]), NOW, false, NOW)
  eq(noRemaining.status, 'danger', '0% remaining is danger')

  const reached = subscriptionCardStatus(
    view([], [{ id: 'b', kind: 'spend-limit', labelKey: 'spendLimit', amount: 100, currency: null, reached: true }]),
    NOW,
    false,
    NOW
  )
  eq(reached.status, 'danger', 'a reached spend limit is danger')

  const probing = subscriptionCardStatus(view([win(100)]), NOW, true, NOW)
  eq(probing.status, 'probing', 'an in-flight probe wins over the stored verdict')

  const stale = subscriptionCardStatus(view([win(5)]), NOW - SUBSCRIPTION_SNAPSHOT_STALE_MS - 1, false, NOW)
  ok(stale.stale === true, 'a snapshot past the age cutoff is flagged stale')
  eq(
    subscriptionCardStatus(view([win(5)]), NOW - SUBSCRIPTION_SNAPSHOT_STALE_MS, false, NOW).stale,
    false,
    'exactly at the cutoff it is not yet stale'
  )

  // Not signed in: never a fabricated 0%.
  const missing = subscriptionCardStatus(null, null, false, NOW)
  eq(missing.status, 'unavailable', 'a card with no snapshot is unavailable')
  ok(missing.attention === false && missing.stale === false, 'and claims neither attention nor staleness')

  const failed = subscriptionCardStatus(
    { ...view([]), available: false, reason: 'no-auth' },
    NOW,
    false,
    NOW
  )
  eq(failed.status, 'unavailable', 'an unavailable view is never ok, even with a fresh timestamp')

  // Clock skew: a snapshot slightly in the future has no negative age.
  eq(
    subscriptionCardStatus(view([win(5)]), NOW + MINUTE, false, NOW).ageMs,
    0,
    'a future timestamp clamps the age to zero'
  )
  eq(subscriptionCardStatus(view([win(5)]), NOW, false, NOW).ageMs, 0, 'now has zero age')
}

// ---- 4. labels -----------------------------------------------------------------
console.log('[labels] window / balance / reason mapping')
{
  eq(subscriptionWindowLabel({ id: 'a', labelKey: 'weekly', percent: 0, resetsAt: null }).key, 'usage.subscriptions.window.weekly', 'a known label key maps under window.*')

  const hours = subscriptionWindowLabel({ id: 'a', labelKey: 'hoursLabel', labelValue: 5, percent: 0, resetsAt: null })
  eq(hours.key, 'usage.subscriptions.window.hoursLabel', 'hoursLabel keeps its own key')
  eq(hours.vars, { n: 5 }, 'and carries {n}')

  const days = subscriptionWindowLabel({ id: 'a', labelKey: 'daysLabel', labelValue: 30, percent: 0, resetsAt: null })
  eq(days.vars, { n: 30 }, 'daysLabel carries {n} too')

  const named = subscriptionWindowLabel({
    id: 'a',
    labelKey: 'scoped',
    labelText: 'Claude Opus 4',
    percent: 0,
    resetsAt: null
  })
  eq(named.key, SUBSCRIPTION_NAMED_WINDOW_KEY, 'vendor text wins over the generic key')
  eq(named.vars, { name: 'Claude Opus 4' }, 'and rides as {name}')

  eq(T(named.key, named.vars), 'Claude Opus 4', 'the named window renders as the vendor name')

  eq(
    subscriptionWindowLabel({ id: 'a', labelKey: 'bogus', percent: 0, resetsAt: null }).key,
    'usage.subscriptions.window.other',
    'an unknown label key degrades to window.other'
  )

  eq(subscriptionBalanceLabel({ id: 'b', kind: 'credits', labelKey: 'credits', amount: 1, currency: 'USD' }), 'usage.subscriptions.balance.credits', 'balance keys map under balance.*')
  eq(
    subscriptionBalanceLabel({ id: 'b', kind: 'credits', labelKey: 'bogus', amount: 1, currency: null }),
    'usage.subscriptions.balance.other',
    'an unknown balance key degrades to balance.other'
  )

  const http = subscriptionReasonLabel('http-429')
  eq(http.key, 'usage.subscriptions.reason.http', 'http-<status> maps to the shared http key')
  eq(http.vars, { status: '429' }, 'with {status}')
  ok(T(http.key, http.vars).includes('429'), 'the status reaches the rendered text')

  eq(subscriptionReasonLabel('no-auth').key, 'usage.subscriptions.reason.no-auth', 'a slug maps directly')
  eq(subscriptionReasonLabel('  REAUTH  ').key, 'usage.subscriptions.reason.reauth', 'slugs are case/space tolerant')

  const unknown = subscriptionReasonLabel('something-new')
  eq(unknown.key, 'usage.subscriptions.reason.unknown', 'an unknown reason degrades honestly')
  eq(unknown.vars, { reason: 'something-new' }, 'and echoes the raw text')

  eq(subscriptionReasonLabel(null).key, 'usage.subscriptions.reason.unavailable', 'a null reason is "unavailable"')
  eq(subscriptionReasonSlug('http-500'), 'http', 'http slugs collapse to one key')

  // Distinguish a KNOWN diagnostic slug (translated) from free text (verbatim).
  const knownDetail = subscriptionDetailLabel('wrong-console')
  eq(knownDetail?.key, 'usage.subscriptions.reason.wrong-console', 'a known diagnostic slug is translated')
  ok(T(knownDetail.key) !== knownDetail.key, 'and the translation really exists')
  eq(subscriptionDetailLabel('2 of 3 buckets'), null, 'free-text diagnostics are not translated')
  eq(subscriptionDetailLabel(null), null, 'a missing diagnostic has no label')
  eq(subscriptionReasonSlug(''), null, 'an empty reason has no slug')
}

// ---- 5. manual cards -----------------------------------------------------------
console.log('[manual] credential cards')
{
  const manual = SUBSCRIPTION_CARDS.filter((c) => isManualCard(c.key)).map((c) => c.key)
  eq(manual, ['opendesign', 'alibaba', 'qwen', 'alitoken'], 'the four manual cards are recognised')
  eq(manualCredentialKind('opendesign'), 'cookie', 'opendesign takes a cookie')
  eq(manualCredentialKind('alibaba'), 'curl', 'alibaba takes a cURL command')
  eq(manualCredentialKind('codex'), null, 'a local-login card takes nothing')
  ok(needsCredential('qwen', {}), 'a manual card with no stored credential needs one')
  ok(!needsCredential('qwen', { qwen: true }), 'a stored credential satisfies it')
  ok(!needsCredential('codex', {}), 'a local-login card never needs a pasted credential')
}

// ---- 6. the i18n sweep ---------------------------------------------------------
console.log('[i18n] every summarizer labelKey has a translation')
{
  const keysets = Object.fromEntries(
    Object.entries(DICTS).map(([lang, dict]) => [lang, new Set(Object.keys(dict))])
  )
  const base = keysets['zh-CN']
  for (const lang of ['zh-TW', 'en', 'ja']) {
    const missing = [...base].filter((key) => !keysets[lang].has(key)).sort()
    const extra = [...keysets[lang]].filter((key) => !base.has(key)).sort()
    ok(
      missing.length === 0 && extra.length === 0,
      `${lang} has the exact zh-CN key set${missing.length || extra.length ? ` (missing: ${missing.join(',')} extra: ${extra.join(',')})` : ''}`
    )
  }

  const subKeys = [...base].filter((key) => key.startsWith('usage.subscriptions.'))
  ok(subKeys.length >= 150, `the subscription section is populated (${subKeys.length} keys)`)
  for (const lang of ['zh-TW', 'en', 'ja']) {
    const empty = subKeys.filter((key) => (DICTS[lang][key] ?? '').trim() === '')
    ok(empty.length === 0, `${lang} has no empty subscription strings${empty.length ? ` (${empty.join(',')})` : ''}`)
  }

  // Automated sweep #1: the summarizer source's OWN label literals must all be
  // in the lists this module maps (a new vendor window fails here instead of
  // rendering a raw key).
  const source = readFileSync(
    new URL('../src/shared/usage/subscriptionSummarizers.ts', import.meta.url),
    'utf8'
  )
  const literals = new Set()
  for (const match of source.matchAll(/labelKey: '([^']+)'/g)) literals.add(match[1])
  const windowOrBalance = new Set([...SUBSCRIPTION_WINDOW_LABEL_KEYS, ...SUBSCRIPTION_BALANCE_LABEL_KEYS])
  const unlisted = [...literals].filter((key) => !windowOrBalance.has(key)).sort()
  eq(unlisted, [], 'every literal labelKey in the summarizers is in the mapping lists')

  const missingWindows = [...literals]
    .filter((key) => SUBSCRIPTION_WINDOW_LABEL_KEYS.includes(key) || key === 'credits')
    .filter((key) => !base.has(`usage.subscriptions.window.${key}`) && !base.has(`usage.subscriptions.balance.${key}`))
  eq(missingWindows, [], 'and every one of those literals has a dictionary entry')

  // Automated sweep #2: the window-id tables are the other source of keys
  // (`labelKey: w.id`), so their members must be translated too.
  const idTables = ['SESSION_WINDOW_IDS', 'FACTORY_IDS', 'DEVIN_IDS', 'AMP_IDS', 'KIMI_IDS']
  const idKeys = new Set()
  for (const name of idTables) {
    const at = source.indexOf(name)
    if (at < 0) continue
    const slice = source.slice(at, at + 1200)
    const body = slice.slice(slice.indexOf('[') === -1 ? 0 : slice.indexOf('['), slice.indexOf(']') + 1)
    for (const match of body.matchAll(/'([A-Za-z0-9]+)'/g)) idKeys.add(match[1])
  }
  const untranslatedIds = [...idKeys]
    .filter((key) => !['fiveHour', 'weekly', 'monthly', 'other'].includes(key))
    .filter((key) => !SUBSCRIPTION_WINDOW_LABEL_KEYS.includes(key))
    .sort()
  eq(untranslatedIds, [], 'every window id table lists mapped keys')

  const missingBalances = SUBSCRIPTION_BALANCE_LABEL_KEYS.filter(
    (key) => !base.has(`usage.subscriptions.balance.${key}`)
  )
  eq(missingBalances, [], 'every balance label key has a dictionary entry')

  const missingReasons = SUBSCRIPTION_REASON_KEYS.filter(
    (key) => !base.has(`usage.subscriptions.reason.${key}`)
  )
  eq(missingReasons, [], 'every probe reason has a dictionary entry')

  for (const lang of ['zh-TW', 'en', 'ja']) {
    const missing = SUBSCRIPTION_WINDOW_LABEL_KEYS.filter(
      (key) => !keysets[lang].has(`usage.subscriptions.window.${key}`)
    )
    eq(missing, [], `${lang} covers every window label key`)
  }

  // The literal lists must not go stale: every literal the summarizer emits is
  // in the list used by this sweep.
  ok(
    SUBSCRIPTION_WINDOW_LABEL_KEYS.includes('rolling') &&
      SUBSCRIPTION_WINDOW_LABEL_KEYS.includes('ampSubscriptionOrb'),
    'the window list spans the Codex length keys and the Amp meters'
  )
  ok(
    !SUBSCRIPTION_BALANCE_LABEL_KEYS.includes('spendLimitPercent'),
    'the balance list holds only real keys'
  )
}

// ---- 7. end to end: summarize → label → status --------------------------------
console.log('[e2e] real payloads paint a translated, honest card')
{
  const codex = summarizeCodexQuota({
    available: true,
    body: JSON.stringify({
      plan_type: 'pro',
      rate_limit: {
        primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: NOW + HOUR },
        secondary_window: { used_percent: 96, limit_window_seconds: 604800, reset_at: NOW + 5 * HOUR }
      },
      rate_limit_reset_credits: { available_count: 2, expiresAtMs: NOW + 30 * 24 * HOUR }
    })
  })
  const codexView = summarizeSubscriptionCard('codex', {
    available: true,
    body: JSON.stringify({
      plan_type: 'pro',
      rate_limit: {
        primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: NOW + HOUR },
        secondary_window: { used_percent: 96, limit_window_seconds: 604800, reset_at: NOW + 5 * HOUR }
      },
      rate_limit_reset_credits: { available_count: 2, expiresAtMs: NOW + 30 * 24 * HOUR }
    })
  })
  ok(codex.available, 'the codex payload is available')
  eq(codexView.windows.map((w) => w.labelKey), ['rolling', 'weekly'], 'window lengths map to rolling + weekly')
  for (const win of codexView.windows) {
    const label = subscriptionWindowLabel(win)
    ok(base_has(label.key), `codex window label ${label.key} is translated`)
  }
  const codexStatus = subscriptionCardStatus(codexView, NOW, false, NOW)
  eq(codexStatus.status, 'warning', 'the 96% weekly window is a warning')
  ok(codexStatus.attention === true, 'and raises attention')
  eq(codexView.plan, 'pro', 'the plan label rides through')
  eq(codexView.resetCredits, { count: 2, expiresAt: NOW + 30 * 24 * HOUR }, 'banked resets survive')

  const claudeView = summarizeSubscriptionCard('claude', {
    available: true,
    body: JSON.stringify({
      five_hour: { utilization: 20, resets_at: new Date(NOW + HOUR).toISOString() },
      limits: [{ kind: 'weekly', percent: 55, scope: { model: { display_name: 'Opus 4' } } }]
    })
  })
  const scoped = claudeView.windows.find((w) => w.labelText === 'Opus 4')
  ok(scoped !== undefined, 'the scoped limit keeps its vendor name')
  eq(subscriptionWindowLabel(scoped).vars, { name: 'Opus 4' }, 'and renders through the named key')

  const antigravityView = summarizeSubscriptionCard('antigravity-ide', {
    available: true,
    installed: false,
    body: JSON.stringify({
      groups: [
        {
          displayName: 'Gemini',
          buckets: [
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.1, resetTime: new Date(NOW + HOUR).toISOString() }
          ]
        }
      ]
    })
  })
  eq(antigravityView.installed, false, 'a removed client is reported')
  ok(
    antigravityView.windows.every((w) => w.remaining === true),
    'Antigravity windows carry the remaining flag'
  )
  eq(subscriptionCardStatus(antigravityView, NOW, false, NOW).status, 'warning', '10% left is a warning')

  const noAuthView = summarizeSubscriptionCard('codex', { available: false, reason: 'no-auth-file' })
  eq(subscriptionCardStatus(noAuthView, null, false, NOW).status, 'unavailable', 'a missing login file is unavailable')
  const reasonLabel = subscriptionReasonLabel(noAuthView.reason)
  ok(base_has(reasonLabel.key), `the reason ${reasonLabel.key} is translated`)
  ok(
    !T(reasonLabel.key).includes('%'),
    'the unavailable note is a sentence, not a fabricated percentage'
  )

  // Every summarizer family, driven by an empty payload, must still produce a
  // label the dictionary knows about.
  const families = {
    codex: () =>
      summarizeSubscriptionCard('codex', {
        available: true,
        body: JSON.stringify({
          rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 0 } }
        })
      }),
    claude: () => summarizeSubscriptionCard('claude', { available: true, body: JSON.stringify({ five_hour: { utilization: 1 } }) }),
    gemini: () =>
      summarizeSubscriptionCard('gemini', {
        available: true,
        body: JSON.stringify({ buckets: [{ modelId: 'gemini-2.5-flash', remainingFraction: 0.5 }] })
      }),
    grok: () => summarizeSubscriptionCard('grok', { available: true, body: JSON.stringify({ percent: 30 }) }),
    trae: () =>
      summarizeSubscriptionCard('trae', {
        available: true,
        body: JSON.stringify({ percent: 30, consumed: 3, total: 10 })
      }),
    kimi: () =>
      summarizeSubscriptionCard('kimi', {
        available: true,
        body: JSON.stringify({ windows: [{ id: 'weekly', percent: 20 }] })
      }),
    cursor: () =>
      summarizeSubscriptionCard('cursor', {
        available: true,
        body: JSON.stringify({ planUsage: { totalPercentUsed: 40 } })
      }),
    copilot: () =>
      summarizeSubscriptionCard('copilot', {
        available: true,
        body: JSON.stringify({ quota_snapshots: { premium_interactions: { percent_remaining: 70 } } })
      }),
    cline: () =>
      summarizeSubscriptionCard('cline', {
        available: true,
        body: JSON.stringify({ windows: [{ id: 'clineWeekly', percent: 10 }] })
      }),
    qoder: () => summarizeSubscriptionCard('qoder', { available: true, body: JSON.stringify({ percent: 10 }) }),
    factory: () =>
      summarizeSubscriptionCard('factory', {
        available: true,
        body: JSON.stringify({ windows: [{ id: 'factoryWeekly', percent: 10 }] })
      }),
    devin: () =>
      summarizeSubscriptionCard('devin', {
        available: true,
        body: JSON.stringify({ windows: [{ id: 'devinDaily', percent: 10 }] })
      }),
    amp: () =>
      summarizeSubscriptionCard('amp', {
        available: true,
        body: JSON.stringify({ windows: [{ id: 'ampFree', percent: 10 }] })
      }),
    opendesign: () =>
      summarizeSubscriptionCard('opendesign', {
        available: true,
        body: JSON.stringify({ windows: [{ id: 'weekly', percent: 10 }], walletUsd: 3 })
      })
  }
  const missingLabels = []
  for (const [name, make] of Object.entries(families)) {
    const view = make()
    ok(view.available === true, `${name}: the minimal payload is available`)
    for (const win of view.windows) {
      const label = subscriptionWindowLabel(win)
      if (!base_has(label.key)) missingLabels.push(`${name}:${label.key}`)
    }
    for (const balance of view.balances) {
      const key = subscriptionBalanceLabel(balance)
      if (!base_has(key)) missingLabels.push(`${name}:${key}`)
    }
  }
  eq(missingLabels, [], 'every family paints a translated label')

  // The unused-import guard: these exports stay exercised so a rename fails here.
  ok(typeof summarizeClaudeQuota === 'function' && typeof summarizeGeminiQuota === 'function', 'summarizer exports are intact')
  ok(typeof summarizeGrokQuota === 'function' && typeof summarizeTraeQuota === 'function', 'summarizer exports are intact (2)')
  ok(typeof summarizeKimiQuota === 'function' && typeof summarizeCursorQuota === 'function', 'summarizer exports are intact (3)')
  ok(typeof summarizeCopilotQuota === 'function' && typeof summarizeSessionQuota === 'function', 'summarizer exports are intact (4)')
  ok(typeof summarizeQoderQuota === 'function' && typeof summarizeFactoryQuota === 'function', 'summarizer exports are intact (5)')
  ok(typeof summarizeDevinQuota === 'function' && typeof summarizeAmpQuota === 'function', 'summarizer exports are intact (6)')
  ok(typeof summarizeOpendesignQuota === 'function', 'summarizer exports are intact (7)')
  ok(typeof summarizeAntigravityQuota === 'function', 'summarizer exports are intact (8)')
}

function base_has(key) {
  return Object.prototype.hasOwnProperty.call(zhCN, key)
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nall subscription view-model checks passed')
