/**
 * 本机编码智能体用量契约（P6）。
 *
 * 零 import 纯模块：主进程、渲染层与离线测试（Node 原生类型剥离直连）共用。
 * tokscale CLI 只产出逐日 `contributions[]`，这里把它聚合成今日 / 本月 / 累计、
 * 每客户端行、模型明细、逐日序列与按模型矩阵，并合并多份 payload（全量扫描
 * 失败时的逐客户端降级、以及主进程自行读取的本地补齐读取器）。
 *
 * 隐私：只有聚合后的数字跨过这个模块，从不接触提示词或回复内容。
 */

/**
 * 本机客户端注册表（渲染层行顺序 = 这里顺序）。id 必须是合法的
 * `tokscale graph --client` 值，或者由主进程自己读取的本地补齐客户端。
 *
 * 刻意不在 TOKSCALE_CLIENTS 里的客户端（主进程自己读）：
 *   - `mcode`（MiniMax Code）：tokscale 只支持 headless 捕获 → localCollectors.mcode
 *   - `antigravity-ide` / `antigravity` / `antigravity-cli`：tokscale 只覆盖 CLI 根，
 *     三种形态各读一份 → localCollectors.antigravity
 *   - `qoder` / `qoder-global`：tokscale 没有读取器 → localCollectors.qoder
 *   - `cindy` / `cindy-global`：Cindy 用自己的 agent home（`pi-agent-home`），
 *     tokscale 的 `pi` 只读 `~/.pi` → localCollectors.cindy
 *   - `dsh`：tokscale 的 DSH 读取器遇到一条坏事件就丢弃整份 transcript → localCollectors.dsh
 * `codebuddy` 是混合体：tokscale 扫描 CLI transcripts，CN IDE 的存储由
 * localCollectors.codebuddy 读取，**无条件合并**（两个来源互不重叠）。
 * `trae` 的国际化构建来自 tokscale 的 cloud sync；CN 本地加密库（SQLCipher +
 * 运行中进程内存扫描）没有移植，所以只保留 tokscale 那一半。
 */
export const AGENT_CLIENTS = [
  'codex',
  'claude',
  'kimi',
  'opencode',
  'gemini',
  'antigravity-ide',
  'antigravity',
  'antigravity-cli',
  'cursor',
  'copilot',
  'qwen',
  'trae',
  'codebuddy',
  'qoder',
  'qoder-global',
  'workbuddy',
  'cline',
  'roocode',
  'kilocode',
  'goose',
  'zed',
  'kiro',
  'augment',
  'droid',
  'amp',
  'grok',
  'dsh',
  'zcode',
  'micode',
  'pi',
  'cindy',
  'cindy-global',
  'mcode'
] as const

export type AgentClientId = (typeof AGENT_CLIENTS)[number]

/** 逐客户端降级扫描时交给 `tokscale graph --client` 的 id 列表（顺序即扫描顺序） */
export const TOKSCALE_CLIENTS = [
  'codex',
  'claude',
  'kimi',
  'opencode',
  'gemini',
  'cursor',
  'copilot',
  'qwen',
  'trae',
  'codebuddy',
  'workbuddy',
  'cline',
  'roocode',
  'kilocode',
  'goose',
  'zed',
  'kiro',
  'augment',
  'droid',
  'amp',
  'grok',
  'zcode',
  'micode',
  'pi'
] as const

/** 专有名词 —— 品牌名，不翻译。id = tokscale 客户端 id */
export const AGENT_LABELS: Record<AgentClientId, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  kimi: 'Kimi Code',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  'antigravity-ide': 'Antigravity IDE',
  antigravity: 'Antigravity App',
  'antigravity-cli': 'Antigravity CLI',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  qwen: 'Qwen Code',
  trae: 'Trae',
  codebuddy: 'CodeBuddy',
  qoder: 'Qoder',
  'qoder-global': 'Qoder Global',
  workbuddy: 'WorkBuddy',
  cline: 'Cline',
  roocode: 'Roo Code',
  kilocode: 'Kilo Code',
  goose: 'Goose',
  zed: 'Zed',
  kiro: 'Kiro',
  augment: 'Augment',
  droid: 'Droid',
  amp: 'Amp',
  grok: 'Grok Build',
  dsh: 'DSH',
  zcode: 'ZCode',
  micode: 'MiMo',
  pi: 'Pi',
  cindy: 'Cindy',
  'cindy-global': 'Cindy Global',
  mcode: 'MiniMax Code'
}

/**
 * tokscale `providerId` 的展示名。未收录的 id 按 kebab/snake 拆词，纯小写连写
 * 保持原样（不猜名字）。
 */
export const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  moonshot: 'Moonshot',
  moonshotai: 'Moonshot',
  deepseek: 'DeepSeek',
  opencode: 'OpenCode',
  'opencode-go': 'OpenCode Go',
  sensenova: 'SenseNova',
  tokenrouter: 'TokenRouter',
  workbuddy: 'WorkBuddy',
  amdradeoncloud: 'AMD Radeon Cloud',
  grok: 'Grok',
  grokapi2: 'Grok (api2)',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  xai: 'xAI',
  zhipu: 'Z.ai',
  'z-ai': 'Z.ai',
  minimax: 'MiniMax',
  minimax_api: 'MiniMax API',
  'minimax-legacy': 'MiniMax (legacy)',
  siliconflow: 'SiliconFlow',
  novita: 'Novita',
  volcengine: 'Volcengine Ark',
  stepfun: 'StepFun',
  ollama: 'Ollama',
  kimi: 'Kimi Code',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
  cursor: 'Cursor',
  copilot: 'GitHub Copilot',
  trae: 'Trae',
  cline: 'Cline',
  roocode: 'Roo Code',
  kilocode: 'Kilo Code',
  goose: 'Goose',
  zed: 'Zed',
  kiro: 'Kiro',
  augment: 'Augment',
  droid: 'Droid',
  amp: 'Amp',
  dsh: 'DSH',
  zcode: 'ZCode',
  xiaomi: 'Xiaomi MiMo',
  tencent: 'Tencent',
  qoder: 'Qoder',
  cindy: 'Cindy',
  'eve-internal': 'EVE (internal)'
}

/** 未知 provider id 的可读形式（不发明名字） */
export function displayProviderName(providerId: string): string {
  const mapped = PROVIDER_DISPLAY_NAMES[providerId]
  if (mapped) return mapped
  if (!/[-_]/.test(providerId)) return providerId
  return providerId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(' ')
}

/** 一个时间窗口的用量（tokens 恒等于四项之和，与 tokscale 的 totals 口径一致） */
export interface AgentPeriodVM {
  tokens: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUsd: number
  messages: number
  /**
   * credits：按 credits 计费、不报 token 的网关（Qoder 国际版）。独立单位 ——
   * 折进 tokens 或 costUsd 都会凭空造出一个厂商从未记录的数值。
   */
  credits: number
}

/** 单个 agent 下的一个模型（agent × model 交叉视图） */
export interface AgentModelVM {
  model: string
  today: AgentPeriodVM
  month: AgentPeriodVM
  allTime: AgentPeriodVM
}

export interface AgentRowVM {
  client: AgentClientId
  /** 任一窗口有数据（token 或 calls 或 credits）即为 true */
  exists: boolean
  today: AgentPeriodVM
  month: AgentPeriodVM
  allTime: AgentPeriodVM
  /** 按累计 token 降序；无模型 id 的条目不会出现在这里 */
  models: AgentModelVM[]
}

/** 逐日序列的一个点（对齐 `TrendsView` 的 `LocalTrendPoint`） */
export interface DayPointVM {
  /** 本地日历日 YYYY-MM-DD */
  day: string
  label: string
  value: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  activeTimeMs: number
  messages: number
  credits: number
}

/** 单个模型的逐日矩阵（索引与 `dailySeries` 对齐） */
export interface ModelDailySeriesVM {
  model: string
  tokens: number
  input: number[]
  cacheRead: number[]
  output: number[]
  messages: number[]
  total: number[]
}

/** 模型 / provider 聚合切片 */
export interface CostSliceVM {
  label: string
  tokens: number
  input: number
  output: number
  cacheRead: number
  costUsd: number
  priced: boolean
}

/** 趋势页需要的数据形状（与 `trendsViewModel.UsageLocalTrendData` 结构一致） */
export interface UsageLocalTrendData {
  dailySeries: DayPointVM[]
  modelDaily: ModelDailySeriesVM[]
  allTimeTotal: AgentPeriodVM
  archive?: { label: string; value: number; day?: string }[]
}

/** 主进程扫描的完整结果（IPC 载荷 + 缓存文件形状） */
export interface LocalUsageSummary {
  clients: AgentRowVM[]
  /** 未分类条目（缺 client id / tokscale 合成行），让各客户端行与总量对得上 */
  other: { today: AgentPeriodVM; month: AgentPeriodVM; all: AgentPeriodVM } | null
  todayTotal: AgentPeriodVM
  monthTotal: AgentPeriodVM
  allTimeTotal: AgentPeriodVM
  todayByModel: CostSliceVM[]
  monthByModel: CostSliceVM[]
  dailySeries: DayPointVM[]
  modelDaily: ModelDailySeriesVM[]
  /** 逐客户端降级时失败的客户端 id；null = 干净 */
  skippedClients: string[] | null
  skippedDetails?: Record<string, string>
  /** 扫描请求时刻（epoch ms）；无时间戳的载荷保持 null，不假装新鲜 */
  scannedAt: number | null
  /**
   * 扫描失败原因。与数据同时存在表示主进程回退了旧缓存 —— 数字是真的，只是
   * 不新鲜；只有 error 没有数据才是真正的错误态。
   */
  error: string | null
}

/** IPC 载荷：主进程扫描服务返回（`daily` 为原始 graph，渲染层按需解析） */
export interface TokScanResult {
  daily?: unknown
  error?: string
  skippedClients?: string[]
  skippedDetails?: Record<string, string>
  scannedAt?: number
  /** tokscale 二进制不可用（未随包分发 / 平台不支持）：UI 诚实提示，不伪造 0 */
  binaryAvailable?: boolean
}

/** 「扫描跑完了但什么也没找到」的哨兵：卡片按空态渲染而不是错误态 */
export const EMPTY_SCAN_REASON = 'no data'

export function zeroPeriod(): AgentPeriodVM {
  return { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, messages: 0, credits: 0 }
}

/** 稳定空值；选择器返回它就不会因身份变化重渲染 */
export const EMPTY_LOCAL_USAGE: LocalUsageSummary = Object.freeze({
  clients: AGENT_CLIENTS.map((client) => ({
    client,
    exists: false,
    today: zeroPeriod(),
    month: zeroPeriod(),
    allTime: zeroPeriod(),
    models: []
  })),
  other: null,
  todayTotal: zeroPeriod(),
  monthTotal: zeroPeriod(),
  allTimeTotal: zeroPeriod(),
  todayByModel: [],
  monthByModel: [],
  dailySeries: [],
  modelDaily: [],
  skippedClients: null,
  scannedAt: null,
  error: null
}) as LocalUsageSummary

/** 稳定空趋势值（`TrendsView` 的默认 localTrend） */
export const EMPTY_LOCAL_TREND: UsageLocalTrendData = Object.freeze({
  dailySeries: [],
  modelDaily: [],
  allTimeTotal: zeroPeriod(),
  archive: []
}) as UsageLocalTrendData

// ===== 纯工具 =====

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function pad2(n: number): string {
  return `${n}`.padStart(2, '0')
}

/** 本地日历日键 YYYY-MM-DD（与 tokscale 的 `date` 字段同口径） */
export function dayKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** `dayKey` 往前 `daysBack` 天的本地日历日键 */
export function shiftDayKey(day: string, daysBack: number): string {
  const [year, month, date] = day.split('-').map(Number)
  const d = new Date(year!, (month ?? 1) - 1, date ?? 1)
  d.setDate(d.getDate() - daysBack)
  return dayKey(d.getTime())
}

/** `day` 所在周的周一（ISO：周一为一周第一天） */
export function weekStartKey(day: string): string {
  const [year, month, date] = day.split('-').map(Number)
  const sinceMonday = (new Date(year!, (month ?? 1) - 1, date ?? 1).getDay() + 6) % 7
  return shiftDayKey(day, sinceMonday)
}

function addPeriod(a: AgentPeriodVM, b: AgentPeriodVM): AgentPeriodVM {
  return {
    tokens: a.tokens + b.tokens,
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    costUsd: a.costUsd + b.costUsd,
    messages: a.messages + b.messages,
    credits: a.credits + b.credits
  }
}

function subtractPeriod(a: AgentPeriodVM, b: AgentPeriodVM): AgentPeriodVM {
  return {
    tokens: Math.max(0, a.tokens - b.tokens),
    input: Math.max(0, a.input - b.input),
    output: Math.max(0, a.output - b.output),
    cacheRead: Math.max(0, a.cacheRead - b.cacheRead),
    cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
    costUsd: Math.max(0, a.costUsd - b.costUsd),
    messages: Math.max(0, a.messages - b.messages),
    credits: Math.max(0, a.credits - b.credits)
  }
}

function hasUsage(p: AgentPeriodVM): boolean {
  return p.tokens > 0 || p.messages > 0 || p.credits > 0
}

/**
 * 会计口径下的标题 token 数：'all' 含缓存读；'no-cache' 只算 input+output。
 */
export function displayTokens(p: AgentPeriodVM, mode: 'all' | 'no-cache'): number {
  return mode === 'no-cache' ? p.input + p.output : p.tokens
}

// ===== 多 payload 合并（逐客户端降级 + 本地补齐） =====

interface ClientEntryShape {
  client: string
  modelId?: string
  providerId?: string
  tokens?: Record<string, number>
  cost?: number
  messages?: number
  credits?: number
}

interface ContributionShape {
  date: string
  totals: Record<string, number>
  tokenBreakdown: Record<string, number>
  clients: ClientEntryShape[]
  intensity: number
  activeTimeMs: number
}

/** 把 `src` 的数值字段累加进 `target`（未知字段原样透传成 0） */
function addNumericFields(target: Record<string, number>, src: unknown): void {
  const rec = asRecord(src)
  if (!rec) return
  for (const [key, value] of Object.entries(rec)) {
    if (typeof value === 'number' && Number.isFinite(value)) target[key] = (target[key] ?? 0) + value
  }
}

/**
 * 把多份 `tokscale graph` payload 按贡献日期合并成一份。
 *
 * `meta` 取第一份（调用方只在全量失败时合并，那时 meta 也无意义）；`summary`
 * 与 `years` 从合并后的贡献重算，任何消费者读到的都是一致聚合；`timeMetrics`
 * 丢弃（没有渲染者）。纯函数：输入不被修改。
 */
export function mergeGraphPayloads(payloads: unknown[]): unknown {
  const byDate = new Map<string, ContributionShape>()
  const years = new Map<string, { year: string; totalTokens: number; totalCost: number; start: string; end: string }>()
  let meta: unknown = null

  for (const payload of payloads) {
    const root = asRecord(payload)
    if (!root) continue
    if (meta == null) meta = root.meta
    const contributions = Array.isArray(root.contributions) ? root.contributions : []
    for (const raw of contributions) {
      const rec = asRecord(raw)
      if (!rec) continue
      const date = str(rec.date)
      if (!date) continue
      let hit = byDate.get(date)
      if (!hit) {
        hit = { date, totals: {}, tokenBreakdown: {}, clients: [], intensity: 0, activeTimeMs: 0 }
        byDate.set(date, hit)
      }
      addNumericFields(hit.totals, rec.totals)
      addNumericFields(hit.tokenBreakdown, rec.tokenBreakdown)
      if (Array.isArray(rec.clients)) {
        for (const entry of rec.clients) {
          const clientEntry = asRecord(entry)
          if (clientEntry) hit.clients.push(clientEntry as unknown as ClientEntryShape)
        }
      }
      hit.intensity += num(rec.intensity)
      hit.activeTimeMs += num(rec.activeTimeMs)

      const year = date.slice(0, 4)
      let row = years.get(year)
      if (!row) {
        row = { year, totalTokens: 0, totalCost: 0, start: date, end: date }
        years.set(year, row)
      }
      const totals = asRecord(rec.totals)
      row.totalTokens += num(totals?.tokens)
      row.totalCost += num(totals?.cost)
      if (date < row.start) row.start = date
      if (date > row.end) row.end = date
    }
  }

  const contributionList = [...byDate.values()].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : 0
  )
  const clients = new Set<string>()
  const models = new Set<string>()
  let totalTokens = 0
  let totalCost = 0
  let maxCostInSingleDay = 0
  for (const contribution of contributionList) {
    totalTokens += num(contribution.totals.tokens)
    totalCost += num(contribution.totals.cost)
    maxCostInSingleDay = Math.max(maxCostInSingleDay, num(contribution.totals.cost))
    for (const entry of contribution.clients) {
      if (entry.client) clients.add(entry.client)
      if (entry.modelId) models.add(entry.modelId)
    }
  }
  const days = contributionList.length
  const summary = {
    totalTokens,
    totalCost,
    totalDays: days,
    activeDays: days,
    averagePerDay: days > 0 ? totalCost / days : 0,
    maxCostInSingleDay,
    clients: [...clients].sort(),
    models: [...models].sort()
  }
  const yearRows = [...years.values()].sort((a, b) => (a.year < b.year ? -1 : 1))

  return { meta, summary, years: yearRows, contributions: contributionList }
}

/**
 * 任一份贡献里是否存在该 client id 的条目。
 *
 * 防重复计数：tokscale 原生开始报告某个客户端后，主进程自己合成的同一客户端
 * payload 必须整体丢弃，而不是并排合并。
 */
export function hasClientEntries(payload: unknown, clientId: string): boolean {
  const root = asRecord(payload)
  if (!root) return false
  const contributions = Array.isArray(root.contributions) ? root.contributions : []
  for (const raw of contributions) {
    const rec = asRecord(raw)
    if (!rec) continue
    const clients = Array.isArray(rec.clients) ? rec.clients : []
    for (const entry of clients) {
      if (str(asRecord(entry)?.client) === clientId) return true
    }
  }
  return false
}

// ===== graph → 视图模型 =====

interface GraphEntry {
  client?: string
  modelId?: string
  providerId?: string
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  cost?: number
  messages?: number
  credits?: number
  priced?: boolean
}

interface GraphContribution {
  date: string
  totals?: { tokens?: number; cost?: number; messages?: number; credits?: number }
  tokenBreakdown?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  activeTimeMs?: number
  clients?: GraphEntry[]
}

function entryPeriod(entry: GraphEntry): AgentPeriodVM {
  const input = num(entry.tokens?.input)
  const output = num(entry.tokens?.output)
  const cacheRead = num(entry.tokens?.cacheRead)
  const cacheWrite = num(entry.tokens?.cacheWrite)
  return {
    tokens: input + output + cacheRead + cacheWrite,
    input,
    output,
    cacheRead,
    cacheWrite,
    costUsd: num(entry.cost),
    messages: num(entry.messages),
    credits: num(entry.credits)
  }
}

function dayPeriod(contribution: GraphContribution): AgentPeriodVM {
  const breakdown = contribution.tokenBreakdown
  const input = num(breakdown?.input)
  const output = num(breakdown?.output)
  const cacheRead = num(breakdown?.cacheRead)
  const cacheWrite = num(breakdown?.cacheWrite)
  return {
    tokens: input + output + cacheRead + cacheWrite,
    input,
    output,
    cacheRead,
    cacheWrite,
    costUsd: num(contribution.totals?.cost),
    messages: num(contribution.totals?.messages),
    credits: num(contribution.totals?.credits)
  }
}

function emptySummary(error: string | null, skipped: string[] | null, details?: Record<string, string>): LocalUsageSummary {
  return {
    ...EMPTY_LOCAL_USAGE,
    clients: AGENT_CLIENTS.map((client) => ({
      client,
      exists: false,
      today: zeroPeriod(),
      month: zeroPeriod(),
      allTime: zeroPeriod(),
      models: []
    })),
    skippedClients: skipped,
    ...(details ? { skippedDetails: details } : {}),
    error
  }
}

/**
 * 把 `TokScanResult`（一份或多份合并后的 graph）聚合成视图模型。永不抛错：
 * 畸形输入退回「空但类型正确」的视图，UI 因此可以渲染诚实的空态/错误态。
 *
 * `now` 显式注入（测试固定日期）；不传取当前时刻。桶锚定**真实本地日期**，
 * 而不是「最后一行」：数据截止到昨天的面板今日必须显示 0，而不是把昨天改名成今天。
 */
export function parseTokscaleGraph(raw: unknown, now: number = Date.now()): LocalUsageSummary {
  const root = asRecord(raw)
  if (!root) return emptySummary(null, null)

  const skippedClients = Array.isArray(root.skippedClients)
    ? root.skippedClients.filter((value): value is string => typeof value === 'string')
    : null
  const skippedDetailsRaw = asRecord(root.skippedDetails)
  const skippedDetails = skippedDetailsRaw
    ? Object.fromEntries(
        Object.entries(skippedDetailsRaw).filter(
          (pair): pair is [string, string] => typeof pair[1] === 'string'
        )
      )
    : undefined
  const scanError = typeof root.error === 'string' && root.error ? root.error : null
  const daily = asRecord(root.daily) ?? {}

  const contributions: GraphContribution[] = (
    (Array.isArray(daily.contributions) ? daily.contributions : [])
      .map((value) => asRecord(value))
      .filter(
        (value): value is Record<string, unknown> =>
          value !== null && typeof value.date === 'string' && value.date.length >= 10
      ) as unknown as GraphContribution[]
  ).sort((a, b) => (str(a.date) < str(b.date) ? -1 : str(a.date) > str(b.date) ? 1 : 0))

  if (contributions.length === 0) {
    return emptySummary(scanError ?? EMPTY_SCAN_REASON, skippedClients, skippedDetails)
  }

  const today = dayKey(now)
  const monthPrefix = today.slice(0, 7)

  const todayByClient = new Map<string, AgentPeriodVM>()
  const monthByClient = new Map<string, AgentPeriodVM>()
  const allByClient = new Map<string, AgentPeriodVM>()
  const modelsByClient = new Map<string, Map<string, { today: AgentPeriodVM; month: AgentPeriodVM; allTime: AgentPeriodVM }>>()
  const todayByModel = new Map<string, AgentPeriodVM>()
  const monthByModel = new Map<string, AgentPeriodVM>()
  const todayModelPriced = new Map<string, boolean>()
  const monthModelPriced = new Map<string, boolean>()

  let todayTotal = zeroPeriod()
  let monthTotal = zeroPeriod()
  let allTimeTotal = zeroPeriod()
  let otherToday = zeroPeriod()
  let otherMonth = zeroPeriod()
  let otherAll = zeroPeriod()

  const add = (map: Map<string, AgentPeriodVM>, key: string, period: AgentPeriodVM): void => {
    map.set(key, addPeriod(map.get(key) ?? zeroPeriod(), period))
  }

  const addModel = (
    owner: string,
    model: string,
    period: AgentPeriodVM,
    flags: { today: boolean; month: boolean }
  ): void => {
    let perClient = modelsByClient.get(owner)
    if (!perClient) {
      perClient = new Map()
      modelsByClient.set(owner, perClient)
    }
    const row = perClient.get(model) ?? { today: zeroPeriod(), month: zeroPeriod(), allTime: zeroPeriod() }
    row.allTime = addPeriod(row.allTime, period)
    if (flags.month) row.month = addPeriod(row.month, period)
    if (flags.today) row.today = addPeriod(row.today, period)
    perClient.set(model, row)
  }

  for (const contribution of contributions) {
    const date = str(contribution.date)
    const isToday = date === today
    const isMonthDay = date.startsWith(monthPrefix)
    const dayP = dayPeriod(contribution)

    allTimeTotal = addPeriod(allTimeTotal, dayP)
    if (isMonthDay) monthTotal = addPeriod(monthTotal, dayP)
    if (isToday) todayTotal = addPeriod(todayTotal, dayP)

    let dayFromClients = zeroPeriod()
    for (const entry of Array.isArray(contribution.clients) ? contribution.clients : []) {
      const period = entryPeriod(entry)
      dayFromClients = addPeriod(dayFromClients, period)
      const owner = str(entry.client)
      const model = str(entry.modelId)
      const provider = str(entry.providerId)
      if (!owner) {
        otherAll = addPeriod(otherAll, period)
        if (isMonthDay) otherMonth = addPeriod(otherMonth, period)
        if (isToday) otherToday = addPeriod(otherToday, period)
        continue
      }
      add(allByClient, owner, period)
      if (isToday) add(todayByClient, owner, period)
      if (isMonthDay) {
        add(monthByClient, owner, period)
        if (model) add(monthByModel, model, period)
      }
      if (model) {
        if (isToday) add(todayByModel, model, period)
        if (entry.priced === true) {
          if (isToday) todayModelPriced.set(model, true)
          if (isMonthDay) monthModelPriced.set(model, true)
        }
        addModel(owner, model, period, { today: isToday, month: isMonthDay })
      }
      void provider
    }
    // 今日桶：未分类差额 = 当日总量 − 各客户端条目之和（合成行只进 totals）
    if (isToday) {
      const gap = subtractPeriod(dayP, dayFromClients)
      otherToday = addPeriod(otherToday, gap)
      otherMonth = addPeriod(otherMonth, gap)
      otherAll = addPeriod(otherAll, gap)
    }
  }

  const clients: AgentRowVM[] = AGENT_CLIENTS.map((client) => {
    const todayP = todayByClient.get(client) ?? zeroPeriod()
    const monthP = monthByClient.get(client) ?? zeroPeriod()
    const allP = allByClient.get(client) ?? zeroPeriod()
    const models: AgentModelVM[] = [...(modelsByClient.get(client) ?? new Map()).entries()]
      .map(([model, row]) => ({ model, today: row.today, month: row.month, allTime: row.allTime }))
      .sort((a, b) => b.allTime.tokens - a.allTime.tokens || b.allTime.messages - a.allTime.messages)
    return {
      client,
      exists: hasUsage(todayP) || hasUsage(monthP) || hasUsage(allP),
      today: todayP,
      month: monthP,
      allTime: allP,
      models
    }
  })

  // 按「现在在用」排序：今日 → 本月 → 累计 token，calls 破平局，注册表顺序兜底
  const registryRank = new Map(AGENT_CLIENTS.map((client, index) => [client, index]))
  const windows: Array<(row: AgentRowVM) => AgentPeriodVM> = [
    (row) => row.today,
    (row) => row.month,
    (row) => row.allTime
  ]
  clients.sort((a, b) => {
    for (const pick of windows) {
      const byTokens = pick(b).tokens - pick(a).tokens
      if (byTokens !== 0) return byTokens
      const byCalls = pick(b).messages - pick(a).messages
      if (byCalls !== 0) return byCalls
    }
    return (registryRank.get(a.client) ?? 0) - (registryRank.get(b.client) ?? 0)
  })

  const dailySeries: DayPointVM[] = contributions.map((contribution) => {
    const p = dayPeriod(contribution)
    return {
      day: str(contribution.date),
      label: str(contribution.date).slice(5),
      value: p.tokens,
      input: p.input,
      output: p.output,
      cacheRead: p.cacheRead,
      cacheWrite: p.cacheWrite,
      activeTimeMs: num(contribution.activeTimeMs),
      messages: p.messages,
      credits: p.credits
    }
  })

  // 按模型矩阵：每个模型都拿到整段长度的行，未使用的日子补 0（稀疏行会错位）
  const modelDays = new Map<
    string,
    { input: number[]; cacheRead: number[]; output: number[]; messages: number[]; total: number[] }
  >()
  contributions.forEach((contribution, index) => {
    for (const entry of Array.isArray(contribution.clients) ? contribution.clients : []) {
      const model = str(entry.modelId)
      if (!model) continue
      let row = modelDays.get(model)
      if (!row) {
        row = {
          input: new Array(contributions.length).fill(0),
          cacheRead: new Array(contributions.length).fill(0),
          output: new Array(contributions.length).fill(0),
          messages: new Array(contributions.length).fill(0),
          total: new Array(contributions.length).fill(0)
        }
        modelDays.set(model, row)
      }
      const input = num(entry.tokens?.input)
      const output = num(entry.tokens?.output)
      const cacheRead = num(entry.tokens?.cacheRead)
      const cacheWrite = num(entry.tokens?.cacheWrite)
      row.input[index] += input
      row.cacheRead[index] += cacheRead
      row.output[index] += output
      row.messages[index] += num(entry.messages)
      row.total[index] += input + output + cacheRead + cacheWrite
    }
  })

  const modelDaily: ModelDailySeriesVM[] = [...modelDays.entries()]
    .map(([model, row]) => ({
      model,
      tokens: row.total.reduce((sum, value) => sum + value, 0),
      input: row.input,
      cacheRead: row.cacheRead,
      output: row.output,
      messages: row.messages,
      total: row.total
    }))
    .sort((a, b) => b.tokens - a.tokens)

  const toSlices = (
    map: Map<string, AgentPeriodVM>,
    priced: Map<string, boolean>
  ): CostSliceVM[] =>
    [...map.entries()]
      .map(([label, period]) => ({
        label,
        tokens: period.tokens,
        input: period.input,
        output: period.output,
        cacheRead: period.cacheRead,
        costUsd: period.costUsd,
        priced: priced.get(label) ?? false
      }))
      .sort((a, b) => b.tokens - a.tokens)

  const otherVisible = hasUsage(otherToday) || hasUsage(otherMonth) || hasUsage(otherAll)

  return {
    clients,
    other: otherVisible ? { today: otherToday, month: otherMonth, all: otherAll } : null,
    todayTotal,
    monthTotal,
    allTimeTotal,
    todayByModel: toSlices(todayByModel, todayModelPriced),
    monthByModel: toSlices(monthByModel, monthModelPriced),
    dailySeries,
    modelDaily,
    skippedClients,
    ...(skippedDetails ? { skippedDetails } : {}),
    scannedAt:
      typeof root.scannedAt === 'number' && Number.isFinite(root.scannedAt) ? root.scannedAt : null,
    error: scanError
  }
}

/** 视图模型 → 趋势页需要的 `UsageLocalTrendData`（结构等价，直接传） */
export function toLocalTrendData(summary: LocalUsageSummary): UsageLocalTrendData {
  return {
    dailySeries: summary.dailySeries,
    modelDaily: summary.modelDaily,
    allTimeTotal: summary.allTimeTotal,
    archive: []
  }
}

/** 有数据的客户端行（卡片只渲染这些） */
export function detectedClients(summary: LocalUsageSummary): AgentRowVM[] {
  return summary.clients.filter((row) => row.exists)
}

/** 全部 33 家注册表里检测到数据的客户端数量（空态判断用） */
export function detectedClientCount(summary: LocalUsageSummary): number {
  return summary.clients.reduce((count, row) => count + (row.exists ? 1 : 0), 0)
}
