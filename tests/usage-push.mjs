/**
 * Alert-push self-test (usage-push.mjs).
 *
 * Drives the REAL store and engine against temporary files and local HTTP
 * fixtures — no network, no real credentials:
 *
 *   - credential storage: safeStorage ciphertext, unpackaged `plain:` fallback,
 *     packaged-without-keychain refusal, packaged keychain migration of a
 *     leftover `plain:` record, corrupt file -> `.bak`;
 *   - the public channel shape never contains a credential value (webhook URL,
 *     token, secret, key or topic), only presence flags / host / masked target;
 *   - engine policy: 4h per-(channel, alert) cooldown, 30min failure backoff,
 *     overlapping offers serialized so they cannot double-send, cooldown
 *     survives a restart, manual tests bypass both tables and write neither;
 *   - the hourly resend timer is real, unref-ed and re-sends after the cooldown;
 *   - real sender paths: WeCom success/failure, Telegram success/failure,
 *     ntfy's plain-text receipt, error redaction and iLink prepare-failed
 *     recovery.
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/usage-push.mjs   (must exit 0)
 */
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

import { PUSH_COOLDOWN_MS, PUSH_FAIL_BACKOFF_MS } from '../src/shared/usage/push.ts'

const require_ = createRequire(import.meta.url)
const userData = mkdtempSync(join(tmpdir(), 'ot-usage-push-'))
process.env.OT_STUB_USERDATA = userData
const stub = require_('./electron-stub.cjs')

const { UsagePushStore } = require_('./.usage-push-store.cjs')
const { createPushEngine } = require_('./.usage-push.cjs')
const { createWebhookSender } = require_('./.usage-webhook-send.cjs')

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const throws = (fn, msg) => {
  try {
    fn()
    ok(false, msg)
  } catch {
    ok(true, msg)
  }
}

const alert = {
  id: 'deepseek-0:high-usage:rolling',
  level: 'warning',
  accountKey: 'deepseek-0',
  agentName: 'DeepSeek 1',
  kind: 'high-usage',
  metricId: 'rolling',
  windowLabel: '5h',
  pct: 95,
  firstSeenAt: 1,
  lastSeenAt: 1,
  read: false
}
const alertSettings = {
  enabled: true,
  desktopPopup: false,
  trayBalloon: false,
  pushEnabled: true,
  thresholds: { resetSoonMin: 60, highUsagePct: 90, lowBalance: { CNY: 5 } }
}
const translate = (key, params) =>
  params ? `${key}:${Object.values(params).join('/')}` : key

function configure(store, channels) {
  const payload = {}
  for (const [channel, draft] of Object.entries(channels)) {
    payload[channel] = { enabled: true, ...draft }
  }
  return store.updateSettings({ channels: payload })
}

const rawFile = (path) => JSON.parse(readFileSync(path, 'utf8'))

// ---- 1. credential storage -------------------------------------------------
console.log('credential storage:')
stub.__setPackaged(false)
stub.__setEncryptionAvailable(false)

const plainPath = join(userData, 'usage-push-plain.json')
const plainStore = new UsagePushStore(plainPath)
configure(plainStore, {
  wecom: { url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=secret-webhook-key' }
})
const plainRaw = rawFile(plainPath)
ok(plainRaw.channels.wecom.cred_enc.startsWith('plain:'), 'no keychain + unpackaged -> plain: marker')
const plainText = readFileSync(plainPath, 'utf8')
ok(!plainText.includes('secret-webhook-key'), 'plaintext webhook URL is not written to disk')
ok(plainStore.getCredential('wecom').url.includes('secret-webhook-key'), 'credential decrypts back for the main process')
const publicText = JSON.stringify(plainStore.getSettings())
ok(!publicText.includes('secret-webhook-key'), 'public settings carry no webhook URL')
ok(plainStore.getSettings().channels.find((c) => c.channel === 'wecom').has.url === true, 'public settings report stored fields as presence only')
ok(plainStore.getSettings().channels.find((c) => c.channel === 'wecom').configured === true, 'complete credential reports configured')

// empty fields keep the stored value; clearSecrets drops it
plainStore.updateSettings({ channels: { wecom: { secret: 'added' } } })
ok(plainStore.getCredential('wecom').url.includes('secret-webhook-key'), 'blank draft keeps the stored URL')
plainStore.updateSettings({ channels: { wecom: { clearSecrets: true } } })
ok(!plainStore.getCredential('wecom'), 'clearSecrets drops the credential')
ok(plainStore.getSettings().channels.find((c) => c.channel === 'wecom').configured === false, 'cleared channel reports not configured')

// keychain available -> ciphertext
stub.__setEncryptionAvailable(true)
const encPath = join(userData, 'usage-push-enc.json')
const encStore = new UsagePushStore(encPath)
configure(encStore, {
  telegram: { token: '123456:ABC-DEF', chatId: '-100' }
})
const encRaw = rawFile(encPath)
ok(!encRaw.channels.telegram.cred_enc.startsWith('plain:'), 'keychain available -> ciphertext marker')
ok(!readFileSync(encPath, 'utf8').includes('ABC-DEF'), 'token is not present in the file')
ok(encStore.getCredential('telegram').token === '123456:ABC-DEF', 'ciphertext decrypts back')

// a temporarily unavailable keychain must not delete a stored ciphertext when
// the user only toggles the channel switch
const lockPath = join(userData, 'usage-push-lock.json')
const lockStore = new UsagePushStore(lockPath)
configure(lockStore, { telegram: { token: '123456:ABC-DEF', chatId: '-100' } })
const lockedCredEnc = rawFile(lockPath).channels.telegram.cred_enc
stub.__setEncryptionAvailable(false)
lockStore.updateSettings({ channels: { telegram: { enabled: false } } })
ok(
  rawFile(lockPath).channels.telegram.cred_enc === lockedCredEnc,
  'keychain unavailable + enabled-only update keeps the stored ciphertext'
)
ok(rawFile(lockPath).channels.telegram.enabled === false, 'the enabled toggle itself is still persisted')
stub.__setEncryptionAvailable(true)
ok(
  lockStore.getSettings().channels.find((c) => c.channel === 'telegram').configured === true,
  'channel is still configured once the keychain is back'
)
ok(
  JSON.stringify(lockStore.getCredential('telegram')) ===
    JSON.stringify({ token: '123456:ABC-DEF', chatId: '-100' }),
  'the credential is byte-for-byte intact after the locked toggle'
)

// packaged + no keychain refuses to save
stub.__setPackaged(true)
stub.__setEncryptionAvailable(false)
const rejectPath = join(userData, 'usage-push-reject.json')
const rejectStore = new UsagePushStore(rejectPath)
throws(
  () => configure(rejectStore, { discord: { url: 'https://discord.com/api/webhooks/1/x' } }),
  'packaged build without a keychain refuses to save credentials'
)
ok(!existsSync(rejectPath), 'refused save wrote nothing')
stub.__setPackaged(false)
stub.__setEncryptionAvailable(false)

// packaged + keychain migrates a leftover plain: record on load
const migratePath = join(userData, 'usage-push-migrate.json')
writeFileSync(
  migratePath,
  JSON.stringify({
    version: 1,
    channels: {
      wecom: {
        enabled: true,
        cred_enc: 'plain:' + Buffer.from(JSON.stringify({ url: 'https://qyapi.weixin.qq.com/hook?key=m' }), 'utf8').toString('base64')
      }
    },
    cooldown: {},
    backoff: {},
    logs: []
  })
)
stub.__setPackaged(true)
stub.__setEncryptionAvailable(true)
const migrateStore = new UsagePushStore(migratePath)
ok(migrateStore.getCredential('wecom').url.includes('key=m'), 'migrated record still decrypts to the same credential')
ok(!rawFile(migratePath).channels.wecom.cred_enc.startsWith('plain:'), 'packaged + keychain rewrites plain: as ciphertext')
stub.__setPackaged(false)
stub.__setEncryptionAvailable(false)

// corrupt file -> .bak
const corruptPath = join(userData, 'usage-push-corrupt.json')
writeFileSync(corruptPath, '{ not json')
const corruptStore = new UsagePushStore(corruptPath)
ok(corruptStore.getSettings().channels.length === 9, 'corrupt file -> nine unconfigured channels')
ok(existsSync(`${corruptPath}.bak`), 'corrupt file is copied to .bak')
ok(readFileSync(`${corruptPath}.bak`, 'utf8') === '{ not json', '.bak keeps the original bytes')

// ---- 2. engine policy -------------------------------------------------------
console.log('cooldown / backoff:')
const policyPath = join(userData, 'usage-push-policy.json')
const policyStore = new UsagePushStore(policyPath)
configure(policyStore, { wecom: { url: 'https://wecom.test/hook?key=1' } })
let clock = 1_700_000_000_000
const sends = []
const engine = createPushEngine({
  store: policyStore,
  send: async (channel, cred, title, body) => {
    sends.push({ channel, title, body })
    return { ok: true, status: 200 }
  },
  translate,
  now: () => clock,
  resendIntervalMs: 0
})

await engine.offerAlerts([alert], alertSettings)
ok(sends.length === 1, 'first offer sends to the enabled, configured channel')
ok(sends[0].body.includes('usage.alerts.titleHighUsage'), 'body is built through the shared alert text table')
await engine.offerAlerts([alert], alertSettings)
ok(sends.length === 1, 'same alert inside the 4h cooldown is skipped')
await engine.offerAlerts([{ ...alert, read: true }], alertSettings)
await engine.offerAlerts([{ ...alert, resolved: true }], alertSettings)
ok(sends.length === 1, 'read and resolved rows are never offered')
await engine.offerAlerts([alert], { ...alertSettings, pushEnabled: false })
await engine.offerAlerts([alert], { ...alertSettings, enabled: false })
ok(sends.length === 1, 'master off / pushEnabled off sends nothing')
clock += PUSH_COOLDOWN_MS + 1
await engine.offerAlerts([alert], alertSettings)
ok(sends.length === 2, 'cooldown expiry re-sends the still-unread alert')

// failure -> 30min backoff
let failNext = true
const failSends = []
const failEngine = createPushEngine({
  store: policyStore,
  send: async (channel) => {
    failSends.push(channel)
    return failNext ? { ok: false, status: 500, error: 'boom' } : { ok: true, status: 200 }
  },
  translate,
  now: () => clock,
  resendIntervalMs: 0
})
failNext = true
await failEngine.offerAlerts([{ ...alert, id: 'alert-backoff' }], alertSettings)
ok(failSends.length === 1, 'failing channel is attempted once')
await failEngine.offerAlerts([{ ...alert, id: 'alert-backoff' }], alertSettings)
ok(failSends.length === 1, 'failed channel rests for 30 minutes')
ok(policyStore.snapshotTables().backoff.wecom > clock, 'failure backoff is persisted')
clock += PUSH_FAIL_BACKOFF_MS + 1
failNext = false
await failEngine.offerAlerts([{ ...alert, id: 'alert-backoff' }], alertSettings)
ok(failSends.length === 2, 'after the backoff the alert is retried')
ok(policyStore.snapshotTables().backoff.wecom === undefined, 'a success clears the backoff row')

// overlapping offers are serialized
const serialPath = join(userData, 'usage-push-serial.json')
const serialStore = new UsagePushStore(serialPath)
configure(serialStore, { wecom: { url: 'https://wecom.test/hook?key=2' } })
let serialClock = 1_700_000_000_000
let serialSends = 0
const serialEngine = createPushEngine({
  store: serialStore,
  send: async () => {
    serialSends += 1
    await sleep(20)
    return { ok: true, status: 200 }
  },
  translate,
  now: () => serialClock,
  resendIntervalMs: 0
})
await Promise.all([
  serialEngine.offerAlerts([alert], alertSettings),
  serialEngine.offerAlerts([alert], alertSettings),
  serialEngine.offerAlerts([alert], alertSettings)
])
ok(serialSends === 1, 'overlapping offers share one batch (no double send)')

// restart keeps the cooldown
const restartStore = new UsagePushStore(serialPath)
let restartSends = 0
const restartEngine = createPushEngine({
  store: restartStore,
  send: async () => {
    restartSends += 1
    return { ok: true, status: 200 }
  },
  translate,
  now: () => serialClock,
  resendIntervalMs: 0
})
await restartEngine.offerAlerts([alert], alertSettings)
ok(restartSends === 0, 'cooldown survives a process restart')
serialClock += PUSH_COOLDOWN_MS + 1
await restartEngine.offerAlerts([alert], alertSettings)
ok(restartSends === 1, 'restart + expired cooldown sends again')

// manual test bypasses cooldown and backoff
const manualStore = new UsagePushStore(join(userData, 'usage-push-manual.json'))
configure(manualStore, { wecom: { url: 'https://wecom.test/hook?key=3' } })
let manualClock = 1_700_000_000_000
const manualSends = []
const manualEngine = createPushEngine({
  store: manualStore,
  send: async (channel, cred, title) => {
    manualSends.push({ channel, title })
    return manualSends.length === 1
      ? { ok: false, status: 500, error: 'failed' }
      : { ok: true, status: 200 }
  },
  translate,
  now: () => manualClock,
  resendIntervalMs: 0
})
await manualEngine.offerAlerts([alert], alertSettings)
const tablesBefore = manualStore.snapshotTables()
const testResult = await manualEngine.testChannel('wecom')
const tablesAfter = manualStore.snapshotTables()
ok(manualSends.length === 2, 'manual test sends despite cooldown')
ok(testResult.ok === true, 'manual test returns the sender result')
ok(manualSends[1].title === 'usage.push.testMessageTitle', 'manual test uses the test copy')
ok(
  JSON.stringify(tablesBefore.cooldown) === JSON.stringify(tablesAfter.cooldown) &&
    JSON.stringify(tablesBefore.backoff) === JSON.stringify(tablesAfter.backoff),
  'manual test writes neither the cooldown nor the backoff table'
)
ok((await manualEngine.testChannel('ntfy')).error === 'not-configured', 'manual test of an unconfigured channel is refused')
ok((await manualEngine.testChannel('nope')).error === 'invalid-channel', 'unknown channel id is refused')

// hourly resend timer
console.log('resend timer:')
const timerPath = join(userData, 'usage-push-timer.json')
const timerStore = new UsagePushStore(timerPath)
configure(timerStore, { wecom: { url: 'https://wecom.test/hook?key=4' } })
let timerClock = 1_700_000_000_000
let timerSends = 0
const timerEngine = createPushEngine({
  store: timerStore,
  send: async () => {
    timerSends += 1
    return { ok: true, status: 200 }
  },
  translate,
  now: () => timerClock,
  resendIntervalMs: 40,
  getAlerts: () => [alert],
  getAlertSettings: () => alertSettings
})
const timerState = timerEngine.getResendTimerState()
ok(timerState !== null && timerState.intervalMs === 40, 'resend timer is armed')
ok(timerState !== null && timerState.ref === false, 'resend timer is unref-ed')
await timerEngine.offerAlerts([alert], alertSettings)
ok(timerSends === 1, 'manual offer sends once')
timerClock += PUSH_COOLDOWN_MS + 1
await sleep(140)
ok(timerSends === 2, 'hourly-style tick re-sends after the cooldown')
timerEngine.dispose()
timerClock += PUSH_COOLDOWN_MS + 1
const afterDispose = timerSends
await sleep(120)
ok(timerSends === afterDispose, 'dispose stops the resend timer')

// ---- 3. real sender over a local HTTP fixture -------------------------------
console.log('sender HTTP paths:')
let ilinkSends = 0
let ilinkMode = 'ok'
let lastRequest = null
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => {
    body += chunk
  })
  req.on('end', () => {
    lastRequest = { url: req.url, method: req.method, headers: req.headers, body }
    const send = (status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    const path = (req.url ?? '').split('?')[0]
    if (path.startsWith('/wecom-ok')) return send(200, { errcode: 0 })
    if (path.startsWith('/wecom-fail')) {
      // Echo the full webhook URL: the sender must redact it.
      return send(200, { errcode: 40058, errmsg: 'rejected https://wecom.test/wecom-fail' })
    }
    if (path.startsWith('/bot')) {
      if (path.includes('FAIL')) return send(400, { ok: false, description: 'Bad Request' })
      return send(200, { ok: true })
    }
    if (path.startsWith('/ntfy-ok')) return send(200, { id: 'publish-id' })
    if (path === '/ilink/bot/sendmessage') {
      ilinkSends += 1
      if (ilinkSends === 1) return send(200, { ret: -2, errmsg: 'prepare failed' })
      if (ilinkMode === 'noack') return send(200, { ret: 0 })
      return send(200, { ret: 0, message_id: 'm1' })
    }
    return send(404, { error: 'not found' })
  })
})
const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const localFetch = (url, init) => {
  const parsed = new URL(url)
  return fetch(`http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`, init)
}

const wecomSender = createWebhookSender({ fetchImpl: localFetch, ilink: null })
const wecomOk = await wecomSender('wecom', { url: 'https://wecom.test/wecom-ok' }, 'A', 'B')
ok(wecomOk.ok === true && wecomOk.status === 200, 'wecom: HTTP 200 + errcode 0 is success')

const wecomBad = await wecomSender('wecom', { url: 'https://wecom.test/wecom-fail' }, 'A', 'B')
ok(wecomBad.ok === false && wecomBad.error.includes('40058'), 'wecom: platform errcode surfaces as a failure')
ok(!wecomBad.error.includes('wecom.test'), 'wecom: error detail redacts the webhook URL')
ok(wecomBad.error.includes('[redacted]') || wecomBad.error.includes('[url]'), 'wecom: redaction marker present')

const telegramFail = await wecomSender('telegram', { token: '123:FAIL', chatId: '1' }, 'A', 'B')
ok(telegramFail.ok === false && telegramFail.error.includes('Bad Request'), 'telegram: HTTP failure carries the platform message')
ok(!telegramFail.error.includes('https://'), 'telegram: error carries no raw URL')

const ntfySender = createWebhookSender({ fetchImpl: localFetch, ilink: null })
const ntfyOk = await ntfySender('ntfy', { url: 'https://ntfy.test/ntfy-ok', topic: 'topic' }, 'Title', 'Body')
ok(ntfyOk.ok === true, 'ntfy: JSON receipt is success')
ok(lastRequest.headers['x-title'] === 'Title', 'ntfy: X-Title header reaches the server')
ok(lastRequest.headers['content-type'] === 'text/plain', 'ntfy: text/plain content type')

// iLink prepare-failed recovery
const ilinkSender = createWebhookSender({
  fetchImpl: localFetch,
  ilink: {
    ensureWarm: async () => true,
    recover: async () => true
  }
})
ilinkSends = 0
ilinkMode = 'ok'
const ilinkOk = await ilinkSender('weixin', { token: 'bot-token', userId: 'user@im.wechat' }, 'A', 'B')
ok(ilinkOk.ok === true, 'weixin: prepare-failed then recovery delivers')
ok(ilinkSends === 2, 'weixin: exactly one recovery retry')

ilinkSends = 0
ilinkMode = 'noack'
const ilinkNoAck = await ilinkSender('weixin', { token: 'bot-token', userId: 'user@im.wechat' }, 'A', 'B')
ok(ilinkNoAck.ok === false && ilinkNoAck.error === 'weixin-noack', 'weixin: ret 0 without message_id is weixin-noack')

await new Promise((resolve) => server.close(resolve))

if (failed > 0) {
  console.error(`FAILED: ${failed} assertion(s)`)
  process.exit(1)
}
console.log('usage-push: all assertions passed')
