import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { asRecord, buildGraphPayload, localDay, num, numFrom, str, type LocalUsageRecord } from './payload'

/**
 * Cindy（`cindy` / `cindy-global`）本地用量读取器。
 *
 * Cindy 在自己的 agent home 上跑 Pi：`<Cindy userData>/pi-agent-home`，而不是
 * `~/.pi`；tokscale 的 `pi` 客户端只扫 `~/.pi`，所以 Cindy 用户的用量永远进不了
 * 面板。这里直接读它的 agent home。
 *
 * 两个构建各占一个 userData 目录（`Cindy` 国内版、`CindyGlobal` 国际版），各
 * 喂一行；从国内版迁移过去的会话在两个 home 里重放同一批 entry id，按 entry id
 * 跨构建去重（一次生成只算一次）。
 *
 * 记录形状（Pi 的口径）：
 *   - `message` 条目且 `message.role === 'assistant'`，带
 *     `{ input, output, cacheRead, cacheWrite, cost.total }`
 *   - `usage` 条目（缓存预热）带同样的对象
 *   - `compaction` / `branch_summary` 带总结生成的用量，自身不记模型 → 归到
 *     同一 transcript 里最后一个作答的模型
 * transcript 的第一行必须是 Pi 的 `session` header，否则不是会话（agent home
 * 里其它 `.jsonl` 不是用量）。
 *
 * 读取是整份读 + 按 size/mtime 缓存解析结果：扫描是按需触发（手动刷新 /
 * 首次打开），重复扫描只付一次 stat；首次扫描要解析几百 MB，与参考实现一致。
 *
 * 隐私：只读计数、成本、模型/供应商 id 与时间戳，正文从不解析。
 */

const DOMESTIC_CLIENT_ID = 'cindy'
const INTERNATIONAL_CLIENT_ID = 'cindy-global'
const VENDOR_PROVIDER = 'cindy'
const KNOWN_USER_DATA_DIRS: ReadonlyArray<readonly [name: string, client: string]> = [
  ['Cindy', DOMESTIC_CLIENT_ID],
  ['CindyGlobal', INTERNATIONAL_CLIENT_ID]
]
const USER_DATA_PREFIX = /^cindy/i
const AGENT_HOME = 'pi-agent-home'
const MAX_WALK_DEPTH = 8
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_CACHED_FILES = 4096

const VENDOR_PROVIDER_ALIASES: Record<string, string> = {
  moonshotai: 'moonshot',
  'z-ai': 'zhipu'
}
const ROUTING_PREFIXES = new Set(['auto'])

function normalizeProvider(raw: string): string {
  const stripped = raw.replace(/^custom_provider:/, '').trim()
  if (!stripped) return VENDOR_PROVIDER
  if (stripped === 'openai-codex' || stripped === 'chatgpt') return 'openai'
  return VENDOR_PROVIDER_ALIASES[stripped] ?? stripped
}

function splitVendorModel(model: string, provider: string): { providerId: string; modelId: string } {
  const slash = model.indexOf('/')
  if (slash <= 0) return { providerId: normalizeProvider(provider), modelId: model }
  const prefix = model.slice(0, slash).trim()
  const vendor = prefix && !ROUTING_PREFIXES.has(prefix.toLowerCase())
  return {
    providerId: vendor ? (VENDOR_PROVIDER_ALIASES[prefix] ?? prefix) : normalizeProvider(provider),
    modelId: model.slice(slash + 1)
  }
}

interface Counters {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUsd: number
}

function readUsage(raw: unknown): Counters | null {
  const usage = asRecord(raw)
  if (!usage) return null
  const input = numFrom(usage, 'input', 'input_tokens', 'inputTokens')
  const output = numFrom(usage, 'output', 'output_tokens', 'outputTokens')
  const cacheRead = numFrom(usage, 'cacheRead', 'cache_read', 'cache_read_tokens', 'cacheReadInputTokens')
  const cacheWrite = numFrom(usage, 'cacheWrite', 'cache_write', 'cache_write_tokens', 'cacheCreationInputTokens')
  const cost = asRecord(usage.cost)
  const costUsd = cost ? numFrom(cost, 'total', 'totalUsd') : numFrom(usage, 'cost', 'costUsd')
  if (input + output + cacheRead + cacheWrite === 0) return null
  return { input, output, cacheRead, cacheWrite, costUsd }
}

function entryTsMs(entry: Record<string, unknown>, message: Record<string, unknown> | null): number {
  const messageTs = num(message?.timestamp)
  if (messageTs > 0) return messageTs
  const raw = entry.timestamp
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

interface TranscriptRecord extends Counters {
  key: string
  tsMs: number
  providerId: string
  modelId: string
}

/**
 * 解析一份完整的 Pi 会话 transcript。第一行不是 `session` header 返回 null。
 * 导出供单元测试；生产调用者只有 {@link readCindyUsage}。
 */
export function parseSessionTranscript(text: string, source = ''): TranscriptRecord[] | null {
  const lines = text.split('\n')
  let header: Record<string, unknown> | null = null
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      header = asRecord(JSON.parse(trimmed))
    } catch {
      header = null
    }
    break
  }
  if (!header || str(header.type) !== 'session') return null

  const records: TranscriptRecord[] = []
  let lastModel = ''
  let lastProvider = ''
  lines.forEach((line, index) => {
    const trimmed = line.trim()
    if (!trimmed) return
    if (!trimmed.includes('"usage"') && !trimmed.includes('"model_change"')) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    const entry = asRecord(parsed)
    if (!entry) return
    const type = str(entry.type)
    const key = str(entry.id) || `${source}:line:${index}`

    if (type === 'model_change') {
      const model = str(entry.modelId) || str(entry.model)
      if (model) lastModel = model
      const provider = str(entry.provider)
      if (provider) lastProvider = provider
      return
    }

    if (type === 'message') {
      const message = asRecord(entry.message)
      if (!message || str(message.role) !== 'assistant') return
      const counters = readUsage(message.usage)
      if (!counters) return
      const model = str(message.model)
      const provider = str(message.provider)
      if (model) lastModel = model
      if (provider) lastProvider = provider
      const tsMs = entryTsMs(entry, message)
      if (tsMs <= 0) return
      records.push({ key, tsMs, providerId: lastProvider, modelId: lastModel || 'unknown', ...counters })
      return
    }

    if (type === 'usage' || type === 'compaction' || type === 'branch_summary') {
      const counters = readUsage(entry.usage)
      if (!counters) return
      const model = str(entry.model) || lastModel
      const provider = str(entry.provider) || lastProvider
      const tsMs = entryTsMs(entry, null)
      if (tsMs <= 0) return
      records.push({ key, tsMs, providerId: provider, modelId: model || 'unknown', ...counters })
    }
  })
  return records
}

/** 会话文件（agent home 下全部 `.jsonl`，跳过包缓存） */
async function collectSessionFiles(root: string, depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH) return out
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      await collectSessionFiles(join(root, entry.name), depth + 1, out)
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(join(root, entry.name))
    }
  }
  return out
}

/** 解析结果缓存：size/mtime 未变就直接复用（重复扫描只付一次 stat） */
const fileCache = new Map<string, { size: number; mtimeMs: number; records: TranscriptRecord[] | null }>()

/** 测试用：清空缓存 */
export function resetCindyUsageCache(): void {
  fileCache.clear()
}

async function readTranscriptFile(path: string): Promise<TranscriptRecord[] | null> {
  let info
  try {
    info = await stat(path)
  } catch {
    fileCache.delete(path)
    return null
  }
  if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) return null
  const cached = fileCache.get(path)
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.records
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return null
  }
  const records = parseSessionTranscript(text, path)
  if (fileCache.size >= MAX_CACHED_FILES) fileCache.clear()
  fileCache.set(path, { size: info.size, mtimeMs: info.mtimeMs, records })
  return records
}

/** 一个已安装构建：它喂的那一行与要走的 agent home */
export interface CindyBuild {
  client: string
  agentHome: string
}

/**
 * 按 userData 目录名前缀发现已安装的构建（国际版是后加的，硬编码会漏掉改名
 * 或新增的构建）；一个都列不出时退回已知表。
 */
export async function cindyBuilds(appDataRoot: string): Promise<CindyBuild[]> {
  const known = new Map(KNOWN_USER_DATA_DIRS.map(([name, client]) => [name.toLowerCase(), client]))
  let names: string[] = []
  try {
    const entries = await readdir(appDataRoot, { withFileTypes: true })
    names = entries.filter((entry) => entry.isDirectory() && USER_DATA_PREFIX.test(entry.name)).map((e) => e.name)
  } catch {
    names = []
  }
  const dirs = names.length > 0 ? names : KNOWN_USER_DATA_DIRS.map(([name]) => name)
  return [...new Set(dirs)].sort().map((name) => ({
    client: known.get(name.toLowerCase()) ?? DOMESTIC_CLIENT_ID,
    agentHome: join(appDataRoot, name, AGENT_HOME)
  }))
}

/**
 * 读 Cindy 的用量。`appDataRoot` 生产上取 `app.getPath('appData')`（Windows 是
 * `%APPDATA%`，macOS 是 `~/Library/Application Support`），测试传临时目录。
 * 没有用量（或没装）返回 null。
 */
export async function readCindyUsage(appDataRoot: string): Promise<unknown | null> {
  try {
    const records: LocalUsageRecord[] = []
    // 跨构建共享：迁移过去的会话重放同一批 entry id，只算一次（国内版先走）
    const seen = new Set<string>()
    for (const build of await cindyBuilds(appDataRoot)) {
      for (const file of await collectSessionFiles(build.agentHome)) {
        const parsed = await readTranscriptFile(file)
        if (!parsed) continue
        for (const record of parsed) {
          if (seen.has(record.key)) continue
          seen.add(record.key)
          const { providerId, modelId } = splitVendorModel(record.modelId, record.providerId)
          records.push({
            client: build.client,
            date: localDay(record.tsMs),
            modelId,
            providerId,
            input: record.input,
            output: record.output,
            cacheRead: record.cacheRead,
            cacheWrite: record.cacheWrite,
            cost: record.costUsd
          })
        }
      }
    }
    return records.length > 0 ? buildGraphPayload(records) : null
  } catch {
    return null
  }
}
