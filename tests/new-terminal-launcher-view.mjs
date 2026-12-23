/**
 * New-terminal launcher view model self-test.
 *
 * Loads the TypeScript source directly through Node's native type stripping —
 * no bundle, no Electron, no network:
 *
 *   - all 46 launch agents are represented; detection rows keep all 46, missing
 *     entries and malformed states become `unknown` (never `not-installed`);
 *   - installed-first stable sorting, search filtering by id/label;
 *   - P5 config model mapping for kimi (alias as `-m` value, no effort) and
 *     opencode (`providerId/model.id`), plus minimax-code config-only;
 *   - static seeds and "use CLI default model" fallback;
 *   - initial selection priority (remembered > config default > static default >
 *     CLI default), remembered-slot sanitising (never stores prompts);
 *   - prompt validation by prompt mode (argv only; single line, ≤8 KB, no
 *     control characters);
 *   - the four workspace dictionaries: identical launcher key sets, no empty
 *     strings.
 *
 * Run: node tests/new-terminal-launcher-view.mjs  (must exit 0)
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LAUNCH_AGENTS, getLaunchAgent } from '../src/shared/agentLaunch.ts'
import {
  LAST_SELECTION_KEY,
  USAGE_OPEN_AGENTS_EVENT,
  buildAgentLaunchSelection,
  buildModelChoices,
  canLaunchRow,
  chatStateFor,
  chatSupportedByState,
  effortOptionsForModel,
  filterLaunchAgentRows,
  launcherKeyAction,
  loadRememberedSelections,
  moveAgentSelection,
  moveModelSelection,
  p5AgentForLaunchAgent,
  promptCheckForSpec,
  promptErrorKey,
  promptRuleFor,
  resolveInitialSelection,
  rowsFromDetections,
  sanitizeRememberedSelections,
  saveRememberedSelections,
  sortLaunchAgentRows,
  thinkingOptionsFor,
  updateRememberedSelection
} from '../src/renderer/src/workspace/newTerminalLauncherView.ts'
import { buildLaunchArgs } from '../src/shared/agentLaunch.ts'
import { AGENT_CHAT_MAX_PROMPT_LENGTH, NATIVE_CHAT_AGENTS } from '../src/shared/agentChat.ts'
import {
  LAUNCHER_GAP,
  LAUNCHER_MARGIN,
  anchorRectFromEvent,
  anchorRectFromTarget,
  placeLauncherPanel,
  sanitizeAnchorRect
} from '../src/renderer/src/workspace/newTerminalLauncherAnchor.ts'
import zhCN from '../src/shared/i18n/dicts/zh-CN/workspace.ts'
import zhTW from '../src/shared/i18n/dicts/zh-TW/workspace.ts'
import en from '../src/shared/i18n/dicts/en/workspace.ts'
import ja from '../src/shared/i18n/dicts/ja/workspace.ts'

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

const spec = (id) => {
  const found = getLaunchAgent(id)
  if (!found) throw new Error(`missing spec ${id}`)
  return found
}

/** Minimal in-memory Storage for the persisted-selection tests. */
function fakeStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value))
  }
}

console.log('[catalogue] 46 agents + detection rows')
{
  eq(LAUNCH_AGENTS.length, 46, 'catalogue has exactly 46 agents')
  eq(new Set(LAUNCH_AGENTS.map((s) => s.id)).size, 46, 'all agent ids are unique')
  const rows = rowsFromDetections([])
  eq(rows.length, 46, 'missing detection entries still produce 46 rows')
  ok(rows.every((r) => r.state === 'unknown' && !r.installed), 'missing entries are unknown, not not-installed')
  eq(rows.map((r) => r.spec.id), LAUNCH_AGENTS.map((s) => s.id), 'rows preserve catalogue order')

  const detected = rowsFromDetections([
    { id: 'kimi', state: 'installed', commandPath: '/usr/local/bin/kimi' },
    { id: 'claude', state: 'not-installed' },
    { id: 'codex', state: 'bogus' },
    { id: 'not-a-real-agent', state: 'installed' }
  ])
  eq(detected.length, 46, 'unknown ids in the detection payload are ignored')
  const kimi = detected.find((r) => r.spec.id === 'kimi')
  eq(kimi.state, 'installed', 'installed detection is kept')
  eq(kimi.commandPath, '/usr/local/bin/kimi', 'command path is kept')
  ok(kimi.installed === true, 'installed flag follows state')
  eq(detected.find((r) => r.spec.id === 'claude').state, 'not-installed', 'not-installed detection is kept')
  eq(detected.find((r) => r.spec.id === 'codex').state, 'unknown', 'unknown state string degrades to unknown')
  eq(detected.find((r) => r.spec.id === 'claude').installed, false, 'not-installed is not launchable')
  ok(!canLaunchRow(undefined), 'canLaunchRow(undefined) is false')
  ok(canLaunchRow(kimi) && !canLaunchRow(detected.find((r) => r.spec.id === 'claude')), 'canLaunchRow requires installed')

  // Defect 3: an installed detection without a usable command path must never be launchable.
  const pathless = rowsFromDetections([
    { id: 'kimi', state: 'installed' },
    { id: 'claude', state: 'installed', commandPath: '   ' },
    { id: 'codex', state: 'installed', commandPath: '' }
  ])
  for (const id of ['kimi', 'claude', 'codex']) {
    const row = pathless.find((r) => r.spec.id === id)
    eq(row.state, 'unknown', `${id}: installed without commandPath degrades to unknown`)
    eq(row.installed, false, `${id}: installed flag is false without a path`)
    eq(row.commandPath, undefined, `${id}: blank commandPath is not kept`)
    ok(!canLaunchRow(row), `${id}: canLaunchRow rejects a missing path`)
    eq(buildAgentLaunchSelection({ row }), null, `${id}: buildAgentLaunchSelection refuses without a real path`)
  }
  const trimmedRow = rowsFromDetections([
    { id: 'kimi', state: 'installed', commandPath: '  /opt/kimi  ' }
  ]).find((r) => r.spec.id === 'kimi')
  eq(trimmedRow.commandPath, '/opt/kimi', 'commandPath is trimmed before use')
  eq(
    buildAgentLaunchSelection({ row: trimmedRow }),
    { agentId: 'kimi', commandPath: '/opt/kimi' },
    'buildAgentLaunchSelection uses the trimmed path, never the command name'
  )
}

console.log('[sorting + filtering] installed first, stable, searchable')
{
  const base = rowsFromDetections([
    { id: 'kimi', state: 'installed', commandPath: 'kimi' },
    { id: 'jcode', state: 'installed', commandPath: 'jcode' }
  ])
  const sorted = sortLaunchAgentRows(base)
  eq(sorted[0].spec.id, 'kimi', 'installed agents move to the front in catalogue order')
  eq(sorted[1].spec.id, 'jcode', 'second installed agent keeps relative order')
  const rest = sorted.slice(2).map((r) => r.spec.id)
  eq(rest.length, 44, 'remaining 44 non-installed agents follow')
  eq(
    rest,
    LAUNCH_AGENTS.map((s) => s.id).filter((id) => id !== 'kimi' && id !== 'jcode'),
    'non-installed agents keep the original relative order'
  )
  eq(filterLaunchAgentRows(sorted, '').length, 46, 'empty query returns all rows')
  eq(
    filterLaunchAgentRows(sorted, '  KI  ').map((r) => r.spec.id),
    ['kimi', 'kilo', 'kiro'],
    'case-insensitive substring match on id/label'
  )
  eq(filterLaunchAgentRows(sorted, 'minimax').map((r) => r.spec.id), ['minimax-code'], 'label search finds MiniMax Code')
  eq(filterLaunchAgentRows(sorted, 'zzz-no-match'), [], 'no match returns an empty list')
}

console.log('[P5 mapping] agent id -> P5 config id')
{
  eq(p5AgentForLaunchAgent('kimi'), 'kimi', 'kimi maps to kimi config')
  eq(p5AgentForLaunchAgent('opencode'), 'opencode', 'opencode maps to opencode config')
  eq(p5AgentForLaunchAgent('minimax-code'), 'mcode', 'minimax-code maps to mcode config')
  eq(p5AgentForLaunchAgent('opencode2'), null, 'opencode2 is not P5-driven')
  eq(p5AgentForLaunchAgent('claude'), null, 'static agent is not P5-driven')
}

const kimiConfig = {
  agent: 'kimi',
  installed: true,
  configPath: '/home/u/.kimi-code/config.toml',
  revision: 'r1',
  globals: { defaultModel: 'acme/kimi-k2', defaultProvider: 'acme' },
  providers: [
    {
      id: 'acme',
      name: 'Acme',
      protocol: 'openai',
      hasKey: true,
      models: [
        {
          id: 'kimi-k2',
          alias: 'acme/kimi-k2',
          model: 'kimi-k2',
          displayName: 'Kimi K2',
          displayNameExplicit: true,
          providerId: 'acme',
          capabilities: [],
          inputModalities: ['text'],
          supportEfforts: ['low', 'high'],
          thinkingMode: 'switchable'
        },
        {
          id: 'kimi-k3',
          alias: 'acme/kimi-k3',
          model: 'kimi-k3',
          displayName: 'Kimi K3',
          displayNameExplicit: true,
          providerId: 'acme',
          capabilities: [],
          inputModalities: ['text'],
          supportEfforts: ['low'],
          thinkingMode: 'switchable'
        }
      ]
    }
  ],
  cliAvailable: true
}

const opencodeConfig = {
  agent: 'opencode',
  installed: true,
  configPath: '/home/u/.config/opencode/opencode.json',
  revision: 'r2',
  globals: { defaultModel: 'acme/gpt-5.5' },
  providers: [
    {
      id: 'acme',
      name: 'Acme',
      protocol: 'openai',
      hasKey: true,
      models: [
        {
          id: 'gpt-5.5',
          alias: 'gpt-5.5',
          model: 'gpt-5.5',
          displayName: 'GPT-5.5',
          displayNameExplicit: true,
          providerId: 'acme',
          capabilities: [],
          inputModalities: ['text'],
          supportEfforts: ['high', 'low'],
          thinkingMode: 'switchable'
        },
        {
          id: 'deepseek/v4',
          alias: 'deepseek/v4',
          model: 'deepseek/v4',
          displayName: 'DeepSeek V4',
          displayNameExplicit: false,
          providerId: 'acme',
          capabilities: [],
          inputModalities: ['text'],
          supportEfforts: [],
          thinkingMode: 'unknown'
        }
      ]
    }
  ],
  cliAvailable: true
}

console.log('[P5 models] kimi')
{
  const choices = buildModelChoices(spec('kimi'), kimiConfig)
  eq(choices.source, 'p5-config', 'kimi models come from P5 config')
  eq(choices.models.map((m) => m.id), ['acme/kimi-k2', 'acme/kimi-k3'], 'kimi model ids are config aliases (the -m value)')
  eq(choices.models[0].label, 'Kimi K2', 'display name is used as label')
  eq(choices.models[0].efforts, [], 'kimi carries no efforts')
  eq(choices.defaultModel, 'acme/kimi-k2', 'config default_model preselects the matching alias')
  eq(choices.showEffort, false, 'kimi never shows an effort row')
  const kimiChatIdConfig = {
    ...kimiConfig,
    providers: [
      {
        ...kimiConfig.providers[0],
        name: 'Acme',
        models: [
          { ...kimiConfig.providers[0].models[0], alias: 'kimi-k2', id: 'kimi-k2' }
        ]
      }
    ]
  }
  const kimiChatChoices = buildModelChoices(spec('kimi'), kimiChatIdConfig)
  eq(kimiChatChoices.models[0].id, 'kimi-k2', 'kimi chatId fixture keeps the alias as id')
  eq(kimiChatChoices.models[0].chatId, 'Acme/kimi-k2', 'kimi model chatId is provider/alias')
  ok(!('chatId' in choices.models[0]), 'slash-containing aliases get no chatId (contract rejects them)')
  eq(choices.selectable, true, 'kimi model selection is enabled')
  eq(effortOptionsForModel(choices, 'acme/kimi-k2'), [], 'no effort options even when the model declares supportEfforts')
  const initial = resolveInitialSelection(choices, undefined)
  eq(initial, { model: 'acme/kimi-k2' }, 'initial selection prefers the config default model')
  eq(resolveInitialSelection(choices, { model: 'acme/kimi-k3' }), { model: 'acme/kimi-k3' }, 'remembered model wins over config default')
  eq(resolveInitialSelection(choices, { model: '' }), {}, 'remembered empty model means CLI default')
  eq(resolveInitialSelection(choices, { model: 'ghost/model' }), { model: 'acme/kimi-k2' }, 'stale remembered model falls back to config default')

  const failedRead = buildModelChoices(spec('kimi'), null)
  eq(failedRead.source, 'none', 'failed config read with empty static seeds falls back to no model list')
  eq(failedRead.models, [], 'kimi failed read has no fabricated models')
  eq(failedRead.selectable, false, 'no model list means nothing to pick')
  eq(failedRead.showEffort, false, 'failed read still never shows effort')
}

console.log('[P5 models] opencode')
{
  const choices = buildModelChoices(spec('opencode'), opencodeConfig)
  eq(choices.source, 'p5-config', 'opencode models come from P5 config')
  eq(choices.models.map((m) => m.id), ['acme/gpt-5.5', 'acme/deepseek/v4'], 'opencode model ids are providerId/model.id')
  eq(resolveInitialSelection(choices, { model: 'acme/gpt-5.5' }), { model: 'acme/gpt-5.5' }, 'opencode default model resolves')
  eq(choices.showEffort, false, 'opencode never shows an effort row')
  eq(effortOptionsForModel(choices, 'acme/gpt-5.5'), [], 'opencode effort options stay empty (variant lives in config)')
  eq(resolveInitialSelection(choices, undefined), { model: 'acme/gpt-5.5' }, 'opencode initial selection uses config default')
  eq(resolveInitialSelection(choices, { model: 'acme/deepseek/v4' }), { model: 'acme/deepseek/v4' }, 'opencode remembered model wins')

  const failedRead = buildModelChoices(spec('opencode'), null)
  eq(failedRead.source, 'none', 'opencode failed config read has no models')
  eq(failedRead.selectable, false, 'opencode failed read offers the CLI default model')
}

console.log('[P5 models] minimax-code (mcode): config-only')
{
  const mcodeConfig = {
    ...kimiConfig,
    agent: 'mcode',
    globals: { defaultModel: 'custom_provider:acme/kimi-k2', defaultModelVariant: 'high' }
  }
  const choices = buildModelChoices(spec('minimax-code'), mcodeConfig)
  ok(choices.configOnly, 'mcode is config-only (no model/effort argv)')
  eq(choices.selectable, false, 'mcode never offers model selection')
  eq(choices.models, [], 'mcode exposes no selectable models')
  eq(choices.configDefault, 'acme/kimi-k2', 'custom_provider prefix is stripped for display')
  eq(choices.configVariant, 'high', 'config variant is shown read-only')
  eq(choices.showEffort, false, 'mcode never shows effort selection')
  eq(resolveInitialSelection(choices, { model: 'ignored' }), {}, 'config-only agent never resolves a model')
  const failedRead = buildModelChoices(spec('minimax-code'), null)
  ok(failedRead.configOnly && failedRead.models.length === 0, 'mcode without config still does not fabricate choices')
  eq(failedRead.configDefault, undefined, 'no config default when the read failed')
}

console.log('[static + none] models, defaults, effort rows')
{
  const claude = buildModelChoices(spec('claude'), null)
  eq(claude.source, 'static', 'claude uses static seeds')
  eq(claude.models.map((m) => m.id), ['fable', 'opus', 'sonnet', 'haiku'], 'static models are preserved')
  eq(claude.defaultModel, 'sonnet', 'static seed default model')
  eq(claude.showEffort, true, 'claude shows an effort row when a model has efforts')
  const initial = resolveInitialSelection(claude, undefined)
  eq(initial, { model: 'sonnet' }, 'static default model preselects the seed default')
  eq(effortOptionsForModel(claude, 'haiku'), [], 'haiku has no effort options')
  eq(effortOptionsForModel(claude, 'sonnet'), ['low', 'medium', 'high', 'xhigh', 'max'], 'sonnet effort options follow the seed')
  eq(resolveInitialSelection(claude, { model: 'opus', effort: 'high' }), { model: 'opus', effort: 'high' }, 'remembered model and effort win')
  eq(resolveInitialSelection(claude, { model: 'opus', effort: 'bogus' }), { model: 'opus' }, 'unknown remembered effort is dropped')
  eq(moveModelSelection(claude.models, 'fable', 1), 'opus', 'arrow down moves to the next model')
  eq(moveModelSelection(claude.models, 'fable', -1), 'haiku', 'arrow up wraps around')
  eq(moveModelSelection(claude.models, undefined, 1), 'fable', 'arrow down with no selection picks the first model')
  eq(moveModelSelection([], undefined, 1), undefined, 'empty model list is a no-op')

  const codex = buildModelChoices(spec('codex'), null)
  eq(effortOptionsForModel(codex, 'gpt-5.6-sol'), ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'codex ultra efforts keep their order')
  eq(effortOptionsForModel(codex, 'gpt-5.6-luna').includes('ultra'), false, 'codex luna does not get ultra')

  const pi = buildModelChoices(spec('pi'), null)
  eq(pi.models, [], 'pi has no static model list')
  eq(pi.selectable, false, 'pi falls back to CLI default')
  eq(pi.showEffort, false, 'pi hides effort when no model is listed')

  const gemini = buildModelChoices(spec('gemini'), null)
  eq(gemini.showEffort, false, 'gemini has no effort arg')
  eq(gemini.defaultModel, undefined, 'gemini has no static default model')
  eq(resolveInitialSelection(gemini, undefined), {}, 'no default model means no model argument')

  const kimiDefault = resolveInitialSelection(buildModelChoices(spec('kimi'), null), undefined)
  eq(kimiDefault, {}, 'kimi without config launches with CLI default model')

  const openclaw = buildModelChoices(spec('openclaw'), null)
  eq(openclaw.models.length, 0, 'agents with no model source fabricate nothing')
}

console.log('[remembered selections] sanitise + persist without prompts')
{
  eq(LAST_SELECTION_KEY, 'ot.newTerminal.lastSelection', 'localStorage slot matches the contract')
  const cleaned = sanitizeRememberedSelections({
    kimi: { model: 'acme/kimi-k2', effort: '', prompt: 'secret' },
    claude: { model: 'opus', effort: 'high' },
    'not-an-agent': { model: 'x' },
    codex: { prompt: 'only-prompt' },
    junk: 42
  })
  eq(cleaned, { kimi: { model: 'acme/kimi-k2' }, claude: { model: 'opus', effort: 'high' } }, 'only valid agent ids and model/effort survive')
  ok(!JSON.stringify(cleaned).includes('secret') && !JSON.stringify(cleaned).includes('prompt'), 'prompts are never stored')

  const storage = fakeStorage()
  saveRememberedSelections(
    { claude: { model: 'opus', effort: 'high' }, kimi: { model: 'acme/kimi-k2' } },
    storage
  )
  const storedRaw = storage.getItem(LAST_SELECTION_KEY)
  ok(typeof storedRaw === 'string' && storedRaw.includes('acme/kimi-k2'), 'selection is written under the contract key')
  eq(loadRememberedSelections(storage), {
    claude: { model: 'opus', effort: 'high' },
    kimi: { model: 'acme/kimi-k2' }
  }, 'persisted selection round-trips')
  storage.setItem(LAST_SELECTION_KEY, '{broken json')
  eq(loadRememberedSelections(storage), {}, 'corrupt JSON falls back to an empty map')
  eq(loadRememberedSelections(null), {}, 'missing storage yields an empty map')

  const next = updateRememberedSelection({ claude: { model: 'opus' } }, 'codex', {
    model: 'gpt-5.5',
    effort: 'high'
  })
  eq(next.codex, { model: 'gpt-5.5', effort: 'high' }, 'update adds a new agent entry')
  eq(next.claude, { model: 'opus' }, 'update preserves other agents')
  const cleared = updateRememberedSelection(next, 'codex', { model: '' })
  eq(cleared.codex, { model: '' }, 'explicit empty model is remembered as CLI default')
}

console.log('[selection] buildAgentLaunchSelection + prompt validation')
{
  const argvSpec = spec('claude')
  const installedRow = {
    spec: argvSpec,
    state: 'installed',
    installed: true,
    commandPath: '/usr/local/bin/claude'
  }
  eq(
    buildAgentLaunchSelection({ row: installedRow, model: 'opus', effort: 'high', prompt: 'fix bug' }),
    { agentId: 'claude', commandPath: '/usr/local/bin/claude', model: 'opus', effort: 'high', prompt: 'fix bug' },
    'selection carries agent, command path, model, effort and prompt'
  )
  eq(
    buildAgentLaunchSelection({ row: { ...installedRow, state: 'not-installed', installed: false } }),
    null,
    'not-installed row cannot be launched'
  )
  eq(
    buildAgentLaunchSelection({ row: { ...installedRow, state: 'unknown', installed: false, commandPath: undefined } }),
    null,
    'unknown row cannot be launched'
  )
  eq(
    buildAgentLaunchSelection({ row: installedRow, prompt: 'line1\nline2' }),
    null,
    'multiline prompt rejects launch'
  )

  const kimiRow = { spec: spec('kimi'), state: 'installed', installed: true, commandPath: 'kimi' }
  const kimiSelection = buildAgentLaunchSelection({ row: kimiRow, model: 'acme/kimi-k2', prompt: 'hello' })
  eq(kimiSelection, { agentId: 'kimi', commandPath: 'kimi', model: 'acme/kimi-k2' }, 'kimi never carries a prompt (promptMode after-start)')
  const kimiPrompt = promptCheckForSpec(spec('kimi'), 'line1\nline2')
  eq(kimiPrompt.ok, true, 'after-start specs skip prompt validation (input is hidden)')

  const mcodeRow = { spec: spec('minimax-code'), state: 'installed', installed: true, commandPath: 'mcode' }
  eq(
    buildAgentLaunchSelection({ row: mcodeRow, model: 'ignored', effort: 'high' }),
    { agentId: 'minimax-code', commandPath: 'mcode' },
    'mcode drops model/effort for its config-only CLI'
  )

  const tooLong = 'x'.repeat(8193)
  eq(promptCheckForSpec(argvSpec, tooLong).ok, false, 'over 8 KB prompt is rejected')
  eq(promptCheckForSpec(argvSpec, 'x'.repeat(8192)).ok, true, '8 KB prompt is accepted')
  eq(promptCheckForSpec(argvSpec, 'a\x1bb').ok, false, 'ESC/control characters are rejected')
  eq(promptCheckForSpec(argvSpec, 'a\x7fb').ok, false, 'DEL is rejected')
  eq(promptCheckForSpec(argvSpec, 'ok').ok, true, 'plain single-line prompt passes')
  eq(promptErrorKey({ ok: false, reason: 'multiline' }), 'workspace.launcher.promptMultiline', 'multiline error maps to a dictionary key')
  eq(promptErrorKey({ ok: false, reason: 'too-long' }), 'workspace.launcher.promptTooLong', 'too-long error maps to a dictionary key')
  eq(promptErrorKey({ ok: false, reason: 'control-characters' }), 'workspace.launcher.promptControl', 'control error maps to a dictionary key')
  eq(promptErrorKey({ ok: true }), null, 'valid prompt has no error key')

  const rows = sortLaunchAgentRows(rowsFromDetections([
    { id: 'claude', state: 'installed', commandPath: 'claude' },
    { id: 'codex', state: 'installed', commandPath: 'codex' }
  ]))
  const first = rows.findIndex((r) => r.spec.id === 'codex')
  const up = moveAgentSelection(rows, first, -1)
  eq(rows[up].spec.id, 'claude', 'arrow up moves between installed agents')
  const down = moveAgentSelection(rows, up, 1)
  eq(rows[down].spec.id, 'codex', 'arrow down moves between installed agents')
  eq(moveAgentSelection([{ spec: spec('claude'), state: 'unknown', installed: false }], -1, 1), -1, 'no installed agents is a no-op')
  eq(USAGE_OPEN_AGENTS_EVENT, 'openterminal:usage:openAgents', 'settings event name is stable')
}

console.log('[i18n] four dictionaries: identical launcher keys, no empty strings')
{
  const DICTS = { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja }
  const launcherKeys = (dict) =>
    Object.keys(dict)
      .filter((key) => key.startsWith('workspace.launcher.'))
      .sort()
  const base = launcherKeys(zhCN)
  ok(base.length >= 30, `zh-CN defines the launcher section (${base.length} keys)`)
  for (const [lang, dict] of Object.entries(DICTS)) {
    const keys = launcherKeys(dict)
    eq(keys, base, `${lang} has the same workspace.launcher.* key set`)
    const empty = keys.filter((key) => (dict[key] ?? '').trim() === '')
    eq(empty, [], `${lang} has no empty launcher strings`)
  }
  // Every key referenced by the launcher component / view model exists in zh-CN.
  const referenced = [
    'title', 'blank', 'blankHint', 'blankDesc', 'blankShortcut', 'searchAgents',
    'searchModels', 'noAgents', 'noModels', 'useDefaultModel', 'effort', 'effortDefault',
    'effortOff', 'prompt', 'promptPlaceholder', 'promptHint', 'promptMultiline', 'promptTooLong',
    'promptControl', 'promptUnsupported', 'launch', 'launchFailed', 'installed', 'notInstalled',
    'notInstalledHint', 'detecting', 'unknown', 'unknownHint', 'detectFailed', 'retry', 'settings',
    'modelLabel', 'loadingConfig', 'configDefault', 'configHint'
  ].map((name) => `workspace.launcher.${name}`)
  const missing = referenced.filter((key) => !(key in zhCN))
  eq(missing, [], 'every referenced launcher key exists in zh-CN')
  // Brand names are not translated: labels stay as-is across dictionaries (checked
  // through the shared catalogue, which the dictionaries never duplicate).
  ok(LAUNCH_AGENTS.every((agent) => !(`workspace.launcher.agent.${agent.id}` in zhCN)), 'agent labels come from the shared catalogue, not dictionaries')

  const chatKeys = (dict) =>
    Object.keys(dict)
      .filter((key) => key.startsWith('workspace.chat.'))
      .sort()
  const chatBase = chatKeys(zhCN)
  const CHAT_REQUIRED = [
    'tabTitle', 'emptyTitle', 'emptyDesc', 'composerPlaceholder', 'send', 'stop', 'starting',
    'ready', 'streaming', 'closed', 'retry', 'newConversation', 'sessionMissing', 'cliMissing',
    'openFailed', 'model', 'thinking', 'thinkingDefault', 'mode', 'permissionTitle',
    'permissionDetail', 'permissionTimeout', 'permissionResolved', 'questionSubmit',
    'questionCancel', 'tools', 'thought', 'usage', 'contextLabel', 'copyFailed'
  ].map((name) => `workspace.chat.${name}`)
  for (const key of CHAT_REQUIRED) ok(key in zhCN, `zh-CN defines ${key}`)
  for (const [lang, dict] of Object.entries(DICTS)) {
    eq(chatKeys(dict), chatBase, `${lang} has the same workspace.chat.* key set`)
    const empty = chatBase.filter((key) => (dict[key] ?? '').trim() === '')
    eq(empty, [], `${lang} has no empty chat strings`)
  }
  const NEW_LAUNCHER = [
    'launchTerminal', 'launchChat', 'chatSupported', 'chatNeedsUpdate', 'chatUnsupported',
    'chatDetecting', 'thinking', 'promptChatPlaceholder', 'promptChatHint', 'promptIgnoredForTerminal', 'launch'
  ].map((name) => `workspace.launcher.${name}`)
  for (const [lang, dict] of Object.entries(DICTS)) {
    const empty = NEW_LAUNCHER.filter((key) => !(key in dict) || (dict[key] ?? '').trim() === '')
    eq(empty, [], `${lang} defines every new launcher key with a non-empty string`)
  }
  eq(zhCN['workspace.chat.tabTitle'], '{agent} 聊天', 'tabTitle keeps the {agent} placeholder')
  eq(zhCN['workspace.chat.emptyTitle'], '开始与 {agent} 聊天', 'emptyTitle matches Orac wording')
  eq(en['workspace.chat.tabTitle'], '{agent} Chat', 'English tab title is "{agent} Chat"')
}

console.log('[anchor] serialization, placement and clamping')
{
  // Plain rect data is normalized; malformed payloads become null (default position).
  const rect = sanitizeAnchorRect({ left: 100, top: 50, width: 24, height: 24, right: 9999, bottom: -5 })
  eq(rect, { left: 100, top: 50, right: 124, bottom: 74, width: 24, height: 24 }, 'sanitizeAnchorRect derives right/bottom from left/top/size')
  eq(sanitizeAnchorRect({ left: 0, top: 0, width: 0, height: 0 })?.width, 0, 'zero-size rect stays valid')
  eq(sanitizeAnchorRect(null), null, 'null anchor sanitizes to null')
  eq(sanitizeAnchorRect({ left: NaN, top: 1, width: 1, height: 1 }), null, 'NaN left is rejected')
  eq(sanitizeAnchorRect({ left: 1, top: 1, width: -1, height: 10 }), null, 'negative width is rejected')
  eq(sanitizeAnchorRect({ left: 1, top: 1, width: '10', height: 10 }), null, 'non-numeric width is rejected')
  eq(sanitizeAnchorRect('nope'), null, 'non-object anchor is rejected')

  // Event/target serialization never leaks DOM nodes or events.
  const fakeEl = { getBoundingClientRect: () => ({ left: 10, top: 20, width: 30, height: 40 }) }
  eq(anchorRectFromTarget(fakeEl), { left: 10, top: 20, right: 40, bottom: 60, width: 30, height: 40 }, 'anchorRectFromTarget serializes four Rect fields')
  eq(anchorRectFromTarget({}), null, 'target without getBoundingClientRect yields null')
  eq(anchorRectFromTarget({ getBoundingClientRect: () => { throw new Error('boom') } }), null, 'throwing rect lookup yields null')
  eq(anchorRectFromEvent({ currentTarget: fakeEl }), anchorRectFromTarget(fakeEl), 'anchorRectFromEvent reads currentTarget')
  eq(anchorRectFromEvent(null), null, 'null event yields null')
  eq(anchorRectFromEvent({}), null, 'event without currentTarget yields null')

  const vp = { width: 1280, height: 800 }
  const trigger = { left: 300, top: 40, right: 324, bottom: 64, width: 24, height: 24 }
  const below = placeLauncherPanel(trigger, vp, { width: 680, height: 460 })
  eq(below.left, 300, 'anchored panel opens at the trigger left edge')
  eq(below.top, trigger.bottom + LAUNCHER_GAP, 'anchored panel opens just below the trigger')
  eq(below.width, 680, 'preferred width is used when it fits')
  eq(below.height, 460, 'preferred height is used when it fits')
  eq(below.placement, 'below', 'placement reports below')

  // Right edge: flip to right-aligned to the trigger, then clamp to the margin.
  const nearRight = placeLauncherPanel({ left: 1200, top: 40, right: 1224, bottom: 64, width: 24, height: 24 }, vp, { width: 680, height: 460 })
  eq(nearRight.left, 1224 - 680, 'panel crossing the right edge aligns its right edge to the trigger')
  const farRight = placeLauncherPanel({ left: 1260, top: 40, right: 1276, bottom: 64, width: 16, height: 24 }, vp, { width: 680, height: 460 })
  eq(farRight.left, vp.width - LAUNCHER_MARGIN - 680, 'oversized right alignment clamps to the right margin')

  // Bottom edge: flip above when it fits, otherwise clamp inside the viewport.
  const low = placeLauncherPanel({ left: 300, top: 740, right: 324, bottom: 764, width: 24, height: 24 }, vp, { width: 680, height: 460 })
  eq(low.placement, 'above', 'no room below opens above the trigger')
  eq(low.top, 740 - LAUNCHER_GAP - 460, 'above placement ends one gap above the trigger top')
  const tiny = placeLauncherPanel({ left: 10, top: 10, right: 34, bottom: 34, width: 24, height: 24 }, { width: 420, height: 300 }, { width: 680, height: 460 })
  eq(tiny.width, 420 - LAUNCHER_MARGIN * 2, 'panel width shrinks to the viewport minus margins')
  eq(tiny.height, 300 - LAUNCHER_MARGIN * 2, 'panel height shrinks to the viewport minus margins')
  ok(tiny.left >= LAUNCHER_MARGIN && tiny.top >= LAUNCHER_MARGIN, 'tiny viewport keeps panel inside the top-left margin')
  ok(tiny.left + tiny.width <= 420 - LAUNCHER_MARGIN && tiny.top + tiny.height <= 300 - LAUNCHER_MARGIN, 'tiny viewport keeps panel inside the bottom-right margin')

  // Missing anchor: sensible default inside the viewport.
  const def = placeLauncherPanel(null, vp, { width: 680, height: 460 })
  eq(def.placement, 'default', 'no anchor reports default placement')
  ok(def.left >= LAUNCHER_MARGIN && def.left + def.width <= vp.width - LAUNCHER_MARGIN, 'default placement stays horizontally inside the viewport')
  ok(def.top >= LAUNCHER_MARGIN && def.top + def.height <= vp.height - LAUNCHER_MARGIN, 'default placement stays vertically inside the viewport')
  const smallDef = placeLauncherPanel(undefined, { width: 500, height: 350 }, { width: 680, height: 460 })
  ok(smallDef.width <= 500 - LAUNCHER_MARGIN * 2 && smallDef.height <= 350 - LAUNCHER_MARGIN * 2, 'default placement also shrinks on a small viewport')
}

console.log('[non-modal] launcher component structure')
{
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'src/renderer/src/workspace/NewTerminalLauncher.tsx'),
    'utf8'
  )
  ok(!/\bModal\b/.test(source), 'launcher no longer imports or renders antd Modal')
  ok(!/aria-modal/.test(source), 'non-modal panel never sets aria-modal')
  ok(/role="dialog"/.test(source) && /aria-label=\{t\('workspace\.launcher\.title'\)\}/.test(source), 'panel exposes role=dialog with a title aria-label')
  ok(/createPortal\(/.test(source), 'panel portals to document.body as a fixed layer')
  ok(/placeLauncherPanel\(anchor, viewport\)/.test(source), 'panel position comes from the pure anchor clamp')
  ok(/addEventListener\('pointerdown', onPointerDown, true\)/.test(source) && /panel\.contains\(event\.target\)/.test(source), 'outside pointerdown closes the panel (capture, no preventDefault)')
  const outsideBlock = source.slice(source.indexOf('const onPointerDown'), source.indexOf('const onKeyDown'))
  ok(outsideBlock.length > 0 && !/preventDefault|stopPropagation/.test(outsideBlock), 'outside dismissal never swallows the underlying click')
  ok(/addEventListener\('resize', onResize\)/.test(source) && /removeEventListener\('resize', onResize\)/.test(source), 'window resize re-clamps the panel and cleans up')
  ok(/aria-label=\{t\('common\.close'\)\}/.test(source), 'close button has an accessible label')
  ok(/searchRef\.current\?\.focus\(\)/.test(source), 'search field is focused when the panel opens')
  const openReset = source.slice(source.indexOf('Every open starts'), source.indexOf('Re-clamp the anchored'))
  ok(
    openReset.length > 0 && !/setRows\b/.test(openReset) && /void detect\(false\)/.test(openReset),
    'opening keeps the previous rows and refreshes with non-forced detection'
  )
  ok(
    !/detect\(true\)/.test(openReset),
    'opening never forces a detection probe (45s main-process cache is reused)'
  )
  ok(
    source.includes('className="nt-launcher-btn-terminal"') &&
      source.includes('className="nt-launcher-btn-chat"') &&
      source.includes("onLaunch(placement, selection, isChat ? 'chat' : 'terminal', cwd || undefined)") &&
      source.includes("onLaunch(placement, undefined, 'terminal', cwd || undefined)"),
    'footer renders terminal + chat buttons and onLaunch carries the mode argument'
  )
  ok(
    source.includes('agentChatCapabilities') && source.includes('normalizeChatCapabilities'),
    'capabilities are probed defensively through window.api.agentChatCapabilities'
  )
  const rowStart = source.indexOf('{visibleRows.map((row) => {')
  const rowBlock = source.slice(rowStart, source.indexOf('nt-launcher-retry', rowStart))
  ok(
    rowStart >= 0 &&
      rowBlock.includes('chatStateFor(row, chatCaps[row.spec.id])') &&
      /nt-launcher-agent-text[\s\S]*nt-launcher-chat-state[\s\S]*nt-launcher-agent-chevron/.test(rowBlock) &&
      (source.match(/nt-launcher-chat-state/g) || []).length === 1,
    'agent rows show the chat state in the sub-text slot (no separate right-side element)'
  )
  ok(
    !source.includes('nt-launcher-prompt') &&
      !source.includes('Input.TextArea') &&
      !source.includes('setPrompt') &&
      !source.includes('promptIgnoredForTerminal'),
    'launcher prompt input removed: no prompt textarea and no prompt state in launcher UI'
  )
}

console.log('[keyboard] Enter on a button is left to the browser, never the global launch')
{
  // Defect 1: the launcher container's keydown handler reads its own source and
  // asserts the Enter branch defers to native button clicks while inputs still
  // launch. A structural guard because the handler lives inside a React component.
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'src/renderer/src/workspace/NewTerminalLauncher.tsx'),
    'utf8'
  )
  ok(source.includes("target.closest('button')"), 'keydown handler tests target.closest(\'button\')')
  const enterBlock = source.slice(source.indexOf("event.key === 'Enter' && !event.shiftKey"), source.indexOf('ArrowDown'))
  ok(
    enterBlock.includes('if (onButton && !event.ctrlKey) return'),
    'Enter path returns early for plain-Enter button targets before preventDefault'
  )
  ok(
    enterBlock.indexOf('if (onButton && !event.ctrlKey) return') < enterBlock.indexOf('event.preventDefault()'),
    'button guard precedes global preventDefault/launch'
  )
  const enterActionBlock = source.slice(source.indexOf('const action = launcherKeyAction'), source.indexOf("event.key === 'ArrowDown'"))
  ok(
    enterActionBlock.includes('launcherKeyAction(selected, chatSupported, event.ctrlKey)') &&
      enterActionBlock.includes("launchAgent('chat')") &&
      enterActionBlock.includes("launchAgent('terminal')"),
    'Enter/Ctrl+Enter dispatch through launcherKeyAction to chat/terminal'
  )
  ok(
    enterBlock.includes('if (onButton && !event.ctrlKey) return') &&
      enterActionBlock.includes('launcherKeyAction(selected, chatSupported, event.ctrlKey)'),
    'plain Enter on a button is left native; Ctrl+Enter stays a direct launch'
  )
  ok(source.includes("event.key === 'Escape'"), 'Escape handling remains')
}

console.log('[chat] state, prompt rule, key action and chat selection')
{
  const kimiRow = { spec: spec('kimi'), state: 'installed', installed: true, commandPath: 'kimi' }
  const claudeRow = { spec: spec('claude'), state: 'installed', installed: true, commandPath: 'claude' }
  const missingKimi = { spec: spec('kimi'), state: 'not-installed', installed: false }

  eq(chatStateFor(kimiRow), 'unknown', 'installed chat agent without a capability probe reads as unknown (detecting)')
  eq(chatStateFor(kimiRow, { id: 'kimi', state: 'supported' }), 'supported', 'probe supported state is kept')
  eq(chatStateFor(kimiRow, { id: 'kimi', state: 'needs-update' }), 'needs-update', 'probe needs-update state is kept')
  eq(chatStateFor(claudeRow), 'unsupported', 'non-chat agent is unsupported')
  eq(chatStateFor(missingKimi, { id: 'kimi', state: 'supported' }), 'hidden', 'uninstalled row hides the chat state')
  eq(chatStateFor(undefined), 'hidden', 'no row hides the chat state')
  ok(chatSupportedByState('supported') && chatSupportedByState('unknown'), 'supported + unknown allow the chat button')
  ok(!chatSupportedByState('needs-update') && !chatSupportedByState('unsupported') && !chatSupportedByState('hidden'), 'needs-update/unsupported/hidden do not')

  eq(promptRuleFor(spec('claude'), false), 'argv', 'argv agents keep the argv prompt rule')
  eq(promptRuleFor(spec('kimi'), false), 'none', 'kimi without chat hides the prompt box')
  eq(promptRuleFor(spec('kimi'), true), 'chat', 'kimi with chat takes the chat prompt rule')
  eq(promptRuleFor(spec('antigravity'), true), 'chat', 'any non-argv spec with chat takes the chat rule')

  eq(launcherKeyAction('blank', true, false), 'blank', 'blank + Enter = blank terminal')
  eq(launcherKeyAction('blank', true, true), 'blank', 'blank + Ctrl+Enter = blank terminal')
  eq(launcherKeyAction('kimi', true, false), 'chat', 'chat agent + Enter = chat')
  eq(launcherKeyAction('kimi', true, true), 'terminal', 'chat agent + Ctrl+Enter = terminal')
  eq(launcherKeyAction('claude', false, false), 'terminal', 'non-chat agent + Enter = terminal')
  eq(launcherKeyAction('claude', false, true), 'terminal', 'non-chat agent + Ctrl+Enter = terminal')

  const multiline = 'line1\nline2'
  eq(promptCheckForSpec(spec('kimi'), multiline, true).ok, true, 'chat rule accepts multi-line prompts')
  eq(promptCheckForSpec(spec('kimi'), multiline, false).ok, true, 'chat rule defaults off: prompt box hidden, no validation')
  eq(promptCheckForSpec(spec('claude'), multiline, false).ok, false, 'argv rule still rejects multi-line prompts')
  eq(promptCheckForSpec(spec('claude'), multiline, true).ok, false, 'argv rule stays argv even when chat is supported')
  eq(promptCheckForSpec(spec('kimi'), 'x'.repeat(AGENT_CHAT_MAX_PROMPT_LENGTH + 1), true).ok, false, 'chat prompt over limit is rejected')
  eq(promptCheckForSpec(spec('kimi'), 'x'.repeat(AGENT_CHAT_MAX_PROMPT_LENGTH), true).ok, true, 'chat prompt at limit passes')
  eq(promptCheckForSpec(spec('kimi'), 'a\x1bb', true).ok, false, 'chat prompt rejects control characters')
  eq(promptCheckForSpec(spec('kimi'), 'a	b', true).ok, true, 'chat prompt allows newline and tab')

  eq(thinkingOptionsFor(spec('kimi'), false), [], 'thinking row hidden outside chat')
  eq(thinkingOptionsFor(spec('claude'), true), [], 'non-chat agents get no thinking options')
  eq(thinkingOptionsFor(spec('kimi'), true), [...NATIVE_CHAT_AGENTS.kimi.thinkingOptions], 'kimi thinking options follow the shared spec')

  const kimiChat = buildAgentLaunchSelection({
    row: kimiRow,
    model: 'acme/kimi-k2',
    prompt: multiline,
    chatSupported: true,
    chatModelId: 'acme/kimi-k2',
    thinking: 'high'
  })
  eq(
    kimiChat,
    {
      agentId: 'kimi',
      commandPath: 'kimi',
      model: 'acme/kimi-k2',
      prompt: multiline,
      chatModelId: 'acme/kimi-k2',
      thinking: 'high'
    },
    'chat selection carries model chatId, thinking and a multi-line prompt'
  )
  const badThinking = buildAgentLaunchSelection({
    row: kimiRow,
    chatSupported: true,
    thinking: 'bogus'
  })
  eq(badThinking, { agentId: 'kimi', commandPath: 'kimi' }, 'thinking outside the shared options is dropped')
  const terminalKimi = buildAgentLaunchSelection({ row: kimiRow, chatSupported: false, prompt: multiline, thinking: 'high' })
  eq(terminalKimi?.prompt, undefined, 'terminal selection never carries a chat prompt')
  eq(terminalKimi?.thinking, undefined, 'terminal selection never carries thinking')
  eq(terminalKimi?.chatModelId, undefined, 'terminal selection never carries chatModelId')
  eq(
    buildAgentLaunchSelection({ row: kimiRow, chatSupported: true, prompt: 'x'.repeat(AGENT_CHAT_MAX_PROMPT_LENGTH + 1) }),
    null,
    'over-limit chat prompt refuses the launch'
  )
  const args = buildLaunchArgs(spec('claude'), {
    model: 'opus',
    effort: 'high',
    chatModelId: 'acme/kimi-k2',
    thinking: 'high'
  })
  eq(args, ['--model', 'opus', '--effort', 'high'], 'buildLaunchArgs ignores chatModelId/thinking fields')
  eq(buildAgentLaunchSelection({ row: claudeRow, model: 'opus', prompt: 'fix bug' })?.prompt, 'fix bug', 'argv prompt still flows through')
}

if (failed > 0) {
  console.error(`\n[new-terminal-launcher-view] ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log('\n[new-terminal-launcher-view] ALL CHECKS PASSED')
