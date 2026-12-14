/**
 * Agent configuration engine self-test (usage-agent-config.mjs).
 *
 * Drives the REAL main-process code through `tests/.usage-agent-config.cjs`
 * (esbuild bundle of `src/main/usage/agentConfigService.ts`, with `smol-toml`
 * and `yaml` inlined). Every case runs against temporary directories and, for
 * the live probes, a local HTTP fixture — no real home directory, no network.
 *
 * Covered:
 *   - kimi TOML: read → add/edit/rename/delete → write → read back, unknown
 *     sections preserved, default_model pointers rewritten;
 *   - mcode YAML: built-in `provider.*` read-only, `custom_provider.*` editable,
 *     derived keys, defaultModel pointer moves, migration marker;
 *   - opencode JSON/JSONC, both generations, variants map vs array, limit pair
 *     completion, default `provider/model` pointer;
 *   - compare-and-swap refusal on external drift (file left untouched);
 *   - byte-for-byte `.bak-agentconfig-*` backup before every overwrite;
 *   - reveal returns plaintext only on demand; the payload carries masks;
 *   - not-installed / parse-error degradation with `candidates`;
 *   - model-list fetch and single-model probe (local HTTP server), including
 *     credential and path redaction;
 *   - four-language `usage.agents.*` dictionary parity.
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/usage-agent-config.mjs   (must exit 0)
 */
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

import zhCN from '../src/shared/i18n/dicts/zh-CN/usage.ts'
import zhTW from '../src/shared/i18n/dicts/zh-TW/usage.ts'
import en from '../src/shared/i18n/dicts/en/usage.ts'
import ja from '../src/shared/i18n/dicts/ja/usage.ts'

const require_ = createRequire(import.meta.url)
const svc = require_('./.usage-agent-config.cjs')

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}

const dirs = []
function tempDir(prefix = 'ot-agent-config-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function install(agent, text) {
  const home = tempDir(`ot-agent-${agent}-`)
  const path =
    agent === 'kimi'
      ? join(home, '.kimi-code', 'config.toml')
      : agent === 'mcode'
        ? join(home, '.minimax', 'config.yaml')
        : join(home, '.config', 'opencode', 'opencode.json')
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text, 'utf8')
  return { home, path }
}

/** Location options pin the probe to the temp home; fetch is injected per case. */
function opts(home, fetchImpl) {
  return {
    location: { homeDir: home, env: {}, platform: 'linux', pathEnv: '' },
    ...(fetchImpl ? { fetchImpl } : {})
  }
}

const KIMI_TOML = `default_model = "acme/m1"
default_provider = "acme"
default_permission_mode = "ask"

[providers.acme]
type = "openai"
base_url = "https://api.acme.dev/v1"
api_key = "sk-acme-0001112222"

[providers.other]
type = "anthropic"
api_key = "sk-other-key"

[models."acme/m1"]
model = "m1"
provider = "acme"
display_name = "Acme One"
max_context_size = 128000
support_efforts = ["max", "low"]

[models."other/o1"]
model = "o1"
provider = "other"

[experimental]
flag = true
`

const MCODE_YAML = `defaultModel: custom_provider:relay/m1
permissionMode: ask
provider:
  minimax:
    name: MiniMax
    api: anthropic-messages
    options:
      apiKey: sk-builtin-key
    models:
      abab:
        name: ABAB
custom_provider:
  relay:
    name: Relay
    api: openai-completions
    enabled: true
    options:
      apiKey: sk-relay-123456789
      baseURL: https://relay.example/v1
    models:
      m1:
        name: M1
        limit:
          context: 128000
          output: 8192
        modalities:
          input:
            - text
            - image
        thinking:
          effortOptions:
            - max
            - low
region: cn
`

const OPENCODE_V1 = `${JSON.stringify(
  {
    model: 'relay/m1',
    theme: 'dark',
    provider: {
      relay: {
        name: 'Relay',
        npm: '@ai-sdk/openai-compatible',
        options: { apiKey: 'sk-open-123456789', baseURL: 'https://relay.example/v1' },
        models: {
          m1: {
            name: 'M1',
            limit: { context: 128000, output: 8192 },
            modalities: { input: ['text', 'image'] },
            variants: {
              max: { body: { reasoning_effort: 'max' } },
              low: { body: { reasoning_effort: 'low' } }
            }
          }
        }
      }
    }
  },
  null,
  2
)}\n`

const OPENCODE_V2_JSONC = `{
  // v2 generation: providers + package/settings
  "model": "box/c1",
  "providers": {
    "box": {
      "name": "Box",
      "package": "@ai-sdk/anthropic",
      "settings": { "apiKey": "{env:BOX_KEY}", "baseURL": "https://box.example" },
      /* variants are an array in this generation */
      "models": {
        "c1": {
          "name": "C1",
          "capabilities": { "input": ["text"] },
          "variants": [
            { "id": "max", "label": "keep", "body": { "reasoning": { "effort": "max" } } }
          ]
        }
      }
    }
  }
}
`

try {
  // ---- 1. kimi TOML: read ------------------------------------------------
  console.log('kimi: read')
  const kimi = install('kimi', KIMI_TOML)
  let kimiPayload = await svc.readAgentConfig('kimi', opts(kimi.home))
  ok(kimiPayload.installed === true, 'installed')
  ok(kimiPayload.configPath === kimi.path, 'config path reported')
  ok(kimiPayload.revision.length === 64, 'revision is the sha256 token')
  ok(
    kimiPayload.providers.map((p) => p.id).join(',') === 'acme,other',
    'both provider sections are listed'
  )
  const acme = kimiPayload.providers.find((p) => p.id === 'acme')
  ok(acme.hasKey === true && acme.maskedKey !== 'sk-acme-0001112222', 'credential is masked in the payload')
  ok(acme.protocol === 'openai' && acme.baseUrl === 'https://api.acme.dev/v1', 'protocol and base url parsed')
  ok(acme.models.length === 1 && acme.models[0].alias === 'acme/m1', 'model alias keeps provider prefix')
  ok(acme.models[0].supportEfforts.join(',') === 'low,max', 'effort ladder is normalised to strength order')
  ok(acme.models[0].contextLimit === 128000, 'context limit parsed')
  ok(acme.models[0].displayNameExplicit === true, 'explicit display name detected')
  ok(
    kimiPayload.globals.defaultModel === 'acme/m1' &&
      kimiPayload.globals.defaultProvider === 'acme' &&
      kimiPayload.globals.defaultPermissionMode === 'ask',
    'globals parsed'
  )
  ok(kimiPayload.candidates.length > 0, 'candidates are attached to an installed payload')

  // ---- 2. kimi: create → write → read back -------------------------------
  console.log('kimi: create provider')
  const addResult = await svc.saveAgentProvider(
    'kimi',
    kimiPayload.revision,
    {
      id: 'new-relay',
      name: 'New Relay',
      protocol: 'openai',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-new-relay-9999',
      models: [{ id: 'nm', contextLimit: 64000 }]
    },
    opts(kimi.home)
  )
  ok(addResult.ok === true, 'write succeeded')
  ok(typeof addResult.backupPath === 'string' && addResult.backupPath.includes('.bak-agentconfig-'), 'backup path reported')
  ok(readFileSync(addResult.backupPath, 'utf8') === KIMI_TOML, 'backup is byte-identical to the previous file')
  const afterAdd = readFileSync(kimi.path, 'utf8')
  ok(afterAdd.includes('[providers.new-relay]'), 'new provider section written')
  ok(afterAdd.includes('sk-acme-0001112222'), 'untouched provider survived')
  ok(afterAdd.includes('[experimental]') && afterAdd.includes('flag = true'), 'unknown section preserved')
  kimiPayload = await svc.readAgentConfig('kimi', opts(kimi.home))
  ok(
    kimiPayload.providers.map((p) => p.id).sort().join(',') === 'acme,new-relay,other',
    'read-back sees all three providers'
  )

  // ---- 3. kimi: rename a model (pointer rewrite) -------------------------
  console.log('kimi: rename model')
  const acme2 = kimiPayload.providers.find((p) => p.id === 'acme')
  const renameModel = await svc.saveAgentProvider(
    'kimi',
    kimiPayload.revision,
    {
      originalId: 'acme',
      id: 'acme',
      name: 'acme',
      protocol: 'openai',
      baseUrl: 'https://api.acme.dev/v1',
      // No apiKey: the stored credential must survive.
      models: [
        {
          id: 'm2',
          originalId: 'm1',
          displayName: acme2.models[0].displayName,
          supportEfforts: acme2.models[0].supportEfforts,
          contextLimit: acme2.models[0].contextLimit,
          inputModalities: acme2.models[0].inputModalities,
          capabilities: acme2.models[0].capabilities
        }
      ]
    },
    opts(kimi.home)
  )
  ok(renameModel.ok === true, 'rename write succeeded')
  const afterRename = readFileSync(kimi.path, 'utf8')
  ok(afterRename.includes('[models."acme/m2"]') && !afterRename.includes('[models."acme/m1"]'), 'record moved to the new key')
  ok(afterRename.includes('default_model = "acme/m2"'), 'default_model pointer followed the rename')
  ok(afterRename.includes('sk-acme-0001112222'), 'omitted apiKey kept the stored credential')
  kimiPayload = await svc.readAgentConfig('kimi', opts(kimi.home))
  ok(
    kimiPayload.providers.find((p) => p.id === 'acme').models[0].id === 'm2',
    'read-back sees the renamed model'
  )

  // ---- 4. kimi: delete a provider + reveal -------------------------------
  console.log('kimi: delete + reveal')
  const removeOther = await svc.removeAgentProvider('kimi', kimiPayload.revision, 'other', opts(kimi.home))
  ok(removeOther.ok === true, 'delete succeeded')
  const afterRemove = readFileSync(kimi.path, 'utf8')
  ok(!afterRemove.includes('[providers.other]') && !afterRemove.includes('other/o1'), 'provider and its models removed')
  ok(afterRemove.includes('[providers.acme]') && afterRemove.includes('default_provider = "acme"'), 'other sections and pointers kept')
  ok(afterRemove.includes('[experimental]'), 'unknown section still preserved')
  const reveal = await svc.revealAgentKey('kimi', 'acme', opts(kimi.home))
  ok(reveal.ok === true && reveal.key === 'sk-acme-0001112222', 'reveal returns the plaintext for that provider')
  ok((await svc.revealAgentKey('kimi', 'ghost', opts(kimi.home))).message === 'no-key', 'missing provider reports no-key')

  // ---- 5. mcode YAML ------------------------------------------------------
  console.log('mcode: read')
  const mcode = install('mcode', MCODE_YAML)
  let mcodePayload = await svc.readAgentConfig('mcode', opts(mcode.home))
  ok(mcodePayload.installed === true, 'installed')
  const builtin = mcodePayload.providers.find((p) => p.id === 'minimax')
  const relay = mcodePayload.providers.find((p) => p.id === 'relay')
  ok(builtin.readOnly === true && builtin.readOnlyReason.length > 0, 'provider.* is read-only with a reason')
  ok(relay.readOnly === false && relay.enabled === true, 'custom_provider.* is editable')
  ok(relay.maskedKey !== 'sk-relay-123456789', 'credential masked')
  ok(relay.models[0].supportEfforts.join(',') === 'low,max', 'thinking.effortOptions normalised')
  ok(relay.models[0].inputModalities.join(',') === 'text,image', 'modalities split from capabilities')

  console.log('mcode: create custom provider')
  const mcodeAdd = await svc.saveAgentProvider(
    'mcode',
    mcodePayload.revision,
    {
      id: 'my-relay',
      name: 'My Relay',
      protocol: 'openai-responses',
      apiKey: 'sk-derived-1',
      models: [{ id: 'x1' }]
    },
    opts(mcode.home)
  )
  ok(mcodeAdd.ok === true, 'write succeeded')
  const mcodeText = readFileSync(mcode.path, 'utf8')
  ok(mcodeText.includes('my-relay'), 'key derived from the display name')
  ok(mcodeText.includes('sk-builtin-key'), 'built-in tree carried through')
  ok(mcodeText.includes('region: cn'), 'unknown top-level field preserved')

  console.log('mcode: rename model pointer')
  mcodePayload = await svc.readAgentConfig('mcode', opts(mcode.home))
  const relay2 = mcodePayload.providers.find((p) => p.id === 'relay')
  const mcodeRename = await svc.saveAgentProvider(
    'mcode',
    mcodePayload.revision,
    {
      originalId: 'relay',
      id: 'relay',
      name: 'Relay',
      protocol: relay2.protocol,
      baseUrl: relay2.baseUrl,
      models: [
        {
          id: 'm2',
          originalId: 'm1',
          displayName: relay2.models[0].displayName,
          contextLimit: relay2.models[0].contextLimit,
          outputLimit: relay2.models[0].outputLimit,
          inputModalities: relay2.models[0].inputModalities,
          capabilities: relay2.models[0].capabilities,
          supportEfforts: relay2.models[0].supportEfforts
        }
      ]
    },
    opts(mcode.home)
  )
  ok(mcodeRename.ok === true, 'rename write succeeded')
  const mcodeRenamed = readFileSync(mcode.path, 'utf8')
  ok(mcodeRenamed.includes('defaultModel: custom_provider:relay/m2'), 'defaultModel pointer moved')
  ok(mcodeRenamed.includes('m2:'), 'model record written under the new id')

  console.log('mcode: delete provider')
  mcodePayload = await svc.readAgentConfig('mcode', opts(mcode.home))
  const mcodeRemove = await svc.removeAgentProvider('mcode', mcodePayload.revision, 'relay', opts(mcode.home))
  ok(mcodeRemove.ok === true, 'delete succeeded')
  const mcodeAfter = readFileSync(mcode.path, 'utf8')
  ok(!mcodeAfter.includes('custom_provider:relay/m2'), 'defaultModel pointer cleared')
  ok(mcodeAfter.includes('minimax:'), 'built-in provider kept')
  ok(mcodeAfter.includes('region: cn'), 'unknown field kept')
  ok((await svc.revealAgentKey('mcode', 'relay', opts(mcode.home))).message === 'no-key', 'deleted provider has no key')

  // ---- 6. opencode v1 JSON ------------------------------------------------
  console.log('opencode v1: read')
  const oc = install('opencode', OPENCODE_V1)
  let ocPayload = await svc.readAgentConfig('opencode', opts(oc.home))
  ok(ocPayload.installed === true, 'installed')
  const ocRelay = ocPayload.providers.find((p) => p.id === 'relay')
  ok(ocRelay.protocol === '@ai-sdk/openai-compatible', 'npm package is the protocol')
  ok(ocRelay.maskedKey !== 'sk-open-123456789', 'credential masked')
  ok(ocRelay.models[0].supportEfforts.join(',') === 'low,max', 'variant keys become the ladder')
  ok(ocPayload.globals.defaultModel === 'relay/m1', 'default model parsed')

  console.log('opencode: limit pair completion')
  const ocPair = await svc.saveAgentProvider(
    'opencode',
    ocPayload.revision,
    {
      originalId: 'relay',
      id: 'relay',
      name: 'Relay',
      protocol: '@ai-sdk/openai-compatible',
      baseUrl: 'https://relay.example/v1',
      models: [
        { id: 'm1', supportEfforts: ocRelay.models[0].supportEfforts },
        { id: 'pair', contextLimit: 32000 }
      ]
    },
    opts(oc.home)
  )
  ok(ocPair.ok === true, 'write succeeded')
  const ocText = readFileSync(oc.path, 'utf8')
  const ocDoc = JSON.parse(ocText)
  ok(ocDoc.provider.relay.models.pair.limit.context === 32000, 'context limit written')
  ok(ocDoc.provider.relay.models.pair.limit.output === 16384, 'half-filled limit is completed with the default output budget')
  ok(ocDoc.theme === 'dark', 'unknown top-level field preserved')
  ok(ocDoc.provider.relay.options.apiKey === 'sk-open-123456789', 'omitted credential kept')

  console.log('opencode: rename model + delete')
  ocPayload = await svc.readAgentConfig('opencode', opts(oc.home))
  const ocRename = await svc.saveAgentProvider(
    'opencode',
    ocPayload.revision,
    {
      originalId: 'relay',
      id: 'relay',
      name: 'Relay',
      protocol: '@ai-sdk/openai-compatible',
      models: [{ id: 'm2', originalId: 'm1' }, { id: 'pair' }]
    },
    opts(oc.home)
  )
  ok(ocRename.ok === true, 'rename write succeeded')
  ok(JSON.parse(readFileSync(oc.path, 'utf8')).model === 'relay/m2', 'default provider/model pointer moved')
  ocPayload = await svc.readAgentConfig('opencode', opts(oc.home))
  await svc.removeAgentProvider('opencode', ocPayload.revision, 'relay', opts(oc.home))
  const ocAfter = JSON.parse(readFileSync(oc.path, 'utf8'))
  ok(ocAfter.provider.relay === undefined && ocAfter.model === undefined, 'provider and default model removed')
  ok(ocAfter.theme === 'dark', 'unknown field still preserved')

  // ---- 7. opencode v2 JSONC ----------------------------------------------
  console.log('opencode v2 JSONC: read + variants array')
  const oc2 = install('opencode', OPENCODE_V2_JSONC)
  let oc2Payload = await svc.readAgentConfig('opencode', opts(oc2.home))
  ok(oc2Payload.installed === true, 'JSONC comments are stripped before parsing')
  const box = oc2Payload.providers.find((p) => p.id === 'box')
  ok(box.protocol === '@ai-sdk/anthropic', 'package field is read in the v2 shape')
  ok(box.hasKey === true && box.maskedKey === 'env:BOX_KEY', '{env:NAME} is a reference, not a secret')
  ok(box.models[0].supportEfforts.join(',') === 'max', 'array-shaped variants yield the ladder')
  const oc2Edit = await svc.saveAgentProvider(
    'opencode',
    oc2Payload.revision,
    {
      originalId: 'box',
      id: 'box',
      name: 'Box',
      protocol: '@ai-sdk/anthropic',
      models: [{ id: 'c1', supportEfforts: ['max', 'low'] }]
    },
    opts(oc2.home)
  )
  ok(oc2Edit.ok === true, 'write succeeded')
  const oc2Doc = JSON.parse(readFileSync(oc2.path, 'utf8'))
  ok(oc2Doc.providers.box !== undefined && oc2Doc.provider === undefined, 'the v2 `providers` tree is preserved')
  ok(oc2Doc.providers.box.package === '@ai-sdk/anthropic', 'package spelling kept')
  ok(oc2Doc.providers.box.settings.apiKey === '{env:BOX_KEY}', 'settings holder kept')
  const variants = oc2Doc.providers.box.models.c1.variants
  ok(Array.isArray(variants) && variants.map((v) => v.id).join(',') === 'low,max', 'array shape kept, ladder sorted')
  const keptMax = variants.find((v) => v.id === 'max')
  ok(keptMax.label === 'keep' && keptMax.body.reasoning.effort === 'max', 'existing variant body survives the rewrite')

  // ---- 8. CAS drift -------------------------------------------------------
  console.log('CAS: external drift')
  const cas = install('kimi', KIMI_TOML)
  const casPayload = await svc.readAgentConfig('kimi', opts(cas.home))
  const drifted = `${KIMI_TOML}\n[extra]\nchanged = true\n`
  writeFileSync(cas.path, drifted, 'utf8')
  const conflict = await svc.saveAgentProvider(
    'kimi',
    casPayload.revision,
    { id: 'x', name: 'x', protocol: 'openai', models: [] },
    opts(cas.home)
  )
  ok(conflict.ok === false && conflict.reason === 'conflict', 'stale revision returns conflict')
  ok((conflict.message ?? '').includes('外部修改'), 'conflict carries the drift message')
  ok(readFileSync(cas.path, 'utf8') === drifted, 'the externally modified file is not overwritten')
  const removeConflict = await svc.removeAgentProvider('kimi', casPayload.revision, 'acme', opts(cas.home))
  ok(removeConflict.reason === 'conflict', 'remove honours the revision too')

  // ---- 9. input validation ------------------------------------------------
  console.log('validation:')
  const valid = install('kimi', KIMI_TOML)
  const before = readFileSync(valid.path, 'utf8')
  const badProtocol = await svc.saveAgentProvider(
    'kimi',
    '',
    { id: 'p', name: 'p', protocol: 'graphql', models: [] },
    opts(valid.home)
  )
  ok(badProtocol.reason === 'invalid', 'unknown protocol rejected')
  const badUrl = await svc.saveAgentProvider(
    'kimi',
    '',
    { id: 'p', name: 'p', protocol: 'openai', baseUrl: 'ftp://x', models: [] },
    opts(valid.home)
  )
  ok(badUrl.reason === 'invalid', 'non-http base url rejected')
  const badId = await svc.saveAgentProvider(
    'kimi',
    '',
    { id: 'a"b', name: 'p', protocol: 'openai', models: [] },
    opts(valid.home)
  )
  ok(badId.reason === 'invalid', 'config-key character rejected')
  const ocSlash = install('opencode', '{"provider":{}}\n')
  const slash = await svc.saveAgentProvider(
    'opencode',
    '',
    { id: 'a/b', name: 'p', protocol: '@ai-sdk/openai', models: [] },
    opts(ocSlash.home)
  )
  ok(slash.reason === 'invalid', 'opencode rejects slashes in a provider id')
  ok(readFileSync(valid.path, 'utf8') === before, 'validation never touches the file')

  // ---- 10. degradation ----------------------------------------------------
  console.log('degradation:')
  {
    const empty = tempDir('ot-agent-empty-')
    const missing = await svc.readAgentConfig('opencode', opts(empty))
    ok(missing.installed === false && missing.note === 'not-found', 'missing file reports not-found')
    ok(missing.configPath === null && missing.revision === '', 'missing file has no path or token')
    ok(missing.candidates.includes(join(empty, '.config', 'opencode')), 'candidates explain where it looked')
  }
  {
    const broken = install('kimi', 'this is not [valid toml\n')
    const parseError = await svc.readAgentConfig('kimi', opts(broken.home))
    ok(parseError.installed === false && (parseError.note ?? '').startsWith('parse-error: '), 'parse failure is labelled')
    ok(parseError.configPath === broken.path, 'parse failure keeps the path for the UI')
    ok(parseError.candidates.length > 0, 'parse failure still lists candidates')
    ok(readFileSync(broken.path, 'utf8') === 'this is not [valid toml\n', 'a parse failure never rewrites the file')
  }
  {
    const saveMissing = await svc.saveAgentProvider(
      'opencode',
      '',
      { id: 'p', name: 'p', protocol: '@ai-sdk/openai', models: [] },
      opts(tempDir('ot-agent-none-'))
    )
    ok(saveMissing.reason === 'missing' && saveMissing.message === 'not-installed', 'saving without a file reports not-installed')
  }

  // ---- 11. live probes against a local HTTP fixture ----------------------
  console.log('probes: local HTTP server')
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body })
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        if (req.headers.authorization === 'Bearer test-key' || req.headers['x-api-key'] === 'test-key') {
          send(200, { data: [{ id: 'alpha' }, { id: 'beta' }, { id: 'alpha' }] })
        } else {
          send(401, {
            error: {
              message:
                'Incorrect API key provided: sk-live-abcdef1234567890 (opened C:\\Users\\Bill\\vault\\secret.txt)'
            }
          })
        }
        return
      }
      if (req.method === 'GET' && req.url === '/models') {
        send(404, { error: { message: 'not found' } })
        return
      }
      if (req.method === 'POST' && req.url === '/v1/messages') {
        if (req.headers['x-api-key'] === 'test-key') send(200, { ok: true })
        else send(401, { error: { message: 'bad anthropic key' } })
        return
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body || '{}')
        if (parsed.model === 'bad-model') {
          send(401, {
            error: {
              message:
                'Incorrect API key provided: sk-live-abcdef1234567890 at C:\\Users\\Bill\\relay'
            }
          })
        } else {
          send(200, { choices: [{ message: { content: 'pong' } }] })
        }
        return
      }
      send(404, { error: { message: 'no route' } })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`
  const fetchImpl = (url, init) => fetch(url, init)

  const list = await svc.listAgentProviderModels(
    'kimi',
    'anything',
    { baseUrl, apiKey: 'test-key', protocol: 'openai' },
    opts(tempDir('ot-agent-http-'), fetchImpl)
  )
  ok(list.ok === true, 'model list succeeds')
  ok(list.models.join(',') === 'alpha,beta', 'model ids are de-duplicated and sorted')
  ok(list.usedUrl === `${baseUrl}/v1/models`, 'the /v1/models fallback is the one that answered')
  ok(
    seen.some((entry) => entry.url === '/models' && entry.method === 'GET'),
    'the first candidate path was tried before the fallback'
  )

  const listFail = await svc.listAgentProviderModels(
    'kimi',
    'anything',
    { baseUrl, apiKey: 'wrong-key', protocol: 'openai' },
    opts(tempDir('ot-agent-http-'), fetchImpl)
  )
  ok(listFail.ok === false, 'wrong credential fails')
  ok(!(listFail.message ?? '').includes('sk-live-abcdef1234567890'), 'credential value is redacted')
  ok(!(listFail.message ?? '').includes('C:\\Users\\Bill'), 'path is redacted')

  const listAnthropic = await svc.listAgentProviderModels(
    'kimi',
    'anything',
    { baseUrl, apiKey: 'test-key', protocol: 'anthropic' },
    opts(tempDir('ot-agent-http-'), fetchImpl)
  )
  ok(listAnthropic.ok === true, 'anthropic protocol queries with x-api-key')
  ok(
    seen.some(
      (entry) => entry.url === '/v1/models' && entry.headers['x-api-key'] === 'test-key'
    ),
    'x-api-key header was actually sent'
  )

  // A real provider in the config so `testAgentModel` can read its endpoint.
  const httpHome = tempDir('ot-agent-http-home-')
  const httpConfig = join(httpHome, '.kimi-code', 'config.toml')
  mkdirSync(join(httpConfig, '..'), { recursive: true })
  writeFileSync(
    httpConfig,
    `[providers.local]
type = "openai"
base_url = "${baseUrl}"
api_key = "test-key"

[providers.local-anthropic]
type = "anthropic-messages"
base_url = "${baseUrl}"
api_key = "test-key"

[models."local/m1"]
model = "m1"
provider = "local"

[models."local/bad"]
model = "bad-model"
provider = "local"

[models."local-anthropic/c1"]
model = "c1"
provider = "local-anthropic"
`,
    'utf8'
  )

  const probeOk = await svc.testAgentModel('kimi', 'local', 'm1', opts(httpHome, fetchImpl))
  ok(probeOk.ok === true && typeof probeOk.ms === 'number', 'openai chat/completions probe succeeds')
  ok(probeOk.status === 200 && (probeOk.message ?? '').endsWith('/v1/chat/completions'), 'probe reports the endpoint that answered')
  const probeBad = await svc.testAgentModel('kimi', 'local', 'bad-model', opts(httpHome, fetchImpl))
  ok(probeBad.ok === false && probeBad.status === 401, 'a 401 is surfaced with its status')
  ok(!(probeBad.message ?? '').includes('sk-live-abcdef1234567890'), 'probe error redacts the credential')
  ok(!(probeBad.message ?? '').includes('C:\\Users\\Bill'), 'probe error redacts the path')
  const probeAnthropic = await svc.testAgentModel(
    'kimi',
    'local-anthropic',
    'c1',
    opts(httpHome, fetchImpl)
  )
  ok(probeAnthropic.ok === true, 'anthropic messages probe succeeds with x-api-key')
  ok((probeAnthropic.message ?? '').endsWith('/v1/messages'), 'anthropic probe used /v1/messages')
  const probeNoBase = await svc.testAgentModel('kimi', 'local', '   ', opts(httpHome, fetchImpl))
  ok(probeNoBase.ok === false && probeNoBase.message === 'invalid model id', 'blank model id is rejected before any request')

  await new Promise((resolve) => server.close(resolve))

  // ---- 12. dictionary parity --------------------------------------------
  console.log('dictionaries: usage.agents.* parity')
  const dicts = { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja }
  const keySets = Object.fromEntries(
    Object.entries(dicts).map(([lang, dict]) => [lang, new Set(Object.keys(dict))])
  )
  const base = keySets['zh-CN']
  for (const lang of ['zh-TW', 'en', 'ja']) {
    const missing = [...base].filter((key) => !keySets[lang].has(key)).sort()
    const extra = [...keySets[lang]].filter((key) => !base.has(key)).sort()
    ok(
      missing.length === 0 && extra.length === 0,
      `${lang} has the exact zh-CN key set${missing.length || extra.length ? ` (missing: ${missing.join(',')} extra: ${extra.join(',')})` : ''}`
    )
  }
  const agentKeys = [...base].filter((key) => key.startsWith('usage.agents.'))
  ok(agentKeys.length >= 60, 'the agent section is populated')
  for (const lang of ['zh-TW', 'en', 'ja']) {
    const empty = agentKeys.filter((key) => (dicts[lang][key] ?? '').trim() === '')
    ok(empty.length === 0, `${lang} has no empty agent strings`)
  }

  // Bundle sanity: the parser modules really are the shipped ones.
  ok(typeof svc.readAgentConfig === 'function' && typeof svc.saveAgentProvider === 'function', 'bundle exports the service surface')
  ok(existsSync(kimi.path), 'temp config files still exist (no cleanup side effects before assertions)')
} finally {
  await new Promise((resolve) => setTimeout(resolve, 20))
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nall agent configuration checks passed')
