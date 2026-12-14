/**
 * Subscription-card main-process self-test (usage-subscription-probes.mjs).
 *
 * Drives the REAL bundled modules — both stores, the probes and the service —
 * against temporary directories, injected environments and a fake `fetchImpl`.
 * No network, no real home directory, no spawned process:
 *
 *   - `usage-subscriptions.json`: settings round trip, safeStorage ciphertext,
 *     unpackaged `plain:` fallback, packaged-without-keychain refusal, packaged
 *     migration of a leftover `plain:` record, and a public shape that never
 *     carries a credential value;
 *   - `usage-quota-cache.json`: only successes are written, a failure never
 *     overwrites a good reading, entries older than 30 days are dropped, and the
 *     pre-split `antigravity` slot migrates to `antigravity-ide`;
 *   - representative probes (Codex, Claude, Gemini, Grok, Cursor, Copilot,
 *     Factory, Devin, Amp, JetBrains, Windsurf, Alibaba cURL, OpenDesign cookie):
 *     normal parse, not-signed-in degradation and HTTP failure — never a
 *     fabricated 0%;
 *   - the service: the concurrency cap is real, the short cache is hit and
 *     bypassed by `force`, a forced probe's generation blocks a stale write-back,
 *     one probe's throw is isolated, and a successful probe re-derives the alert
 *     set through the REAL `refresh.ts`.
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/usage-subscription-probes.mjs   (must exit 0)
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)
const userData = mkdtempSync(join(tmpdir(), 'ot-usage-subs-'))
process.env.OT_STUB_USERDATA = userData
const stub = require_('./electron-stub.cjs')

const B = require_('./.usage-subscriptions.cjs')
const { createUsageService } = require_('./.usage-refresh.cjs')
const { UsageAccountsStore } = require_('./.usage-accounts.cjs')
const { subscriptionAlertSources } = await import('../src/shared/usage/subscriptionAlerts.ts')
const { DEFAULT_ENABLED_SUBSCRIPTIONS, sanitizeSubscriptionSettings } = await import(
  '../src/shared/usage/subscriptionCards.ts'
)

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const tmp = (name) => mkdtempSync(join(tmpdir(), `ot-${name}-`))

const NOW = Date.parse('2026-12-14T12:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

/** A fetch double: `routes` maps a URL (or its prefix) to a handler. */
function fakeFetch(routes, log = []) {
  return async (url, init = {}) => {
    log.push(url)
    const key = Object.keys(routes).find((candidate) => url === candidate || url.startsWith(candidate))
    if (!key) return { ok: false, status: 404, text: async () => '', json: async () => null }
    const handler = routes[key]
    const reply = typeof handler === 'function' ? handler(url, init) : handler
    const status = reply.status ?? 200
    const text = reply.text !== undefined ? reply.text : JSON.stringify(reply.json ?? {})
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => text,
      json: async () => JSON.parse(text),
      arrayBuffer: async () => new Uint8Array(reply.bytes ?? [])
    }
  }
}

/** A full ProbeDeps object pointed at throwaway directories. */
function probeDeps(overrides = {}) {
  const home = overrides.homeDir ?? tmp('home')
  const appData = overrides.appDataDir ?? tmp('appdata')
  return {
    fetchImpl: fakeFetch({}),
    platform: 'win32',
    env: { APPDATA: appData, LOCALAPPDATA: tmp('local') },
    homeDir: home,
    appDataDir: appData,
    localAppDataDir: tmp('local'),
    now: () => NOW,
    ...overrides,
    // Overrides of home/appData must keep the env pointing at them.
    env: { APPDATA: appData, LOCALAPPDATA: overrides.localAppDataDir ?? tmp('local'), ...(overrides.env ?? {}) }
  }
}

function writeFileAt(path, content) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

/** Build a SQLite `state.vscdb` with one `ItemTable` row. */
async function writeStateDb(path, key, value) {
  const { DatabaseSync } = await import('node:sqlite')
  mkdirSync(join(path, '..'), { recursive: true })
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(key, value)
  } finally {
    db.close()
  }
}

// ---- 1. settings store ---------------------------------------------------------
console.log('settings store:')
{
  const dir = tmp('subs-settings')
  const file = join(dir, 'usage-subscriptions.json')
  const store = new B.SubscriptionSettingsStore(file)

  const first = store.getSettings()
  eq(first.enabled, [...DEFAULT_ENABLED_SUBSCRIPTIONS], 'a fresh store serves the upgrade default card list')
  eq(first.order, [], 'a fresh store has no saved order')
  eq(first.credentials, {}, 'a fresh store has no credentials')

  const updated = store.updateSettings({ enabled: ['codex', 'claude'], order: ['claude', 'codex'] })
  eq(updated.enabled, ['codex', 'claude'], 'updateSettings writes the enabled list')
  eq(updated.order, ['claude', 'codex'], 'updateSettings writes the order')
  const reread = new B.SubscriptionSettingsStore(file).getSettings()
  eq(reread.enabled, ['codex', 'claude'], 'the enabled list survives a reload')
  eq(reread.order, ['claude', 'codex'], 'the order survives a reload')

  const emptied = new B.SubscriptionSettingsStore(file).updateSettings({ enabled: [] })
  eq(emptied.enabled, [], 'an explicit empty list is persisted as empty, not re-defaulted')
  eq(new B.SubscriptionSettingsStore(file).getSettings().enabled, [], 'and stays empty on the next load')

  const junk = store.updateSettings({ enabled: ['codex', 'nope', 'codex', 5], order: 'x' })
  eq(junk.enabled, ['codex'], 'unknown/duplicate/non-string entries are filtered')
  eq(junk.order, ['claude', 'codex'], 'a non-array order patch is ignored')

  // Corrupt file → .bak, defaults served.
  writeFileSync(file, '{not json')
  const broken = new B.SubscriptionSettingsStore(file).getSettings()
  eq(broken.enabled, [...DEFAULT_ENABLED_SUBSCRIPTIONS], 'a corrupt file falls back to the default list')
  ok(existsSync(`${file}.bak`), 'a corrupt file is preserved as .bak before being overwritten')

  // Shape mismatch → .bak too.
  const dir2 = tmp('subs-shape')
  const file2 = join(dir2, 'usage-subscriptions.json')
  writeFileSync(file2, '[1,2,3]')
  eq(new B.SubscriptionSettingsStore(file2).getSettings().enabled, [...DEFAULT_ENABLED_SUBSCRIPTIONS], 'an array file is rejected')
  ok(existsSync(`${file2}.bak`), 'an array file is preserved as .bak')
}

// ---- 2. credential storage -----------------------------------------------------
console.log('credentials:')
{
  const dir = tmp('subs-creds')
  const file = join(dir, 'usage-subscriptions.json')
  stub.__setPackaged(false)
  stub.__setEncryptionAvailable(false)

  const store = new B.SubscriptionSettingsStore(file)
  const saved = store.saveCredential('opendesign', 'session=abc; other=1')
  eq(saved, { ok: true }, 'an unpackaged build without a keychain saves a plain: credential')
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  ok(
    typeof raw.credentials.opendesign === 'string' && raw.credentials.opendesign.startsWith('plain:'),
    'the on-disk record is a plain: blob'
  )
  ok(
    !JSON.stringify(raw).includes('session=abc'),
    'the plaintext credential value never appears verbatim in the file'
  )
  eq(store.getCredential('opendesign'), 'session=abc; other=1', 'the credential round-trips through decrypt')
  eq(store.getSettings().credentials, { opendesign: true }, 'the public settings carry a presence flag only')
  ok(
    !JSON.stringify(store.getSettings()).includes('session=abc'),
    'the public settings never carry the credential value'
  )

  eq(store.saveCredential('not-a-card', 'x'), { ok: false, reason: 'invalid' }, 'an unknown card cannot store a credential')
  eq(store.saveCredential('opendesign', '   '), { ok: false, reason: 'invalid' }, 'blank text is rejected')
  eq(
    store.saveCredential('opendesign', `session=${'a'.repeat(B.MAX_CREDENTIAL_CHARS)}`),
    { ok: false, reason: 'invalid' },
    'oversized text is rejected'
  )
  eq(
    store.saveCredential('opendesign', 'session=a\u0000b'),
    { ok: false, reason: 'invalid' },
    'a NUL byte is rejected'
  )
  eq(B.sanitizeCredentialText('  cookie: a=b \r\n'), 'cookie: a=b', 'credential text is normalised and trimmed')

  // Packaged + no keychain → refuse.
  stub.__setPackaged(true)
  stub.__setEncryptionAvailable(false)
  eq(
    new B.SubscriptionSettingsStore(file).saveCredential('alibaba', 'curl …'),
    { ok: false, reason: 'no-keystore' },
    'a packaged build without a keychain refuses to save'
  )

  // Keychain on → ciphertext, and a leftover plain: record is migrated on load.
  stub.__setEncryptionAvailable(true)
  const migrated = new B.SubscriptionSettingsStore(file)
  eq(migrated.getSettings().credentials, { opendesign: true }, 'the leftover plain: record stays readable after migration')
  const after = JSON.parse(readFileSync(file, 'utf8'))
  ok(
    !String(after.credentials.opendesign).startsWith('plain:'),
    'a packaged build with a keychain re-encrypts the plain: record on load'
  )
  eq(
    new B.SubscriptionSettingsStore(file).saveCredential('qwen', 'curl x'),
    { ok: true },
    'the keychain path saves a new credential'
  )
  eq(
    JSON.parse(readFileSync(file, 'utf8')).credentials.qwen.startsWith('plain:'),
    false,
    'the new record is ciphertext'
  )
  eq(
    new B.SubscriptionSettingsStore(file).getSettings().credentials,
    { opendesign: true, qwen: true },
    'both credentials report as present'
  )

  // Clear.
  const clearer = new B.SubscriptionSettingsStore(file)
  clearer.clearCredential('qwen')
  eq(clearer.getSettings().credentials, { opendesign: true }, 'clearing one credential leaves the others')
  clearer.clearCredential('nope')
  eq(clearer.getSettings().credentials, { opendesign: true }, 'clearing an unknown card is a no-op')

  stub.__setPackaged(false)
  stub.__setEncryptionAvailable(false)
}

// ---- 3. quota snapshot cache ---------------------------------------------------
console.log('quota cache:')
{
  const dir = tmp('subs-cache')
  const file = join(dir, 'usage-quota-cache.json')
  let clock = NOW
  const store = new B.QuotaSnapshotStore(file, () => clock, 5)
  store.init()

  store.save('codex', { available: true, body: '{"a":1}' })
  store.save('claude', { available: false, reason: 'no-auth-file' })
  store.flush()
  const onDisk = JSON.parse(readFileSync(file, 'utf8'))
  eq(Object.keys(onDisk.entries), ['codex'], 'only a successful outcome is persisted')
  eq(onDisk.entries.codex.result, { available: true, body: '{"a":1}' }, 'the stored entry keeps the normalized body')

  // A failure must not overwrite a good reading.
  store.save('codex', { available: false, reason: 'timeout' })
  store.flush()
  eq(JSON.parse(readFileSync(file, 'utf8')).entries.codex.result.available, true, 'a later failure never overwrites a good reading')

  // Coalesced write: two saves inside the delay land in one file write.
  const coalesceFile = join(dir, 'coalesce.json')
  const coalescer = new B.QuotaSnapshotStore(coalesceFile, () => clock, 40)
  coalescer.init()
  coalescer.save('codex', { available: true, body: '{}' })
  coalescer.save('claude', { available: true, body: '{}' })
  eq(existsSync(coalesceFile), false, 'a queued write has not touched the disk yet')
  await sleep(120)
  const coalesced = JSON.parse(readFileSync(coalesceFile, 'utf8'))
  eq(Object.keys(coalesced.entries).sort(), ['claude', 'codex'], 'two saves inside the window land in one write')

  // Age: an entry older than 30 days is dropped at load.
  const aged = join(dir, 'aged.json')
  writeFileSync(
    aged,
    JSON.stringify({
      version: 1,
      entries: {
        codex: { at: NOW - B.QUOTA_CACHE_MAX_AGE_MS - HOUR, result: { available: true, body: '{}' } },
        claude: { at: NOW - HOUR, result: { available: true, body: '{}' } },
        gemini: { at: NOW + 2 * DAY, result: { available: true, body: '{}' } },
        grok: { at: NOW - HOUR, result: { available: false, reason: 'timeout' } },
        '../etc': { at: NOW - HOUR, result: { available: true, body: '{}' } }
      }
    })
  )
  const agedStore = new B.QuotaSnapshotStore(aged, () => NOW, 5)
  agedStore.init()
  eq(
    Object.keys(agedStore.read()),
    ['claude'],
    'stale (>30d), future-stamped, failed and unsafe-key entries are all dropped at load'
  )

  // Pre-split migration: `antigravity` (the IDE's old slot) becomes `antigravity-ide`.
  const split = join(dir, 'split.json')
  writeFileSync(
    split,
    JSON.stringify({
      entries: { antigravity: { at: NOW - HOUR, result: { available: true, body: '{"groups":[]}' } } }
    })
  )
  const splitStore = new B.QuotaSnapshotStore(split, () => NOW, 5)
  splitStore.init()
  eq(Object.keys(splitStore.read()), ['antigravity-ide'], 'a pre-split file moves the IDE slot to antigravity-ide')
  eq(
    JSON.parse(readFileSync(split, 'utf8')).version,
    1,
    'the migration stamps the current format version on the rewrite'
  )

  // Both slots present in a pre-split file → the IDE's own reading wins.
  const both = join(dir, 'both.json')
  writeFileSync(
    both,
    JSON.stringify({
      entries: {
        antigravity: { at: NOW - 5 * HOUR, result: { available: true, body: '{"old":1}' } },
        'antigravity-ide': { at: NOW - HOUR, result: { available: true, body: '{"new":1}' } }
      }
    })
  )
  const bothStore = new B.QuotaSnapshotStore(both, () => NOW, 5)
  bothStore.init()
  eq(bothStore.read()['antigravity-ide'].result.body, '{"new":1}', 'an existing IDE slot is not overwritten by the old one')
  eq(bothStore.read().antigravity, undefined, 'the old slot is removed from a pre-split file')

  // A file already stamped with the current version keeps the app slot as written.
  const newer = join(dir, 'newer.json')
  writeFileSync(
    newer,
    JSON.stringify({
      version: 1,
      entries: { antigravity: { at: NOW - HOUR, result: { available: true, body: '{"app":1}' } } }
    })
  )
  const newerStore = new B.QuotaSnapshotStore(newer, () => NOW, 5)
  newerStore.init()
  eq(Object.keys(newerStore.read()), ['antigravity'], 'a current-version file is not migrated (its slot is the app)')

  // `drop` removes one card's reading.
  store.drop('codex')
  store.flush()
  eq(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries), [], 'drop removes the cached reading and persists')
}

// ---- 4. probes: normal / not-signed-in / HTTP failure --------------------------
console.log('probes:')

// Codex
{
  const home = tmp('codex-home')
  writeFileAt(join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'tok' } }))
  const requests = []
  const deps = probeDeps({
    homeDir: home,
    fetchImpl: fakeFetch(
      {
        'https://chatgpt.com/backend-api/wham/usage': {
          json: {
            plan_type: 'plus',
            account_email: 'someone@example.com',
            rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: NOW + HOUR } }
          }
        },
        'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits': {
          json: { available_count: 2, credits: [{ status: 'available', expires_at: NOW + DAY, id: 'secret-handle' }] }
        }
      },
      requests
    )
  })
  const out = await B.probeCodex(deps)
  ok(out.available, 'codex: a local ChatGPT login plus two 200s is a reading')
  const parsed = JSON.parse(out.body)
  eq(parsed.plan_type, 'plus', 'codex: the narrowed body keeps the plan')
  eq(parsed.rate_limit.primary_window.used_percent, 42, 'codex: the window survives narrowing')
  eq(parsed.rate_limit_reset_credits.expiresAtMs, NOW + DAY, 'codex: the companion expiry is merged in')
  ok(!out.body.includes('someone@example.com'), 'codex: an account identifier never reaches the body')
  ok(!out.body.includes('secret-handle'), 'codex: a reset-credit handle never reaches the body')

  const noAuth = probeDeps({ homeDir: tmp('codex-nohome') })
  eq((await B.probeCodex(noAuth)).reason, 'no-auth-file', 'codex: no auth file is no-auth-file')

  writeFileAt(join(tmp('codex-apikey'), '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'apikey', tokens: {} }))
  eq(
    (await B.probeCodex(probeDeps({ homeDir: join(tmpdir(), 'codex-apikey') }))).reason,
    'no-auth-file',
    'codex: a missing directory is no-auth-file'
  )
  const apikeyHome = tmp('codex-api')
  writeFileAt(join(apikeyHome, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'apikey', tokens: {} }))
  eq(
    (await B.probeCodex(probeDeps({ homeDir: apikeyHome }))).reason,
    'no-chatgpt-auth',
    'codex: an API-key login is not a ChatGPT login'
  )

  const httpHome = tmp('codex-http')
  writeFileAt(join(httpHome, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'tok' } }))
  const failing = await B.probeCodex(
    probeDeps({ homeDir: httpHome, fetchImpl: fakeFetch({ 'https://chatgpt.com': { status: 500 } }) })
  )
  eq(failing, { available: false, reason: 'http-500' }, 'codex: a 500 maps to http-500')
}

// Claude
{
  const home = tmp('claude-home')
  writeFileAt(
    join(home, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'oauth-token' } })
  )
  const out = await B.probeClaude(
    probeDeps({
      homeDir: home,
      fetchImpl: fakeFetch({
        'https://api.anthropic.com': { json: { five_hour: { utilization: 12, resets_at: new Date(NOW + HOUR).toISOString() } } }
      })
    })
  )
  ok(out.available, 'claude: the OAuth file plus a 200 is a reading')
  eq(JSON.parse(out.body).five_hour.utilization, 12, 'claude: the window survives narrowing')
  eq((await B.probeClaude(probeDeps({ homeDir: tmp('claude-none') }))).reason, 'no-auth-file', 'claude: no file is no-auth-file')

  const noToken = tmp('claude-empty')
  writeFileAt(join(noToken, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: {} }))
  eq((await B.probeClaude(probeDeps({ homeDir: noToken }))).reason, 'no-oauth-token', 'claude: a file without a token is no-oauth-token')
  const expired = await B.probeClaude(
    probeDeps({ homeDir: home, fetchImpl: fakeFetch({ 'https://api.anthropic.com': { status: 401 } }) })
  )
  eq(expired.reason, 'http-401', 'claude: a rejected token maps to http-401')
}

// Gemini
{
  const home = tmp('gemini-home')
  writeFileAt(
    join(home, '.gemini', 'oauth_creds.json'),
    JSON.stringify({ access_token: 'tok', expiry_date: NOW + HOUR })
  )
  const out = await B.probeGemini(
    probeDeps({
      homeDir: home,
      fetchImpl: fakeFetch({
        'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist': { json: { cloudaicompanionProject: { id: 'proj' } } },
        'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota': {
          json: { buckets: [{ modelId: 'gemini-pro', remainingFraction: 0.3 }] }
        }
      })
    })
  )
  ok(out.available, 'gemini: the chained load → quota read succeeds')
  eq(JSON.parse(out.body).buckets.length, 1, 'gemini: the buckets are passed through')

  const stale = tmp('gemini-stale')
  writeFileAt(
    join(stale, '.gemini', 'oauth_creds.json'),
    JSON.stringify({ access_token: 'old', refresh_token: 'refresh', expiry_date: NOW - HOUR })
  )
  const refreshed = await B.probeGemini(
    probeDeps({
      homeDir: stale,
      fetchImpl: fakeFetch({
        'https://oauth2.googleapis.com/token': { json: { access_token: 'fresh' } },
        'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist': { status: 404 },
        'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota': { json: { buckets: [] } }
      })
    })
  )
  ok(refreshed.available, 'gemini: a stale token is refreshed in memory and the quota read still runs')

  const noRefresh = tmp('gemini-norefresh')
  writeFileAt(join(noRefresh, '.gemini', 'oauth_creds.json'), JSON.stringify({ expiry_date: NOW - HOUR }))
  eq(
    (await B.probeGemini(probeDeps({ homeDir: noRefresh }))).reason,
    'no-refresh-token',
    'gemini: no token and no refresh token is no-refresh-token'
  )
}

// Grok
{
  const home = tmp('grok-home')
  writeFileAt(
    join(home, '.grok', 'auth.json'),
    JSON.stringify({ 'https://auth.x.ai::abc': { key: 'grok-token' } })
  )
  const out = await B.probeGrok(
    probeDeps({
      homeDir: home,
      fetchImpl: fakeFetch({
        'https://cli-chat-proxy.grok.com/v1/billing': {
          json: { config: { creditUsagePercent: 61, currentPeriod: { end: new Date(NOW + 3 * DAY).toISOString() } } }
        },
        'https://cli-chat-proxy.grok.com/v1/settings': { json: { subscription_tier_display: 'SuperGrok' } },
        'https://grok.com/prod_mc_billing.ConsumerUiSvc/GetRemainingResets': { bytes: [] }
      })
    })
  )
  ok(out.available, 'grok: the billing read is a reading')
  eq(JSON.parse(out.body).percent, 61, 'grok: the percentage is normalised')
  eq(JSON.parse(out.body).plan, 'SuperGrok', 'grok: the plan badge is read from /v1/settings')

  eq((await B.probeGrok(probeDeps({ homeDir: tmp('grok-none') }))).reason, 'no-auth-file', 'grok: no auth file is no-auth-file')
  const rejected = await B.probeGrok(
    probeDeps({ homeDir: home, fetchImpl: fakeFetch({ 'https://cli-chat-proxy.grok.com': { status: 401 } }) })
  )
  eq(rejected.reason, 'http-401', 'grok: a 401 maps to http-401')

  // The gRPC-Web parser refuses a trailer that reports a failed call.
  const trailer = Buffer.concat([
    Buffer.from([0x80, 0, 0, 0, 12]),
    Buffer.from('grpc-status:7')
  ])
  eq(B.parseGrokResetCredits(new Uint8Array(trailer)), null, 'grok: a non-zero grpc-status in the trailer fails the banked-reset read')
}

// Cursor
{
  const home = tmp('cursor-home')
  const token = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(
    JSON.stringify({ sub: 'user|123' })
  ).toString('base64url')}.sig`
  const appData = tmp('cursor-appdata')
  writeFileAt(join(appData, 'cursor', 'auth.json'), JSON.stringify({ accessToken: token }))
  const out = await B.probeCursor(
    probeDeps({
      homeDir: home,
      appDataDir: appData,
      fetchImpl: fakeFetch({
        'https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage': {
          json: { planUsage: { totalPercentUsed: 68.45, autoPercentUsed: 68.45 } }
        },
        'https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo': { json: { planInfo: { planName: 'Pro' } } },
        'https://api2.cursor.sh/aiserver.v1.DashboardService/GetClientVisibleCreditGrants': {
          json: { grants: [{ totalCents: 1000, remainingCents: 500, expiresAtMs: NOW + DAY }] }
        }
      })
    })
  )
  ok(out.available, 'cursor: a JWT login plus the Connect endpoints is a reading')
  eq(JSON.parse(out.body).cursorPlanName, 'Pro', 'cursor: the plan badge rides on the body')
  eq(JSON.parse(out.body).creditGrants[0].remainingUsd, 5, 'cursor: the visible grant balance is narrowed')

  eq((await B.probeCursor(probeDeps({ homeDir: tmp('cursor-none') }))).reason, 'no-login', 'cursor: no login is no-login')

  const sealedHome = tmp('cursor-sealed')
  const sealedData = tmp('cursor-sealed-data')
  writeFileAt(
    join(sealedData, 'cursor', 'auth.json'),
    JSON.stringify({ accessToken: 'cursor-safe-storage:v1:AAAA' })
  )
  eq(
    (await B.probeCursor(probeDeps({ homeDir: sealedHome, appDataDir: sealedData }))).reason,
    'sealed-token',
    'cursor: a sealed token is reported, never guessed at'
  )
}

// Copilot
{
  const local = tmp('copilot-local')
  writeFileAt(
    join(local, 'github-copilot', 'hosts.json'),
    JSON.stringify({ 'github.com': { user: 'u', oauth_token: 'gho_token' } })
  )
  const out = await B.probeCopilot(
    probeDeps({
      env: { LOCALAPPDATA: local },
      fetchImpl: fakeFetch({
        'https://api.github.com/copilot_internal/user': {
          json: {
            copilot_plan: 'individual',
            user_id: 'leak-me',
            quota_snapshots: { premium_interactions: { percent_remaining: 22 }, chat: { percent_remaining: 80 } }
          }
        }
      })
    })
  )
  ok(out.available, 'copilot: a hosts.json login plus a 200 is a reading')
  ok(!out.body.includes('leak-me'), 'copilot: the account id is narrowed away')
  eq(JSON.parse(out.body).quota_snapshots.premium_interactions.percent_remaining, 22, 'copilot: the snapshot survives')
  eq((await B.probeCopilot(probeDeps({ homeDir: tmp('copilot-none'), env: {} }))).reason, 'no-login', 'copilot: no hosts file is no-login')
}

// Factory
{
  const deps = probeDeps({
    env: { FACTORY_API_KEY: 'fk' },
    fetchImpl: fakeFetch({
      'https://api.factory.ai/api/billing/limits': {
        json: {
          usesTokenRateLimitsBilling: true,
          limits: { standard: { fiveHour: { usedPercent: 55, secondsRemaining: 3600 } } },
          extraUsageBalanceCents: 150
        }
      },
      'https://api.factory.ai/api/app/auth/me': { json: { organization: { subscription: { orbSubscription: { plan: { name: 'Pro' } } } } } }
    })
  })
  const out = await B.probeFactory(deps)
  ok(out.available, 'factory: an API key plus the billing limits is a reading')
  eq(JSON.parse(out.body).windows[0].percent, 55, 'factory: the window percentage is carried')
  eq(JSON.parse(out.body).topUpCredits, 1.5, 'factory: cents are converted to dollars')
  eq(JSON.parse(out.body).plan, 'Pro', 'factory: the plan label is read')

  eq((await B.probeFactory(probeDeps({ env: {} }))).reason, 'no-auth', 'factory: no key is no-auth')

  const dotenvHome = tmp('factory-home')
  writeFileAt(join(dotenvHome, '.factory', '.env'), 'export FACTORY_API_KEY="fk2"\nOTHER=x\n')
  const fromFile = await B.probeFactory(
    probeDeps({
      homeDir: dotenvHome,
      env: {},
      fetchImpl: fakeFetch({ 'https://api.factory.ai': { status: 500 } })
    })
  )
  eq(fromFile.reason, 'http-500', 'factory: a key from ~/.factory/.env is accepted')
  eq(B.apiKeyFromDotEnv('FACTORY_API_KEY=abc\n'), 'abc', 'factory: the .env reader takes the bare form')
  eq(B.apiKeyFromDotEnv('# FACTORY_API_KEY=abc\n'), null, 'factory: a commented line is not a key')

  const legacy = await B.probeFactory(
    probeDeps({
      env: { FACTORY_API_KEY: 'fk' },
      fetchImpl: fakeFetch({
        'https://api.factory.ai/api/billing/limits': { status: 404 },
        'https://api.factory.ai/api/organization/subscription/usage': {
          json: { usage: { standard: { usedRatio: 0.25 }, endDate: NOW * 1 + 0 } }
        }
      })
    })
  )
  ok(legacy.available, 'factory: a 404 on /billing/limits falls back to the legacy usage endpoint')
  eq(JSON.parse(legacy.body).windows[0].percent, 25, 'factory: the legacy ratio becomes a percentage')
}

// Devin
{
  const home = tmp('devin-home')
  writeFileAt(join(home, '.local', 'share', 'devin', 'credentials.toml'), 'windsurf_api_key = "devin-key"\n')
  const out = await B.probeDevin(
    probeDeps({
      homeDir: home,
      fetchImpl: fakeFetch({
        'https://server.codeium.com': {
          json: {
            userStatus: {
              planStatus: {
                planInfo: { planName: 'Core' },
                dailyQuotaRemainingPercent: 20,
                dailyQuotaResetAtUnix: Math.floor((NOW + DAY) / 1000)
              }
            }
          }
        }
      })
    })
  )
  ok(out.available, 'devin: the CLI credentials plus a 200 is a reading')
  eq(JSON.parse(out.body).windows[0].percent, 80, 'devin: the remaining percentage is inverted once')
  eq(JSON.parse(out.body).plan, 'Core', 'devin: the plan label is read')
  eq((await B.probeDevin(probeDeps({ homeDir: tmp('devin-none') }))).reason, 'no-auth', 'devin: no credentials file is no-auth')

  // An exhausted window (reset present, no percentage) reads as 100% used.
  eq(
    B.windowsFromDevinStatus({
      userStatus: { planStatus: { dailyQuotaResetAtUnix: Math.floor((NOW + DAY) / 1000) } }
    })[0].percent,
    100,
    'devin: a reset with no remaining percentage is an exhausted window'
  )
  eq(
    B.windowsFromDevinStatus({ userStatus: { planStatus: {} } }),
    null,
    'devin: an empty plan status is not a reading'
  )
}

// Amp
{
  const sheet = [
    'Amp Free: 42% remaining',
    'Amp Orb Subscription: 55% other usage and 12% orb usage remaining, resets upon renewal in 5 days',
    'Individual credits: $3.23 remaining',
    'Workspace credits: $1,200.00 remaining'
  ].join('\n')
  const deps = probeDeps({
    execFileImpl: async () => ({ stdout: sheet, stderr: '' })
  })
  const out = await B.probeAmp(deps)
  ok(out.available, 'amp: a parsable CLI sheet is a reading')
  const parsed = JSON.parse(out.body)
  eq(parsed.windows.map((w) => w.percent), [58, 45, 88], 'amp: remaining percentages are inverted to consumed')
  eq(parsed.topUpCredits, 3.23, 'amp: the individual balance is read')
  eq(parsed.workspaceCredits, 1200, 'amp: thousands separators are stripped')

  eq(
    (await B.probeAmp(probeDeps({ execFileImpl: async () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOENT' })) }))).reason,
    'no-cli',
    'amp: a missing CLI is no-cli'
  )
  eq(
    (await B.probeAmp(probeDeps({ execFileImpl: async () => ({ stdout: 'nothing useful', stderr: '' }) }))).reason,
    'parse-failed',
    'amp: an unparsable sheet is parse-failed'
  )
  eq(
    (await B.probeAmp(probeDeps({ execFileImpl: async () => Promise.reject(Object.assign(new Error('t'), { killed: true })) }))).reason,
    'timeout',
    'amp: a killed child is a timeout'
  )
  eq(B.parseAmpUsageText(''), null, 'amp: an empty sheet is not a reading')
}

// JetBrains
{
  const appData = tmp('jb-appdata')
  const xml = `<application><component name="AIAssistantQuotaManager2">
    <option name="quotaInfo" value="{&quot;tariffQuota&quot;:{&quot;current&quot;:120,&quot;maximum&quot;:1000}}" />
    <option name="nextRefill" value="{&quot;next&quot;:&quot;${new Date(NOW + 3 * DAY).toISOString()}&quot;}" />
  </component></application>`
  writeFileAt(join(appData, 'JetBrains', 'IntelliJIdea2024.1', 'options', 'AIAssistantQuotaManager2.xml'), xml)
  const out = await B.probeJetBrains(probeDeps({ appDataDir: appData }))
  ok(out.available, 'jetbrains: the quota XML is a reading with no network')
  eq(JSON.parse(out.body).windows[0].percent, 12, 'jetbrains: used/maximum becomes a percentage')
  eq(JSON.parse(out.body).windows[0].resetsAt, NOW + 3 * DAY, 'jetbrains: the refill date is carried')
  eq((await B.probeJetBrains(probeDeps({ appDataDir: tmp('jb-none') }))).reason, 'no-auth', 'jetbrains: no IDE config is no-auth')

  eq(
    B.jetbrainsQuotaFromLog('2026-12-14 10:00:00,000 x QuotaManager2Impl - New quota state is: garbage'),
    null,
    'jetbrains: an unrecognized log record is not a reading'
  )
}

// Windsurf
{
  const appData = tmp('windsurf-appdata')
  const dbPath = join(appData, 'Windsurf', 'User', 'globalStorage', 'state.vscdb')
  await writeStateDb(
    dbPath,
    'windsurf.settings.cachedPlanInfo',
    JSON.stringify({ planName: 'Pro', quotaUsage: { dailyRemainingPercent: 30, weeklyRemainingPercent: 70 } })
  )
  const out = await B.probeWindsurf(probeDeps({ appDataDir: appData }))
  ok(out.available, 'windsurf: the cached plan JSON is a reading with no network')
  eq(JSON.parse(out.body).windows.map((w) => w.percent), [70, 30], 'windsurf: remaining percentages are inverted')
  eq(JSON.parse(out.body).stale, true, 'windsurf: the cache is always marked stale')
  eq((await B.probeWindsurf(probeDeps({ appDataDir: tmp('windsurf-none') }))).reason, 'no-auth', 'windsurf: no database is no-auth')

  const empty = tmp('windsurf-empty')
  await writeStateDb(join(empty, 'Windsurf', 'User', 'globalStorage', 'state.vscdb'), 'other.key', 'x')
  eq((await B.probeWindsurf(probeDeps({ appDataDir: empty }))).reason, 'no-data', 'windsurf: a database without the key is no-data')
}

// Alibaba / Qwen / Alitoken pasted cURL
{
  const curl = [
    "curl 'https://bailian.console.aliyun.com/data/api.json?action=GetCodingPlan'",
    "  -H 'cookie: session=abc; other=1'",
    "  -H 'accept: application/json'",
    "  --data-raw '{\"queryCodingPlanInstanceInfoRequest\":{\"commodityCode\":\"sfm_codingplan_public_cn\"}}'"
  ].join(' \\\n')
  const parsed = B.parseCurl(curl)
  ok(parsed.ok, 'curl: a console request parses')
  eq(parsed.target, 'alibaba', 'curl: a codingplan URL is routed to the alibaba card')

  const out = await B.probePastedCard(
    probeDeps({
      fetchImpl: fakeFetch({
        'https://bailian.console.aliyun.com': {
          json: {
            codingPlanQuotaInfo: {
              per5HourUsedQuota: 9,
              per5HourTotalQuota: 10,
              perWeekUsedQuota: 50,
              perWeekTotalQuota: 100
            }
          }
        }
      })
    }),
    curl,
    'alibaba'
  )
  ok(out.available, 'alibaba: replaying the pasted request is a reading')
  eq(JSON.parse(out.body).windows.map((w) => w.percent), [90, 50], 'alibaba: the counters become percentages')

  eq(B.parseCurl('cookie: a=b').reason, 'no-url', 'curl: a bare cookie header is rejected')
  eq(B.parseCurl("curl 'http://x.aliyun.com/' -H 'cookie: a=b'").reason, 'not-https', 'curl: http is rejected')
  eq(B.parseCurl("curl 'https://evil.example/' -H 'cookie: a=b'").reason, 'host-not-allowed', 'curl: a foreign host is rejected')
  eq(B.parseCurl("curl 'https://x.aliyun.com/'").reason, 'no-cookie', 'curl: a request without a cookie is rejected')

  const rejected = await B.probePastedCard(
    probeDeps({ fetchImpl: fakeFetch({ 'https://bailian.console.aliyun.com': { status: 401 } }) }),
    curl,
    'alibaba'
  )
  eq(rejected.reason, 'reauth', 'alibaba: a 401 is reauth')

  eq(
    (await B.probePastedCard(probeDeps(), 'not a curl command', 'alibaba')).reason,
    'invalid-credential',
    'alibaba: unparsable text is invalid-credential'
  )
}

// OpenDesign pasted cookie
{
  const cookie = 'session=abc; vela_ctrl_other=1'
  ok(B.normalizeOpendesignCredential(cookie)?.kind === 'cookie', 'opendesign: a cookie pair string normalises to a cookie')
  ok(
    B.normalizeOpendesignCredential('vela_ctrl_abcdefghijklmnop')?.kind === 'control-key',
    'opendesign: a vela_ctrl_ token normalises to a control key'
  )
  eq(B.normalizeOpendesignCredential('sk-amr-inference-key'), null, 'opendesign: an inference key is refused by name')

  const workspace = 'ws_123'
  const out = await B.probeOpendesign(
    probeDeps({
      fetchImpl: fakeFetch({
        'https://amr-api.open-design.ai/api/v1/workspaces/current': { json: { activeWorkspaceId: workspace } },
        [`https://amr-api.open-design.ai/api/v1/workspaces/${workspace}/billing/coding-plan-usage`]: {
          json: {
            workspaceId: workspace,
            eligible: true,
            windows: [
              {
                policyId: 'p1',
                durationSeconds: 5 * 60 * 60,
                usedCredits: '40',
                remainingCredits: '60',
                limitCredits: '100'
              }
            ]
          }
        }
      })
    }),
    cookie
  )
  ok(out.available, 'opendesign: a cookie plus two 200s is a reading')
  eq(JSON.parse(out.body).windows[0].percent, 40, 'opendesign: the BigInt ratio becomes a percentage')

  eq((await B.probeOpendesign(probeDeps(), null)).reason, 'no-auth', 'opendesign: no credential is no-auth')
  eq(
    (await B.probeOpendesign(probeDeps(), 'nonsense')).reason,
    'invalid-credential',
    'opendesign: an unnormalisable credential is invalid-credential'
  )
  const drifted = await B.probeOpendesign(
    probeDeps({
      fetchImpl: fakeFetch({
        'https://amr-api.open-design.ai/api/v1/workspaces/current': { json: { activeWorkspaceId: workspace } },
        [`https://amr-api.open-design.ai/api/v1/workspaces/${workspace}/billing/coding-plan-usage`]: {
          json: {
            workspaceId: workspace,
            eligible: true,
            // remaining + used ≠ limit: the arithmetic cross-check fails closed.
            windows: [{ policyId: 'p1', durationSeconds: 5 * 60 * 60, usedCredits: '40', remainingCredits: '50', limitCredits: '100' }]
          }
        }
      })
    }),
    cookie
  )
  eq(drifted.reason, 'parse-failed', 'opendesign: a self-contradicting payload fails closed')
}

// Qoder: honest unsupported-platform + the full token path through the seam
{
  eq((await B.probeQoder(probeDeps())).reason, 'unsupported-platform', 'qoder: the DPAPI reader is not part of this build')
  const out = await B.probeQoderWithToken(
    probeDeps({
      fetchImpl: fakeFetch({
        'https://openapi.qoder.sh': {
          json: {
            qoderUsage: {
              userQuota: { total: 200, used: 120, remaining: 80, unit: 'credits' },
              isQuotaExceeded: false,
              userType: 'personal_standard'
            }
          }
        }
      })
    }),
    'qoder-token'
  )
  ok(out.available, 'qoder: a token plus a 200 is a reading')
  eq(JSON.parse(out.body).percent, 60, 'qoder: used/total becomes the percentage')
}

// Antigravity
{
  const appData = tmp('ag-appdata')

  /** Protobuf helpers: a varint and a length-delimited field. */
  const varint = (value) => {
    const bytes = []
    let rest = value
    while (rest > 0x7f) {
      bytes.push((rest & 0x7f) | 0x80)
      rest = Math.floor(rest / 128)
    }
    bytes.push(rest)
    return Buffer.from(bytes)
  }
  const fieldBytes = (n, payload) =>
    Buffer.concat([varint((n << 3) | 2), varint(payload.length), payload])
  const fieldVarint = (n, value) => Buffer.concat([varint(n << 3), varint(value)])

  // The stored envelope, walked exactly the way the probe walks it:
  //   { #1 authState…, #1 { #1 sentinel, #2 { #1 base64(tokens) } } }
  const tokens = Buffer.concat([
    fieldBytes(1, Buffer.from('access-token')),
    fieldBytes(3, Buffer.from('refresh-token')),
    fieldBytes(4, fieldVarint(1, Math.floor((NOW + HOUR) / 1000)))
  ])
  const payload = fieldBytes(1, Buffer.from(tokens.toString('base64'), 'utf8'))
  const tokenInfo = Buffer.concat([fieldBytes(1, Buffer.from('oauthTokenInfoSentinelKey')), fieldBytes(2, payload)])
  const blob = Buffer.concat([fieldBytes(1, Buffer.from('auth-state')), fieldBytes(1, tokenInfo)])

  const decoded = B.decodeAntigravityTokenBlob(blob.toString('base64'))
  ok(decoded?.accessToken === 'access-token', 'antigravity: the nested token blob decodes its access token')
  eq(decoded?.refreshToken, 'refresh-token', 'antigravity: …and its refresh token')
  eq(decoded?.expiresAt, Math.floor((NOW + HOUR) / 1000) * 1000, 'antigravity: …and its expiry stamp')

  const dbPath = join(appData, 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb')
  await writeStateDb(dbPath, 'antigravityUnifiedStateSync.oauthToken', blob.toString('base64'))

  const out = await B.probeAntigravity(
    probeDeps({
      appDataDir: appData,
      fetchImpl: fakeFetch({
        'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist': { json: { cloudaicompanionProject: 'proj' } },
        'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary': {
          json: {
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.25 }],
                account: 'leak'
              }
            ],
            envelope: 'x'
          }
        }
      })
    }),
    'ide'
  )
  ok(out.available, 'antigravity: the IDE store plus the summary endpoint is a reading')
  eq(out.installed, true, 'antigravity: an existing app-data directory reports installed=true')
  ok(!out.body.includes('leak'), 'antigravity: unknown envelope fields are narrowed away')
  eq(JSON.parse(out.body).groups[0].buckets[0].remainingFraction, 0.25, 'antigravity: the bucket survives narrowing')

  // No summary groups → the per-model route rebuilds the pools.
  const viaModels = await B.probeAntigravity(
    probeDeps({
      appDataDir: appData,
      fetchImpl: fakeFetch({
        'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist': { json: { cloudaicompanionProject: 'proj' } },
        'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary': { json: { groups: [] } },
        'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels': {
          json: {
            models: {
              'gemini-3-pro': { quotaInfo: { remainingFraction: 0.4, resetTime: new Date(NOW + DAY).toISOString() } },
              'claude-sonnet': { quotaInfo: { remainingFraction: 0.1 } },
              'gpt-5': { disabled: true, quotaInfo: { remainingFraction: 0.9 } }
            }
          }
        }
      })
    }),
    'ide'
  )
  ok(viaModels.available, 'antigravity: an empty summary falls back to the per-model route')
  eq(
    JSON.parse(viaModels.body).groups.map((g) => g.buckets[0].remainingFraction),
    [0.4, 0.1],
    "antigravity: the per-model route keeps each family's tightest allowance"
  )

  eq(
    (await B.probeAntigravity(probeDeps({ appDataDir: tmp('ag-none') }), 'ide')).reason,
    'no-auth-file',
    'antigravity: no store is no-auth-file'
  )
  eq(
    (await B.probeAntigravity(probeDeps({ appDataDir: appData }), 'nope')).reason,
    'bad-payload',
    'antigravity: an unknown flavour is bad-payload'
  )
  // App / CLI fall back to the IDE's store (their keyring login is not readable here).
  eq(
    B.antigravityStorePaths({ appDataDir: appData }, 'cli').length,
    2,
    'antigravity: the CLI flavour also probes the IDE store as a fallback'
  )
}

// ---- 5. service -----------------------------------------------------------------
console.log('service:')
{
  const dir = tmp('subs-service')
  const decompressed = []
  let active = 0
  let peak = 0
  const slow = (bodyValue) => async () => {
    active += 1
    peak = Math.max(peak, active)
    await sleep(30)
    active -= 1
    return bodyValue
  }
  let counter = 0
  const service = B.createSubscriptionQuotaService({
    userDataPath: dir,
    fetchImpl: fakeFetch({}),
    homeDir: dir,
    env: {},
    appDataDir: dir,
    now: () => NOW,
    probes: {
      codex: slow({ available: true, body: '{"n":1}' }),
      claude: slow({ available: true, body: '{"n":2}' }),
      gemini: slow({ available: true, body: '{"n":3}' }),
      grok: slow({ available: false, reason: 'no-auth-file' }),
      kimi: async () => {
        counter += 1
        return { available: true, body: `{"n":${counter}}` }
      },
      trae: async () => {
        throw new Error('boom')
      },
      'trae-intl': async () => ({ available: true, body: '{"n":4}' })
    },
    onSnapshotUpdated: (key) => decompressed.push(key)
  })
  service.updateSettings({ enabled: ['codex', 'claude', 'gemini', 'grok', 'kimi', 'trae', 'trae-intl'] })

  const results = await service.probeEnabled(true)
  eq(peak, 2, 'service: the concurrency cap is exactly 2')
  eq(results.length, 7, 'service: every enabled card returns a result')
  const byKey = Object.fromEntries(results.map((entry) => [entry.key, entry.result]))
  eq(byKey.trae, { available: false, reason: 'probe-failed' }, 'service: a throwing probe is isolated as probe-failed')
  eq(byKey.grok.available, false, 'service: a failed probe is reported as such')
  eq(decompressed.sort(), ['claude', 'codex', 'gemini', 'kimi', 'trae-intl'], 'service: only successful probes fire onSnapshotUpdated')
  eq(
    Object.keys(service.getSnapshot()).sort(),
    ['claude', 'codex', 'gemini', 'kimi', 'trae-intl'],
    'service: only successes reach the snapshot'
  )

  // Cache hit: the probe's own counter must not move.
  const before = counter
  await service.probeCard('kimi')
  eq(counter, before, 'service: a cached card is not probed again inside its TTL')
  const forced = await service.probeCard('kimi', true)
  eq(counter, before + 1, 'service: force bypasses the cache')
  eq(forced.result.available, true, 'service: the forced probe returns a reading')

  // Failure cache: a failed card is not re-probed inside its TTL.
  let failCount = 0
  const failService = B.createSubscriptionQuotaService({
    userDataPath: tmp('subs-fail'),
    fetchImpl: fakeFetch({}),
    homeDir: dir,
    env: {},
    appDataDir: dir,
    now: () => NOW,
    probes: {
      codex: async () => {
        failCount += 1
        return { available: false, reason: 'timeout' }
      }
    }
  })
  await failService.probeCard('codex')
  await failService.probeCard('codex')
  eq(failCount, 1, 'service: a failure is cached for its shorter TTL')

  await failService.probeCard('codex', true)
  eq(failCount, 2, 'service: force bypasses the cache')

  // Force + generation: an attempt that settles AFTER a forced probe started
  // must not write its verdict back (neither cache nor snapshot).
  const generationDir = tmp('subs-gen')
  let mode = 'stale'
  let openStale = null
  const staleGate = new Promise((resolve) => {
    openStale = resolve
  })
  let calls = 0
  const genService = B.createSubscriptionQuotaService({
    userDataPath: generationDir,
    fetchImpl: fakeFetch({}),
    homeDir: dir,
    env: {},
    appDataDir: dir,
    now: () => NOW,
    probes: {
      codex: async () => {
        calls += 1
        if (mode === 'stale') {
          // The first attempt parks until the forced probe has answered.
          await staleGate
          return { available: false, reason: 'timeout' }
        }
        return { available: true, body: '{"fresh":1}' }
      }
    }
  })

  const stale = genService.probeCard('codex')
  await sleep(10)
  // The forced probe runs against the NEW behaviour; the parked attempt is the
  // one that must be discarded when it finally settles.
  mode = 'fresh'
  const fresh = await genService.probeCard('codex', true)
  eq(fresh.result.available, true, 'service: the forced probe returns the fresh reading')
  eq(genService.getSnapshot().codex?.result.body, '{"fresh":1}', 'service: the forced probe persisted its reading')

  // Now let the stale attempt settle: it is an older generation, so its
  // `timeout` verdict must be discarded.
  openStale()
  eq(await stale, { key: 'codex', at: NOW, result: { available: false, reason: 'timeout' } }, 'service: the stale attempt still resolves')
  await sleep(20)
  eq(
    genService.getSnapshot().codex?.result.body,
    '{"fresh":1}',
    'service: the stale attempt does not overwrite the fresh snapshot'
  )
  eq(calls, 2, 'service: exactly two probe runs happened')
  const cached = await genService.probeCard('codex')
  eq(cached.result.available, true, 'service: the cache holds the fresh reading, not the stale failure')

  // Credential mutation drops the cached reading.
  const credService = B.createSubscriptionQuotaService({
    userDataPath: tmp('subs-cred'),
    fetchImpl: fakeFetch({}),
    homeDir: dir,
    env: {},
    appDataDir: dir,
    now: () => NOW
  })
  stub.__setPackaged(false)
  stub.__setEncryptionAvailable(false)
  eq(credService.saveCredential('opendesign', 'a=b'), { ok: true }, 'service: a manual credential saves')
  eq(credService.getSettings().credentials, { opendesign: true }, 'service: …and reports as present')
  eq(credService.saveCredential('codex', 'x'), { ok: false, reason: 'invalid-card' }, 'service: a non-manual card cannot store a credential')
  credService.clearCredential('opendesign')
  eq(credService.getSettings().credentials, {}, 'service: clearing removes the presence flag')

  // A manual card with no credential reports no-auth without touching the network.
  const manualService = B.createSubscriptionQuotaService({
    userDataPath: tmp('subs-manual'),
    fetchImpl: fakeFetch({}),
    homeDir: dir,
    env: {},
    appDataDir: dir,
    now: () => NOW
  })
  manualService.updateSettings({ enabled: ['alibaba'] })
  const manual = await manualService.probeEnabled(false)
  eq(manual[0]?.result.reason, 'no-auth', 'service: an enabled manual card with no credential is no-auth')

  // Unknown card.
  eq(
    (await service.probeCard('nope')).result.reason,
    'unknown-card',
    'service: an unknown card key is rejected without a probe'
  )
}

// ---- 6. onSnapshotUpdated → refresh.ts rederiveAlerts --------------------------
console.log('alert wiring:')
{
  const userDataDir = tmp('subs-alerts')
  const accounts = new UsageAccountsStore(join(userDataDir, 'usage-accounts.json'))
  let snapshot = {}
  const usageService = createUsageService({
    accountsStore: accounts,
    userDataPath: userDataDir,
    broadcastFn: () => {},
    now: () => NOW,
    getExtraAlertSources: (at) =>
      subscriptionAlertSources(snapshot, new Set(['codex']), at)
  })
  eq(usageService.getAlertState().alerts, [], 'wiring: a fresh service has no alerts')

  // A probe settles a high-usage window; the hook re-derives.
  snapshot = {
    codex: {
      at: NOW - MIN,
      result: {
        available: true,
        body: JSON.stringify({
          rate_limit: { primary_window: { used_percent: 94, limit_window_seconds: 18000, reset_at: NOW + 30 * MIN } }
        })
      }
    }
  }
  usageService.rederiveAlerts()
  const alerts = usageService.getAlertState().alerts
  ok(
    alerts.some((a) => a.accountKey === 'codex' && a.kind === 'high-usage' && a.pct === 94),
    'wiring: rederiveAlerts turns a subscription snapshot into a real high-usage alert'
  )
  ok(
    alerts.some((a) => a.accountKey === 'codex' && a.kind === 'window-reset'),
    'wiring: …and its window-reset row'
  )
  eq(alerts[0].agentName, 'Codex', 'wiring: the alert is named after the card')

  // With the master switch off, rederive is a no-op (history stays as written).
  usageService.setSettings({ alerts: { enabled: false } })
  snapshot = {
    codex: { at: NOW - MIN, result: { available: true, body: JSON.stringify({ rate_limit: { primary_window: { used_percent: 99 } } }) } }
  }
  usageService.rederiveAlerts()
  ok(
    !usageService.getAlertState().alerts.some((a) => a.pct === 99),
    'wiring: rederiveAlerts does nothing while the alert master switch is off'
  )
  usageService.dispose()
}

// ---- summary -------------------------------------------------------------------
console.log('')
if (failed > 0) {
  console.error(`${failed} assertion(s) failed`)
  process.exit(1)
}
console.log('usage-subscription-probes: all checks passed')
