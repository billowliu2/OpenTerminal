/**
 * 新建终端启动器共享模块自测（agent-launch.mjs）。
 *
 * 零依赖：经 Node 原生类型剥离直连 `src/shared/agentLaunch.ts`，不复制实现。
 * 覆盖：
 *   - 恰好 46 个唯一 id、顺序、显示名、检测命令/别名、固定启动参数；
 *   - 每家有参数映射时的 model / effort / prompt 组合（含 Codex `-c`、Pi `--thinking`、
 *     Claude `--effort`、OpenCode `--prompt`、MiniMax 无 model/effort argv）；
 *   - buildStartupCommand：PowerShell / pwsh / cmd / bash / zsh / sh / 未知 shell 的引号、
 *     空格、中文、单引号、`$`、`&`、绝对路径与 Windows 盘符路径 `C:/...` → `/c/...`；
 *   - 非法输入、多行、C0/DEL/ESC、超长、未知档位、未知模型、不支持的项；
 *   - filterLaunchModels 大小写 / 中文 / 空查询 / 无匹配。
 *
 * Run: node tests/agent-launch.mjs   (must exit 0)
 */
import {
  LAUNCH_AGENT_IDS,
  LAUNCH_AGENTS,
  getLaunchAgent,
  buildLaunchArgs,
  buildStartupCommand,
  filterLaunchModels,
  validateLaunchPrompt
} from '../src/shared/agentLaunch.ts'

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const j = (v) => JSON.stringify(v)
const eq = (actual, expected, msg) => {
  const same = j(actual) === j(expected)
  ok(same, same ? msg : `${msg} (expected ${j(expected)}, got ${j(actual)})`)
}
const throws = (fn, msg) => {
  let threw = false
  try {
    fn()
  } catch {
    threw = true
  }
  ok(threw, msg)
}
const SPEC = Object.fromEntries(LAUNCH_AGENTS.map((spec) => [spec.id, spec]))

console.log('catalog: 46 unique ids, Orac order, no claude-agent-teams')
{
  ok(LAUNCH_AGENT_IDS.length === 46, `LAUNCH_AGENT_IDS has 46 entries (got ${LAUNCH_AGENT_IDS.length})`)
  ok(LAUNCH_AGENTS.length === 46, `LAUNCH_AGENTS has 46 entries (got ${LAUNCH_AGENTS.length})`)
  const ids = LAUNCH_AGENTS.map((spec) => spec.id)
  ok(new Set(ids).size === 46, '46 unique ids')
  eq(ids, [...LAUNCH_AGENT_IDS], 'LAUNCH_AGENTS follows LAUNCH_AGENT_IDS order')
  ok(!ids.includes('claude-agent-teams'), 'Orac-only claude-agent-teams is excluded')
  ok(
    !LAUNCH_AGENTS.some((spec) => spec.commands.includes('orca')),
    'no entry shells out to Orac orca wrapper'
  )
  ok(ids[0] === 'claude' && ids[ids.length - 1] === 'jcode', 'first/last match Orac auto-pick order')
  for (const spec of LAUNCH_AGENTS) {
    ok(Array.isArray(spec.commands) && spec.commands.length > 0, `${spec.id}: has detect commands`)
    ok(typeof spec.label === 'string' && spec.label.length > 0, `${spec.id}: has display label`)
    ok(
      ['static', 'p5-config', 'none'].includes(spec.modelSource),
      `${spec.id}: modelSource valid (${spec.modelSource})`
    )
    ok(['argv', 'after-start', 'none'].includes(spec.promptMode), `${spec.id}: promptMode valid`)
    ok(Array.isArray(spec.models), `${spec.id}: models is an array`)
  }
}

console.log('catalog: exact labels, commands, aliases, fixed args and specials')
{
  const expected = [
    ['claude', 'Claude', ['claude'], undefined, undefined],
    ['openclaude', 'OpenClaude', ['openclaude'], undefined, undefined],
    ['codex', 'Codex', ['codex'], undefined, undefined],
    ['antigravity', 'Antigravity', ['agy'], undefined, undefined],
    ['grok', 'Grok', ['grok'], undefined, undefined],
    ['copilot', 'GitHub Copilot', ['copilot'], undefined, undefined],
    ['opencode2', 'OpenCode 2', ['opencode2'], undefined, ['--standalone']],
    ['opencode', 'OpenCode', ['opencode'], undefined, undefined],
    ['mimo-code', 'MiMo Code', ['mimo'], undefined, undefined],
    ['minimax-code', 'MiniMax Code', ['mcode'], undefined, undefined],
    ['ante', 'Ante', ['ante'], undefined, undefined],
    ['trae', 'Trae', ['traecli'], undefined, undefined],
    ['muse', 'Muse', ['muse'], undefined, ['--trust-workspace']],
    ['dsh', 'DeepSeek Harness', ['dsh-tui', 'dst'], ['dsh'], ['.']],
    ['reasonix', 'Reasonix', ['reasonix'], undefined, undefined],
    ['qoder', 'Qoder CLI', ['qodercli', 'qoder'], undefined, undefined],
    ['qoder-cn', 'Qoder CLI China', ['qoderclicn', 'qodercn'], undefined, undefined],
    ['zcode', 'ZCode', ['zcode'], undefined, undefined],
    ['pi', 'Pi', ['pi'], undefined, undefined],
    ['omp', 'OMP', ['omp'], undefined, undefined],
    ['prime-agent', 'Prime Agent', ['prime-agent'], undefined, undefined],
    ['gemini', 'Gemini', ['gemini'], undefined, undefined],
    ['aider', 'Aider', ['aider'], undefined, undefined],
    ['goose', 'Goose', ['goose'], undefined, undefined],
    ['amp', 'Amp', ['amp'], undefined, undefined],
    ['kilo', 'Kilocode', ['kilo'], undefined, undefined],
    ['kiro', 'Kiro', ['kiro-cli'], undefined, ['chat', '--tui']],
    ['crush', 'Charm', ['crush'], undefined, undefined],
    ['aug', 'Auggie', ['auggie'], undefined, undefined],
    ['autohand', 'Autohand Code', ['autohand'], undefined, undefined],
    ['cline', 'Cline', ['cline'], undefined, undefined],
    ['codebuff', 'Codebuff', ['codebuff'], undefined, undefined],
    ['freebuff', 'Freebuff', ['freebuff'], undefined, undefined],
    ['command-code', 'Command Code', ['command-code'], undefined, ['--trust']],
    ['continue', 'Continue', ['cn'], undefined, undefined],
    ['cursor', 'Cursor', ['cursor-agent'], undefined, undefined],
    ['droid', 'Droid', ['droid'], undefined, undefined],
    ['kimi', 'Kimi', ['kimi', 'kimi-code'], undefined, undefined],
    ['mistral-vibe', 'Mistral Vibe', ['vibe', 'mistral-vibe'], undefined, undefined],
    ['qwen-code', 'Qwen Code', ['qwen'], undefined, undefined],
    ['rovo', 'Rovo Dev', ['acli'], undefined, ['rovodev', 'run']],
    ['hermes', 'Hermes', ['hermes'], undefined, ['--tui']],
    ['devin', 'Devin', ['devin'], undefined, undefined],
    ['openclaw', 'OpenClaw', ['openclaw'], undefined, undefined],
    ['codebuddy', 'CodeBuddy', ['codebuddy', 'cbc'], undefined, undefined],
    ['jcode', 'Jcode', ['jcode'], undefined, undefined]
  ]
  eq(
    LAUNCH_AGENTS.map((s) => s.id),
    expected.map(([id]) => id),
    'all 46 ids listed in doc §5.8 order'
  )
  for (const [id, label, commands, requiredCommands, defaultArgs] of expected) {
    const spec = SPEC[id]
    ok(spec !== undefined, `${id}: exists`)
    if (!spec) continue
    eq(spec.label, label, `${id}: display label`)
    eq(spec.commands, commands, `${id}: detect commands/aliases`)
    eq(spec.requiredCommands ?? [], requiredCommands ?? [], `${id}: required commands`)
    eq(spec.defaultArgs ?? [], defaultArgs ?? [], `${id}: fixed launch args`)
  }
  ok(SPEC.dsh && SPEC.dsh.commands[0] === 'dsh-tui', 'dsh: primary detect command is dsh-tui')
  ok(SPEC.dsh && SPEC.dsh.commands[1] === 'dst', 'dsh: alias dst present')
  ok(SPEC.dsh && SPEC.dsh.requiredCommands.includes('dsh'), 'dsh: requires dsh command')
  ok(SPEC.dsh && !SPEC.dsh.commands.includes('dsh'), 'dsh: dsh is not a primary alias')
  eq(SPEC.dsh.defaultArgs, ['.'], 'dsh: launches `dsh-tui .`')
  eq(SPEC.kiro.defaultArgs, ['chat', '--tui'], 'kiro: launches `kiro-cli chat --tui`')
  eq(SPEC.rovo.defaultArgs, ['rovodev', 'run'], 'rovo: launches `acli rovodev run`')
  eq(SPEC.hermes.defaultArgs, ['--tui'], 'hermes: launches `hermes --tui`')
  eq(SPEC['command-code'].defaultArgs, ['--trust'], 'command-code: --trust')
  eq(SPEC.muse.defaultArgs, ['--trust-workspace'], 'muse: --trust-workspace')
  eq(SPEC.opencode2.defaultArgs, ['--standalone'], 'opencode2: --standalone')
  eq(SPEC['minimax-code'].commands, ['mcode'], 'minimax-code detects mcode')
}

console.log('catalog: model sources, prompt modes and arg mappings')
{
  const p5 = LAUNCH_AGENTS.filter((s) => s.modelSource === 'p5-config').map((s) => s.id)
  eq(p5, ['opencode', 'minimax-code', 'kimi'], 'p5-config agents are opencode/minimax-code/kimi')
  for (const id of ['claude', 'codex', 'gemini', 'cursor', 'grok', 'codebuddy']) {
    ok(SPEC[id].modelSource === 'static', `${id}: static model catalog`)
    ok(SPEC[id].models.length > 0, `${id}: has static models`)
  }
  const catalogued = LAUNCH_AGENTS.filter((s) => s.models.length > 0).map((s) => s.id)
  eq(
    catalogued,
    ['claude', 'codex', 'grok', 'gemini', 'cursor', 'codebuddy'],
    'only the six verified agents expose static models'
  )
  const argvAgents = LAUNCH_AGENTS.filter((s) => s.promptMode === 'argv').map((s) => s.id).sort()
  eq(
    argvAgents,
    [
      'claude',
      'codebuddy',
      'codex',
      'command-code',
      'cursor',
      'devin',
      'droid',
      'grok',
      'mimo-code',
      'minimax-code',
      'omp',
      'openclaude',
      'opencode',
      'opencode2',
      'pi',
      'prime-agent',
      'trae'
    ],
    'argv prompt mode only for Orac argv/flag-prompt agents'
  )
  for (const id of ['kimi', 'openclaw', 'gemini', 'copilot', 'hermes', 'qoder', 'qoder-cn', 'antigravity', 'muse', 'dsh']) {
    ok(SPEC[id].promptMode === 'after-start', `${id}: prompt hidden (after-start)`)
    ok(!SPEC[id].promptFlag, `${id}: no promptFlag`)
  }
  eq(SPEC.claude.argvPromptSeparator, '--', 'claude: prompt separator --')
  eq(SPEC.codex.argvPromptSeparator, '--', 'codex: prompt separator --')
  eq(SPEC['minimax-code'].argvPromptSeparator, '--', 'minimax-code: prompt separator --')
  eq(SPEC.opencode.promptFlag, '--prompt', 'opencode: --prompt flag')
  eq(SPEC.opencode2.promptFlag, '--prompt', 'opencode2: --prompt flag')
  eq(SPEC['mimo-code'].promptFlag, '--prompt', 'mimo-code: --prompt flag')
  ok(!SPEC.claude.promptFlag, 'claude: positional prompt after --')
  eq(SPEC.pi.modelArg, { kind: 'flag', flag: '--model' }, 'pi: --model')
  eq(SPEC.pi.effortArg, { kind: 'flag', flag: '--thinking' }, 'pi: --thinking')
  eq(SPEC.claude.modelArg, { kind: 'flag', flag: '--model' }, 'claude: --model')
  eq(SPEC.claude.effortArg, { kind: 'flag', flag: '--effort' }, 'claude: --effort')
  eq(SPEC.codex.modelArg, { kind: 'flag', flag: '-m' }, 'codex: -m model')
  eq(
    SPEC.codex.effortArg,
    { kind: 'config', flag: '-c', key: 'model_reasoning_effort' },
    'codex: -c model_reasoning_effort=...'
  )
  eq(SPEC.opencode.modelArg, { kind: 'flag', flag: '-m' }, 'opencode: -m provider/model')
  eq(SPEC.opencode.effortArg, { kind: 'none' }, 'opencode: no effort arg')
  eq(SPEC['minimax-code'].modelArg, { kind: 'none' }, 'minimax-code: no model arg')
  eq(SPEC['minimax-code'].effortArg, { kind: 'none' }, 'minimax-code: no effort arg')
  eq(SPEC.kimi.modelArg, { kind: 'flag', flag: '-m' }, 'kimi: -m model')
  eq(SPEC.kimi.effortArg, { kind: 'none' }, 'kimi: no effort arg')
  eq(SPEC['command-code'].modelArg, { kind: 'flag', flag: '-m' }, 'command-code: -m')
  eq(SPEC['command-code'].effortArg, { kind: 'flag', flag: '--effort' }, 'command-code: --effort')
  eq(SPEC.gemini.modelArg, { kind: 'flag', flag: '-m' }, 'gemini: -m')
  eq(SPEC.cursor.modelArg, { kind: 'flag', flag: '--model' }, 'cursor: --model')
  eq(SPEC.codebuddy.modelArg, { kind: 'flag', flag: '--model' }, 'codebuddy: --model')
  eq(SPEC.codebuddy.effortArg, { kind: 'flag', flag: '--effort' }, 'codebuddy: --effort')
  eq(SPEC.grok.modelArg, { kind: 'flag', flag: '-m' }, 'grok: -m')
  eq(SPEC.grok.effortArg, { kind: 'flag', flag: '--reasoning-effort' }, 'grok: --reasoning-effort')
}

console.log('buildLaunchArgs: defaults and model/effort/prompt combinations')
{
  for (const spec of LAUNCH_AGENTS) {
    eq(buildLaunchArgs(spec), spec.defaultArgs ? [...spec.defaultArgs] : [], `${spec.id}: defaults`)
    eq(
      buildLaunchArgs(spec, { model: '', effort: '', prompt: '' }),
      spec.defaultArgs ? [...spec.defaultArgs] : [],
      `${spec.id}: empty values are not passed`
    )
  }
  eq(
    buildLaunchArgs(SPEC.claude, { model: 'opus', effort: 'high', prompt: '修复 bug' }),
    ['--model', 'opus', '--effort', 'high', '--', '修复 bug'],
    'claude: --model --effort -- prompt'
  )
  eq(
    buildLaunchArgs(SPEC.claude, { model: 'sonnet', prompt: '- [ ] fix' }),
    ['--model', 'sonnet', '--', '- [ ] fix'],
    'claude: -- protects dash-leading prompt'
  )
  eq(
    buildLaunchArgs(SPEC.claude, { model: 'haiku' }),
    ['--model', 'haiku'],
    'claude: haiku has no effort levels'
  )
  throws(
    () => buildLaunchArgs(SPEC.claude, { model: 'haiku', effort: 'high' }),
    'claude: haiku rejects effort'
  )
  eq(
    buildLaunchArgs(SPEC.claude, { effort: 'max' }),
    ['--effort', 'max'],
    'claude: effort without model is allowed'
  )
  eq(
    buildLaunchArgs(SPEC.claude, { model: 'sonnet' }),
    ['--model', 'sonnet'],
    'claude: model only'
  )
  eq(
    buildLaunchArgs(SPEC.codex, { model: 'gpt-5.5', effort: 'high', prompt: 'fix' }),
    ['-m', 'gpt-5.5', '-c', 'model_reasoning_effort=high', '--', 'fix'],
    'codex: -c model_reasoning_effort=...'
  )
  eq(
    buildLaunchArgs(SPEC.codex, { model: 'gpt-5.6-sol', effort: 'ultra', prompt: 'go' }),
    ['-m', 'gpt-5.6-sol', '-c', 'model_reasoning_effort=ultra', '--', 'go'],
    'codex: ultra supported on gpt-5.6-sol'
  )
  throws(
    () => buildLaunchArgs(SPEC.codex, { model: 'gpt-5.5', effort: 'ultra' }),
    'codex: gpt-5.5 rejects ultra'
  )
  throws(
    () => buildLaunchArgs(SPEC.codex, { model: 'gpt-5.6-luna', effort: 'ultra' }),
    'codex: gpt-5.6-luna rejects ultra'
  )
  eq(
    buildLaunchArgs(SPEC.gemini, { model: 'gemini-3.8-flash' }),
    ['-m', 'gemini-3.8-flash'],
    'gemini: model only (prompt hidden / not argv)'
  )
  throws(
    () => buildLaunchArgs(SPEC.gemini, { prompt: 'hi' }),
    'gemini: prompt rejected (flag-prompt-interactive → after-start)'
  )
  eq(
    buildLaunchArgs(SPEC.cursor, { model: 'gpt-5.3-codex', prompt: 'fix it' }),
    ['--model', 'gpt-5.3-codex', '--', 'fix it'],
    'cursor: --model + -- prompt'
  )
  eq(
    buildLaunchArgs(SPEC.grok, { model: 'grok-4.7', effort: 'xhigh', prompt: 'review' }),
    ['-m', 'grok-4.7', '--reasoning-effort', 'xhigh', '--', 'review'],
    'grok: model + effort + prompt'
  )
  eq(
    buildLaunchArgs(SPEC.grok, { model: 'grok-4.5', effort: 'high' }),
    ['-m', 'grok-4.5', '--reasoning-effort', 'high'],
    'grok 4.5: high effort'
  )
  throws(() => buildLaunchArgs(SPEC.grok, { model: 'grok-4.5', effort: 'xhigh' }), 'grok 4.5 rejects xhigh')
  eq(
    buildLaunchArgs(SPEC.codebuddy, { model: 'deep-model', effort: 'high', prompt: 'do it' }),
    ['--model', 'deep-model', '--effort', 'high', '--', 'do it'],
    'codebuddy: --model --effort -- prompt'
  )
  eq(
    buildLaunchArgs(SPEC.kimi, { model: 'kimi-for-coding' }),
    ['-m', 'kimi-for-coding'],
    'kimi: p5 model via -m'
  )
  throws(() => buildLaunchArgs(SPEC.kimi, { effort: 'high' }), 'kimi: rejects effort')
  eq(
    buildLaunchArgs(SPEC.opencode, { model: 'anthropic/claude-sonnet-4' }),
    ['-m', 'anthropic/claude-sonnet-4'],
    'opencode: -m provider/model'
  )
  throws(() => buildLaunchArgs(SPEC.opencode, { effort: 'high' }), 'opencode: rejects effort')
  eq(
    buildLaunchArgs(SPEC.opencode, { model: 'anthropic/claude-sonnet-4', prompt: '修这个' }),
    ['-m', 'anthropic/claude-sonnet-4', '--prompt', '修这个'],
    'opencode: --prompt prompt'
  )
  eq(
    buildLaunchArgs(SPEC.opencode2, { prompt: 'hello' }),
    ['--standalone', '--prompt', 'hello'],
    'opencode2: --standalone then --prompt'
  )
  throws(() => buildLaunchArgs(SPEC.opencode2, { model: 'x' }), 'opencode2: rejects model')
  eq(
    buildLaunchArgs(SPEC['mimo-code'], { prompt: 'hello' }),
    ['--prompt', 'hello'],
    'mimo-code: --prompt'
  )
  eq(
    buildLaunchArgs(SPEC['minimax-code'], { prompt: 'fix' }),
    ['--', 'fix'],
    'minimax-code: -- prompt'
  )
  throws(() => buildLaunchArgs(SPEC['minimax-code'], { model: 'x' }), 'minimax-code: rejects model')
  throws(() => buildLaunchArgs(SPEC['minimax-code'], { effort: 'high' }), 'minimax-code: rejects effort')
  eq(
    buildLaunchArgs(SPEC.pi, { model: 'anthropic/claude-sonnet-4-5', effort: 'high', prompt: 'go' }),
    ['--model', 'anthropic/claude-sonnet-4-5', '--thinking', 'high', 'go'],
    'pi: --model + --thinking + positional prompt'
  )
  eq(
    buildLaunchArgs(SPEC.pi, { prompt: '- [ ] fix' }),
    ['- [ ] fix'],
    'pi: positional prompt, no separator'
  )
  throws(() => buildLaunchArgs(SPEC.pi, { effort: 'ultra' }), 'pi: rejects unknown thinking level')
  eq(
    buildLaunchArgs(SPEC['command-code'], { model: 'm', effort: 'medium', prompt: 'hi' }),
    ['--trust', '-m', 'm', '--effort', 'medium', '--', 'hi'],
    'command-code: --trust + -m + --effort + -- prompt'
  )
  eq(
    buildLaunchArgs(SPEC.muse),
    ['--trust-workspace'],
    'muse: fixed --trust-workspace'
  )
  eq(
    buildLaunchArgs(SPEC.kiro),
    ['chat', '--tui'],
    'kiro: fixed chat --tui'
  )
  eq(
    buildLaunchArgs(SPEC.rovo),
    ['rovodev', 'run'],
    'rovo: fixed rovodev run'
  )
  eq(
    buildLaunchArgs(SPEC.hermes),
    ['--tui'],
    'hermes: fixed --tui'
  )
  eq(
    buildLaunchArgs(SPEC.dsh),
    ['.'],
    'dsh: fixed .'
  )
  eq(
    buildLaunchArgs(SPEC.trae, { prompt: 'fix' }),
    ['--', 'fix'],
    'trae: -- prompt'
  )
  eq(
    buildLaunchArgs(SPEC.omp, { prompt: 'fix' }),
    ['--', 'fix'],
    'omp: -- prompt'
  )
  eq(
    buildLaunchArgs(SPEC['prime-agent'], { prompt: 'fix' }),
    ['--', 'fix'],
    'prime-agent: -- prompt'
  )
  eq(
    buildLaunchArgs(SPEC.devin, { prompt: 'fix' }),
    ['--', 'fix'],
    'devin: -- prompt'
  )
  eq(
    buildLaunchArgs(SPEC.droid, { prompt: 'fix' }),
    ['fix'],
    'droid: bare positional prompt'
  )
  eq(
    buildLaunchArgs(SPEC.openclaude, { prompt: 'fix' }),
    ['--', 'fix'],
    'openclaude: -- prompt'
  )
  eq(
    buildLaunchArgs(SPEC.trae, { prompt: '--help' }),
    ['--', '--help'],
    'trae: separator protects flag-like prompt'
  )
  throws(
    () => buildLaunchArgs(SPEC.claude, { model: 'unknown-model' }),
    'claude: unknown static model throws'
  )
  throws(
    () => buildLaunchArgs(SPEC.claude, { effort: 'ultra' }),
    'claude: unknown effort throws'
  )
  throws(
    () => buildLaunchArgs(SPEC.gemini, { prompt: 'hi' }),
    'gemini: non-argv prompt throws (after-start)'
  )
  throws(
    () => buildLaunchArgs(SPEC.kimi, { prompt: 'hi' }),
    'kimi: non-argv prompt throws (after-start)'
  )
  throws(
    () => buildLaunchArgs(SPEC.muse, { prompt: 'hi' }),
    'muse: prompt throws'
  )
  throws(() => buildLaunchArgs(SPEC.hermes, { prompt: 'hi' }), 'hermes: prompt throws')
  throws(() => buildLaunchArgs(SPEC.claude, { model: 'bad\nmodel' }), 'model with newline throws')
  throws(() => buildLaunchArgs(SPEC.claude, { prompt: 'line1\nline2' }), 'multi-line prompt throws')
  throws(() => buildLaunchArgs(SPEC.claude, { prompt: 'ok\x1b[31m' }), 'ESC prompt throws')
  throws(() => buildLaunchArgs(SPEC.claude, { model: 42 }), 'non-string model throws')
  throws(() => buildLaunchArgs(SPEC.claude, { prompt: 42 }), 'non-string prompt throws')
  throws(() => buildLaunchArgs(SPEC.claude, null), 'null options throws')
  throws(() => buildLaunchArgs(null), 'null spec throws')
}

console.log('validateLaunchPrompt')
{
  eq(validateLaunchPrompt('fix the bug'), { ok: true, value: 'fix the bug' }, 'plain text ok')
  eq(validateLaunchPrompt('修复这个 bug，含中文 & $HOME'), { ok: true, value: '修复这个 bug，含中文 & $HOME' }, 'Chinese/symbols ok')
  eq(validateLaunchPrompt(''), { ok: true, value: '' }, 'empty string is valid (no prompt)')
  eq(validateLaunchPrompt('a'.repeat(8192)), { ok: true, value: 'a'.repeat(8192) }, '8192 chars ok (limit inclusive)')
  ok(validateLaunchPrompt('a'.repeat(8193)).ok === false, '8193 chars rejected')
  ok(validateLaunchPrompt('a'.repeat(8193)).reason === 'too-long', 'reason: too-long')
  ok(validateLaunchPrompt('line1\nline2').reason === 'multiline', 'LF rejected: multiline')
  ok(validateLaunchPrompt('line1\rline2').reason === 'multiline', 'CR rejected: multiline')
  ok(validateLaunchPrompt('tab\there').reason === 'control-characters', 'TAB rejected: control')
  ok(validateLaunchPrompt('bell\x07').reason === 'control-characters', 'C0 rejected')
  ok(validateLaunchPrompt('del\x7f').reason === 'control-characters', 'DEL rejected')
  ok(validateLaunchPrompt('esc\x1b').reason === 'control-characters', 'ESC rejected')
  ok(validateLaunchPrompt('nul\x00').reason === 'control-characters', 'NUL rejected')
  ok(validateLaunchPrompt(123).reason === 'not-string', 'non-string rejected')
  ok(validateLaunchPrompt(null).reason === 'not-string', 'null rejected')
  ok(validateLaunchPrompt(undefined).reason === 'not-string', 'undefined rejected')
}

console.log('buildStartupCommand: PowerShell / pwsh')
{
  eq(
    buildStartupCommand({ executable: 'claude', args: ['--model', 'opus'] }, 'powershell.exe', 'win32'),
    "& 'claude' '--model' 'opus'",
    'powershell: & + single quotes'
  )
  eq(
    buildStartupCommand({ executable: 'C:/tools/claude.cmd', args: ['a b', '中文'] }, 'pwsh', 'win32'),
    "& 'C:/tools/claude.cmd' 'a b' '中文'",
    'pwsh: absolute path + spaces + Chinese'
  )
  eq(
    buildStartupCommand({ executable: 'claude', args: ["it's", '$HOME', 'a&b', 'x;y', '(x)'] }, 'powershell.exe', 'win32'),
    "& 'claude' 'it''s' '$HOME' 'a&b' 'x;y' '(x)'",
    'powershell: single quote doubled, $ & ; ( literal'
  )
  eq(
    buildStartupCommand({ executable: 'claude', args: ["'\u2018\u2019"] }, 'powershell.exe', 'win32'),
    "& 'claude' '''\u2018\u2018\u2019\u2019'",
    'powershell: typographic single quotes doubled too'
  )
  eq(
    buildStartupCommand({ executable: 'C:/Program Files/x/claude.exe', args: [] }, 'powershell.exe', 'win32'),
    "& 'C:/Program Files/x/claude.exe'",
    'powershell: path with spaces, no args'
  )
  eq(
    buildStartupCommand({ executable: 'cmd.exe', args: ['/c', 'echo hi'] }, 'C:/Windows/System32/WindowsPowerShell/v1.0/PowerShell.exe', 'win32'),
    "& 'cmd.exe' '/c' 'echo hi'",
    'powershell: full shell path still detected as powershell'
  )
  ok(
    !/[\r\n]/.test(buildStartupCommand({ executable: 'claude', args: ['a b'] }, 'powershell.exe', 'win32')),
    'powershell: output is single-line'
  )
}

console.log('buildStartupCommand: cmd')
{
  eq(
    buildStartupCommand({ executable: 'claude.cmd', args: ['--model', 'opus', 'a b'] }, 'cmd.exe', 'win32'),
    '"claude.cmd" "--model" "opus" "a b"',
    'cmd: every token double-quoted'
  )
  eq(
    buildStartupCommand({ executable: 'C:/tools/claude.cmd', args: ["it's", '$HOME', 'a&b', '中文'] }, 'cmd', 'win32'),
    '"C:/tools/claude.cmd" "it\'s" "$HOME" "a&b" "中文"',
    'cmd: spaces/Chinese/$/&/single-quote stay inside double quotes'
  )
  eq(
    buildStartupCommand({ executable: 'claude', args: ['trailing\\'] }, 'cmd.exe', 'win32'),
    '"claude" "trailing\\\\"',
    'cmd: trailing backslash doubled so closing quote is preserved'
  )
  eq(
    buildStartupCommand({ executable: 'claude', args: [''] }, 'cmd.exe', 'win32'),
    '"claude" ""',
    'cmd: empty arg is ""'
  )
  eq(
    buildStartupCommand({ executable: 'C:/Program Files/x/claude.cmd', args: [] }, 'cmd.exe', 'win32'),
    '"C:/Program Files/x/claude.cmd"',
    'cmd: path with spaces'
  )
  throws(
    () => buildStartupCommand({ executable: 'claude', args: ['say "hi"'] }, 'cmd.exe', 'win32'),
    'cmd: rejects double quote'
  )
  throws(
    () => buildStartupCommand({ executable: 'claude', args: ['100%'] }, 'cmd.exe', 'win32'),
    'cmd: rejects percent (variable expansion)'
  )
  throws(
    () => buildStartupCommand({ executable: 'claude', args: ['!PATH!'] }, 'cmd.exe', 'win32'),
    'cmd: rejects exclamation (delayed expansion)'
  )
  throws(
    () => buildStartupCommand({ executable: 'C:/tools/100%/claude.cmd', args: [] }, 'cmd.exe', 'win32'),
    'cmd: rejects percent in executable'
  )
}

console.log('buildStartupCommand: bash / zsh / sh / unknown')
{
  eq(
    buildStartupCommand({ executable: 'claude', args: ['--model', 'opus'] }, 'bash', 'linux'),
    "'claude' '--model' 'opus'",
    'bash: single quotes'
  )
  eq(
    buildStartupCommand({ executable: '/usr/bin/claude', args: ['a b', '中文', "it's"] }, '/bin/zsh', 'darwin'),
    "'/usr/bin/claude' 'a b' '中文' 'it'\\''s'",
    'zsh: absolute path + space + Chinese + escaped single quote'
  )
  eq(
    buildStartupCommand({ executable: 'claude', args: ['$HOME', 'a&b', '`id`', '$(whoami)', '*'] }, 'sh', 'linux'),
    "'claude' '$HOME' 'a&b' '`id`' '$(whoami)' '*'",
    'sh: $ & backticks $( ) * all literal inside single quotes'
  )
  eq(
    buildStartupCommand({ executable: 'claude', args: [''] }, 'bash', 'linux'),
    "'claude' ''",
    'bash: empty arg is empty single-quoted'
  )
  eq(
    buildStartupCommand({ executable: 'C:/tools/claude.cmd', args: ['--model', 'opus'] }, 'bash', 'win32'),
    "'/c/tools/claude.cmd' '--model' 'opus'",
    'Git Bash on Windows: C:/... converted to /c/...'
  )
  eq(
    buildStartupCommand({ executable: 'C:\\Users\\Bill\\AppData\\Roaming\\npm\\claude.cmd', args: [] }, 'bash', 'win32'),
    "'/c/Users/Bill/AppData/Roaming/npm/claude.cmd'",
    'Git Bash on Windows: backslash path converted to /c/... with forward slashes'
  )
  eq(
    buildStartupCommand({ executable: 'D:/Tools/Kimi/kimi.exe', args: ['-m', 'k2'] }, '/usr/bin/bash', 'win32'),
    "'/d/Tools/Kimi/kimi.exe' '-m' 'k2'",
    'Git Bash: drive letter lowercased'
  )
  eq(
    buildStartupCommand({ executable: 'claude', args: ['a b'] }, '/unknown/shell', 'linux'),
    "'claude' 'a b'",
    'unknown shell falls back to conservative POSIX quoting'
  )
  eq(
    buildStartupCommand({ executable: 'claude.cmd', args: ["a'b", '$x'] }, 'fish', 'win32'),
    "'claude.cmd' 'a'\\''b' '$x'",
    'unknown shell (fish) uses POSIX single-quote rules'
  )
}

console.log('buildStartupCommand: invalid input')
{
  const S = (startup, shell = 'bash') => () => buildStartupCommand(startup, shell, 'linux')
  throws(() => buildStartupCommand(null, 'bash', 'linux'), 'null startup rejected')
  throws(() => buildStartupCommand('echo hi', 'bash', 'linux'), 'raw string startup rejected')
  throws(() => buildStartupCommand({ executable: 'claude' }, 'bash', 'linux'), 'missing args rejected')
  throws(S({ executable: 'claude', args: 'x' }), 'non-array args rejected')
  throws(S({ executable: 1, args: [] }), 'non-string executable rejected')
  throws(S({ executable: '', args: [] }), 'empty executable rejected')
  throws(S({ executable: '   ', args: [] }), 'whitespace executable rejected')
  throws(S({ executable: 'claude', args: [1] }), 'non-string arg rejected')
  throws(S({ executable: 'claude', args: ['a\nb'] }), 'newline in arg rejected')
  throws(S({ executable: 'claude', args: ['a\rb'] }), 'CR in arg rejected')
  throws(S({ executable: 'claude', args: ['a\tb'] }), 'TAB (C0) in arg rejected')
  throws(S({ executable: 'claude', args: ['a\x1bb'] }), 'ESC in arg rejected')
  throws(S({ executable: 'claude', args: ['a\x7fb'] }), 'DEL in arg rejected')
  throws(S({ executable: 'claude', args: ['a\x00b'] }), 'NUL in arg rejected')
  throws(S({ executable: 'claude\n', args: [] }), 'newline in executable rejected')
  throws(S({ executable: 'claude', args: ['x'.repeat(8193)] }), 'arg > 8KB rejected')
  throws(S({ executable: 'claude', args: Array.from({ length: 65 }, () => 'a') }), '> 64 args rejected')
  ok(
    buildStartupCommand({ executable: 'claude', args: Array.from({ length: 64 }, () => 'a') }, 'bash', 'linux').length > 0,
    'exactly 64 args accepted'
  )
  throws(() => buildStartupCommand({ executable: 'claude', args: [] }, '', 'linux'), 'empty shell rejected')
  throws(() => buildStartupCommand({ executable: 'claude', args: [] }, 42, 'linux'), 'non-string shell rejected')
}

console.log('getLaunchAgent')
{
  for (const id of LAUNCH_AGENT_IDS) {
    const spec = getLaunchAgent(id)
    ok(spec !== undefined && spec.id === id, `getLaunchAgent('${id}') resolves`)
  }
  ok(getLaunchAgent('claude-agent-teams') === undefined, 'claude-agent-teams is unknown')
  ok(getLaunchAgent('mcode') === undefined, 'P5 id mcode is not a launch agent id (UI maps to minimax-code)')
  ok(getLaunchAgent('') === undefined, 'empty id returns undefined')
  ok(getLaunchAgent(null) === undefined, 'null id returns undefined')
  ok(getLaunchAgent('nope') === undefined, 'unknown id returns undefined')
  ok(getLaunchAgent('claude') === SPEC.claude, 'returns the same spec object as LAUNCH_AGENTS')
}

console.log('filterLaunchModels')
{
  const claudeModels = SPEC.claude.models
  eq(filterLaunchModels(claudeModels, ''), claudeModels, 'empty query returns all')
  eq(filterLaunchModels(claudeModels, '   '), claudeModels, 'whitespace-only query returns all')
  ok(filterLaunchModels(claudeModels, '') !== claudeModels, 'returns a copy, not the source array')
  eq(filterLaunchModels(claudeModels, undefined), claudeModels, 'undefined query returns all')
  eq(filterLaunchModels(claudeModels, 'OPUS').map((m) => m.id), ['opus'], 'case-insensitive label match')
  eq(filterLaunchModels(claudeModels, 'SON').map((m) => m.id), ['sonnet'], 'case-insensitive id/label prefix match')
  eq(filterLaunchModels(claudeModels, 'haiku').map((m) => m.id), ['haiku'], 'lowercase match')
  eq(filterLaunchModels(claudeModels, 'Sonnet').map((m) => m.id), ['sonnet'], 'mixed-case match')
  eq(filterLaunchModels(claudeModels, 'not-a-model').map((m) => m.id), [], 'no-match query returns empty')
  eq(filterLaunchModels(claudeModels, '不存在').map((m) => m.id), [], 'Chinese miss returns empty')
  eq(filterLaunchModels(SPEC.gemini.models, 'gemini-3').map((m) => m.id), ['gemini-3.1-pro-preview', 'gemini-3.8-flash', 'gemini-3-flash-preview', 'gemini-3.5-flash-lite'], 'gemini-3 family matches')
  eq(filterLaunchModels(SPEC.gemini.models, 'flash').map((m) => m.id), ['gemini-3.8-flash', 'gemini-3-flash-preview', 'gemini-3.5-flash-lite'], 'flash substring matches')
  eq(filterLaunchModels(SPEC.codex.models, 'gpt-5.6').map((m) => m.id), ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'], 'gpt-5.6 prefix matches')
  eq(filterLaunchModels(SPEC.codex.models, 'SOL').map((m) => m.id), ['gpt-5.6-sol'], 'uppercase partial id match')
  eq(filterLaunchModels([], 'x'), [], 'empty model list returns empty')
  eq(filterLaunchModels(null, 'x'), [], 'non-array returns empty')
  eq(filterLaunchModels(claudeModels, 42), claudeModels, 'non-string query returns all')
  const chinese = [
    { id: 'model-a', label: '深度思考模型', efforts: [] },
    { id: 'model-b', label: '快速模型', efforts: [] }
  ]
  eq(filterLaunchModels(chinese, '思考').map((m) => m.id), ['model-a'], 'Chinese query matches Chinese label')
  eq(filterLaunchModels(chinese, '快速').map((m) => m.id), ['model-b'], 'second Chinese match')
  eq(filterLaunchModels(chinese, '不存在').map((m) => m.id), [], 'Chinese miss returns empty')
}

if (failed > 0) {
  console.error(`[agent-launch] ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log('[agent-launch] ALL CHECKS PASSED')
