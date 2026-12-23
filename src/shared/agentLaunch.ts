/**
 * 新建终端启动器的共享契约（纯数据 + 纯函数）。
 *
 * 本文件零运行时 import：Node 22.18+ 原生类型剥离可直接加载，渲染层/主进程/离线测试
 * 都从这里取目录与参数表，不再各自复制一份。
 *
 * 46 家独立 CLI 沿用 Orac 的展示顺序（排除 Orac 专有的 claude-agent-teams）；
 * MiniMax 的启动器 id 是 minimax-code，P5 配置里的 id 由 UI 映射为 mcode。
 */

export const LAUNCH_AGENT_IDS = [
  'claude',
  'openclaude',
  'codex',
  'antigravity',
  'grok',
  'copilot',
  'opencode2',
  'opencode',
  'mimo-code',
  'minimax-code',
  'ante',
  'trae',
  'muse',
  'dsh',
  'reasonix',
  'qoder',
  'qoder-cn',
  'zcode',
  'pi',
  'omp',
  'prime-agent',
  'gemini',
  'aider',
  'goose',
  'amp',
  'kilo',
  'kiro',
  'crush',
  'aug',
  'autohand',
  'cline',
  'codebuff',
  'freebuff',
  'command-code',
  'continue',
  'cursor',
  'droid',
  'kimi',
  'mistral-vibe',
  'qwen-code',
  'rovo',
  'hermes',
  'devin',
  'openclaw',
  'codebuddy',
  'jcode'
] as const

export type LaunchAgentId = (typeof LAUNCH_AGENT_IDS)[number]

export interface LaunchModel {
  /** CLI 接受的 model 值 */
  id: string
  label: string
  /** 该模型支持的力度；空 = 隐藏力度行 */
  efforts: string[]
  /** 原生聊天的 ACP `provider/model` id（仅 kimi 配置模型推导）；argv 永不吃它 */
  chatId?: string
}

/** 参数写法：flag 直接跟值；config 用 `-c key=value`（Codex 的 model/effort）。 */
export type LaunchArg =
  | { kind: 'flag'; flag: string }
  | { kind: 'config'; flag: string; key: string }
  | { kind: 'none' }

export interface LaunchAgentSpec {
  id: LaunchAgentId
  label: string
  /** PATH/安装目录探测候选（首项为主命令，其余为别名） */
  commands: string[]
  /** 除主命令外还必须在位的命令（dsh 还需要 dsh） */
  requiredCommands?: string[]
  /** 固定启动参数（如 opencode2 --standalone、kiro-cli chat --tui） */
  defaultArgs?: string[]
  models: LaunchModel[]
  modelSource: 'static' | 'p5-config' | 'none'
  defaultModel?: string
  modelArg: LaunchArg
  effortArg: LaunchArg
  promptMode: 'argv' | 'after-start' | 'none'
  /** 位置提示词前的分隔符（例如 `--`） */
  argvPromptSeparator?: string
  /** 用独立 flag 接收提示词（例如 opencode 的 `--prompt`） */
  promptFlag?: string
}

/** 结构化启动参数；渲染层永远不拼 shell 字符串。 */
export interface LaunchStartup {
  executable: string
  args: string[]
}

/** 渲染层传给 Workspace.addTerminal 的智能体启动选择。 */
export interface AgentLaunchSelection {
  agentId: LaunchAgentId
  /** 探测到的实际可执行文件路径（或命令名） */
  commandPath: string
  model?: string
  effort?: string
  prompt?: string
  /** 原生聊天：选择模型的 ACP `provider/model` id；`buildLaunchArgs` 不读取 */
  chatModelId?: string
  /** 原生聊天：思考强度（kimi）；`buildLaunchArgs` 不读取 */
  thinking?: string
  /** 空白 shell 直开时传给 createPty 的可执行文件名；与 agentId 不同时使用 */
  shell?: string
}

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const CODEX_MINIMAL = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const CODEX_ULTRA = [...CODEX_MINIMAL, 'ultra']
const GROK_EFFORTS = ['low', 'medium', 'high', 'xhigh']
const CODEBUDDY_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const PI_DEFAULT_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const NO_ARG: LaunchArg = { kind: 'none' }

function noneSpec(id: LaunchAgentId, label: string, commands: string[], extra: Partial<LaunchAgentSpec> = {}): LaunchAgentSpec {
  return {
    id,
    label,
    commands,
    models: [],
    modelSource: 'none',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'after-start',
    ...extra
  }
}

export const LAUNCH_AGENTS: readonly LaunchAgentSpec[] = [
  {
    id: 'claude',
    label: 'Claude',
    commands: ['claude'],
    models: [
      { id: 'fable', label: 'Fable', efforts: [...CLAUDE_EFFORTS] },
      { id: 'opus', label: 'Opus', efforts: [...CLAUDE_EFFORTS] },
      { id: 'sonnet', label: 'Sonnet', efforts: [...CLAUDE_EFFORTS] },
      { id: 'haiku', label: 'Haiku', efforts: [] }
    ],
    modelSource: 'static',
    defaultModel: 'sonnet',
    modelArg: { kind: 'flag', flag: '--model' },
    effortArg: { kind: 'flag', flag: '--effort' },
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  {
    id: 'openclaude',
    label: 'OpenClaude',
    commands: ['openclaude'],
    models: [],
    modelSource: 'none',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  {
    id: 'codex',
    label: 'Codex',
    commands: ['codex'],
    models: [
      { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', efforts: [...CODEX_ULTRA] },
      { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', efforts: [...CODEX_ULTRA] },
      { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', efforts: [...CODEX_MINIMAL] },
      { id: 'gpt-5.5', label: 'GPT-5.5', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
      { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] }
    ],
    modelSource: 'static',
    modelArg: { kind: 'flag', flag: '-m' },
    effortArg: { kind: 'config', flag: '-c', key: 'model_reasoning_effort' },
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  noneSpec('antigravity', 'Antigravity', ['agy']),
  {
    id: 'grok',
    label: 'Grok',
    commands: ['grok'],
    models: [
      { id: 'grok-4.7', label: 'Grok 4.7', efforts: [...GROK_EFFORTS] },
      { id: 'grok-4.6', label: 'Grok 4.6', efforts: [...GROK_EFFORTS] },
      { id: 'grok-4.5', label: 'Grok 4.5', efforts: ['low', 'medium', 'high'] }
    ],
    modelSource: 'static',
    defaultModel: 'grok-4.7',
    modelArg: { kind: 'flag', flag: '-m' },
    effortArg: { kind: 'flag', flag: '--reasoning-effort' },
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  noneSpec('copilot', 'GitHub Copilot', ['copilot']),
  {
    id: 'opencode2',
    label: 'OpenCode 2',
    commands: ['opencode2'],
    defaultArgs: ['--standalone'],
    models: [],
    modelSource: 'none',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'argv',
    promptFlag: '--prompt'
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    commands: ['opencode'],
    models: [],
    modelSource: 'p5-config',
    modelArg: { kind: 'flag', flag: '-m' },
    effortArg: NO_ARG,
    promptMode: 'argv',
    promptFlag: '--prompt'
  },
  {
    id: 'mimo-code',
    label: 'MiMo Code',
    commands: ['mimo'],
    models: [],
    modelSource: 'none',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'argv',
    promptFlag: '--prompt'
  },
  {
    id: 'minimax-code',
    label: 'MiniMax Code',
    commands: ['mcode'],
    models: [],
    modelSource: 'p5-config',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  noneSpec('ante', 'Ante', ['ante']),
  {
    id: 'trae',
    label: 'Trae',
    commands: ['traecli'],
    models: [],
    modelSource: 'none',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  noneSpec('muse', 'Muse', ['muse'], { defaultArgs: ['--trust-workspace'] }),
  noneSpec('dsh', 'DeepSeek Harness', ['dsh-tui', 'dst'], {
    requiredCommands: ['dsh'],
    defaultArgs: ['.']
  }),
  noneSpec('reasonix', 'Reasonix', ['reasonix']),
  noneSpec('qoder', 'Qoder CLI', ['qodercli', 'qoder']),
  noneSpec('qoder-cn', 'Qoder CLI China', ['qoderclicn', 'qodercn']),
  noneSpec('zcode', 'ZCode', ['zcode']),
  {
    id: 'pi',
    label: 'Pi',
    commands: ['pi'],
    models: [],
    modelSource: 'none',
    modelArg: { kind: 'flag', flag: '--model' },
    effortArg: { kind: 'flag', flag: '--thinking' },
    promptMode: 'argv'
  },
  {
    id: 'omp',
    label: 'OMP',
    commands: ['omp'],
    models: [],
    modelSource: 'none',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  {
    id: 'prime-agent',
    label: 'Prime Agent',
    commands: ['prime-agent'],
    models: [],
    modelSource: 'none',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  {
    id: 'gemini',
    label: 'Gemini',
    commands: ['gemini'],
    models: [
      { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview', efforts: [] },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', efforts: [] },
      { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview', efforts: [] },
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', efforts: [] },
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', efforts: [] }
    ],
    modelSource: 'static',
    modelArg: { kind: 'flag', flag: '-m' },
    effortArg: NO_ARG,
    promptMode: 'after-start'
  },
  noneSpec('aider', 'Aider', ['aider']),
  noneSpec('goose', 'Goose', ['goose']),
  noneSpec('amp', 'Amp', ['amp']),
  noneSpec('kilo', 'Kilocode', ['kilo']),
  noneSpec('kiro', 'Kiro', ['kiro-cli'], { defaultArgs: ['chat', '--tui'] }),
  noneSpec('crush', 'Charm', ['crush']),
  noneSpec('aug', 'Auggie', ['auggie']),
  noneSpec('autohand', 'Autohand Code', ['autohand']),
  noneSpec('cline', 'Cline', ['cline']),
  noneSpec('codebuff', 'Codebuff', ['codebuff']),
  noneSpec('freebuff', 'Freebuff', ['freebuff']),
  {
    id: 'command-code',
    label: 'Command Code',
    commands: ['command-code'],
    defaultArgs: ['--trust'],
    models: [],
    modelSource: 'none',
    modelArg: { kind: 'flag', flag: '-m' },
    effortArg: { kind: 'flag', flag: '--effort' },
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  noneSpec('continue', 'Continue', ['cn']),
  {
    id: 'cursor',
    label: 'Cursor',
    commands: ['cursor-agent'],
    models: [
      { id: 'auto', label: 'Auto', efforts: [] },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', efforts: [] },
      { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', efforts: [] }
    ],
    modelSource: 'static',
    defaultModel: 'auto',
    modelArg: { kind: 'flag', flag: '--model' },
    effortArg: NO_ARG,
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  {
    id: 'droid',
    label: 'Droid',
    commands: ['droid'],
    models: [],
    modelSource: 'none',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'argv'
  },
  {
    id: 'kimi',
    label: 'Kimi',
    commands: ['kimi', 'kimi-code'],
    models: [],
    modelSource: 'p5-config',
    modelArg: { kind: 'flag', flag: '-m' },
    effortArg: NO_ARG,
    promptMode: 'after-start'
  },
  noneSpec('mistral-vibe', 'Mistral Vibe', ['vibe', 'mistral-vibe']),
  noneSpec('qwen-code', 'Qwen Code', ['qwen']),
  noneSpec('rovo', 'Rovo Dev', ['acli'], { defaultArgs: ['rovodev', 'run'] }),
  noneSpec('hermes', 'Hermes', ['hermes'], { defaultArgs: ['--tui'] }),
  {
    id: 'devin',
    label: 'Devin',
    commands: ['devin'],
    models: [],
    modelSource: 'none',
    modelArg: NO_ARG,
    effortArg: NO_ARG,
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  noneSpec('openclaw', 'OpenClaw', ['openclaw']),
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    commands: ['codebuddy', 'cbc'],
    models: [
      { id: 'default-model', label: 'Default', efforts: [...CODEBUDDY_EFFORTS] },
      { id: 'fast-model', label: 'Fast', efforts: [...CODEBUDDY_EFFORTS] },
      { id: 'balanced-model', label: 'Balanced', efforts: [...CODEBUDDY_EFFORTS] },
      { id: 'primary-model', label: 'Primary', efforts: [...CODEBUDDY_EFFORTS] },
      { id: 'deep-model', label: 'Deep', efforts: [...CODEBUDDY_EFFORTS] }
    ],
    modelSource: 'static',
    modelArg: { kind: 'flag', flag: '--model' },
    effortArg: { kind: 'flag', flag: '--effort' },
    promptMode: 'argv',
    argvPromptSeparator: '--'
  },
  noneSpec('jcode', 'Jcode', ['jcode'])
]

const AGENT_BY_ID = new Map<string, LaunchAgentSpec>(LAUNCH_AGENTS.map((spec) => [spec.id, spec]))

/** 按 id 取智能体；未知 id 返回 undefined（渲染层据此报错，不静默落回默认）。 */
export function getLaunchAgent(id: string): LaunchAgentSpec | undefined {
  if (typeof id !== 'string') return undefined
  return AGENT_BY_ID.get(id)
}

const CONTROL_RE = /[\x00-\x1f\x7f]/
const MAX_PROMPT_LENGTH = 8192
const MAX_STARTUP_ARGS = 64
const MAX_STARTUP_ARG_LENGTH = 8192
const MAX_DYNAMIC_MODEL_LENGTH = 256

function hasControl(value: string): boolean {
  return CONTROL_RE.test(value)
}

function isConfigBareSafe(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_./:-]*$/.test(value) && !/^(?:true|false|inf|nan)$/.test(value)
}

function formatConfigValue(value: string): string {
  return isConfigBareSafe(value) ? value : JSON.stringify(value)
}

function appendArg(args: string[], arg: LaunchArg, value: string): void {
  if (arg.kind === 'flag') {
    args.push(arg.flag, value)
  } else if (arg.kind === 'config') {
    args.push(arg.flag, `${arg.key}=${formatConfigValue(value)}`)
  }
}

function assertOptionalString(value: unknown, field: string): asserts value is string | undefined {
  if (value === undefined) return
  if (typeof value !== 'string') {
    throw new TypeError(`buildLaunchArgs: ${field} must be a string`)
  }
}

function assertDynamicValue(value: string, field: string): void {
  if (hasControl(value)) {
    throw new Error(`buildLaunchArgs: ${field} contains control characters`)
  }
  if (value.length > MAX_DYNAMIC_MODEL_LENGTH) {
    throw new Error(`buildLaunchArgs: ${field} is too long`)
  }
}

export interface BuildLaunchArgsOptions {
  model?: string
  effort?: string
  prompt?: string
  platform?: string
}

/**
 * 把模型/力度/首条提示词解析成 argv（不含可执行文件，也不做 shell 引号）。
 *
 * - 空/省略的 model、effort、prompt 不产生参数；静态目录的未知 model/effort 抛错。
 * - 目录为空但 modelArg 可用的条目（kimi/opencode 的 P5 配置、pi、command-code）
 *   接受任意单行 model；modelArg/effortArg 为 none 的条目收到对应值一律抛错。
 * - 提示词只允许 promptMode === 'argv'（Orac 的 argv / flag-prompt），追加在最后：
 *   promptFlag 优先，否则 argvPromptSeparator，否则裸位置参数。
 */
export function buildLaunchArgs(spec: LaunchAgentSpec, options: BuildLaunchArgsOptions = {}): string[] {
  if (!spec || typeof spec !== 'object') {
    throw new TypeError('buildLaunchArgs: spec is required')
  }
  if (options === null || typeof options !== 'object') {
    throw new TypeError('buildLaunchArgs: options must be an object')
  }
  const { model, effort, prompt } = options
  assertOptionalString(model, 'model')
  assertOptionalString(effort, 'effort')
  if (prompt !== undefined && typeof prompt !== 'string') {
    throw new TypeError('buildLaunchArgs: prompt must be a string')
  }

  const args = [...(spec.defaultArgs ?? [])]

  const hasModel = model !== undefined && model !== ''
  let modelEntry: LaunchModel | undefined
  if (hasModel) {
    if (spec.modelArg.kind === 'none') {
      throw new Error(`buildLaunchArgs: ${spec.id} does not accept a model argument`)
    }
    assertDynamicValue(model, 'model')
    if (spec.models.length > 0) {
      modelEntry = spec.models.find((entry) => entry.id === model)
      if (!modelEntry) {
        throw new Error(`buildLaunchArgs: unknown model "${model}" for ${spec.id}`)
      }
    }
    appendArg(args, spec.modelArg, model)
  }

  const hasEffort = effort !== undefined && effort !== ''
  if (hasEffort) {
    if (spec.effortArg.kind === 'none') {
      throw new Error(`buildLaunchArgs: ${spec.id} does not accept an effort argument`)
    }
    assertDynamicValue(effort, 'effort')
    let allowed: string[]
    if (modelEntry) {
      allowed = modelEntry.efforts
    } else if (spec.models.length > 0) {
      const union = new Set<string>()
      for (const entry of spec.models) for (const level of entry.efforts) union.add(level)
      allowed = [...union]
    } else {
      allowed = PI_DEFAULT_EFFORTS
    }
    if (!allowed.includes(effort)) {
      throw new Error(
        `buildLaunchArgs: ${spec.id}${modelEntry ? ` model "${modelEntry.id}"` : ''} does not support effort "${effort}"`
      )
    }
    appendArg(args, spec.effortArg, effort)
  }

  const hasPrompt = prompt !== undefined && prompt !== ''
  if (hasPrompt) {
    if (spec.promptMode !== 'argv') {
      throw new Error(`buildLaunchArgs: ${spec.id} does not accept a startup prompt`)
    }
    const checked = validateLaunchPrompt(prompt)
    if (!checked.ok) {
      throw new Error(`buildLaunchArgs: invalid prompt (${checked.reason})`)
    }
    if (spec.promptFlag) {
      args.push(spec.promptFlag, checked.value)
    } else if (spec.argvPromptSeparator) {
      args.push(spec.argvPromptSeparator, checked.value)
    } else {
      args.push(checked.value)
    }
  }

  return args
}

export type LaunchPromptValidation =
  | { ok: true; value: string }
  | { ok: false; reason: 'not-string' | 'multiline' | 'control-characters' | 'too-long' }

/** 首条提示词校验：单行、≤8KB、无 C0/DEL/ESC。空串视为「没有提示词」，合法。 */
export function validateLaunchPrompt(input: unknown): LaunchPromptValidation {
  if (typeof input !== 'string') return { ok: false, reason: 'not-string' }
  if (input.length > MAX_PROMPT_LENGTH) return { ok: false, reason: 'too-long' }
  if (/[\r\n]/.test(input)) return { ok: false, reason: 'multiline' }
  if (CONTROL_RE.test(input)) return { ok: false, reason: 'control-characters' }
  return { ok: true, value: input }
}

/** 按 id/label 子串过滤模型；大小写不敏感，空查询返回全部（浅拷贝）。 */
export function filterLaunchModels(models: readonly LaunchModel[], query: unknown): LaunchModel[] {
  const source = Array.isArray(models) ? models : []
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (!needle) return source.slice()
  return source.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false
    const id = typeof entry.id === 'string' ? entry.id.toLowerCase() : ''
    const label = typeof entry.label === 'string' ? entry.label.toLowerCase() : ''
    return id.includes(needle) || label.includes(needle)
  })
}

type ShellKind = 'powershell' | 'cmd' | 'posix'

function shellKind(shell: string): ShellKind {
  const base = shell.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '')
  if (base === 'powershell' || base === 'pwsh') return 'powershell'
  if (base === 'cmd') return 'cmd'
  // bash / zsh / sh 与未知 shell 一律走保守 POSIX 单引号规则
  return 'posix'
}

const POWERSHELL_SINGLE_QUOTES = /['\u2018\u2019\u201a\u201b]/g

function quotePowerShell(value: string): string {
  return `'${value.replace(POWERSHELL_SINGLE_QUOTES, '$&$&')}'`
}

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function quoteCmd(value: string): string {
  if (value === '') return '""'
  // 只允许双引号包裹；结尾的反斜杠按 CommandLineToArgvW 规则加倍，避免吞掉闭合引号
  const escaped = value.replace(/(\\+)$/, '$1$1')
  return `"${escaped}"`
}

/** Windows 盘符绝对路径在 Git Bash 等 POSIX shell 里必须是 /c/... 形式。 */
function toPosixExecutablePath(executable: string): string {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(executable)
  if (!match) return executable
  return `/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}`
}

function cmdUnsafe(value: string): boolean {
  return value.includes('"') || value.includes('%') || value.includes('!')
}

/**
 * 把结构化的可执行文件 + argv 编成一条单行 shell 命令（不带换行；调用方写入 PTY 时自己追加 \r）。
 *
 * - PowerShell/pwsh：`& 'exe' 'arg' …`，内部单引号（以及 typographic 单引号）加倍；
 * - cmd：每个 token 用双引号包裹，拒绝无法安全表示的 `"`、`%`、`!`；
 * - bash/zsh/sh 与未知 shell：单引号 + `'\''` 转义；Windows 盘符绝对路径转 /c/...。
 *
 * 拒绝非字符串、空 executable、> 64 个参数、单参数 > 8KB、C0/DEL/换行。
 */
export function buildStartupCommand(startup: LaunchStartup, shell: string, platform?: string): string {
  if (!startup || typeof startup !== 'object' || Array.isArray(startup)) {
    throw new TypeError('buildStartupCommand: startup must be an object')
  }
  if (typeof shell !== 'string' || shell.trim() === '') {
    throw new TypeError('buildStartupCommand: shell must be a non-empty string')
  }
  const { executable, args } = startup
  if (typeof executable !== 'string') {
    throw new TypeError('buildStartupCommand: executable must be a string')
  }
  if (executable.trim() === '') {
    throw new Error('buildStartupCommand: executable is empty')
  }
  if (hasControl(executable)) {
    throw new Error('buildStartupCommand: executable contains control characters')
  }
  if (!Array.isArray(args)) {
    throw new TypeError('buildStartupCommand: args must be an array')
  }
  if (args.length > MAX_STARTUP_ARGS) {
    throw new Error(`buildStartupCommand: too many arguments (${args.length} > ${MAX_STARTUP_ARGS})`)
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (typeof arg !== 'string') {
      throw new TypeError(`buildStartupCommand: arg ${index} must be a string`)
    }
    if (arg.length > MAX_STARTUP_ARG_LENGTH) {
      throw new Error(`buildStartupCommand: arg ${index} is longer than ${MAX_STARTUP_ARG_LENGTH}`)
    }
    if (hasControl(arg)) {
      throw new Error(`buildStartupCommand: arg ${index} contains control characters`)
    }
  }

  const kind = shellKind(shell)

  if (kind === 'cmd') {
    if (cmdUnsafe(executable)) {
      throw new Error('buildStartupCommand: cmd cannot safely quote executable characters (" % !)')
    }
    for (let index = 0; index < args.length; index += 1) {
      if (cmdUnsafe(args[index])) {
        throw new Error(`buildStartupCommand: cmd cannot safely quote arg ${index} characters (" % !)`)
      }
    }
    return [executable, ...args].map(quoteCmd).join(' ')
  }

  if (kind === 'powershell') {
    return ['&', quotePowerShell(executable), ...args.map(quotePowerShell)].join(' ')
  }

  const posixExe =
    platform === 'linux' || platform === 'darwin' ? executable : toPosixExecutablePath(executable)
  return [posixExe, ...args].map(quotePosix).join(' ')
}
