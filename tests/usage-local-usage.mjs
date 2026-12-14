/**
 * Local agent usage self-test (usage-local-usage.mjs).
 *
 * Two halves:
 *
 * 1. The shared contract (`src/shared/usage/localUsage.ts`) is loaded directly
 *    through Node's type stripping: payload merging, the double-count guard,
 *    the graph → view-model aggregation (today / month / all-time anchored to
 *    the real local date, 33 clients, model matrix, credits series) and the
 *    trends-page projection.
 *
 * 2. The real main-process scan service (`src/main/usage/localUsage.ts`, via
 *    `tests/.usage-local-usage.cjs`) is driven with an injected fake runner,
 *    a temporary cache file and fake local collectors. Nothing here spawns
 *    tokscale, reads a real home directory or touches the network.
 *
 * Covered for the service: full scan + cache round-trip (restart reads the
 * cache), all-fail → per-client degraded merge + skippedClients, the
 * double-count guard (`mergeAlways` vs default skip), stderr/path/credential
 * redaction, scan failure keeping the previous cache, concurrent callers
 * sharing one in-flight scan, and a missing binary reporting honestly instead
 * of zeroes.
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/usage-local-usage.mjs   (must exit 0)
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

import {
  AGENT_CLIENTS,
  EMPTY_SCAN_REASON,
  hasClientEntries,
  mergeGraphPayloads,
  parseTokscaleGraph,
  toLocalTrendData
} from '../src/shared/usage/localUsage.ts'
import zhCN from '../src/shared/i18n/dicts/zh-CN/usage.ts'
import zhTW from '../src/shared/i18n/dicts/zh-TW/usage.ts'
import en from '../src/shared/i18n/dicts/en/usage.ts'
import ja from '../src/shared/i18n/dicts/ja/usage.ts'

const require_ = createRequire(import.meta.url)
const service = require_('./.usage-local-usage.cjs')

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const eq = (actual, expected, msg) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(same, same ? msg : `${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`)
}

const dirs = []
function tempDir(prefix = 'ot-local-usage-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

// ---- fixture builders ----------------------------------------------------

function contribution(date, overrides = {}) {
  return {
    date,
    totals: { tokens: 0, cost: 0, messages: 0, credits: 0 },
    tokenBreakdown: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    clients: [],
    intensity: 0,
    activeTimeMs: 0,
    ...overrides
  }
}

function entry(client, modelId, tokens, extra = {}) {
  return {
    client,
    modelId,
    providerId: 'test-provider',
    tokens,
    cost: 0,
    messages: 1,
    ...extra
  }
}

function payload(contributions) {
  return { meta: { source: 'fixture' }, contributions }
}

function dayTotals(entries) {
  const totals = { tokens: 0, cost: 0, messages: 0, credits: 0 }
  const tokenBreakdown = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const item of entries) {
    const input = item.tokens.input ?? 0
    const output = item.tokens.output ?? 0
    const cacheRead = item.tokens.cacheRead ?? 0
    const cacheWrite = item.tokens.cacheWrite ?? 0
    totals.tokens += input + output + cacheRead + cacheWrite
    totals.messages += 1
    totals.credits += item.credits ?? 0
    tokenBreakdown.input += input
    tokenBreakdown.output += output
    tokenBreakdown.cacheRead += cacheRead
    tokenBreakdown.cacheWrite += cacheWrite
  }
  return { totals, tokenBreakdown }
}

// Fixed "now" built from local date parts, so the assertions hold in any TZ.
const NOW = new Date(2026, 4, 10, 12, 0, 0).getTime()

// ===== 1. shared contract =================================================

console.log('[shared] mergeGraphPayloads')

{
  const a = payload([
    contribution('2026-01-01', {
      totals: { tokens: 100, cost: 1.5, messages: 2, credits: 0 },
      tokenBreakdown: { input: 60, output: 40, cacheRead: 0, cacheWrite: 0 },
      clients: [entry('codex', 'gpt-5.2', { input: 60, output: 40 })],
      intensity: 2,
      activeTimeMs: 1000
    })
  ])
  const b = payload([
    contribution('2026-01-01', {
      totals: { tokens: 250, cost: 3, messages: 3, credits: 0 },
      tokenBreakdown: { input: 120, output: 130, cacheRead: 0, cacheWrite: 0 },
      clients: [entry('claude', 'claude-opus-4.6', { input: 120, output: 130 })],
      intensity: 3,
      activeTimeMs: 2500
    })
  ])
  const merged = mergeGraphPayloads([a, b])

  eq(merged.meta, { source: 'fixture' }, 'meta comes from the first payload')
  eq(merged.contributions.length, 1, 'the same day merges into one contribution')
  eq(merged.contributions[0].totals, { tokens: 350, cost: 4.5, messages: 5, credits: 0 }, 'day totals sum')
  eq(
    merged.contributions[0].tokenBreakdown,
    { input: 180, output: 170, cacheRead: 0, cacheWrite: 0 },
    'token breakdown sums'
  )
  eq(merged.contributions[0].intensity, 5, 'intensity sums')
  eq(merged.contributions[0].activeTimeMs, 3500, 'activeTimeMs sums')
  eq(merged.contributions[0].clients.length, 2, 'both client rows are kept')
  eq(
    merged.summary,
    {
      totalTokens: 350,
      totalCost: 4.5,
      totalDays: 1,
      activeDays: 1,
      averagePerDay: 4.5,
      maxCostInSingleDay: 4.5,
      clients: ['claude', 'codex'],
      models: ['claude-opus-4.6', 'gpt-5.2']
    },
    'summary is recomputed from the merged days'
  )
  eq(
    merged.years,
    [{ year: '2026', totalTokens: 350, totalCost: 4.5, start: '2026-01-01', end: '2026-01-01' }],
    'year row recomputes the merged totals'
  )
}

{
  const merged = mergeGraphPayloads([
    payload([contribution('2026-01-05', { totals: { tokens: 10, cost: 1 } })]),
    payload([contribution('2026-01-02', { totals: { tokens: 5, cost: 2 } })]),
    payload([contribution('2025-12-31', { totals: { tokens: 1, cost: 0.5 } })])
  ])
  eq(
    merged.contributions.map((c) => c.date),
    ['2025-12-31', '2026-01-02', '2026-01-05'],
    'distinct days stay sorted regardless of payload order'
  )
  eq(
    merged.years,
    [
      { year: '2025', totalTokens: 1, totalCost: 0.5, start: '2025-12-31', end: '2025-12-31' },
      { year: '2026', totalTokens: 15, totalCost: 3, start: '2026-01-02', end: '2026-01-05' }
    ],
    'year rows span their merged days'
  )
}

{
  const merged = mergeGraphPayloads([
    null,
    'not-an-object',
    { contributions: 'not-an-array' },
    { contributions: [null, 42, { totals: { tokens: 'NaN-string', cost: 7 } }] },
    payload([contribution('2026-01-01', { totals: { tokens: 3, cost: 1, junk: 'text' }, intensity: 'x' })])
  ])
  eq(merged.contributions.length, 1, 'malformed payloads and shapeless rows are ignored')
  eq(merged.contributions[0].totals, { tokens: 3, cost: 1 }, 'non-finite and non-numeric values are not added')
  eq(merged.contributions[0].intensity, 0, 'a non-numeric intensity sums as zero')
}

{
  const merged = mergeGraphPayloads([payload([]), {}])
  eq(merged.contributions, [], 'empty input yields an empty contribution list')
  eq(
    merged.summary,
    {
      totalTokens: 0,
      totalCost: 0,
      totalDays: 0,
      activeDays: 0,
      averagePerDay: 0,
      maxCostInSingleDay: 0,
      clients: [],
      models: []
    },
    'the empty summary is still fully shaped'
  )
}

console.log('[shared] hasClientEntries')

{
  const scan = payload([
    contribution('2026-01-01', { clients: [entry('codex', 'gpt-5.2', { input: 1, output: 1 })] }),
    contribution('2026-01-02', { clients: [entry('droid', 'glm', { input: 1, output: 1 })] })
  ])
  ok(hasClientEntries(scan, 'codex'), 'finds a client in any contribution')
  ok(hasClientEntries(scan, 'droid'), 'finds a client on another day')
  ok(!hasClientEntries(scan, 'qoder'), 'a missing client is not reported')
  ok(!hasClientEntries(undefined, 'codex'), 'undefined payloads carry no entries')
  ok(!hasClientEntries({ contributions: 'x' }, 'codex'), 'a malformed contributions field is false')
  ok(
    !hasClientEntries({ contributions: [contribution('2026-01-01', { clients: [{ client: 42 }] })] }, 'codex'),
    'only an exact client-id string counts'
  )
}

console.log('[shared] parseTokscaleGraph')

{
  const codexToday = entry('codex', 'gpt-5.2', { input: 100, output: 50, cacheRead: 10 })
  const codexMonth = entry('codex', 'gpt-5.2', { input: 200, output: 100 })
  const claudeMonth = entry('claude', 'claude-opus-4.6', { input: 400, output: 100 })
  const qoderCredits = entry('qoder-global', 'qwen3-max', { input: 0, output: 0 }, { credits: 12.5 })

  const mayToday = { ...dayTotals([codexToday, qoderCredits]), clients: [codexToday, qoderCredits] }
  const mayEarlier = { ...dayTotals([codexMonth, claudeMonth]), clients: [codexMonth, claudeMonth] }
  const april = {
    ...dayTotals([entry('gemini', 'gemini-3-pro', { input: 7, output: 3 })]),
    clients: [entry('gemini', 'gemini-3-pro', { input: 7, output: 3 })]
  }

  const raw = {
    daily: {
      contributions: [
        contribution('2026-04-02', april),
        contribution('2026-05-03', mayEarlier),
        contribution('2026-05-10', mayToday)
      ]
    },
    scannedAt: NOW,
    skippedClients: ['trae'],
    skippedDetails: { trae: 'tokscale exited 101' }
  }

  const summary = parseTokscaleGraph(raw, NOW)

  eq(summary.clients.length, 33, 'all 33 registry clients are present')
  eq(
    summary.clients.filter((c) => c.exists).length,
    4,
    'exactly the clients with data are marked existing'
  )
  eq(summary.todayTotal.tokens, 160, "today's total only counts today's contribution")
  eq(
    summary.monthTotal.tokens,
    160 + 800,
    'this month includes the earlier May day but not April'
  )
  eq(
    summary.allTimeTotal.tokens,
    160 + 800 + 10,
    'all-time includes every contribution'
  )
  eq(summary.todayTotal.credits, 12.5, 'credits are carried in their own field')
  eq(summary.allTimeTotal.credits, 12.5, 'credits accumulate into all-time separately')

  const codex = summary.clients.find((c) => c.client === 'codex')
  eq(codex.today.tokens, 160, "the codex row carries today's tokens")
  eq(codex.month.tokens, 460, 'the codex row carries the month (today + earlier)')
  eq(codex.allTime.tokens, 460, 'the codex row all-time equals month + older days')
  eq(codex.models.map((m) => m.model), ['gpt-5.2'], 'the model row is grouped under its client')

  const qoder = summary.clients.find((c) => c.client === 'qoder-global')
  ok(qoder.exists, 'a credits-only client still exists (no tokens, real usage)')
  eq(qoder.today.tokens, 0, 'a credits-only client reports zero tokens')
  eq(qoder.today.credits, 12.5, 'its credits are the usage figure')

  eq(
    summary.dailySeries.map((p) => p.day),
    ['2026-04-02', '2026-05-03', '2026-05-10'],
    'the daily series is oldest-first and date-keyed'
  )
  eq(summary.dailySeries[2].credits, 12.5, 'the credits series is per day')

  const gptRow = summary.modelDaily.find((m) => m.model === 'gpt-5.2')
  eq(gptRow.total.length, 3, 'every model row spans the whole series')
  eq(gptRow.total, [0, 300, 160], 'model days stay index-aligned with the daily series')
  eq(gptRow.tokens, 460, 'the model row total sums its days')

  eq(summary.skippedClients, ['trae'], 'degraded clients survive the aggregation')
  eq(summary.skippedDetails.trae, 'tokscale exited 101', 'per-client reasons survive too')
  eq(summary.scannedAt, NOW, 'scannedAt is passed through')

  const order = summary.clients.filter((c) => c.exists).map((c) => c.client)
  ok(order[0] === 'codex', 'rows are ranked by "in use now" (today first)')

  const trend = toLocalTrendData(summary)
  eq(Object.keys(trend).sort(), ['allTimeTotal', 'archive', 'dailySeries', 'modelDaily'], 'toLocalTrendData has the trends shape')
  eq(trend.dailySeries, summary.dailySeries, 'the trends series is the same array (no copy churn)')
}

{
  const empty = parseTokscaleGraph({ daily: { contributions: [] } }, NOW)
  eq(empty.error, EMPTY_SCAN_REASON, 'an empty scan reports the empty sentinel, not an error')
  eq(empty.clients.length, 33, 'the empty view model still lists every client')
  ok(empty.clients.every((c) => !c.exists), 'and none of them exists')

  const failed = parseTokscaleGraph({ daily: { contributions: [] }, error: 'boom' }, NOW)
  eq(failed.error, 'boom', 'a failed scan keeps its real error')

  const otherBucket = parseTokscaleGraph(
    {
      daily: {
        contributions: [
          contribution('2026-05-10', {
            totals: { tokens: 500, cost: 0, messages: 4, credits: 0 },
            tokenBreakdown: { input: 300, output: 200, cacheRead: 0, cacheWrite: 0 },
            clients: [entry('codex', 'gpt-5.2', { input: 100, output: 100 })]
          })
        ]
      }
    },
    NOW
  )
  ok(otherBucket.other !== null, 'the unclassified bucket appears when totals exceed the client rows')
  eq(otherBucket.other.all.tokens, 300, 'the unclassified bucket is totals minus client rows')
}

// ===== 2. main-process scan service ======================================

console.log('[service] full scan, cache round-trip')

{
  const dir = tempDir()
  const cachePath = join(dir, 'usage-local-usage.json')
  const combined = payload([
    contribution('2026-05-10', {
      ...dayTotals([entry('codex', 'gpt-5.2', { input: 100, output: 100 })]),
      clients: [entry('codex', 'gpt-5.2', { input: 100, output: 100 })]
    })
  ])
  let calls = 0
  const svc = service.createLocalUsageService({
    cachePath,
    resolveBinary: () => 'fake-tokscale',
    runner: async () => {
      calls += 1
      return JSON.parse(JSON.stringify(combined))
    },
    localCollectors: [],
    retryDelayMs: 0,
    now: () => NOW
  })

  const result = await svc.scan()
  eq(calls, 1, 'a healthy combined scan is one invocation')
  ok(result.daily != null, 'the scan returns the graph payload')
  eq(result.scannedAt, NOW, 'scannedAt is the injected clock')
  ok(existsSync(cachePath), 'the scan result is written to the cache file')
  const cachedFile = JSON.parse(readFileSync(cachePath, 'utf8'))
  eq(cachedFile.scannedAt, NOW, 'the cache file carries the scan stamp')

  const restarted = service.createLocalUsageService({
    cachePath,
    resolveBinary: () => 'fake-tokscale',
    runner: async () => {
      throw new Error('must not run on a cache read')
    },
    localCollectors: []
  })
  const cached = restarted.getCached()
  ok(cached != null, 'a restarted service reads the cache')
  eq(cached.scannedAt, NOW, 'the cached payload keeps its stamp')
  ok(cached.binaryAvailable === true, 'cached reads still report binary availability')
}

console.log('[service] degraded per-client fallback + redaction')

{
  const dir = tempDir()
  const cachePath = join(dir, 'usage-local-usage.json')
  const healthy = payload([
    contribution('2026-05-10', {
      ...dayTotals([entry('codex', 'gpt-5.2', { input: 10, output: 5 })]),
      clients: [entry('codex', 'gpt-5.2', { input: 10, output: 5 })]
    })
  ])
  const seenClients = []
  const svc = service.createLocalUsageService({
    cachePath,
    resolveBinary: () => 'fake-tokscale',
    runner: async (_bin, args) => {
      const client = args[2]
      if (client.includes(',')) throw new Error('combined panic')
      seenClients.push(client)
      if (client === 'claude') {
        // Panic text carrying a home path and an API key: both must be masked
        // before the reason reaches the renderer.
        throw new Error(
          'tokscale exited 101: panicked at C:\\Users\\John Doe\\.claude\\session.jsonl | api_key=sk-abcdef1234567890'
        )
      }
      if (client === 'kimi') throw new Error('tokscale exited 101: torn read')
      return JSON.parse(JSON.stringify(healthy))
    },
    localCollectors: [],
    retryDelayMs: 0,
    now: () => NOW
  })

  const result = await svc.scan()
  ok(result.daily != null, 'healthy clients still produce a payload')
  ok(Array.isArray(result.skippedClients), 'the fallback reports skipped clients')
  eq(result.skippedClients.sort(), ['claude', 'kimi'], 'every failing client is listed')
  ok(
    !result.skippedDetails.claude.includes('C:\\Users'),
    'the failure reason masks absolute paths'
  )
  ok(!result.skippedDetails.claude.includes('sk-abcdef'), 'the failure reason masks provider keys')
  ok(seenClients.length > 0, 'the fallback really walked the client list')
}

console.log('[service] double-count guard')

{
  const dir = tempDir()
  const cachePath = join(dir, 'usage-local-usage.json')
  const tokscaleDay = contribution('2026-05-10', {
    ...dayTotals([entry('codex', 'gpt-5.2', { input: 100, output: 0 })]),
    clients: [entry('codex', 'gpt-5.2', { input: 100, output: 0 })]
  })
  const localCodex = payload([
    contribution('2026-05-10', {
      ...dayTotals([entry('codex', 'gpt-5.2', { input: 500, output: 0 })]),
      clients: [entry('codex', 'gpt-5.2', { input: 500, output: 0 })]
    })
  ])
  const localCodebuddy = payload([
    contribution('2026-05-10', {
      ...dayTotals([entry('codebuddy', 'MiniMax-M2.5', { input: 55, output: 0 })]),
      clients: [entry('codebuddy', 'MiniMax-M2.5', { input: 55, output: 0 })]
    })
  ])

  const svc = service.createLocalUsageService({
    cachePath,
    resolveBinary: () => 'fake-tokscale',
    runner: async () => ({
      meta: null,
      contributions: [JSON.parse(JSON.stringify(tokscaleDay))]
    }),
    localCollectors: [
      // tokscale already reports codex → this payload must be dropped
      { client: 'codex', read: async () => JSON.parse(JSON.stringify(localCodex)) },
      // disjoint origin → merged unconditionally
      {
        client: 'codebuddy',
        read: async () => JSON.parse(JSON.stringify(localCodebuddy)),
        mergeAlways: true
      }
    ],
    retryDelayMs: 0,
    now: () => NOW
  })

  const result = await svc.scan()
  const summary = parseTokscaleGraph(result, NOW)
  const codex = summary.clients.find((c) => c.client === 'codex')
  eq(codex.today.tokens, 100, 'the duplicated local codex payload is not added on top')
  const codebuddy = summary.clients.find((c) => c.client === 'codebuddy')
  eq(codebuddy.today.tokens, 55, 'a mergeAlways payload is merged even for a reported client')
}

console.log('[service] failure keeps the previous cache')

{
  const dir = tempDir()
  const cachePath = join(dir, 'usage-local-usage.json')
  const combined = payload([
    contribution('2026-05-10', {
      ...dayTotals([entry('codex', 'gpt-5.2', { input: 42, output: 0 })]),
      clients: [entry('codex', 'gpt-5.2', { input: 42, output: 0 })]
    })
  ])
  let mode = 'ok'
  const svc = service.createLocalUsageService({
    cachePath,
    resolveBinary: () => 'fake-tokscale',
    runner: async () => {
      if (mode === 'ok') return JSON.parse(JSON.stringify(combined))
      throw new Error('disk on fire')
    },
    localCollectors: [],
    retryDelayMs: 0,
    now: () => NOW
  })

  await svc.scan()
  mode = 'fail'
  const failedScan = await svc.scan()
  ok(failedScan.error != null, 'a failing scan reports an error')
  ok(failedScan.daily != null, 'and still serves the cached payload')
  eq(failedScan.scannedAt, NOW, 'the stale payload keeps its original stamp')

  const coldDir = tempDir()
  const cold = service.createLocalUsageService({
    cachePath: join(coldDir, 'usage-local-usage.json'),
    resolveBinary: () => 'fake-tokscale',
    runner: async () => {
      throw new Error('disk on fire')
    },
    localCollectors: [],
    retryDelayMs: 0
  })
  const coldResult = await cold.scan()
  ok(coldResult.daily == null, 'with no cache a failure yields no data')
  ok(coldResult.error != null, 'and a real error')
}

console.log('[service] concurrency, missing binary, empty scan')

{
  const dir = tempDir()
  let calls = 0
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const svc = service.createLocalUsageService({
    cachePath: join(dir, 'usage-local-usage.json'),
    resolveBinary: () => 'fake-tokscale',
    runner: async () => {
      calls += 1
      await gate
      return { meta: null, contributions: [] }
    },
    localCollectors: [],
    retryDelayMs: 0
  })
  const first = svc.scan()
  const second = svc.scan()
  release()
  const [a, b] = await Promise.all([first, second])
  eq(calls, 1, 'overlapping scans share one in-flight run')
  ok(a === b, 'both callers resolve with the same result object')

  const missing = service.createLocalUsageService({
    cachePath: join(dir, 'no-binary.json'),
    resolveBinary: () => null,
    runner: async () => {
      throw new Error('must not spawn without a binary')
    },
    localCollectors: []
  })
  const missingResult = await missing.scan()
  ok(missingResult.binaryAvailable === false, 'a missing binary is reported honestly')
  ok(missingResult.daily === undefined, 'and no zeroed payload is fabricated')
  ok(typeof missingResult.error === 'string' && missingResult.error.length > 0, 'with an explanatory error')

  const scanSummary = parseTokscaleGraph(missingResult, NOW)
  eq(
    scanSummary.error,
    'local scan component is not available for this platform',
    'the missing-component error survives into the view model (not relabelled as "no data")'
  )
  eq(
    parseTokscaleGraph({}, NOW).error,
    EMPTY_SCAN_REASON,
    'an undefined payload with no error reports the empty sentinel'
  )
}

// ===== 3. four-language dictionaries =====================================

console.log('[i18n] usage.local.* parity')

{
  const keySets = [zhCN, zhTW, en, ja].map(
    (dict) => new Set(Object.keys(dict).filter((key) => key.startsWith('usage.local.')))
  )
  const [base, ...rest] = keySets
  ok(base.size > 0, 'the local-usage dictionary block exists')
  for (const [index, set] of rest.entries()) {
    const missing = [...base].filter((key) => !set.has(key))
    const extra = [...set].filter((key) => !base.has(key))
    eq(missing, [], `language #${index + 2} has no missing keys`)
    eq(extra, [], `language #${index + 2} has no extra keys`)
  }
  const empty = [zhCN, zhTW, en, ja].flatMap((dict, index) =>
    Object.entries(dict)
      .filter(([key, value]) => key.startsWith('usage.local.') && String(value).trim() === '')
      .map(([key]) => `#${index + 1}:${key}`)
  )
  eq(empty, [], 'no local-usage translation is an empty string')
  ok(AGENT_CLIENTS.length === 33, 'the client registry still holds 33 entries')
}

// ---- cleanup -------------------------------------------------------------

for (const dir of dirs) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // best-effort cleanup
  }
}

if (failed > 0) {
  console.error(`\n${failed} local-usage check(s) failed`)
  process.exit(1)
}
console.log('\nall local usage checks passed')
