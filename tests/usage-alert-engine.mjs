/**
 * Alert engine self-test (usage-alert-engine.mjs).
 *
 * Drives the REAL main-process engine (`src/main/usage/alertEngine.ts`) and the
 * REAL refresh service (`createUsageService`) against temporary files and a
 * local HTTP fixture — no provider, no network, no Electron window:
 *
 *   - a full refresh derives the live set, writes usage-alerts.json once and
 *     broadcasts exactly one event carrying `{alerts,newAlerts}`;
 *   - a second refresh with the same readings announces nothing new;
 *   - loading/error results keep the previous rows; only `ok` results derive;
 *   - the master switch off keeps history, clears the restore timers and emits
 *     no new rows, and re-enabling never replays the stored history;
 *   - a channel-switch-only patch does not re-derive (no replayed popups);
 *   - re-enabling the master publishes `usage:changed` (already on) before the
 *     alert event, and still exactly one state broadcast per patch;
 *   - deep merge: flipping a channel keeps the four balance floors, and a
 *     partial lowBalance patch keeps the other currencies;
 *   - markRead(id|'all') persists and broadcasts with an empty newAlerts;
 *   - restore timers actually fire (short real delays), are unref-ed, and the
 *     32-bit ceiling is planned by the pure helper;
 *   - deleting an account moves the survivor's alerts, cached results and plan
 *     order to the freed key (never inheriting the deleted account's);
 *   - dispose clears the timers.
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/usage-alert-engine.mjs  (must exit 0)
 */
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)
const userData = mkdtempSync(join(tmpdir(), 'ot-usage-alerts-'))
process.env.OT_STUB_USERDATA = userData
const stub = require_('./electron-stub.cjs')

const { UsageAccountsStore } = require_('./.usage-accounts.cjs')
const { createUsageService } = require_('./.usage-refresh.cjs')
const { createAlertEngine, planRestoreTimer, buildRestoredAlert, applyRestoredAlert, ALERT_MAX_TIMER_MS, ALERT_RESTORE_GRACE_MS } = require_('./.usage-alert-engine.cjs')

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const close = (server) => new Promise((resolve) => server.close(resolve))

// ---- fixture server: one endpoint per provider under test --------------------
let zhipuPercent = 95
let zhipuResetInMs = 30 * 60_000
const server = createServer((req, res) => {
  if (req.url === '/api/monitor/usage/quota/limit') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        success: true,
        data: {
          level: 'pro',
          limits: [
            {
              type: 'TOKENS_LIMIT',
              unit: 3,
              percentage: zhipuPercent,
              nextResetTime: Date.now() + zhipuResetInMs
            }
          ]
        }
      })
    )
    return
  }
  if (req.url === '/user/balance') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '1.5', granted_balance: '0', topped_up_balance: '1.5' }]
      })
    )
    return
  }
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end('{}')
})
const port = await listen(server)

const fetchImpl = (url, init) => {
  const target = new URL(url)
  return fetch(`http://127.0.0.1:${port}${target.pathname}${target.search}`, init)
}

const accountsPath = join(userData, 'usage-accounts.json')
const cachePath = join(userData, 'usage-cache.json')
const settingsPath = join(userData, 'usage-settings.json')
const snapshotsPath = join(userData, 'usage-snapshots.json')
const alertsPath = join(userData, 'usage-alerts.json')

const readAlertsFile = () => JSON.parse(readFileSync(alertsPath, 'utf8'))
const readJsonFile = (file) => JSON.parse(readFileSync(file, 'utf8'))
const makeService = (clock, extra = {}) =>
  createUsageService({
    accountsStore: new UsageAccountsStore(accountsPath),
    cachePath,
    settingsPath,
    snapshotsPath,
    alertsPath,
    fetchImpl,
    now: () => clock.value,
    ...extra
  })

// ---- 1. pure restore planning ------------------------------------------------
console.log('restore planning:')
ok(
  JSON.stringify(planRestoreTimer(60_000)) === JSON.stringify({ kind: 'fire', ms: 60_000 + ALERT_RESTORE_GRACE_MS }),
  'a short delay arms one shot at reset + grace'
)
const farDelay = 40 * 24 * 60 * 60_000
const farPlan = planRestoreTimer(farDelay)
ok(farPlan.kind === 'wake', 'a delay beyond the 32-bit ceiling wakes halfway instead of firing at once')
ok(farPlan.ms > 0 && farPlan.ms <= ALERT_MAX_TIMER_MS, 'the wake delay fits inside setTimeout')
const sourceRow = {
  id: 'alpha-0:high-usage:w',
  level: 'warning',
  accountKey: 'alpha-0',
  agentName: 'Work',
  kind: 'high-usage',
  metricId: 'w',
  windowLabel: '5h',
  resetsAt: 1_000,
  firstSeenAt: 0,
  lastSeenAt: 0,
  read: false
}
const restored = buildRestoredAlert(sourceRow, 2_000)
ok(restored !== null && restored.id === 'alpha-0:window-restored:w:1000' && restored.kind === 'window-restored', 'the restored row is built from the source row')
ok(buildRestoredAlert({ ...sourceRow, metricId: undefined }, 2_000) === null, 'a row without a metric id builds nothing')
const closed = applyRestoredAlert(
  [sourceRow, { ...sourceRow, id: 'alpha-0:window-reset:w', kind: 'window-reset' }, { ...sourceRow, id: 'other', accountKey: 'beta-0' }],
  restored
)
ok(
  closed.find((a) => a.id === sourceRow.id).resolved === true &&
    closed.find((a) => a.id === 'alpha-0:window-reset:w').resolved === true &&
    closed.find((a) => a.id === 'other').resolved === undefined,
  'the pending rows of that window close; other accounts are untouched'
)
ok(applyRestoredAlert(closed, restored).length === closed.length, 'the same reset point is announced once')

// ---- 2. engine on its own: persistence + broadcast --------------------------
console.log('engine store:')
const enginePath = join(userData, 'engine-only.json')
const engineEvents = []
const engine = createAlertEngine({
  filePath: enginePath,
  channel: 'usage:alerts:changed',
  broadcastFn: (channel, payload) => engineEvents.push({ channel, payload }),
  now: () => 10_000
})
const derived = engine.derive(
  {
    accounts: [{ id: 'a1', providerId: 'alpha', label: 'Work', enabled: true }],
    providerNames: { alpha: 'Alpha' },
    results: { 'alpha-0': { status: 'ok', metrics: [{ id: 'w', label: '5h', kind: 'percent', percent: 95 }] } },
    now: 10_000
  },
  { enabled: true, desktopPopup: true, trayBalloon: true, pushEnabled: false, thresholds: { resetSoonMin: 60, highUsagePct: 90, lowBalance: { CNY: 5, USD: 1, HKD: 5, TWD: 30 } } }
)
ok(engineEvents.length === 1 && engineEvents[0].channel === 'usage:alerts:changed', 'one change broadcasts once')
ok(derived.newAlerts.length === 1 && derived.alerts.length === 1, 'the event carries the full set plus the new row')
ok(engine.getState().unread === 1, 'the state reports one unread row')
ok(existsSync(enginePath) && readJsonFile(enginePath).alerts.length === 1, 'the set is written to disk')
const stateShape = engine.getState()
ok(!('newAlerts' in stateShape), 'getState never carries newAlerts (a hydrate must not replay)')

const readState = engine.markRead('all')
ok(readState.unread === 0 && readState.alerts.every((a) => a.read), 'markRead(all) clears the badge')
ok(engineEvents.at(-1).payload.newAlerts.length === 0, 'a read broadcast carries no new rows')

const reloaded = createAlertEngine({
  filePath: enginePath,
  channel: 'usage:alerts:changed',
  broadcastFn: () => {},
  now: () => 20_000
})
ok(reloaded.getState().alerts.length === 1 && reloaded.getState().alerts[0].read === true, 'read state survives a restart')
reloaded.dispose()
engine.dispose()

// ---- 3. refresh → derive → broadcast ---------------------------------------
console.log('refresh integration:')
const store = new UsageAccountsStore(accountsPath)
const zhipu = store.saveAccount({ providerId: 'zhipu', apiKey: 'k-zhipu', label: 'GLM' })
const deepseek = store.saveAccount({ providerId: 'deepseek', apiKey: 'k-deep', label: 'Deep' })

const clock = { value: Date.now() }
const broadcasts = []
const alertEvents = []
const hookEvents = []
let service = makeService(clock, {
  broadcastFn: (channel, ...args) => broadcasts.push({ channel, args }),
  onAlertsChanged: (event, settings) => hookEvents.push({ event, settings })
})

const before = service.getAlertState()
ok(before.alerts.length === 0 && before.unread === 0, 'a fresh install starts with no alerts')

await service.refreshAll()
const afterFirst = service.getAlertState()
ok(afterFirst.alerts.length >= 2, 'the refresh derives alert rows')
ok(
  afterFirst.alerts.some((a) => a.kind === 'high-usage') &&
    afterFirst.alerts.some((a) => a.kind === 'low-balance'),
  'both the 95% window and the CNY 1.5 balance fire'
)
const firstBroadcast = broadcasts.filter((b) => b.channel === 'usage:alerts:changed')
ok(firstBroadcast.length === 1, 'one alert broadcast per refresh')
ok(firstBroadcast[0].args[0].newAlerts.length === afterFirst.alerts.length, 'every derived row is new on the first round')
ok(hookEvents.length === 1 && hookEvents[0].event.alerts.length === afterFirst.alerts.length, 'onAlertsChanged sees the same full set')
ok(existsSync(alertsPath) && readAlertsFile().alerts.length === afterFirst.alerts.length, 'usage-alerts.json holds the derived set')

const alertBroadcastsBefore = firstBroadcast.length
await service.refreshAll()
const secondRound = broadcasts.filter((b) => b.channel === 'usage:alerts:changed').slice(alertBroadcastsBefore)
ok(secondRound.length === 1, 'the second refresh still broadcasts (the set is authoritative)')
ok(secondRound[0].args[0].newAlerts.length === 0, 'but announces nothing new — no replayed popup')

// ---- 4. loading / error keep rows, ok re-derives ----------------------------
console.log('status handling:')
const directEngineEvents = []
const direct = createAlertEngine({
  filePath: join(userData, 'engine-status.json'),
  channel: 'usage:alerts:changed',
  broadcastFn: (_c, payload) => directEngineEvents.push(payload),
  now: () => 50_000
})
const settings = {
  enabled: true,
  desktopPopup: true,
  trayBalloon: true,
  pushEnabled: false,
  thresholds: { resetSoonMin: 60, highUsagePct: 90, lowBalance: { CNY: 5, USD: 1, HKD: 5, TWD: 30 } }
}
const accounts = [{ id: 'a1', providerId: 'alpha', label: 'Work', enabled: true }]
const okMetrics = { status: 'ok', metrics: [{ id: 'w', label: '5h', kind: 'percent', percent: 95 }] }
direct.derive({ accounts, providerNames: { alpha: 'Alpha' }, results: { 'alpha-0': okMetrics }, now: 50_000 }, settings)
const heldLoading = direct.derive(
  { accounts, providerNames: { alpha: 'Alpha' }, results: { 'alpha-0': { status: 'loading' } }, now: 60_000 },
  settings
)
ok(heldLoading.alerts.length === 1 && heldLoading.alerts[0].resolved === undefined, 'a loading result keeps the row live')
ok(heldLoading.newAlerts.length === 0, 'and does not announce it again')
const heldError = direct.derive(
  { accounts, providerNames: { alpha: 'Alpha' }, results: { 'alpha-0': { status: 'error' } }, now: 70_000 },
  settings
)
ok(heldError.alerts[0]?.resolved === undefined, 'an error result keeps the row live too')
const resolvedRound = direct.derive(
  {
    accounts,
    providerNames: { alpha: 'Alpha' },
    results: { 'alpha-0': { status: 'ok', metrics: [{ id: 'w', label: '5h', kind: 'percent', percent: 40 }] } },
    now: 80_000
  },
  settings
)
ok(resolvedRound.alerts[0]?.resolved === true && resolvedRound.newAlerts.length === 0, 'a settled ok result resolves the row without announcing it')
direct.dispose()

// ---- 5. master switch ------------------------------------------------------
console.log('master switch:')
const offEngineEvents = []
const offEngine = createAlertEngine({
  filePath: join(userData, 'engine-master.json'),
  channel: 'usage:alerts:changed',
  broadcastFn: (_c, payload) => offEngineEvents.push(payload),
  now: () => 100_000
})
const liveRow = { status: 'ok', metrics: [{ id: 'w', label: '5h', kind: 'percent', percent: 95 }] }
offEngine.derive({ accounts, providerNames: { alpha: 'Alpha' }, results: { 'alpha-0': liveRow }, now: 100_000 }, settings)
const offSettings = { ...settings, enabled: false }
const offRound = offEngine.derive(
  { accounts, providerNames: { alpha: 'Alpha' }, results: { 'alpha-0': liveRow }, now: 110_000 },
  offSettings
)
ok(offRound.newAlerts.length === 0, 'master off announces nothing')
ok(offEngine.getState().alerts.length === 1, 'history is kept while off')
ok(offEngineEvents.at(-1).alerts.length === 1, 'and is still broadcast (a renderer must see it)')
const reenabled = offEngine.derive(
  { accounts, providerNames: { alpha: 'Alpha' }, results: { 'alpha-0': liveRow }, now: 120_000 },
  settings
)
ok(reenabled.newAlerts.length === 0, 're-enabling does not replay the stored history')
ok(reenabled.alerts[0].firstSeenAt === 100_000, 'the row keeps its original first sighting')
offEngine.dispose()

// ---- 6. settings deep merge through the service ----------------------------
console.log('settings:')
const beforePatch = service.getState().settings
const patched = service.setSettings({ alerts: { desktopPopup: false } })
ok(patched.alerts.desktopPopup === false, 'a channel switch applies')
ok(patched.alerts.thresholds.highUsagePct === 90, 'and does not reset the thresholds')
ok(patched.alerts.thresholds.lowBalance.CNY === 5, 'including the balance floors')
ok(patched.displayMode === beforePatch.displayMode && patched.refreshMinutes === beforePatch.refreshMinutes, 'other settings are untouched')
const channelsBefore = broadcasts.filter((b) => b.channel === 'usage:alerts:changed').length
service.setSettings({ alerts: { trayBalloon: false } })
const channelsAfter = broadcasts.filter((b) => b.channel === 'usage:alerts:changed').length
ok(channelsAfter === channelsBefore, 'a channel-only patch does not re-broadcast the alert set')

const thresholdPatched = service.setSettings({ alerts: { thresholds: { lowBalance: { USD: 3 } } } })
ok(thresholdPatched.alerts.thresholds.lowBalance.USD === 3, 'a partial lowBalance patch applies')
ok(thresholdPatched.alerts.thresholds.lowBalance.CNY === 5, 'and keeps the other currencies')
const settingsFile = JSON.parse(readFileSync(settingsPath, 'utf8'))
ok(settingsFile.alerts.thresholds.lowBalance.USD === 3, 'the patch is persisted')
ok(service.getAlertSettings().thresholds.lowBalance.USD === 3, 'getAlertSettings reports the merged value')

// ---- 7. master re-enable: the state broadcast goes first -------------------
// The renderer's notification host queues new rows on the alert channel and
// drains them one microtask later, reading `settings.alerts.enabled` at that
// moment. Re-enabling the master must publish the UsageState BEFORE the alert
// derive broadcasts, or the drain still sees the old `false` and drops the
// fresh notices. It must also stay exactly one state broadcast per patch.
console.log('master re-enable ordering:')
service.setSettings({ alerts: { enabled: false } })
const reopenMark = broadcasts.length
service.setSettings({ alerts: { enabled: true } })
const reopenEvents = broadcasts.slice(reopenMark)
const reopenOrder = reopenEvents.map((b) => b.channel)
const reopenState = reopenEvents.find((b) => b.channel === 'usage:changed')
ok(
  reopenOrder.filter((c) => c === 'usage:changed').length === 1 &&
    reopenOrder.filter((c) => c === 'usage:alerts:changed').length === 1,
  're-enabling broadcasts one UsageState and one alert event (no duplicate state)'
)
ok(
  reopenOrder.indexOf('usage:changed') < reopenOrder.indexOf('usage:alerts:changed'),
  'and usage:changed lands before usage:alerts:changed'
)
ok(reopenState?.args[0]?.settings?.alerts?.enabled === true, 'the state the renderer sees first already has the master on')

// ---- 8. mark read through the service --------------------------------------
console.log('mark read:')
const unreadBefore = service.getAlertState()
ok(unreadBefore.unread > 0, 'the refreshed set has unread rows')
const oneId = unreadBefore.alerts.find((a) => !a.read && a.resolved !== true).id
const afterOne = service.markAlertRead(oneId)
ok(afterOne.alerts.find((a) => a.id === oneId).read === true, 'markAlertRead(id) flips that row')
ok(afterOne.unread === unreadBefore.unread - 1, 'and the badge drops by one')
const afterAll = service.markAlertRead('all')
ok(afterAll.unread === 0 && afterAll.alerts.every((a) => a.read), 'markAlertRead(all) clears everything')
ok(JSON.parse(readFileSync(alertsPath, 'utf8')).alerts.every((a) => a.read), 'the read state is persisted')
const readBroadcast = broadcasts.filter((b) => b.channel === 'usage:alerts:changed').at(-1)
ok(readBroadcast.args[0].newAlerts.length === 0, 'a read broadcast carries no new rows')
ok(service.markAlertRead('no-such-id').alerts.length === afterAll.alerts.length, 'an unknown id is a no-op')

// ---- 9. restore timer (real, short) ---------------------------------------
console.log('restore timer:')
const timerPath = join(userData, 'engine-timer.json')
const timerEvents = []
let timerClock = 1_000_000
// The real timer path: a genuine setTimeout, unref-ed by the engine. The reset
// point is 250ms out and the shipped grace is 1s, so the announcement lands
// ~1.25s of real time after the derive.
const timered = createAlertEngine({
  filePath: timerPath,
  channel: 'usage:alerts:changed',
  broadcastFn: (_c, payload) => timerEvents.push(payload),
  now: () => timerClock
})
const resetAt = timerClock + 250
timered.derive(
  {
    accounts,
    providerNames: { alpha: 'Alpha' },
    results: {
      'alpha-0': {
        status: 'ok',
        metrics: [{ id: 'w', label: '5h', kind: 'percent', percent: 100, resetsAt: resetAt }]
      }
    },
    now: timerClock
  },
  settings
)
ok(timered.getState().alerts.length === 1, 'an exhausted window is stored')
await sleep(ALERT_RESTORE_GRACE_MS + 500)
timerClock = resetAt + 1_500
const restoredEvent = timerEvents.find((payload) => payload.newAlerts.some((a) => a.kind === 'window-restored'))
ok(restoredEvent !== undefined, 'the timer fires and announces the restored window')
ok(
  restoredEvent?.newAlerts[0]?.id === `alpha-0:window-restored:w:${resetAt}`,
  'the announcement id carries the reset point'
)
ok(
  timered.getState().alerts.some((a) => a.kind === 'high-usage' && a.resolved === true),
  'the exhausted row is closed as resolved history'
)
ok(existsSync(timerPath) && JSON.parse(readFileSync(timerPath, 'utf8')).alerts.some((a) => a.kind === 'window-restored'), 'the announcement is persisted')
// A re-derive must not announce the same reset point twice.
const beforeSecond = timerEvents.length
timered.derive(
  { accounts, providerNames: { alpha: 'Alpha' }, results: { 'alpha-0': { status: 'ok', metrics: [] } }, now: timerClock },
  settings
)
ok(timerEvents.length === beforeSecond + 1, 'the next derive emits once (no duplicate restore row)')
ok(
  timerEvents.at(-1).newAlerts.filter((a) => a.kind === 'window-restored').length === 0,
  'and that event carries no second announcement'
)
timered.dispose()

// ---- 10. dispose + master off clear timers --------------------------------
console.log('timer lifecycle:')
let armed = 0
let cleared = 0
const counting = createAlertEngine({
  filePath: join(userData, 'engine-count.json'),
  channel: 'usage:alerts:changed',
  broadcastFn: () => {},
  now: () => timerClock,
  setTimer: () => {
    armed += 1
    return { unref: () => {} }
  },
  clearTimer: () => {
    cleared += 1
  }
})
const timerAccounts = [{ id: 'a1', providerId: 'alpha', enabled: true }]
const timerResults = {
  'alpha-0': { status: 'ok', metrics: [{ id: 'w', label: '5h', kind: 'percent', percent: 100, resetsAt: timerClock + 3_600_000 }] }
}
counting.derive({ accounts: timerAccounts, providerNames: { alpha: 'Alpha' }, results: timerResults, now: timerClock }, settings)
ok(armed === 1, 'one timer per pending window')
counting.derive({ accounts: timerAccounts, providerNames: { alpha: 'Alpha' }, results: timerResults, now: timerClock + 1_000 }, settings)
ok(armed === 1, 'a re-derive does not re-arm the same reset point')
counting.applySettings({ ...settings, enabled: false }, { accounts: timerAccounts, providerNames: { alpha: 'Alpha' }, results: timerResults, now: timerClock + 2_000 })
ok(cleared === 1 && counting.getState().alerts.length === 1, 'master off clears the timers but keeps history')
counting.applySettings(settings, { accounts: timerAccounts, providerNames: { alpha: 'Alpha' }, results: timerResults, now: timerClock + 3_000 })
ok(armed === 2, 're-enabling re-arms from the current results')
counting.remap({ renames: { 'alpha-0': 'alpha-9' }, removed: [] })
ok(armed === 3, 'an account rename re-arms the timer under the new key (the announcement is not lost)')
ok(
  counting.getState().alerts.every((a) => a.accountKey === 'alpha-9'),
  'and the stored rows follow the new key'
)
counting.dispose()
ok(cleared === 3, 'dispose clears every timer (the remap cleared and re-armed one in between)')

// ---- 11. account deletion: survivor stays correct --------------------------
console.log('account renumbering:')
// Start clean so the assertions describe exactly two accounts.
service.dispose()
const sharedDir = mkdtempSync(join(tmpdir(), 'ot-usage-alerts-ren-'))
const renAccounts = join(sharedDir, 'usage-accounts.json')
const renCache = join(sharedDir, 'usage-cache.json')
const renSettings = join(sharedDir, 'usage-settings.json')
const renSnapshots = join(sharedDir, 'usage-snapshots.json')
const renAlerts = join(sharedDir, 'usage-alerts.json')

const fixture = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  if (req.url === '/user/balance') {
    // The survivor's balance is far below the floor -> its alert must survive.
    res.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '0.5', granted_balance: '0', topped_up_balance: '0.5' }] }))
    return
  }
  res.end(JSON.stringify({ success: true, data: { level: 'pro', limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 10, nextResetTime: Date.now() + 86_400_000 }] } }))
})
const fixturePort = await listen(fixture)
const renFetch = (url, init) => {
  const target = new URL(url)
  return fetch(`http://127.0.0.1:${fixturePort}${target.pathname}`, init)
}

const renStore = new UsageAccountsStore(renAccounts)
const doomed = renStore.saveAccount({ providerId: 'deepseek', apiKey: 'k1', label: 'Doomed' })
const survivor = renStore.saveAccount({ providerId: 'deepseek', apiKey: 'k2', label: 'Survivor' })
let renClock = { value: Date.now() }
const renService = createUsageService({
  accountsStore: new UsageAccountsStore(renAccounts),
  cachePath: renCache,
  settingsPath: renSettings,
  snapshotsPath: renSnapshots,
  alertsPath: renAlerts,
  fetchImpl: renFetch,
  now: () => renClock.value,
  broadcastFn: () => {}
})
await renService.refreshAll()
const renInitial = renService.getAlertState()
ok(renInitial.alerts.length === 2, 'both accounts raise one low-balance row')
ok(renInitial.alerts.some((a) => a.accountKey === 'deepseek-1'), 'the survivor sits at deepseek-1')
renService.setSettings({ planOrder: ['deepseek-1', 'deepseek-0'], alerts: { desktopPopup: false } })
const survivorSeen = renInitial.alerts.find((a) => a.accountKey === 'deepseek-1').firstSeenAt
renClock.value += 60_000
renService.markAlertRead('all')
// Re-derive must keep the survivor's row read and its first sighting.
await renService.refreshAll()
const survivorBefore = renService.getAlertState().alerts.find((a) => a.accountKey === 'deepseek-1')
ok(survivorBefore?.read === true, 'the survivor row is read before the deletion')
ok(survivorBefore?.firstSeenAt === survivorSeen, 'and keeps its first sighting')

renService.deleteAccount(doomed.id)
const renAfter = renService.getAlertState()
ok(!renAfter.alerts.some((a) => a.id.startsWith('deepseek-1:')), 'no alert stays filed under the old survivor key')
const survivorAfter = renAfter.alerts.find((a) => a.id.startsWith('deepseek-0:'))
ok(survivorAfter !== undefined, 'the survivor row moved to the freed key')
ok(survivorAfter?.read === true, 'and kept its read state (it did not inherit the deleted row\'s)')
ok(survivorAfter?.firstSeenAt === survivorSeen, 'and its own first sighting')
ok(renAfter.alerts.length === 1, 'the deleted account\'s row is gone, not renamed')

const renState = renService.getState()
ok(Object.keys(renState.results).join(',') === 'deepseek-0', 'the cached result map holds only the survivor key')
ok(renState.results['deepseek-0']?.status === 'ok', 'with the survivor\'s own result')
ok(
  JSON.stringify(JSON.parse(readFileSync(renSettings, 'utf8')).planOrder) === '["deepseek-0"]',
  'the plan order follows the survivor and drops the removed key'
)
ok(JSON.parse(readFileSync(renAlerts, 'utf8')).alerts.length === 1, 'the alert file holds only the survivor row')
renService.dispose()

// ---- 12. startup: stored rows are not re-announced -------------------------
console.log('startup:')
const restartEvents = []
const restarted = createUsageService({
  accountsStore: new UsageAccountsStore(renAccounts),
  cachePath: renCache,
  settingsPath: renSettings,
  snapshotsPath: renSnapshots,
  alertsPath: renAlerts,
  fetchImpl: renFetch,
  now: () => renClock.value,
  broadcastFn: (channel, ...args) => restartEvents.push({ channel, args })
})
ok(restarted.getAlertState().alerts.length === 1, 'the stored row is loaded')
ok(restartEvents.length === 0, 'starting the service announces nothing (no popup on launch)')
await restarted.refreshAll()
const postStart = restartEvents.filter((e) => e.channel === 'usage:alerts:changed')
ok(postStart.length === 1 && postStart[0].args[0].newAlerts.length === 0, 'the first refresh announces nothing new for a known row')
restarted.dispose()

// ---- 13. a broken alert file never breaks the refresh ----------------------
console.log('robustness:')
writeFileSync(renAlerts, '{ not json', 'utf8')
const recovered = createUsageService({
  accountsStore: new UsageAccountsStore(renAccounts),
  cachePath: renCache,
  settingsPath: renSettings,
  snapshotsPath: renSnapshots,
  alertsPath: renAlerts,
  fetchImpl: renFetch,
  now: () => renClock.value,
  broadcastFn: () => {}
})
ok(recovered.getAlertState().alerts.length === 0, 'a corrupt alert file degrades to "no history"')
const recoveredRefresh = await recovered.refreshAll()
ok(Object.keys(recoveredRefresh).length === 1, 'and the refresh still completes')
ok(recovered.getAlertState().alerts.length === 1, 'the fresh derive repopulates the set')
recovered.dispose()

// ---- 14. the default timer is unref-ed (the process must be free to exit) --
// Nothing below awaits this timer: if `unref()` were missing, this script would
// hang here for an hour and `npm test` would time out. Reaching the exit line
// IS the assertion.
console.log('unref:')
const farEngine = createAlertEngine({
  filePath: join(userData, 'engine-far.json'),
  channel: 'usage:alerts:changed',
  broadcastFn: () => {},
  now: () => 5_000_000
})
farEngine.derive(
  {
    accounts,
    providerNames: { alpha: 'Alpha' },
    results: {
      'alpha-0': {
        status: 'ok',
        metrics: [{ id: 'w', label: 'Weekly', kind: 'percent', percent: 100, resetsAt: 5_000_000 + 60 * 60_000 }]
      }
    },
    now: 5_000_000
  },
  settings
)
ok(farEngine.getState().alerts.length === 1, 'a one-hour-out window is stored with its timer armed')

await close(fixture)
await close(server)
rmSync(userData, { recursive: true, force: true })
rmSync(sharedDir, { recursive: true, force: true })
void stub
void farEngine

if (failed > 0) {
  console.error(`FAILED: ${failed} assertion(s)`)
  process.exit(1)
}
console.log('usage-alert-engine: all assertions passed')
