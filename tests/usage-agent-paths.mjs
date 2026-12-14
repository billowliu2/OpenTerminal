/**
 * Agent configuration path + contract self-test (usage-agent-paths.mjs).
 *
 * Direct `.ts` imports (Node type stripping): `agentConfigPaths.ts` only reaches
 * node builtins, and `shared/usage/agentConfig.ts` imports nothing at all.
 *
 * Pinned here:
 *   - the three agents' config-file discovery, including env-var precedence
 *     (`KIMI_CODE_HOME` / `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR` /
 *     `OPENCODE_CONFIG_DIR`), the `~/.minimax` vs `~/.minimax-code` migration,
 *     and `opencode.json` winning over `opencode.jsonc`;
 *   - the CLI probes (kimi/mcode next to their data dir, opencode on PATH);
 *   - the pure contract helpers the renderer and the write paths share
 *     (`orderEfforts`, `maskKey`, `parseProviderInput`, `filterProviders`,
 *     `parseAgentConfigPayload`'s `candidates`).
 *
 * Run: node tests/usage-agent-paths.mjs   (must exit 0)
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AGENT_IDS,
  EFFORT_LEVELS,
  MODEL_MODALITIES,
  OPENCODE_PACKAGES,
  countModels,
  filterProviders,
  maskKey,
  orderEfforts,
  parseAgentConfigPayload,
  parseProviderInput,
  sameMembers,
  sameSequence,
  toAgentId
} from '../src/shared/usage/agentConfig.ts'
import { resolveAgentLocation } from '../src/main/usage/agentConfigPaths.ts'

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}

const dirs = []
function tempDir(prefix = 'ot-agent-paths-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

/** Write a file, creating its parents. */
function put(path, content = 'x') {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

/** Every probe runs against a fake home + explicit env + a fixed platform. */
function locate(id, home, env = {}, platform = 'linux', pathEnv = '') {
  return resolveAgentLocation(id, { homeDir: home, env, platform, pathEnv })
}

try {
  // ---- 1. contract constants -------------------------------------------------
  console.log('contract:')
  ok(AGENT_IDS.join(',') === 'kimi,mcode,opencode', 'agent ids and display order')
  ok(toAgentId('mcode') === 'mcode' && toAgentId('opencode') === 'opencode', 'known ids pass through')
  ok(toAgentId('nope') === 'kimi' && toAgentId(undefined) === 'kimi', 'unknown ids fall back to kimi')
  ok(MODEL_MODALITIES.includes('text') && MODEL_MODALITIES.includes('pdf'), 'modalities include text and pdf')
  ok(OPENCODE_PACKAGES.includes('@ai-sdk/anthropic'), 'opencode package list doubles as protocols')

  // ---- 2. orderEfforts -------------------------------------------------------
  console.log('orderEfforts:')
  ok(
    orderEfforts(['max', 'off', 'low', 'on', 'medium']).join(',') === 'off,on,low,medium,max',
    'off/on sort before the strength ladder'
  )
  ok(orderEfforts([...EFFORT_LEVELS].reverse()).join(',') === EFFORT_LEVELS.join(','), 'ladder is restored to EFFORT_LEVELS order')
  ok(
    orderEfforts(['ultra', 'max', 'alpha', 'low']).join(',') === 'low,max,ultra,alpha',
    'unknown levels keep their relative order after the known ones'
  )
  ok(orderEfforts(['x', 'off'])[0] === 'off', 'off beats an unknown level (disable sits first)')
  const original = ['high', 'low']
  orderEfforts(original)
  ok(original.join(',') === 'high,low', 'orderEfforts does not mutate its input')

  // ---- 3. maskKey ------------------------------------------------------------
  console.log('maskKey:')
  ok(maskKey('sk-abcdefghijklmnop').startsWith('sk-a') && maskKey('sk-abcdefghijklmnop').endsWith('mnop'), 'long key keeps first/last 4')
  ok(maskKey('sk-abcdefghijklmnop').includes('****'), 'middle is elided')
  ok(maskKey('short') === 'sh****', 'short key keeps only the first 2')
  ok(maskKey('') === '' && maskKey('   ') === '', 'empty key stays empty')
  ok(maskKey('  sk-abcdefghijklmnop  ') === 'sk-a****mnop', 'whitespace is trimmed first')

  // ---- 4. parseProviderInput (untrusted IPC input) ---------------------------
  console.log('parseProviderInput:')
  ok(parseProviderInput(null) === null, 'null rejected')
  ok(parseProviderInput({ id: 'p' }) === null, 'missing name rejected')
  ok(parseProviderInput({ name: 'P' }) === null, 'missing id rejected')
  const input = parseProviderInput({
    id: ' relay ',
    name: 'Relay',
    protocol: 'openai',
    apiKey: '',
    models: [
      { id: 'm1', defaultEffort: '', offEffort: 'off', supportEfforts: ['max', 'low'] },
      { id: '' },
      { id: 42 }
    ]
  })
  ok(input !== null, 'valid payload accepted')
  ok(input.id === ' relay ' && input.name === 'Relay', 'a string id is kept verbatim (validation trims separately)')
  ok(input.apiKey === '', "empty apiKey survives ('' means clear, not keep)")
  ok(input.models.length === 1 && input.models[0].id === 'm1', 'models without a string id are dropped')
  ok(input.models[0].defaultEffort === '' && input.models[0].offEffort === 'off', 'empty/default efforts survive validation')
  ok(input.models[0].supportEfforts.join(',') === 'max,low', 'effort arrays pass through in click order')
  const masked = parseProviderInput({ id: 'p', name: 'P', apiKey: 123 })
  ok(masked.apiKey === undefined, 'non-string apiKey is dropped (no masked preview round-trip)')

  // ---- 5. list helpers -------------------------------------------------------
  console.log('list helpers:')
  ok(sameMembers(['a', 'b'], ['b', 'a']), 'sameMembers ignores order')
  ok(!sameMembers(['a'], ['a', 'b']), 'sameMembers compares length')
  ok(sameSequence(['a', 'b'], ['a', 'b']) && !sameSequence(['b', 'a'], ['a', 'b']), 'sameSequence is order-sensitive')

  const providers = [
    { id: 'alpha', name: 'Alpha', protocol: 'openai', baseUrl: 'https://a.example', hasKey: true, models: [{ id: 'a1', alias: 'alpha/a1', displayName: 'A One' }] },
    { id: 'beta', name: 'Beta', protocol: 'anthropic', hasKey: false, models: [{ id: 'b1', alias: 'b1', displayName: 'B One' }] }
  ]
  const parsedProviders = parseAgentConfigPayload('kimi', {
    installed: true,
    configPath: '/x/config.toml',
    revision: 'r',
    providers,
    cliAvailable: true,
    candidates: ['/x']
  })
  ok(countModels(parsedProviders.providers) === 2, 'countModels sums provider models')
  ok(filterProviders(parsedProviders.providers, '').length === 2, 'empty query returns every provider')
  ok(filterProviders(parsedProviders.providers, 'beta').length === 1, 'provider name match')
  ok(
    filterProviders(parsedProviders.providers, 'b one')[0].models.length === 1,
    'model display name narrows the provider to matching models'
  )
  ok(filterProviders(parsedProviders.providers, 'a.example')[0].id === 'alpha', 'base url match')
  ok(filterProviders(parsedProviders.providers, 'zzz').length === 0, 'no match returns an empty list')

  const broken = parseAgentConfigPayload('kimi', { installed: true, providers: 'nope' })
  ok(broken.installed === true && broken.providers.length === 0, 'a malformed provider list degrades to an empty list')
  ok(broken.note === undefined, 'field-level degradation keeps the payload label-free')
  const invalid = parseAgentConfigPayload('kimi', null)
  ok(invalid.installed === false && invalid.note === 'invalid-payload', 'a non-object payload degrades to not-installed')
  ok(
    parseAgentConfigPayload('kimi', { installed: false, candidates: ['/a', '', 3] }).candidates.join(',') === '/a',
    'candidates keep non-empty strings only'
  )

  // ---- 6. kimi location ------------------------------------------------------
  console.log('kimi location:')
  {
    const home = tempDir()
    const explicit = tempDir('ot-kimi-home-')
    const configPath = join(explicit, 'config.toml')
    put(configPath)
    const loc = locate('kimi', home, { KIMI_CODE_HOME: explicit })
    ok(loc.configPath === configPath, 'KIMI_CODE_HOME wins')
    ok(loc.dataDir === explicit, 'dataDir is the file parent')
    ok(loc.candidates.join('|') === [explicit, join(home, '.kimi-code')].join('|'), 'candidates are explicit-first')
    ok(loc.cliPaths.length === 0, 'no CLI reported without a binary')
  }
  {
    const home = tempDir()
    const configPath = join(home, '.kimi-code', 'config.toml')
    put(configPath)
    const loc = locate('kimi', home)
    ok(loc.configPath === configPath, 'default ~/.kimi-code is probed when the env var is unset')
    ok(loc.candidates.join('|') === join(home, '.kimi-code'), 'only the default candidate is listed')
  }
  {
    const home = tempDir()
    const explicit = tempDir('ot-kimi-cli-')
    put(join(explicit, 'bin', 'kimi'))
    const loc = locate('kimi', home, { KIMI_CODE_HOME: explicit })
    ok(loc.cliPaths[0] === join(explicit, 'bin', 'kimi'), 'kimi CLI is looked up under the data dir')
  }
  {
    const home = tempDir()
    const loc = locate('kimi', home)
    ok(loc.configPath === null && loc.dataDir === null, 'no config file reports not configured')
  }

  // ---- 7. mcode location -----------------------------------------------------
  console.log('mcode location:')
  {
    const home = tempDir()
    const explicit = tempDir('ot-minimax-env-')
    const loc = locate('mcode', home, { MINIMAX_DATA_DIR: explicit })
    ok(
      loc.candidates.join('|') ===
        [explicit, join(home, '.minimax'), join(home, '.minimax-code'), join(home, '.mavis')].join('|'),
      'MINIMAX_DATA_DIR is first, then both defaults and ~/.mavis'
    )
  }
  {
    const home = tempDir()
    const mavis = tempDir('ot-mavis-env-')
    ok(locate('mcode', home, { MAVIS_DATA_DIR: mavis }).candidates[0] === mavis, 'MAVIS_DATA_DIR is the legacy fallback')
  }
  {
    const home = tempDir()
    const legacy = join(home, '.minimax', 'config.yaml')
    const next = join(home, '.minimax-code', 'config.yaml')
    put(legacy)
    put(next)
    const loc = locate('mcode', home)
    ok(loc.configPath === legacy, '~/.minimax (installed build) wins over ~/.minimax-code when both exist')
    ok(loc.dataDir === join(home, '.minimax'), 'dataDir follows the file that exists')
  }
  {
    const home = tempDir()
    const next = join(home, '.minimax-code', 'config.yaml')
    put(next)
    ok(locate('mcode', home).configPath === next, '~/.minimax-code is used when the legacy dir is empty')
  }
  {
    const home = tempDir()
    put(join(home, '.minimax-code', 'mcode'))
    put(join(home, '.minimax', 'bin', 'minimax.cmd'))
    const loc = locate('mcode', home)
    ok(
      loc.cliPaths.join('|') === join(home, '.minimax-code', 'mcode'),
      'mcode CLI is probed under ~/.minimax-code only (stale minimax.cmd excluded)'
    )
  }

  // ---- 8. opencode location --------------------------------------------------
  console.log('opencode location:')
  {
    const home = tempDir()
    const explicit = tempDir('ot-opencode-env-')
    const configPath = join(explicit, 'opencode.json')
    put(configPath)
    const loc = locate('opencode', home, { OPENCODE_CONFIG_DIR: explicit })
    ok(loc.configPath === configPath, 'OPENCODE_CONFIG_DIR wins')
    ok(
      loc.candidates.join('|') === [explicit, join(home, '.config', 'opencode')].join('|'),
      'candidates are explicit-first (XDG default on every platform)'
    )
  }
  {
    const home = tempDir()
    const dir = join(home, '.config', 'opencode')
    ok(locate('opencode', home).configPath === null, 'nothing on disk reports no config')
    put(join(dir, 'opencode.jsonc'))
    ok(locate('opencode', home).configPath === join(dir, 'opencode.jsonc'), 'jsonc is accepted when json is absent')
    put(join(dir, 'opencode.json'))
    ok(locate('opencode', home).configPath === join(dir, 'opencode.json'), 'plain json wins over jsonc')
  }
  {
    const home = tempDir()
    const bin = tempDir('ot-opencode-bin-')
    put(join(bin, 'opencode'))
    const loc = locate('opencode', home, {}, 'linux', bin)
    ok(loc.cliPaths.includes(join(bin, 'opencode')), 'opencode CLI is found on PATH')
  }
  {
    const home = tempDir()
    const bin = tempDir('ot-opencode-bin-')
    put(join(bin, 'opencode.cmd'))
    const loc = locate('opencode', home, {}, 'win32', bin)
    ok(loc.cliPaths.includes(join(bin, 'opencode.cmd')), 'win32 PATH probe looks for opencode.cmd')
  }
} finally {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nall agent path/contract checks passed')
