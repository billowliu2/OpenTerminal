/**
 * Usage refresh-service self-test (usage-refresh.mjs).
 *
 * Drives the bundled `src/main/usage/refresh.ts` against a local HTTP fixture
 * (no provider is ever contacted) plus a closed port for the failure path:
 *
 *   deepseek   → 200 JSON            (ok)
 *   siliconflow→ 401                 (keyInvalidNoPermission)
 *   openrouter → 200 non-JSON        (badJson)
 *   stepfun    → closed port         (networkFailed)
 *   kimi       → no stored key       (unconfigured)
 *   opencode   → disabled            (left untouched)
 *
 * It then pins the boundaries around a refresh: one broadcast carrying the full
 * state, the cache file on disk, `refreshAccount`/`testAccount` leaving both
 * untouched, the scheduler being `unref()`-ed and rebuilt on interval changes,
 * cache/settings restoration on the next start, and the snapshot store — only
 * a successful full refresh records history, keyed by the stable account id and
 * exposed through the current public account keys.
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/usage-refresh.mjs   (must exit 0)
 */
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)
const userData = mkdtempSync(join(tmpdir(), 'ot-usage-refresh-'))
process.env.OT_STUB_USERDATA = userData
const stub = require_('./electron-stub.cjs')

const { UsageAccountsStore } = require_('./.usage-accounts.cjs')
const { createUsageService, fetchUsage } = require_('./.usage-refresh.cjs')

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const close = (server) => new Promise((resolve) => server.close(resolve))
const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

const NOW = 1_700_000_000_000
const requests = []
const server = createServer((req, res) => {
  requests.push(req.url)
  if (req.url === '/user/balance') {
    return json(res, 200, {
      balance_infos: [{ currency: 'CNY', total_balance: '12.5', granted_balance: '2', topped_up_balance: '10.5' }]
    })
  }
  if (req.url === '/v1/user/info') return json(res, 401, { message: 'unauthorized' })
  if (req.url === '/api/v1/credits') {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    return res.end('this is not json')
  }
  json(res, 404, { message: 'not found' })
})
const port = await listen(server)

// A port nothing listens on: connect is refused immediately.
const deadServer = createServer()
const deadPort = await listen(deadServer)
await close(deadServer)

const fetchImpl = (url, init) => {
  const target = new URL(url)
  if (target.hostname === 'api.stepfun.com') {
    return fetch(`http://127.0.0.1:${deadPort}/v1/accounts`, init)
  }
  return fetch(`http://127.0.0.1:${port}${target.pathname}${target.search}`, init)
}

// ---- 1. fixtures ---------------------------------------------------------------
const accountsPath = join(userData, 'usage-accounts.json')
const cachePath = join(userData, 'usage-cache.json')
const settingsPath = join(userData, 'usage-settings.json')
const snapshotsPath = join(userData, 'usage-snapshots.json')
const alertsPath = join(userData, 'usage-alerts.json')
const store = new UsageAccountsStore(accountsPath)
const deep = store.saveAccount({ providerId: 'deepseek', apiKey: 'sk-deep', label: 'deep' })
const sf = store.saveAccount({ providerId: 'siliconflow', apiKey: 'sk-sf' })
const or = store.saveAccount({ providerId: 'openrouter', apiKey: 'sk-or' })
const step = store.saveAccount({ providerId: 'stepfun', apiKey: 'sk-step' })
const kimi = store.saveAccount({ providerId: 'kimi' })
const opencode = store.saveAccount({ providerId: 'opencode', apiKey: 'sk-oc', enabled: false })

const broadcasts = []
const broadcastFn = (channel, ...args) => broadcasts.push({ channel, args })
let changed = 0
let clock = NOW
const service = createUsageService({
  accountsStore: store,
  cachePath,
  settingsPath,
  snapshotsPath,
  alertsPath,
  fetchImpl,
  broadcastFn,
  now: () => clock,
  onChanged: () => {
    changed += 1
  }
})

// ---- 2. initial state + scheduler ---------------------------------------------
const initial = service.getState()
ok(initial.accounts.length === 6, 'getState returns every account')
ok(initial.settings.refreshMinutes === 30 && initial.settings.displayCurrency === 'CNY', 'settings default to 30 / CNY')
ok(initial.settings.displayMode === 'all', 'displayMode defaults to all')
ok(initial.lastRefreshAt === undefined, 'no lastRefreshAt before the first refresh')
ok(initial.results && Object.keys(initial.results).length === 0, 'no cached results on a fresh install')
const scheduler = service.getSchedulerState()
ok(scheduler !== null && scheduler.intervalMs === 1_800_000, 'default scheduler interval is 30 minutes')
ok(scheduler.ref === false, 'the refresh timer is unref-ed (cannot hold the process open)')
ok(broadcasts.length === 0, 'creating the service does not broadcast')

// ---- 3. refreshAll: concurrency, mapping, cache, broadcast --------------------
const result = await service.refreshAll()
ok(typeof result === 'object' && result !== null, 'refreshAll resolves with the result map')
ok(result['deepseek-0']?.status === 'ok', 'deepseek succeeds through the local server')
ok(result['deepseek-0'].metrics[0].remaining === 12.5, 'deepseek metrics survive the transport')
ok(result['deepseek-0'].fetchedAt === NOW, 'fetchedAt uses the injected clock')
ok(
  result['siliconflow-0']?.status === 'error' &&
    result['siliconflow-0'].error === 'Key 无效或无权限',
  '401 maps to keyInvalidNoPermission'
)
ok(
  result['openrouter-0']?.status === 'error' && result['openrouter-0'].error.includes('非 JSON'),
  'a non-JSON body maps to badJson'
)
ok(
  result['stepfun-0']?.status === 'error' && result['stepfun-0'].error.includes('网络请求失败'),
  'a refused connection maps to networkFailed'
)
ok(result['kimi-0']?.status === 'unconfigured', 'an account without a stored key is unconfigured')
ok(result['opencode-0'] === undefined, 'a disabled account is not refreshed')
ok(requests.includes('/user/balance') && requests.includes('/v1/user/info'), 'the fixture server saw the provider calls')

ok(
  broadcasts.filter((b) => b.channel === 'usage:changed').length === 1,
  'refreshAll broadcasts the usage state exactly once'
)
const alertsBroadcasts = broadcasts.filter((b) => b.channel === 'usage:alerts:changed')
ok(alertsBroadcasts.length === 1, 'refreshAll also broadcasts the derived alert set once')
ok(Array.isArray(alertsBroadcasts[0].args[0].alerts), 'the alert broadcast carries the full alert array')
const pushed = broadcasts.find((b) => b.channel === 'usage:changed').args[0]
ok(pushed.accounts.length === 6 && !('apiKey' in pushed.accounts[0]), 'the broadcast carries the public account shape')
ok(pushed.results['deepseek-0'].status === 'ok' && pushed.lastRefreshAt === NOW, 'the broadcast carries results + lastRefreshAt')
ok(changed === 1, 'onChanged is notified once per refresh')

const cacheRaw = readFileSync(cachePath, 'utf8')
const cache = JSON.parse(cacheRaw)
ok(cache.lastRefreshAt === NOW, 'the cache file records lastRefreshAt')
ok(cache.results['deepseek-0'].status === 'ok', 'the cache file records results')
ok(!cacheRaw.includes('sk-deep'), 'the cache never contains API keys')

// ---- 3b. snapshots: only a successful refreshAll records history ------------
const snapRaw = readFileSync(snapshotsPath, 'utf8')
const snapStore = JSON.parse(snapRaw)
ok(deep.id in snapStore, 'snapshots are keyed by the stable account id')
ok(!Object.keys(snapStore).some((key) => /^deepseek-\d+$/.test(key)), 'snapshots are NOT keyed by provider-index')
ok(snapStore[deep.id].length === 1, 'one successful refreshAll records one observation')
ok(snapStore[deep.id][0].balances?.CNY === 12.5, 'the observation keeps the primary balance currency')
ok(!snapRaw.includes('sk-deep'), 'the snapshot file never contains API keys')

const publicSnapshots = service.getSnapshots(
  ['deepseek-0', 'siliconflow-0', 'kimi-0', 'opencode-0', 'ghost-0', 'deepseek-0'],
  null
)
ok(publicSnapshots['deepseek-0']?.length === 1, 'getSnapshots maps the public accountKey to the stable id')
ok(Array.isArray(publicSnapshots['siliconflow-0']) && publicSnapshots['siliconflow-0'].length === 0, 'an error result records no snapshot')
ok(Array.isArray(publicSnapshots['kimi-0']) && publicSnapshots['kimi-0'].length === 0, 'an unconfigured account records no snapshot')
ok(Array.isArray(publicSnapshots['opencode-0']) && publicSnapshots['opencode-0'].length === 0, 'a disabled account records no snapshot')
ok(!('ghost-0' in publicSnapshots), 'an unknown / deleted public key is ignored')
ok(publicSnapshots['deepseek-0'].every((snap) => !('apiKey' in snap)), 'public snapshot shapes carry no secret field')
ok(service.getSnapshots([], null) && Object.keys(service.getSnapshots([], null)).length === 0, 'an empty key list returns an empty map')
ok(service.getSnapshots(['deepseek-0'], 0)['deepseek-0']?.length === 1, 'days=0 clamps to 1')
ok(service.getSnapshots(['deepseek-0'], 999)['deepseek-0']?.length === 1, 'days=999 clamps to 90')
const manyKeys = Array.from({ length: 600 }, (_, i) => (i === 0 ? 'deepseek-0' : `ghost-${i}`))
const cappedKeys = service.getSnapshots(manyKeys, null)
ok(cappedKeys['deepseek-0']?.length === 1, 'getSnapshots caps the key list but still serves a valid key inside the cap')
ok(!('x'.repeat(200) in service.getSnapshots(['x'.repeat(200)], null)), 'an over-long public key is ignored')

// ---- 4. refreshAccount / testAccount stay local -------------------------------
// Advance the clock past the 5-minute throttle: if either path recorded a
// snapshot, the count would grow.
clock = NOW + 10 * 60_000
const snapCountBeforeSingle = service.getSnapshots(['deepseek-0'], null)['deepseek-0'].length
const beforeBroadcasts = broadcasts.filter((b) => b.channel === 'usage:changed').length
const beforeCache = readFileSync(cachePath, 'utf8')
const single = await service.refreshAccount(deep.id)
ok(single.status === 'ok', 'refreshAccount refreshes one account')
ok(service.getSnapshots(['deepseek-0'], null)['deepseek-0'].length === snapCountBeforeSingle, 'refreshAccount does not record a snapshot')
ok(
  broadcasts.filter((b) => b.channel === 'usage:changed').length === beforeBroadcasts,
  'refreshAccount does not broadcast'
)
ok(readFileSync(cachePath, 'utf8') === beforeCache, 'refreshAccount does not rewrite the cache')
const missing = await service.refreshAccount('no-such-id')
ok(missing.status === 'error' && missing.error.length > 0, 'refreshAccount of a missing id returns an error')

const accountCount = store.listAccounts().length
const tested = await service.testAccount('deepseek', 'sk-live-test')
ok(tested.status === 'ok' && tested.metrics[0].remaining === 12.5, 'testAccount issues a real parse')
ok(store.listAccounts().length === accountCount, 'testAccount does not add an account')
ok(
  broadcasts.filter((b) => b.channel === 'usage:changed').length === beforeBroadcasts,
  'testAccount does not broadcast'
)
ok(service.getSnapshots(['deepseek-0'], null)['deepseek-0'].length === snapCountBeforeSingle, 'testAccount does not record a snapshot')
ok(readFileSync(cachePath, 'utf8') === beforeCache, 'testAccount does not touch the cache')
const unknownTest = await service.testAccount('nope', 'sk')
ok(unknownTest.status === 'error', 'testAccount of an unknown provider returns an error')

// ---- 5. settings: sanitize, persist, scheduler --------------------------------
const beforeSettings = broadcasts.filter((b) => b.channel === 'usage:changed').length
const five = service.setSettings({ refreshMinutes: 5 })
ok(five.refreshMinutes === 5 && five.displayCurrency === 'CNY', 'setSettings merges a partial patch')
ok(JSON.stringify(five.planOrder) === '[]', 'an untouched planOrder stays empty')
ok(JSON.parse(readFileSync(settingsPath, 'utf8')).refreshMinutes === 5, 'settings are persisted')
ok(five.displayMode === 'all', 'a refreshMinutes-only patch keeps the default displayMode')
const noCache = service.setSettings({ displayMode: 'no-cache' })
ok(noCache.displayMode === 'no-cache' && noCache.refreshMinutes === 5, 'displayMode is persisted without resetting other fields')
ok(JSON.parse(readFileSync(settingsPath, 'utf8')).displayMode === 'no-cache', 'displayMode reaches usage-settings.json')
const invalidMode = service.setSettings({ displayMode: 'weird' })
ok(invalidMode.displayMode === 'all' && invalidMode.refreshMinutes === 5, 'an invalid displayMode falls back to all')
const ordered = service.setSettings({ planOrder: ['deepseek-0', 'kimi-0'] })
ok(
  ordered.refreshMinutes === 5 && JSON.stringify(ordered.planOrder) === '["deepseek-0","kimi-0"]',
  'a planOrder-only patch keeps the other settings'
)
ok(
  JSON.stringify(JSON.parse(readFileSync(settingsPath, 'utf8')).planOrder) ===
    '["deepseek-0","kimi-0"]',
  'planOrder is persisted to usage-settings.json'
)
ok(
  broadcasts.filter((b) => b.channel === 'usage:changed').length ===
    beforeSettings + 4,
  'setSettings broadcasts the new state'
)
const fiveTimer = service.getSchedulerState()
ok(fiveTimer !== null && fiveTimer.intervalMs === 300_000 && fiveTimer.ref === false, 'the timer is rebuilt at 5 minutes, still unref-ed')

service.setSettings({ refreshMinutes: 0 })
ok(service.getSchedulerState() === null, 'refreshMinutes=0 clears the timer')

service.setSettings({ refreshMinutes: 15 })
ok(service.getSchedulerState()?.intervalMs === 900_000, 'a later interval recreates the timer')

const bad = service.setSettings({ refreshMinutes: 999, displayCurrency: 'usd' })
ok(bad.refreshMinutes === 30 && bad.displayCurrency === 'CNY', 'invalid settings fall back to defaults')
ok(JSON.stringify(bad.planOrder) === '["deepseek-0","kimi-0"]', 'a fallback patch keeps the saved order')
ok(service.getSchedulerState()?.intervalMs === 1_800_000, 'the timer follows the sanitized interval')

// ---- 6. restore from disk -----------------------------------------------------
service.dispose()
ok(service.getSchedulerState() === null, 'dispose clears the timer')

const restored = createUsageService({
  accountsStore: new UsageAccountsStore(accountsPath),
  cachePath,
  settingsPath,
  snapshotsPath,
  fetchImpl,
  broadcastFn,
  now: () => NOW + 1000
})
const restoredState = restored.getState()
ok(restoredState.results['deepseek-0']?.status === 'ok', 'results are restored from the cache file')
ok(restoredState.lastRefreshAt === NOW, 'lastRefreshAt is restored from the cache file')
ok(restoredState.settings.refreshMinutes === 30, 'settings are restored from usage-settings.json')
ok(restoredState.settings.displayMode === 'all', 'displayMode is restored from usage-settings.json')
ok(
  JSON.stringify(restoredState.settings.planOrder) === '["deepseek-0","kimi-0"]',
  'planOrder is restored from usage-settings.json'
)
restored.dispose()

// ---- 7. transport guards ------------------------------------------------------
const fakeDef = {
  id: 'fake',
  name: 'Fake',
  taglineKey: 'usage.providers.deepseek.tagline',
  docsUrl: '',
  keyUrl: '',
  buildRequest: () => ({ url: 'ftp://example.com/x', headers: {} }),
  parseResponse: async () => []
}
const badUrl = await fetchUsage(fakeDef, { apiKey: 'k' }, 'zh-CN', fetchImpl)
ok(badUrl.status === 'error' && badUrl.error.includes('unsupported URL'), 'non-http(s) URLs are refused before transport')

const captured = []
const guardedDef = {
  ...fakeDef,
  id: 'fake-http',
  buildRequest: () => ({ url: 'https://example.com/x', headers: { Authorization: 'Bearer x', Weird: 42 } }),
  parseResponse: async () => [{ id: 'm', label: 'm', kind: 'percent', percent: 1 }]
}
const guarded = await fetchUsage(guardedDef, { apiKey: 'k' }, 'zh-CN', async (url, init) => {
  captured.push(init)
  return new Response('{}', { status: 200 })
})
ok(guarded.status === 'ok', 'a well-formed request reaches the injector')
ok(captured[0].headers.Authorization === 'Bearer x' && !('Weird' in captured[0].headers), 'non-string header values are dropped')
ok(captured[0].signal !== undefined, 'every request carries an AbortSignal timeout')

const opencode401 = await fetchUsage(
  {
    ...guardedDef,
    id: 'opencode',
    buildRequest: () => ({ url: 'https://example.com/x', headers: {} })
  },
  { apiKey: 'k' },
  'zh-CN',
  async () => new Response('{}', { status: 401 })
)
ok(opencode401.status === 'error' && opencode401.error.includes('Go 订阅'), 'opencode 401 keeps its Go-subscription copy')

// ---- 8. deleting an account removes its stable-id history --------------------
const deleter = createUsageService({
  accountsStore: new UsageAccountsStore(accountsPath),
  cachePath,
  settingsPath,
  snapshotsPath,
  fetchImpl,
  broadcastFn,
  now: () => clock
})
deleter.deleteAccount(deep.id)
ok(!('deepseek-0' in deleter.getSnapshots(['deepseek-0'], null)), 'a deleted account key no longer maps to history')
const snapAfterDelete = JSON.parse(readFileSync(snapshotsPath, 'utf8'))
ok(!(deep.id in snapAfterDelete), 'deleting the account removes its stable-id history from the file')
deleter.dispose()

await close(server)

if (failed > 0) {
  console.error(`FAILED: ${failed} assertion(s)`)
  process.exit(1)
}
console.log('usage-refresh: all assertions passed')
