/**
 * Provider adapter self-test (usage-providers.mjs).
 *
 * Loads the bundled registry (all 21 adapters) and feeds each one fixture JSON,
 * so endpoint drift or a dropped field fails here instead of in the UI. No test
 * touches the network: adapters that issue their own request get a fake
 * `ctx.fetch` that captures the request and returns a canned Response.
 *
 * Coverage per provider: one normal parse + one error shape. The signature-path
 * providers (deepseek / zhipu / kimi / openrouter / volcengine, plus Warp's POST
 * and Cursor's cookie) are asserted in more detail, and the two self-hosted
 * gateways (newapi / sub2api) get the full request path: base URL normalization,
 * admin headers, status caching and every fallback branch. The last block checks the
 * renderer-facing metadata and that every tagline key resolves in all four
 * languages (a missing translation must not fall back to the key).
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/usage-providers.mjs   (must exit 0)
 */
import { createRequire } from 'module'

const require_ = createRequire(import.meta.url)
const { PROVIDERS, getProvider, providersByName, getProviderMeta } = require_('./.usage-providers.cjs')
const { tFor } = require_('./.i18n.cjs')

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const throws = async (promise, msg, includes) => {
  try {
    await promise
    ok(false, msg)
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    ok(includes ? text.includes(includes) : true, includes ? `${msg} (${text})` : msg)
  }
}
const resp = (body, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

// ---- 1. registry shape ---------------------------------------------------------
const EXPECTED_IDS = [
  'opencode',
  'zhipu',
  'zai',
  'kimi',
  'kimi-intl',
  'deepseek',
  'siliconflow',
  'siliconflow-intl',
  'openrouter',
  'minimax',
  'minimax-intl',
  'volcengine',
  'stepfun',
  'novita',
  'commandcode',
  'ollama-cloud',
  'cursor',
  'copilot',
  'warp',
  'newapi',
  'sub2api'
]
ok(PROVIDERS.length === 21, '21 providers are registered')
ok(PROVIDERS.map((p) => p.id).join(',') === EXPECTED_IDS.join(','), 'registry order matches the source project')
ok(getProvider('deepseek')?.id === 'deepseek', 'getProvider resolves a known id')
ok(getProvider('nope') === undefined, 'getProvider of an unknown id is undefined')
const byName = providersByName()
ok(byName.length === 21 && byName !== PROVIDERS, 'providersByName returns a sorted copy')
ok(
  byName.every((p, i) => i === 0 || byName[i - 1].name.localeCompare(p.name) <= 0),
  'providersByName is sorted by display name'
)

const meta = getProviderMeta('en')
ok(meta.length === 21, 'getProviderMeta returns every provider')
ok(
  meta.every((m) => typeof m.taglineKey === 'string' && m.taglineKey.startsWith('usage.providers.')),
  'meta carries a tagline key, not a rendered string'
)
ok(
  meta.every((m) => !('buildRequest' in m) && !('parseResponse' in m) && !('tagline' in m)),
  'meta never leaks adapter functions'
)
ok(!JSON.stringify(meta).includes('apiKey'), 'meta contains no credential field')
const volcMeta = meta.find((m) => m.id === 'volcengine')
ok(
  volcMeta.regions.length === 1 && volcMeta.regions[0].id === 'cn-beijing' && volcMeta.regions[0].baseUrl,
  'volcengine meta exposes its single cn-beijing region'
)
volcMeta.regions[0].id = 'mutated'
ok(getProvider('volcengine').regions[0].id === 'cn-beijing', 'meta regions are copies, not live definitions')
ok(
  meta.find((m) => m.id === 'newapi')?.requiresBaseUrl === true &&
    meta.find((m) => m.id === 'newapi')?.requiresUserId === true,
  'newapi meta asks the drawer for both baseUrl and userId'
)
ok(
  meta.find((m) => m.id === 'sub2api')?.requiresBaseUrl === true &&
    meta.find((m) => m.id === 'sub2api')?.requiresUserId !== true,
  'sub2api meta asks for baseUrl only'
)
ok(
  meta.find((m) => m.id === 'newapi')?.supportsCurrencyOverride === true &&
    meta.find((m) => m.id === 'sub2api')?.supportsCurrencyOverride !== true,
  'only newapi meta exposes the currency override selector'
)

// ---- 2. i18n taglines (all four languages) ------------------------------------
for (const language of ['zh-CN', 'zh-TW', 'en', 'ja']) {
  const missing = meta.filter((m) => tFor(language, m.taglineKey) === m.taglineKey)
  ok(missing.length === 0, `${language}: every provider tagline key resolves`)
}
ok(
  tFor('en', 'usage.providers.deepseek.tagline') === 'Pay-as-you-go · multi-currency balance',
  'en tagline comes from the en dictionary'
)
ok(
  tFor('zh-TW', 'usage.providerErrors.keyInvalid') !== tFor('zh-CN', 'usage.providerErrors.keyInvalid'),
  'zh-TW error copy is translated, not a zh-CN fallback'
)

// ---- 3. adapters: normal + error ----------------------------------------------
const zh = { locale: 'zh-CN' }

// opencode: rolling / weekly / monthly percent windows, rate-limited suffix
{
  const metrics = await getProvider('opencode').parseResponse(
    {
      usage: {
        rolling: { percent: 12, resetsAt: '2026-12-13T00:00:00Z' },
        weekly: { percent: 34, status: 'rate-limited' },
        monthly: { percent: 56 }
      }
    },
    zh
  )
  ok(metrics.length === 3 && metrics[1].label === '每周窗口（已限流）', 'opencode parses three windows and marks rate-limited')
  ok(metrics[0].resetsAt === Date.parse('2026-12-13T00:00:00Z'), 'opencode parses resetsAt')
  await throws(getProvider('opencode').parseResponse({}, zh), 'opencode rejects a body without usage', 'usage')
}

// zhipu / zai share one parser
{
  const body = {
    success: true,
    data: {
      level: 'pro',
      limits: [
        { type: 'TOKENS_LIMIT', unit: 3, percentage: 10, currentValue: 10, usage: 100 },
        { type: 'TOKENS_LIMIT', unit: 6, percentage: 20, nextResetTime: 1700000000000 },
        { type: 'TIME_LIMIT', currentValue: 3, usage: 10 }
      ]
    }
  }
  const zhipuMetrics = await getProvider('zhipu').parseResponse(body, zh)
  ok(zhipuMetrics.length === 3 && zhipuMetrics[2].unit === '3 / 10', 'zhipu parses token + MCP limits')
  ok(zhipuMetrics[0].label.startsWith('PRO · '), 'zhipu prefixes the plan level')
  const zaiMetrics = await getProvider('zai').parseResponse(body, zh)
  ok(zaiMetrics.length === 3, 'zai shares the zhipu parser')
  await throws(
    getProvider('zhipu').parseResponse({ success: false, msg: 'server says no' }, zh),
    'zhipu surfaces the server message',
    'server says no'
  )
  // percentage missing -> derived from currentValue / usage
  const derived = await getProvider('zhipu').parseResponse(
    { success: true, data: { limits: [{ type: 'TOKENS_LIMIT', currentValue: 25, usage: 100 }] } },
    zh
  )
  ok(derived[0].percent === 25, 'zhipu derives percent from counters when percentage is absent')
}

// kimi / kimi-intl: handed balance, plan endpoint failure is soft
{
  const planFetch = async () => resp({}, 404)
  const kimiMetrics = await getProvider('kimi').parseResponse(
    { code: 0, data: { available_balance: 10, cash_balance: 6, voucher_balance: 4 } },
    { ...zh, key: 'sk-kimi', fetch: planFetch }
  )
  ok(kimiMetrics.length === 1 && kimiMetrics[0].remaining === 10 && kimiMetrics[0].unit === 'CNY', 'kimi parses the balance')
  const intlMetrics = await getProvider('kimi-intl').parseResponse(
    { code: 0, data: { available_balance: 7 } },
    { locale: 'en', key: 'sk', fetch: planFetch }
  )
  ok(intlMetrics[0].unit === 'USD' && intlMetrics[0].label === 'Available balance', 'kimi-intl settles in USD and uses en copy')
  await throws(
    getProvider('kimi').parseResponse({}, { ...zh, key: 'sk', fetch: async () => resp({}, 401) }),
    'kimi distinguishes a wrong billing surface from a generic 401',
    '两套独立体系'
  )
}

// deepseek: multi-currency balance
{
  const metrics = await getProvider('deepseek').parseResponse(
    {
      balance_infos: [
        { currency: 'CNY', total_balance: '12.5', granted_balance: '2', topped_up_balance: '10.5' },
        { currency: 'USD', total_balance: '3', granted_balance: '0', topped_up_balance: '3' }
      ]
    },
    zh
  )
  ok(metrics.length === 2 && metrics[0].remaining === 12.5 && metrics[0].unit === 'CNY', 'deepseek parses every currency')
  ok(metrics[0].label === '账户余额（CNY）', 'deepseek balance label is localized')
  await throws(getProvider('deepseek').parseResponse({}, zh), 'deepseek rejects an empty body', 'Key 无效')
}

// siliconflow / intl
{
  const body = { code: 20000, data: { balance: '1', chargeBalance: '2', totalBalance: '3' } }
  const cn = await getProvider('siliconflow').parseResponse(body, zh)
  ok(cn[0].remaining === 3 && cn[0].unit === 'CNY' && cn[0].detail.length === 2, 'siliconflow parses total + detail')
  const intl = await getProvider('siliconflow-intl').parseResponse(body, zh)
  ok(intl[0].unit === 'USD', 'siliconflow-intl settles in USD')
  await throws(getProvider('siliconflow').parseResponse({ code: 20012 }, zh), 'siliconflow maps the expired-key code', 'Key 无效')
}

// openrouter
{
  const metrics = await getProvider('openrouter').parseResponse({ data: { total_credits: 10, total_usage: 2.5 } }, zh)
  ok(metrics[0].remaining === 7.5 && metrics[0].unit === 'USD', 'openrouter subtracts usage from credits')
  await throws(getProvider('openrouter').parseResponse({ data: {} }, zh), 'openrouter rejects a body without total_credits', 'Key 无效')
}

// minimax / intl
{
  const body = {
    base_resp: { status_code: 0 },
    model_remains: [
      {
        model_name: 'general',
        current_interval_total_count: 100,
        current_interval_remaining_percent: 80,
        current_weekly_total_count: 0,
        current_weekly_remaining_percent: 100
      }
    ]
  }
  const metrics = await getProvider('minimax').parseResponse(body, zh)
  ok(metrics.length === 2, 'minimax parses the 5h + weekly windows')
  ok(metrics[1].unit === 'unlimited', 'minimax marks a zero-total weekly window as unlimited')
  const intl = await getProvider('minimax-intl').parseResponse(body, zh)
  ok(intl.length === 2, 'minimax-intl shares the parser')
  await throws(
    getProvider('minimax').parseResponse({ base_resp: { status_code: 1004, status_msg: 'denied' } }, zh),
    'minimax wraps an auth status code',
    'denied'
  )
}

// volcengine: signed request path + headers, then the Coding Plan fallback
{
  const captured = []
  const ak = 'AKIDEXAMPLE'
  const sk = 'SECRET'
  const afpFetch = async (url, headers) => {
    captured.push({ url, headers })
    return resp({ Result: { AFPFiveHour: { Quota: 100, Used: 40 }, AFPWeekly: { Quota: 0 } } })
  }
  const metrics = await getProvider('volcengine').parseResponse({}, { ...zh, key: `${ak}:${sk}`, fetch: afpFetch })
  ok(metrics.length === 1 && metrics[0].percent === 40, 'volcengine parses AFP usage')
  const request = captured[0]
  const url = new URL(request.url)
  ok(url.host === 'ark.cn-beijing.volcengineapi.com', 'volcengine signs against the Ark host')
  ok(url.searchParams.get('Action') === 'GetAFPUsage', 'volcengine first calls GetAFPUsage')
  ok(url.searchParams.get('Region') === 'cn-beijing', 'volcengine signs for cn-beijing')
  ok(
    /^HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/cn-beijing\/ark\/request, SignedHeaders=host;x-date;x-content-sha256;content-type, Signature=[0-9a-f]{64}$/.test(
      request.headers.Authorization
    ),
    'volcengine Authorization carries the AK, scope and a SHA-256 signature'
  )
  ok(/^\d{8}T\d{6}Z$/.test(request.headers['X-Date']), 'volcengine sends X-Date')
  ok(
    request.headers['X-Content-Sha256'] === 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'volcengine hashes the empty body'
  )

  const capturedFallback = []
  const fallbackFetch = async (url, headers) => {
    capturedFallback.push({ url, headers })
    const action = new URL(url).searchParams.get('Action')
    if (action === 'GetAFPUsage') return resp({ Result: { AFPFiveHour: { Quota: 0 } } })
    return resp({ Result: { QuotaUsage: [{ Level: '5h', Percent: '10' }] } })
  }
  const fallback = await getProvider('volcengine').parseResponse(
    {},
    { ...zh, key: `${ak}:${sk}`, fetch: fallbackFetch }
  )
  ok(fallback.length === 1 && fallback[0].percent === 10, 'volcengine falls back to GetCodingPlanUsage')
  ok(
    new URL(capturedFallback[1].url).searchParams.get('Action') === 'GetCodingPlanUsage',
    'the fallback request is the Coding Plan action'
  )
  await throws(
    getProvider('volcengine').parseResponse({}, { ...zh, key: 'no-separator', fetch: afpFetch }),
    'volcengine requires AK:SK',
    'AK:SK'
  )
}

// stepfun
{
  const metrics = await getProvider('stepfun').parseResponse({ balance: '12.34' }, zh)
  ok(metrics[0].remaining === 12.34 && metrics[0].unit === 'CNY', 'stepfun parses a string balance')
  await throws(getProvider('stepfun').parseResponse({}, zh), 'stepfun rejects a body without balance', 'Key 无效')
}

// novita: 0.0001 USD units
{
  const metrics = await getProvider('novita').parseResponse({ availableBalance: 12345 }, zh)
  ok(metrics[0].remaining === 1.23 && metrics[0].unit === 'USD', 'novita scales 1/10000 USD units')
  await throws(getProvider('novita').parseResponse({}, zh), 'novita rejects a body without availableBalance', 'Key 无效')
}

// commandcode: three-endpoint fan-out
{
  const fetchFn = async (url) => {
    if (url.endsWith('/credits')) {
      return resp({
        credits: { monthlyCredits: '12.5', purchasedCredits: '10', freeCredits: '2.5' },
        windowLimits: {
          fiveHour: { used: 10, cap: 100, resetAt: 1700000000000 },
          weekly: { used: 5, cap: 100 }
        }
      })
    }
    if (url.endsWith('/summary')) return resp({ totalCost: 3, totalCount: 7 })
    if (url.endsWith('/subscriptions')) {
      return resp({ data: { status: 'active', currentPeriodEnd: '2026-12-31T00:00:00.000Z' } })
    }
    return resp({}, 404)
  }
  const metrics = await getProvider('commandcode').parseResponse({}, { ...zh, key: 'user_1', fetch: fetchFn })
  ok(metrics.length === 4 && metrics[0].remaining === 12.5, 'commandcode parses balance + windows + expiry')
  ok(metrics[0].detail.some((d) => d.label === '累计花费（USD）'), 'commandcode folds the lifetime summary into the balance detail')
  await throws(
    getProvider('commandcode').parseResponse({}, { ...zh, key: 'user_1', fetch: async () => resp({}, 401) }),
    'commandcode maps 401 to an invalid key',
    'Key 无效'
  )
}

// ollama-cloud
{
  const metrics = await getProvider('ollama-cloud').parseResponse(
    { limits: { session: { usage: 0.5 }, weekly: { usage: 0.2 } }, activity: { cost: 0 } },
    zh
  )
  ok(metrics.length === 3 && metrics[0].percent === 50, 'ollama-cloud parses ratios + recent spend')
  ok(typeof metrics[0].resetsAt === 'number', 'ollama-cloud derives a reset timestamp')
  await throws(getProvider('ollama-cloud').parseResponse({}, zh), 'ollama-cloud rejects a body without limits', '额度窗口')
}

// cursor: session cookie derived from a JWT
{
  const payload = Buffer.from(JSON.stringify({ sub: 'user|acct-1' })).toString('base64url')
  const token = `header.${payload}.signature`
  const captured = []
  const fetchFn = async (url, headers) => {
    captured.push({ url, headers })
    return resp({
      billing_cycle_end: '2026-12-31T00:00:00.000Z',
      individual_usage: { plan: { total_percent_used: 12, auto_percent_used: 3 } }
    })
  }
  const metrics = await getProvider('cursor').parseResponse({}, { ...zh, key: token, fetch: fetchFn })
  ok(metrics.length === 2 && metrics[0].percent === 12, 'cursor parses plan windows')
  ok(
    captured[0].headers.Cookie === `WorkosCursorSessionToken=acct-1%3A%3A${token}`,
    'cursor derives the Workos cookie from the JWT account id'
  )
  await throws(
    getProvider('cursor').parseResponse({}, { ...zh, key: 'not-a-jwt', fetch: fetchFn }),
    'cursor rejects a token that is not a JWT',
    'Cursor'
  )
}

// copilot: percent_remaining is inverted once
{
  const metrics = await getProvider('copilot').parseResponse(
    {
      quota_snapshots: { premium_interactions: { percent_remaining: 80 }, chat: { percent_remaining: 50 } },
      quota_reset_date: '2026-12-31T00:00:00.000Z'
    },
    zh
  )
  ok(metrics.length === 2 && metrics[0].percent === 20 && metrics[1].percent === 50, 'copilot inverts remaining into used')
  await throws(getProvider('copilot').parseResponse({}, zh), 'copilot rejects a body without snapshots', '额度窗口')
}

// warp: POST GraphQL
{
  const captured = []
  const fetchFn = async (url, headers, init) => {
    captured.push({ url, headers, init })
    return resp({
      data: {
        user: {
          __typename: 'UserOutput',
          user: {
            requestLimitInfo: {
              requestLimit: 100,
              requestsUsedSinceLastRefresh: 25,
              nextRefreshTime: '2026-12-20T00:00:00.000Z'
            },
            bonusGrants: [{ requestCreditsGranted: 10, requestCreditsRemaining: 8, expiration: '2026-12-31T00:00:00.000Z' }],
            workspaces: { bonusGrantsInfo: { grants: [] } }
          }
        }
      }
    })
  }
  const metrics = await getProvider('warp').parseResponse({}, { ...zh, key: 'wk-1', fetch: fetchFn })
  ok(metrics.length === 2 && metrics[0].percent === 25, 'warp parses the monthly request window')
  ok(metrics[1].percent === 20 && metrics[1].total === 10, 'warp merges bonus grants into one pool')
  ok(captured[0].init.method === 'POST' && captured[0].init.body.includes('GetRequestLimitInfo'), 'warp sends the GraphQL query as a POST body')
  ok(captured[0].headers['x-warp-client-id'] === 'warp-app', 'warp sends its client headers')
  await throws(
    getProvider('warp').parseResponse({}, { ...zh, key: 'wk-1', fetch: async () => resp({ errors: [{ message: 'nope' }] }) }),
    'warp surfaces GraphQL-level errors',
    'nope'
  )
}

// newapi: admin token + user id, wallet math through /api/status
{
  const captured = []
  const fetchFn = async (url, headers) => {
    captured.push({ url, headers })
    if (url.endsWith('/api/user/self')) {
      return resp({ success: true, data: { quota: 2500000, used_quota: 5000000 } })
    }
    if (url.endsWith('/api/status')) {
      return resp({ data: { quota_per_unit: 500000, custom_currency_symbol: '¥' } })
    }
    if (url.endsWith('/api/subscription/self')) {
      return resp({
        data: [
          // some versions nest the fields, some flatten them
          { subscription: { amount_total: 1000000, amount_used: 250000, next_reset_time: 1767225600 } }
        ]
      })
    }
    return resp({}, 404)
  }
  const metrics = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 'access-token',
    userId: ' 42 ',
    baseUrl: ' https://relay.example.com/v1/ ',
    fetch: fetchFn
  })
  ok(metrics.length === 2 && metrics[0].id === 'newapi-subscription-0', 'newapi lists the subscription row before the wallet')
  ok(
    metrics[0].percent === 25 && metrics[0].unit === 'CNY' && metrics[0].label === '订阅',
    'newapi scales subscription units by quota_per_unit and maps ¥ to CNY'
  )
  ok(metrics[0].resetsAt === 1767225600000, 'newapi turns a second-precision next_reset_time into epoch ms')
  ok(
    metrics[1].remaining === 5 && metrics[1].used === 10 && metrics[1].total === 15,
    'newapi divides wallet quota/used_quota by quota_per_unit'
  )
  ok(metrics[1].unit === 'CNY' && metrics[1].kind === 'balance', 'newapi reports the wallet in the site currency')
  ok(
    captured[0].url === 'https://relay.example.com/api/user/self',
    'newapi strips one trailing /v1 before calling the admin API'
  )
  ok(
    captured[0].headers.Authorization === 'Bearer access-token' && captured[0].headers['New-Api-User'] === '42',
    'newapi sends the console token plus a trimmed New-Api-User header'
  )
}

// newapi: 0/0 is unlimited, and a dead /api/status falls back to the factory rate
{
  const zero = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://zero.example.com',
    fetch: async (url) =>
      url.endsWith('/api/user/self') ? resp({ success: true, data: { quota: 0, used_quota: 0 } }) : resp({}, 404)
  })
  ok(
    zero.length === 1 && zero[0].kind === 'percent' && zero[0].unit === 'unlimited',
    'newapi reads 0/0 as unlimited instead of a zero balance'
  )

  const down = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://down.example.com',
    fetch: async (url) =>
      url.endsWith('/api/user/self')
        ? resp({ success: true, data: { quota: 1000000, used_quota: 0 } })
        : resp({}, 500)
  })
  ok(
    down.length === 1 && down[0].remaining === 2 && down[0].unit === 'USD',
    'newapi falls back to quota_per_unit 500000 and $ when /api/status fails'
  )
  // The failed read above must not be cached: a working status now wins.
  const recovered = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://down.example.com',
    fetch: async (url) =>
      url.endsWith('/api/user/self')
        ? resp({ success: true, data: { quota: 1000000, used_quota: 0 } })
        : resp({ data: { quota_per_unit: 250000, custom_currency_symbol: '$' } })
  })
  ok(recovered[0].remaining === 4, 'a failed status read is not cached (the next read retries)')
}

// newapi: a successful status read is cached per normalized site
{
  const calls = []
  const siteFetch = (status) => async (url) => {
    calls.push(url)
    if (url.endsWith('/api/user/self')) return resp({ success: true, data: { quota: 1000000, used_quota: 0 } })
    if (url.endsWith('/api/status')) return status()
    return resp({}, 404)
  }
  const first = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://cache.example.com',
    fetch: siteFetch(() => resp({ data: { quota_per_unit: 1000000, custom_currency_symbol: '€' } }))
  })
  ok(first[0].remaining === 1 && first[0].unit === '€', 'newapi keeps an unknown currency symbol instead of claiming USD')
  const before = calls.filter((u) => u.endsWith('/api/status')).length
  // Trailing slash must normalize to the same cache key.
  const second = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://cache.example.com/',
    fetch: siteFetch(() => resp({}, 500))
  })
  ok(
    calls.filter((u) => u.endsWith('/api/status')).length === before,
    'newapi serves the status rate from the 5-minute cache'
  )
  ok(second[0].remaining === 1 && second[0].unit === '€', 'the cached rate still converts the wallet')
}

// newapi: the generic currency sign ¤ means "no fiat currency" -> credits
{
  const rows = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://credits.example.com',
    fetch: async (url) => {
      if (url.endsWith('/api/user/self')) return resp({ success: true, data: { quota: 1500000, used_quota: 500000 } })
      if (url.endsWith('/api/status')) return resp({ data: { quota_per_unit: 500000, custom_currency_symbol: '¤' } })
      return resp({}, 404)
    }
  })
  const wallet = rows.find((r) => r.kind === 'balance')
  ok(wallet !== undefined && wallet.unit === 'credits', 'newapi maps the generic ¤ symbol to credits, not $/¥')
  ok(wallet.remaining === 3 && wallet.used === 1, 'credits wallet still divides by quota_per_unit')
}

// newapi: account-level currency override wins over the site symbol; auto stays ¤ -> credits
{
  const fetchFor = (symbol) => async (url) => {
    if (url.endsWith('/api/user/self')) return resp({ success: true, data: { quota: 1500000, used_quota: 500000 } })
    if (url.endsWith('/api/status')) return resp({ data: { quota_per_unit: 500000, custom_currency_symbol: symbol } })
    if (url.endsWith('/api/subscription/self')) {
      return resp({ data: [{ amount_total: 1000000, amount_used: 250000 }] })
    }
    return resp({}, 404)
  }
  const autoCredits = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://override-auto.example.com',
    fetch: fetchFor('¤')
  })
  ok(
    autoCredits.every((m) => m.unit === 'credits'),
    'auto mode keeps ¤ -> credits for every row'
  )
  const forcedCny = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://override-cny.example.com',
    currency: 'CNY',
    fetch: fetchFor('¤')
  })
  ok(
    forcedCny.length === 2 && forcedCny.every((m) => m.unit === 'CNY'),
    'manual CNY overrides the site ¤ symbol on subscription and wallet rows'
  )
  const forcedUsd = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://override-usd.example.com',
    currency: 'USD',
    fetch: fetchFor('¥')
  })
  ok(
    forcedUsd.length === 2 && forcedUsd.every((m) => m.unit === 'USD'),
    'manual USD overrides the site ¥ symbol on subscription and wallet rows'
  )
  const badOverride = await getProvider('newapi').parseResponse({}, {
    ...zh,
    key: 't',
    userId: '1',
    baseUrl: 'https://override-bad.example.com',
    currency: 'EUR',
    fetch: fetchFor('¥')
  })
  ok(
    badOverride.every((m) => m.unit === 'CNY'),
    'an unsupported currency override falls back to the site symbol'
  )
}

// newapi: error shapes
{
  await throws(
    getProvider('newapi').parseResponse({}, {
      ...zh,
      key: 't',
      baseUrl: 'https://x.example.com',
      fetch: async () => resp({})
    }),
    'newapi requires the console user id',
    'New-Api-User'
  )
  await throws(
    getProvider('newapi').parseResponse({}, { ...zh, key: 't', userId: '1', fetch: async () => resp({}) }),
    'newapi requires a site address',
    '站点地址'
  )
  await throws(
    getProvider('newapi').parseResponse({}, {
      ...zh,
      key: 't',
      userId: '1',
      baseUrl: 'https://bad.example.com',
      fetch: async () => resp({}, 401)
    }),
    'newapi maps 401 to an invalid key',
    'Key 无效'
  )
  await throws(
    getProvider('newapi').parseResponse({}, {
      ...zh,
      key: 't',
      userId: '1',
      baseUrl: 'https://bad.example.com',
      fetch: async () => resp({ success: false, message: '无效的访问令牌' })
    }),
    'newapi surfaces the site message on success:false',
    '无效的访问令牌'
  )
  await throws(
    getProvider('newapi').parseResponse({}, {
      ...zh,
      key: 't',
      userId: '1',
      baseUrl: 'https://bad.example.com',
      fetch: async () => resp({ success: true })
    }),
    'newapi rejects a body without data',
    '缺少 data'
  )
}

// sub2api: quota window + rate limits, one invalid entry skipped
{
  const captured = []
  const fetchFn = async (url, headers) => {
    captured.push({ url, headers })
    return resp({
      isValid: true,
      mode: 'quota',
      quota: { limit: 20, used: 5, remaining: 15 },
      rate_limits: [
        { window: '5h', limit: 10, used: 2.5, reset_at: '2026-12-14T03:00:00Z' },
        { window: '1d', limit: 20, used: '5' },
        { window: '7d', limit: 40, used: 10 },
        { window: '30d', limit: 0, used: 0 }
      ]
    })
  }
  const metrics = await getProvider('sub2api').parseResponse({}, {
    ...zh,
    key: 'sk-gw',
    baseUrl: 'https://gw.example.com/v1',
    fetch: fetchFn
  })
  ok(metrics.length === 4 && metrics[0].id === 'sub2api-quota', 'sub2api parses the quota window first')
  ok(
    metrics[0].percent === 25 && metrics[0].unit === 'USD' && metrics[0].label === '额度',
    'sub2api reports used/limit as a percent in USD'
  )
  ok(metrics[1].label === '5 小时窗口' && metrics[1].percent === 25, 'sub2api labels the 5h rate-limit window')
  ok(metrics[1].resetsAt === Date.parse('2026-12-14T03:00:00Z'), 'sub2api parses the RFC3339 reset_at')
  ok(metrics[2].label === '每日' && metrics[2].percent === 25, 'sub2api labels the 1d window and accepts numeric strings')
  ok(metrics[3].label === '每周窗口' && metrics[3].percent === 25, 'sub2api labels the 7d window')
  ok(!metrics.some((m) => m.label === '30d'), 'a zero-limit rate-limit entry is skipped')
  ok(
    captured[0].url === 'https://gw.example.com/v1/usage',
    'sub2api strips one trailing /v1 and appends /v1/usage'
  )
  ok(captured[0].headers.Authorization === 'Bearer sk-gw', 'sub2api reuses the inference key as a Bearer token')
}

// sub2api: unrestricted subscription windows, then the wallet fallback
{
  const unrestricted = await getProvider('sub2api').parseResponse({}, {
    ...zh,
    key: 'sk',
    baseUrl: 'https://u.example.com',
    fetch: async () =>
      resp({
        isValid: true,
        mode: 'unrestricted',
        subscription: {
          daily_usage_usd: 1,
          daily_limit_usd: 4,
          weekly_usage_usd: '10',
          weekly_limit_usd: 40,
          // usage missing -> the monthly window is not a usable row
          monthly_limit_usd: 100
        }
      })
  })
  ok(
    unrestricted.length === 2 && unrestricted[0].label === '每日' && unrestricted[0].percent === 25,
    'sub2api reads the daily subscription window in unrestricted mode'
  )
  ok(unrestricted[1].label === '每周窗口' && unrestricted[1].percent === 25, 'and the weekly window')
  ok(unrestricted.every((m) => m.unit === 'USD'), 'subscription windows settle in USD')

  const quotaMode = await getProvider('sub2api').parseResponse({}, {
    ...zh,
    key: 'sk',
    baseUrl: 'https://u.example.com',
    fetch: async () =>
      resp({
        isValid: true,
        mode: 'quota',
        subscription: { daily_usage_usd: 1, daily_limit_usd: 4 },
        balance: 12.5
      })
  })
  ok(
    quotaMode.length === 1 && quotaMode[0].kind === 'balance' && quotaMode[0].remaining === 12.5,
    'sub2api ignores subscription fields outside unrestricted mode and falls back to the balance'
  )

  const remainingOnly = await getProvider('sub2api').parseResponse({}, {
    ...zh,
    key: 'sk',
    baseUrl: 'https://u.example.com',
    fetch: async () => resp({ isValid: true, mode: 'quota', remaining: 3 })
  })
  ok(remainingOnly[0].remaining === 3, 'sub2api uses remaining when balance is absent')
}

// sub2api: error shapes
{
  await throws(
    getProvider('sub2api').parseResponse({}, {
      ...zh,
      key: 'sk',
      baseUrl: 'https://gw.example.com',
      fetch: async () => resp({ isValid: true })
    }),
    'sub2api rejects a body without mode',
    'mode'
  )
  await throws(
    getProvider('sub2api').parseResponse({}, {
      ...zh,
      key: 'sk',
      baseUrl: 'https://gw.example.com',
      fetch: async () => resp({ isValid: false, mode: 'quota' })
    }),
    'sub2api maps isValid:false to an invalid key',
    'API Key 无效'
  )
  await throws(
    getProvider('sub2api').parseResponse({}, {
      ...zh,
      key: 'sk',
      baseUrl: 'https://gw.example.com',
      fetch: async () => resp({}, 401)
    }),
    'sub2api maps 401 to an invalid key',
    'API Key 无效'
  )
  await throws(
    getProvider('sub2api').parseResponse({}, { ...zh, key: 'sk', fetch: async () => resp({}) }),
    'sub2api requires a site address',
    '站点地址'
  )
  await throws(
    getProvider('sub2api').parseResponse({}, {
      ...zh,
      key: 'sk',
      baseUrl: 'https://gw.example.com',
      fetch: async () => resp({ isValid: true, mode: 'quota' })
    }),
    'sub2api reports a body with no usable window or balance',
    '没有额度'
  )
}

if (failed > 0) {
  console.error(`FAILED: ${failed} assertion(s)`)
  process.exit(1)
}
console.log('usage-providers: all assertions passed')
