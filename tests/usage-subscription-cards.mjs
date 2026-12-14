/**
 * Subscription cards, summarizers and alert normalization (P7a), driven through
 * Node's native type stripping — no bundle, no Electron, no network:
 *
 *   - the 25-card registry: unique keys, the four experimental cards stay out of
 *     the upgrade default;
 *   - ordering helpers: `applySubscriptionOrder` / `mergeSubscriptionOrder`
 *     (saved-first, hidden slots untouched, unknown keys dropped);
 *   - settings sanitizing (explicit empty list honoured, junk filtered);
 *   - every summarizer family: normal / boundary / malformed payloads, and the
 *     canonical view the P7b cards paint;
 *   - `subscriptionAlertSources`: 24h age cutoff, Antigravity's three slots
 *     collapsing into one source, disabled cards silent, Qoder skipped;
 *   - an end-to-end run through the REAL `deriveAlerts`, producing real
 *     `high-usage` / `window-reset` rows.
 *
 * Run: node tests/usage-subscription-cards.mjs  (must exit 0)
 */
import {
  ANTIGRAVITY_FLAVOURS,
  DEFAULT_ENABLED_SUBSCRIPTIONS,
  MANUAL_CREDENTIAL_CARDS,
  SUBSCRIPTION_CARDS,
  applySubscriptionOrder,
  isKnownSubscriptionKey,
  isManualCredentialCard,
  mergeSubscriptionOrder,
  sanitizeSubscriptionKeys,
  sanitizeSubscriptionSettings
} from '../src/shared/usage/subscriptionCards.ts'
import {
  summarizeAmpQuota,
  summarizeAntigravityQuota,
  summarizeClaudeQuota,
  summarizeCodexQuota,
  summarizeCopilotQuota,
  summarizeCursorQuota,
  summarizeDevinQuota,
  summarizeFactoryQuota,
  summarizeGeminiQuota,
  summarizeGrokQuota,
  summarizeKimiQuota,
  summarizeOpendesignQuota,
  summarizeQoderQuota,
  summarizeSessionQuota,
  summarizeSubscriptionCard,
  summarizeTraeQuota
} from '../src/shared/usage/subscriptionSummarizers.ts'
import {
  SNAPSHOT_MAX_AGE_MS,
  subscriptionAlertSources,
  subscriptionWindowLabel
} from '../src/shared/usage/subscriptionAlerts.ts'
import {
  DEFAULT_USAGE_ALERT_THRESHOLDS,
  deriveAlerts
} from '../src/shared/usage/alerts.ts'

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

const NOW = Date.parse('2026-12-14T12:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const body = (value) => ({ available: true, body: JSON.stringify(value) })
const iso = (ms) => new Date(ms).toISOString()

// ---- 1. registry ---------------------------------------------------------------
console.log('registry:')
eq(SUBSCRIPTION_CARDS.length, 25, '25 cards are registered')
{
  const keys = SUBSCRIPTION_CARDS.map((card) => card.key)
  eq(new Set(keys).size, keys.length, 'every card key is unique')
  ok(
    keys.every((key) => typeof key === 'string' && /^[a-z0-9-]{1,40}$/.test(key)),
    'card keys are snapshot-slot safe (lowercase, digits, dashes)'
  )
  const groups = new Set(SUBSCRIPTION_CARDS.map((card) => card.group))
  eq([...groups].sort(), ['console', 'local', 'plan'], 'only the three declared groups exist')
  const experimental = SUBSCRIPTION_CARDS.filter((card) => card.experimental === true).map((c) => c.key)
  eq(experimental, ['opendesign', 'alibaba', 'qwen', 'alitoken'], 'exactly the four opt-in console cards are experimental')
  ok(
    experimental.every((key) => !DEFAULT_ENABLED_SUBSCRIPTIONS.includes(key)),
    'no experimental card is enabled by default'
  )
  eq(DEFAULT_ENABLED_SUBSCRIPTIONS.length, 21, 'the upgrade default is the 21 non-experimental cards')
  eq(
    Object.values(ANTIGRAVITY_FLAVOURS).map((f) => f.key),
    ['antigravity-ide', 'antigravity', 'antigravity-cli'],
    'the three Antigravity flavours share one naming table with the probes'
  )
  ok(
    Object.values(ANTIGRAVITY_FLAVOURS).every((f) => isKnownSubscriptionKey(f.key)),
    'each Antigravity flavour key is a registered card'
  )
  eq([...MANUAL_CREDENTIAL_CARDS], ['opendesign', 'alibaba', 'qwen', 'alitoken'], 'the manual-credential set matches the experimental set')
  ok(isKnownSubscriptionKey('codex') && !isKnownSubscriptionKey('nope') && !isKnownSubscriptionKey(42), 'isKnownSubscriptionKey narrows strings only')
  ok(isManualCredentialCard('qwen') && !isManualCredentialCard('codex'), 'isManualCredentialCard narrows to the pasted-credential cards')
}

// ---- 2. ordering ---------------------------------------------------------------
console.log('ordering:')
{
  eq(
    applySubscriptionOrder([]).slice(0, 3),
    ['codex', 'claude', 'gemini'],
    'an empty saved order falls back to registry order'
  )
  eq(
    applySubscriptionOrder(['kimi', 'codex']).slice(0, 3),
    ['kimi', 'codex', 'claude'],
    'saved keys lead in their saved order, the rest follow in registry order'
  )
  eq(applySubscriptionOrder(['kimi', 'codex']).length, 25, 'every card appears exactly once')
  eq(
    applySubscriptionOrder(['codex', 'codex', 'bogus', 'claude']).slice(0, 3),
    ['codex', 'claude', 'gemini'],
    'duplicate and unknown saved keys are dropped'
  )

  const base = applySubscriptionOrder(['codex', 'claude', 'gemini', 'grok'])
  eq(base.slice(0, 4), ['codex', 'claude', 'gemini', 'grok'], 'base order honours the saved list')

  const swapped = mergeSubscriptionOrder(['gemini', 'codex', 'claude', 'grok'], base)
  eq(swapped.slice(0, 4), ['gemini', 'codex', 'claude', 'grok'], 'a reordered visible list rewrites only its own slots')

  // A hidden card sits between two visible ones: its slot must not move.
  const withHidden = ['codex', 'trae', 'claude', 'gemini']
  const hiddenBase = applySubscriptionOrder(withHidden)
  const hiddenMerged = mergeSubscriptionOrder(['claude', 'codex', 'gemini'], hiddenBase)
  eq(hiddenMerged[1], 'trae', 'a card outside the visible list keeps its slot')
  eq([hiddenMerged[0], hiddenMerged[2], hiddenMerged[3]], ['claude', 'codex', 'gemini'], 'the visible cards take the visible slots')

  // A visible list of ONE card only rewrites that card's slot: every other slot,
  // hidden or not, stays exactly where it was.
  const short = mergeSubscriptionOrder(['gemini'], hiddenBase)
  eq(short, hiddenBase, "a single-card visible list rewrites only that card's slot")
  eq(short.length, 25, 'a short visible list never drops cards')

  const unknown = mergeSubscriptionOrder(['nope', 'gemini', 'gemini'], hiddenBase)
  eq(unknown, hiddenBase, 'unknown/duplicate visible keys are ignored before slot assignment')

  const appended = mergeSubscriptionOrder(['codex', 'factory'], applySubscriptionOrder(['codex']))
  ok(appended.indexOf('factory') > appended.indexOf('codex'), 'a newly visible card lands after the last visible slot')
}

// ---- 3. settings sanitizing ----------------------------------------------------
console.log('settings:')
{
  eq(
    sanitizeSubscriptionSettings(undefined).enabled,
    [...DEFAULT_ENABLED_SUBSCRIPTIONS],
    'a missing enabled list falls back to the upgrade default'
  )
  eq(sanitizeSubscriptionSettings({ enabled: [] }).enabled, [], 'an explicit empty list is honoured (not re-defaulted)')
  eq(
    sanitizeSubscriptionSettings({ enabled: ['codex', 'codex', 'nope', 7] }).enabled,
    ['codex'],
    'unknown keys and duplicates are dropped'
  )
  eq(
    sanitizeSubscriptionSettings({ order: ['kimi'] }).order,
    ['kimi'],
    'the order list is sanitized the same way'
  )
  eq(
    sanitizeSubscriptionSettings({ credentials: { opendesign: true, alibaba: 'yes', bogus: true } }).credentials,
    { opendesign: true },
    'the credential map only accepts presence flags for known manual cards'
  )
  eq(sanitizeSubscriptionKeys(['a'.repeat(200)]), [], 'an over-long key is rejected')
  eq(
    sanitizeSubscriptionKeys(Array.from({ length: 200 }, (_, i) => `codex`)).length,
    1,
    'the list stays deduplicated regardless of input size'
  )
}

// ---- 4. summarizers ------------------------------------------------------------
console.log('summarizers:')

// Codex
{
  const vm = summarizeCodexQuota(
    body({
      plan_type: 'plus',
      credits: { unlimited: false, balance: 12.5 },
      spend_control: { reached: false, individual_limit: { used_percent: 40 } },
      rate_limit: {
        primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: NOW + 2 * HOUR },
        secondary_window: { used_percent: 88, limit_window_seconds: 604800, reset_at: NOW + 3 * DAY }
      },
      rate_limit_reset_credits: { available_count: 3, expiresAtMs: NOW + 10 * DAY }
    })
  )
  ok(vm.available, 'codex: a two-window payload is available')
  eq(vm.plan, 'plus', 'codex: the plan id is passed through')
  eq([vm.primary?.percent, vm.secondary?.percent], [42, 88], 'codex: both windows parse their used percentage')
  eq(vm.resetCredits, 3, 'codex: banked reset credits are kept')
  eq(vm.resetCreditsExpiry, NOW + 10 * DAY, 'codex: the companion expiry is kept')
  eq(vm.individualLimit, { percent: 40, reached: false }, 'codex: the spend cap is read from its parent object')

  const isoReset = summarizeCodexQuota(
    body({
      rate_limit: { primary_window: { usedPercent: 5, limitWindowSeconds: 2592000, resetAt: iso(NOW + DAY) } }
    })
  )
  eq(isoReset.primary?.resetsAt, NOW + DAY, 'codex: camelCase spellings and an ISO reset stamp are accepted')
  eq(
    summarizeCodexQuota({ available: false, reason: 'no-chatgpt-auth' }).reason,
    'no-chatgpt-auth',
    'codex: an unavailable probe keeps its reason'
  )
  eq(summarizeCodexQuota({ available: true, body: '{' }).reason, 'malformed-body', 'codex: unparsable JSON is malformed-body')
  eq(summarizeCodexQuota(body({ rate_limit: {} })).available, false, 'codex: a payload with no window is not a reading')

  const view = summarizeSubscriptionCard(
    'codex',
    body({
      plan_type: 'pro',
      rate_limit: { primary_window: { used_percent: 91, limit_window_seconds: 18000, reset_at: NOW + HOUR } }
    })
  )
  ok(view.available, 'codex view: available')
  eq(view.windows[0]?.labelKey, 'rolling', 'codex view: a 5h window maps to the rolling label key')
  eq(view.windows[0]?.percent, 91, 'codex view: the percentage survives')
  const monthly = summarizeSubscriptionCard(
    'codex',
    body({ rate_limit: { secondary_window: { used_percent: 10, limit_window_seconds: 7200 } } })
  )
  eq(monthly.windows[0]?.labelKey, 'hoursLabel', 'codex view: an unknown short window falls back to an hour count')
  eq(monthly.windows[0]?.labelValue, 2, 'codex view: …carrying the hour count')
}

// Claude
{
  const vm = summarizeClaudeQuota(
    body({
      five_hour: { utilization: 12, resets_at: iso(NOW + HOUR) },
      seven_day: { utilization: 55 },
      seven_day_opus: { utilization: 70 },
      seven_day_sonnet: { utilization: 30 },
      limits: [
        { percent: 81, resets_at: iso(NOW + DAY), scope: { model: { display_name: 'Opus 4.5' } } },
        { percent: 44, scope: { model: { displayName: 'Sonnet 4.5' } } }
      ]
    })
  )
  ok(vm.available, 'claude: the four windows parse')
  eq(vm.windows.map((w) => w.id), ['fiveHour', 'sevenDay', 'sevenDayOpus', 'sevenDaySonnet'], 'claude: windows keep their canonical order')
  eq(vm.scoped.map((s) => [s.label, s.percent]), [['Opus 4.5', 81], ['Sonnet 4.5', 44]], 'claude: scoped limits are labelled from the server')

  const tightest = summarizeClaudeQuota(
    body({
      limits: [
        { percent: 40, scope: { model: { display_name: 'Opus 4.5' } } },
        { utilization: 77, scope: { model: { display_name: 'Opus 4.5' } } }
      ]
    })
  )
  eq(tightest.scoped[0]?.percent, 77, 'claude: a repeated model keeps the tightest reading')
  eq(summarizeClaudeQuota({ available: true, body: '{}' }).reason, 'malformed-body', 'claude: an empty object is not a reading')
  eq(summarizeClaudeQuota(body({ five_hour: { utilization: 'x' } })).available, false, 'claude: a non-numeric utilization is skipped')
  eq(
    summarizeSubscriptionCard('claude', body({ limits: [{ percent: 20, scope: { model: { display_name: 'Haiku' } } }] }))
      .windows[0]?.labelText,
    'Haiku',
    'claude view: a scoped window carries the vendor label as raw text'
  )
}

// Gemini
{
  const vm = summarizeGeminiQuota(
    body({
      buckets: [
        { modelId: 'gemini-pro', remainingFraction: 0.4, resetTime: iso(NOW + DAY) },
        { modelId: 'gemini-2.5-flash-lite', remainingFraction: 0.9 },
        { modelId: 'gemini-2.5-flash', remainingFraction: 0.6 },
        { modelId: 'gemini-pro', remainingFraction: 0.2 }
      ]
    })
  )
  ok(vm.available, 'gemini: buckets parse')
  eq(vm.groups.map((g) => g.id), ['pro', 'flash', 'flashLite'], 'gemini: groups are ordered pro → flash → flash-lite')
  eq(vm.groups[0]?.percent, 80, 'gemini: the tightest bucket of a class wins (0.2 remaining → 80% used)')
  eq(
    summarizeGeminiQuota(body({ buckets: [{ modelId: 'unknown-model', remainingFraction: 0.5 }] })).available,
    false,
    'gemini: an unclassifiable model is ignored rather than misattributed'
  )
  eq(summarizeGeminiQuota({ available: true, body: '[]' }).reason, 'malformed-body', 'gemini: an array body is malformed')
}

// Grok
{
  const vm = summarizeGrokQuota(
    body({ percent: 73.4, resetsAt: NOW + 3 * DAY, plan: 'SuperGrok Heavy', remainingResets: 2, resetsExpireAt: NOW + DAY })
  )
  ok(vm.available, 'grok: a normalized body parses')
  eq(vm.percent, 73.4, 'grok: the percentage is passed through')
  eq(vm.remainingResets, 2, 'grok: banked resets are read')
  eq(summarizeGrokQuota(body({ percent: 140 })).percent, 100, 'grok: an over-100 percentage clamps')
  eq(summarizeGrokQuota(body({ percent: 'x' })).reason, 'malformed-body', 'grok: a non-numeric percentage is malformed')
}

// Trae
{
  const vm = summarizeTraeQuota(
    body({
      percent: 44,
      consumed: 44,
      total: 100,
      resetsAt: NOW + 5 * DAY,
      plan: 'Trae CN',
      unit: 'credits',
      packs: [{ name: 'Free', credits: 100, resetsAt: NOW + 5 * DAY }, { credits: 10 }]
    })
  )
  ok(vm.available, 'trae: the normalized body parses')
  eq(vm.packs.map((p) => p.name), ['Free'], 'trae: a pack without a name is dropped')
  eq(vm.unit, 'credits', 'trae: the unit is carried')
  eq(summarizeTraeQuota(body({ percent: 10 })).reason, 'malformed-body', 'trae: a body missing consumed/total is malformed')
  eq(summarizeTraeQuota({ available: false, reason: 'token-expired' }).reason, 'token-expired', 'trae: an expired token keeps its reason')
}

// Kimi
{
  const vm = summarizeKimiQuota(
    body({
      windows: [
        { id: 'monthTotal', percent: 30 },
        { id: 'fiveHour', percent: 7, resetsAt: NOW + HOUR },
        { id: 'weird', percent: 50 }
      ],
      wallet: { remaining: 12.5, total: 20, currency: 'CNY' }
    })
  )
  ok(vm.available, 'kimi: windows parse')
  eq(vm.windows.map((w) => w.id), ['fiveHour', 'monthTotal', 'other'], 'kimi: windows are re-sorted and an unknown id becomes other')
  eq(vm.wallet?.remaining, 12.5, 'kimi: the booster wallet is read')
  eq(summarizeKimiQuota(body({ windows: [] })).reason, 'malformed-body', 'kimi: an empty window list is malformed')
}

// Antigravity
{
  const payload = body({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.25, resetTime: iso(NOW + 5 * DAY) },
          { bucketId: 'gemini-5h', window: '5h', resetTime: iso(NOW + HOUR) }
        ]
      },
      { displayName: 'Claude and GPT models', buckets: [{ bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0.9 }] },
      { displayName: 'Empty', buckets: [] },
      { displayName: 'Disabled', buckets: [{ bucketId: 'x', window: 'weekly', remainingFraction: 0.1, disabled: true }] }
    ]
  })
  const vm = summarizeAntigravityQuota(payload)
  ok(vm.available, 'antigravity: the envelope with groups parses')
  eq(vm.groups.map((g) => g.id), ['gemini', 'thirdParty'], 'antigravity: bucket ids classify the pools; empty/disabled groups vanish')
  eq(vm.groups[0]?.buckets[0]?.remainingPct, 25, 'antigravity: remainingFraction stays a REMAINING percentage')
  eq(vm.groups[0]?.buckets[1]?.remainingPct, 0, 'antigravity: a missing fraction reads as exhausted, not missing')

  const wrapped = summarizeAntigravityQuota(
    body({ response: { groups: [{ displayName: 'Gemini', buckets: [{ window: 'weekly', remainingFraction: 0.5 }] }] } })
  )
  ok(wrapped.available, 'antigravity: the `response` envelope is accepted')
  eq(summarizeAntigravityQuota({ available: false, reason: 'no-auth-file', installed: false }).installed, false, 'antigravity: installed=false survives an unavailable probe')
  eq(summarizeAntigravityQuota(body({})).reason, 'no-groups', 'antigravity: a body with no groups says so')
  eq(
    summarizeAntigravityQuota({ available: true, body: '{' }).reason,
    'bad-json',
    'antigravity: unparsable JSON is bad-json'
  )
}

// Cursor
{
  const vm = summarizeCursorQuota(
    body({
      billingCycleEnd: String(NOW + 6 * DAY),
      planUsage: { totalPercentUsed: 68.45, autoPercentUsed: 68.45 },
      cursorPlanName: 'Pro',
      creditGrants: [
        { remainingUsd: 5, expiresAt: NOW + 9 * DAY },
        { remainingUsd: 2, expiresAt: NOW + DAY }
      ]
    })
  )
  ok(vm.available, 'cursor: a Connect period payload parses')
  eq(vm.windows.map((w) => w.id), ['cursorTotal'], 'cursor: a unified pool prints one row, not a duplicate Auto row')
  eq(vm.creditBalance?.remainingUsd, 5, 'cursor: the probe-sorted first grant becomes the balance')
  eq(vm.plan, 'Pro', 'cursor: the plan badge is carried')

  const legacy = summarizeCursorQuota(
    body({ individual_usage: { plan: { total_percent_used: 20, auto_percent_used: 10, api_percent_used: 3 } } })
  )
  eq(legacy.windows.map((w) => w.percent), [20, 10, 3], 'cursor: the legacy snake_case shape still parses')
  eq(summarizeCursorQuota(body({ planUsage: { totalPercentUsed: 0 }, isUnlimited: true })).windows[0]?.percent, 0, 'cursor: an unlimited plan reports 0% used')
  eq(summarizeCursorQuota(body({})).reason, 'no-windows', 'cursor: a body with no window is no-windows')
}

// Copilot
{
  const vm = summarizeCopilotQuota(
    body({
      copilot_plan: 'individual',
      quota_reset_date: iso(NOW + 10 * DAY),
      quota_snapshots: { premium_interactions: { percent_remaining: 22 }, chat: { percent_remaining: 80 } }
    })
  )
  ok(vm.available, 'copilot: the normalized body parses')
  eq(vm.windows.map((w) => w.percent), [78, 20], 'copilot: percent_remaining is inverted exactly once')
  eq(summarizeCopilotQuota(body({ quota_snapshots: {} })).reason, 'no-windows', 'copilot: no snapshots is no-windows')
}

// Session-shaped (Cline / JetBrains / Windsurf / Kiro / Kilo / Ali)
{
  const payload = body({
    plan: 'Pass',
    windows: [
      { id: 'clineFiveHour', percent: 12, resetsAt: NOW + HOUR },
      { id: 'clineWeekly', percent: 63 },
      { id: 'bogusWindow', percent: 50 }
    ],
    topUpCredits: 4.5,
    stale: true
  })
  for (const card of ['cline', 'jetbrains', 'windsurf', 'kiro', 'kilo', 'alibaba', 'qwen', 'alitoken']) {
    const vm = summarizeSessionQuota(payload)
    ok(vm.available, `session/${card}: the shared shape parses`)
  }
  const vm = summarizeSessionQuota(payload)
  eq(vm.windows.map((w) => w.id), ['clineFiveHour', 'clineWeekly'], 'session: an unknown window id is dropped')
  eq(vm.topUpCredits, 4.5, 'session: top-up credits are read')
  eq(vm.stale, true, 'session: the stale flag is carried')
  eq(summarizeSessionQuota(body({ windows: [] })).reason, 'parse-failed', 'session: no window and no top-up is parse-failed')
  eq(
    summarizeSessionQuota({ available: true, body: '{' , detail: 'probe=1' }).detail,
    'probe=1',
    'session: the probe detail rides along even on a malformed body'
  )
}

// Qoder
{
  const vm = summarizeQoderQuota(body({ used: 120, total: 200, remaining: 80, percent: 60, userType: 'personal' }))
  ok(vm.available, 'qoder: a credits body parses')
  eq([vm.used, vm.total, vm.remaining, vm.percent], [120, 200, 80, 60], 'qoder: credits figures are carried through')
  eq(vm.unit, 'credits', 'qoder: the default unit is credits')
  eq(summarizeQoderQuota({ available: false, reason: 'unsupported-platform' }).reason, 'unsupported-platform', 'qoder: unsupported-platform keeps its reason')
}

// Factory / Devin / Amp / OpenDesign
{
  const factory = summarizeFactoryQuota(
    body({ plan: 'Pro', windows: [{ id: 'factoryWeekly', percent: 85, resetsAt: NOW + DAY }, { id: 'other', percent: 5 }], topUpCredits: 1.5 })
  )
  ok(factory.available, 'factory: the normalized body parses')
  eq(factory.windows.map((w) => w.id), ['factoryWeekly', 'other'], 'factory: an unknown window id is classed as other')
  eq(factory.topUpCredits, 1.5, 'factory: extra-usage balance is read')
  eq(summarizeFactoryQuota(body({ windows: [] })).reason, 'malformed-body', 'factory: no window is malformed')

  const devin = summarizeDevinQuota(body({ plan: 'Core', windows: [{ id: 'devinDaily', percent: 96, resetsAt: NOW + HOUR }] }))
  eq(devin.windows[0]?.percent, 96, 'devin: the consumed percentage is carried')
  eq(summarizeDevinQuota(body({ plan: 'Core', windows: [] })).reason, 'malformed-body', 'devin: no window is malformed')

  const amp = summarizeAmpQuota(
    body({ plan: 'Orb', windows: [{ id: 'ampFree', percent: 100 }, { id: 'ampSubscriptionOrb', percent: 20 }], topUpCredits: 3.23, workspaceCredits: 0 })
  )
  ok(amp.available, 'amp: meters parse')
  eq(amp.individualCredits, 3.23, 'amp: the individual credit balance is read')
  eq(amp.workspaceCredits, 0, 'amp: a genuine zero balance stays 0')
  eq(summarizeAmpQuota(body({ windows: [] })).reason, 'malformed-body', 'amp: a sheet with nothing usable is malformed')

  const od = summarizeOpendesignQuota(body({ windows: [{ id: 'fiveHour', percent: 40 }, { id: 'weekly', percent: 12 }], walletUsd: 7 }))
  ok(od.available, 'opendesign: windows parse')
  eq(od.walletUsd, 7, 'opendesign: the wallet is read')
  eq(summarizeOpendesignQuota(body({ windows: [{ id: 'bogus', percent: 5 }] })).reason, 'malformed-body', 'opendesign: an unknown window id is not a reading')
}

// Canonical view + unknown card
{
  const antigravity = summarizeSubscriptionCard('antigravity-ide', {
    available: true,
    installed: false,
    body: JSON.stringify({
      groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.25 }] }]
    })
  })
  eq(antigravity.windows[0]?.remaining, true, 'view: an Antigravity window is marked as remaining')
  eq(antigravity.windows[0]?.percent, 25, 'view: …and keeps the remaining percentage')
  eq(antigravity.installed, false, 'view: installed=false is carried through')
  eq(
    summarizeSubscriptionCard('trae-intl', body({ percent: 10, consumed: 1, total: 10, unit: 'USD' })).balances[0]?.currency,
    'USD',
    'view: the Trae Intl unit rides on the balance row'
  )
  eq(
    summarizeSubscriptionCard('not-a-card', body({})).reason,
    'unknown-card',
    'view: an unknown card key paints nothing'
  )
  eq(
    subscriptionWindowLabel('hoursLabel', undefined, 3),
    '3h',
    'alert labels: an hour count renders as hours'
  )
  eq(subscriptionWindowLabel('weekly'), 'Weekly', 'alert labels: a known key maps to English text')
  eq(subscriptionWindowLabel('whatever'), 'whatever', 'alert labels: an unknown key falls back to itself')
}

// ---- 5. alert sources ----------------------------------------------------------
console.log('alert sources:')
{
  const snapshot = {
    codex: {
      at: NOW - HOUR,
      result: body({ rate_limit: { primary_window: { used_percent: 93, limit_window_seconds: 18000, reset_at: NOW + 30 * MIN } } })
    },
    claude: { at: NOW - 2 * DAY, result: body({ five_hour: { utilization: 99, resets_at: iso(NOW + 10 * MIN) } }) },
    gemini: { at: NOW - HOUR, result: { available: false, reason: 'no-auth-file' } }
  }
  const sources = subscriptionAlertSources(snapshot, new Set(['codex', 'claude', 'gemini']), NOW)
  eq(sources.map((s) => s.key), ['codex'], 'a 24h-old snapshot slot is ignored (claude), a failed result too (gemini)')
  eq(sources[0]?.metrics[0]?.percent, 93, 'the used percentage is carried into the metric')
  eq(sources[0]?.metrics[0]?.resetsAt, NOW + 30 * MIN, 'the reset instant is carried')

  eq(SNAPSHOT_MAX_AGE_MS, 24 * HOUR, 'the snapshot age cutoff is 24h')

  const exactly = subscriptionAlertSources(
    { codex: { at: NOW - SNAPSHOT_MAX_AGE_MS, result: body({ rate_limit: { primary_window: { used_percent: 95 } } }) } },
    new Set(['codex']),
    NOW
  )
  eq(exactly.length, 1, 'a snapshot exactly at the cutoff still counts')

  const disabled = subscriptionAlertSources(
    { codex: { at: NOW - HOUR, result: body({ rate_limit: { primary_window: { used_percent: 95 } } }) } },
    new Set(['claude']),
    NOW
  )
  eq(disabled, [], 'a disabled card produces no source, even with a fresh snapshot')

  // Antigravity: one source from the freshest enabled slot.
  const antigravitySnapshot = {
    antigravity: {
      at: NOW - 3 * HOUR,
      result: body({ groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.05 }] }] })
    },
    'antigravity-ide': {
      at: NOW - HOUR,
      result: body({ groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.02 }] }] })
    },
    'antigravity-cli': {
      at: NOW - 2 * HOUR,
      result: body({ groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.5 }] }] })
    }
  }
  const ag = subscriptionAlertSources(antigravitySnapshot, new Set(['antigravity', 'antigravity-ide', 'antigravity-cli']), NOW)
  eq(ag.length, 1, 'the three Antigravity slots collapse into ONE source')
  eq(ag[0]?.key, 'antigravity', 'the merged source uses the shared key')
  eq(ag[0]?.agentName, 'Antigravity', 'the merged source is named once')
  eq(ag[0]?.metrics[0]?.percent, 98, 'the freshest enabled slot wins (0.02 remaining → 98% used)')

  const agDisabled = subscriptionAlertSources(
    antigravitySnapshot,
    new Set(['antigravity']),
    NOW
  )
  eq(agDisabled[0]?.metrics[0]?.percent, 95, 'a disabled Antigravity slot does not speak')

  const qoder = subscriptionAlertSources(
    { qoder: { at: NOW - HOUR, result: body({ used: 190, total: 200, remaining: 10, percent: 95 }) } },
    new Set(['qoder']),
    NOW
  )
  eq(qoder, [], 'qoder is skipped: it has no reset point to recover from')

  const consoleCard = subscriptionAlertSources(
    { alibaba: { at: NOW - HOUR, result: body({ windows: [{ id: 'ali5h', percent: 97 }] }) } },
    new Set(['alibaba']),
    NOW
  )
  eq(consoleCard[0]?.metrics[0]?.label, '5h', 'a session-shaped window labels through the fixed English table')
}

// ---- 6. end-to-end through deriveAlerts ---------------------------------------
console.log('deriveAlerts integration:')
{
  const sources = subscriptionAlertSources(
    {
      codex: {
        at: NOW - MIN,
        result: body({ rate_limit: { primary_window: { used_percent: 93, limit_window_seconds: 18000, resets_at: NOW + 30 * MIN } } })
      },
      claude: {
        at: NOW - MIN,
        result: body({ five_hour: { utilization: 40, resets_at: iso(NOW + 20 * MIN) } })
      },
      gemini: {
        at: NOW - MIN,
        result: body({
          buckets: [
            { modelId: 'gemini-pro', remainingFraction: 0.02, resetTime: iso(NOW + 3 * DAY) }
          ]
        })
      }
    },
    new Set(['codex', 'claude', 'gemini']),
    NOW
  )
  eq(sources.length, 3, 'three enabled cards with fresh readings produce three sources')

  const alerts = deriveAlerts({
    accounts: [],
    results: {},
    thresholds: DEFAULT_USAGE_ALERT_THRESHOLDS,
    now: NOW,
    extraSources: sources
  })
  const high = alerts.filter((a) => a.kind === 'high-usage')
  const reset = alerts.filter((a) => a.kind === 'window-reset')
  ok(
    high.some((a) => a.accountKey === 'codex' && a.metricId === 'primary' && a.pct === 93),
    'deriveAlerts: a subscription window at 93% raises a high-usage row'
  )
  ok(
    high.some((a) => a.accountKey === 'gemini' && a.metricId === 'pro' && a.level === 'warning' && a.pct === 98),
    'deriveAlerts: a 98% window is a warning'
  )
  // Antigravity omits `remainingFraction` once a pool is exhausted, which the
  // summarizer reads as 0 left → 100% used → danger.
  const drained = deriveAlerts({
    accounts: [],
    results: {},
    thresholds: DEFAULT_USAGE_ALERT_THRESHOLDS,
    now: NOW,
    extraSources: subscriptionAlertSources(
      {
        antigravity: {
          at: NOW - MIN,
          result: body({ groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly' }] }] })
        }
      },
      new Set(['antigravity']),
      NOW
    )
  })
  ok(
    drained.some((a) => a.kind === 'high-usage' && a.accountKey === 'antigravity' && a.level === 'danger' && a.pct === 100),
    'deriveAlerts: a drained Antigravity pool (no fraction) is danger at 100%'
  )
  ok(
    reset.some((a) => a.accountKey === 'claude' && a.metricId === 'fiveHour' && a.resetInMin === 20),
    'deriveAlerts: a window resetting in 20 minutes raises a window-reset row'
  )
  ok(
    high.some((a) => a.accountKey === 'codex' && a.agentName === 'Codex'),
    'deriveAlerts: subscription rows carry the brand name as their agent name'
  )
  eq(
    high.filter((a) => a.accountKey === 'gemini').length,
    1,
    'deriveAlerts: each window raises at most one high-usage row'
  )

  // A disabled card's snapshot must not resurrect its alerts.
  const narrowed = deriveAlerts({
    accounts: [],
    results: {},
    thresholds: DEFAULT_USAGE_ALERT_THRESHOLDS,
    now: NOW,
    extraSources: subscriptionAlertSources(
      { codex: { at: NOW - MIN, result: body({ rate_limit: { primary_window: { used_percent: 93 } } }) } },
      new Set([]),
      NOW
    )
  })
  eq(narrowed, [], 'deriveAlerts: an empty enabled set yields no subscription rows')

  // Stored rows seed firstSeenAt/read — the merge must treat the card rows the same way.
  const seeded = deriveAlerts({
    accounts: [],
    results: {},
    thresholds: DEFAULT_USAGE_ALERT_THRESHOLDS,
    now: NOW,
    stored: [{ ...(high[0] ?? {}), read: true, firstSeenAt: NOW - DAY }],
    extraSources: sources
  })
  const survivor = seeded.find((a) => a.id === high[0]?.id)
  ok(survivor?.read === true, 'deriveAlerts: a stored subscription row keeps its read flag')
  eq(survivor?.firstSeenAt, NOW - DAY, 'deriveAlerts: …and its firstSeenAt')
  eq(survivor?.lastSeenAt, NOW, 'deriveAlerts: …while lastSeenAt is re-stamped')
}

// ---- summary -------------------------------------------------------------------
console.log('')
if (failed > 0) {
  console.error(`${failed} assertion(s) failed`)
  process.exit(1)
}
console.log('usage-subscription-cards: all checks passed')
