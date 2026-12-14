import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { asRecord, buildGraphPayload, localDay, num, numFrom, str, type LocalUsageRecord } from './payload'

/**
 * MiniMax Code（`mcode`）本地用量读取器。
 *
 * tokscale 对 MiniMax Code 只支持 headless 捕获，`tokscale graph --client mcode`
 * 永远是空；这里直接读它自己的会话库并产出 graph 形状的 payload。
 *
 * 布局：`<home>/.minimax/v2/sessions/<YYYY>/<MM>/<DD>/<HH-MM-SS-mmm>-<id>/`
 * 里二选一 —— `ledger.jsonl`（旧，`message.pi_history_appended` 事件内嵌
 * assistant 消息）或 `messages.jsonl`（新，一行一条消息）。`.mavis` 是
 * `.minimax` 的软链，只扫规范路径，避免同一会话计两次。
 *
 * 隐私：只读 token 计数，消息正文从不解析。
 */

const SESSIONS_REL = ['.minimax', 'v2', 'sessions'] as const
const CLIENT_ID = 'mcode'
const VENDOR_PROVIDER = 'minimax'
const MAX_WALK_DEPTH = 6
const MAX_FILE_BYTES = 64 * 1024 * 1024

interface Counters {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** 计数四件套，全零视为没有用量 */
function readCounters(usage: Record<string, unknown>): Counters | null {
  const input = numFrom(usage, 'input', 'input_tokens', 'inputTokens')
  const output = numFrom(usage, 'output', 'output_tokens', 'outputTokens')
  const cacheRead = numFrom(usage, 'cacheRead', 'cache_read', 'cache_read_tokens', 'cacheReadTokens')
  const cacheWrite = numFrom(usage, 'cacheWrite', 'cache_write', 'cache_write_tokens', 'cacheWriteTokens')
  if (input + output + cacheRead + cacheWrite === 0) return null
  return { input, output, cacheRead, cacheWrite }
}

/** 去掉 `custom_provider:` 前缀；MiniMax 的内部通道都归到 minimax */
function normalizeProvider(raw: string): string {
  const stripped = raw.replace(/^custom_provider:/, '').trim()
  if (!stripped) return VENDOR_PROVIDER
  return /^minimax(?:[_-]|$)/i.test(stripped) ? VENDOR_PROVIDER : stripped
}

interface RawRecord extends Counters {
  tsMs: number
  modelId: string
  providerId: string
}

function pushRecord(
  out: RawRecord[],
  seen: Set<string>,
  key: string,
  message: Record<string, unknown>,
  event: Record<string, unknown>,
  counters: Counters
): void {
  if (seen.has(key)) return
  seen.add(key)
  const model = str(message.model) || 'unknown'
  const slash = model.indexOf('/')
  out.push({
    tsMs: num(message.timestamp) || num(event.createdAtMs),
    modelId: slash > 0 ? model.slice(slash + 1) : model,
    providerId: normalizeProvider(str(message.provider) || (slash > 0 ? model.slice(0, slash) : '')),
    ...counters
  })
}

function readLedger(text: string, sessionKey: string, out: RawRecord[], seen: Set<string>): void {
  for (const line of text.split('\n')) {
    if (!line.includes('"message.pi_history_appended"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue // 追加写入被截断的尾行
    }
    const event = asRecord(parsed)
    if (!event || event.kind !== 'message.pi_history_appended') continue
    for (const raw of Array.isArray(event.messages) ? event.messages : []) {
      const message = asRecord(raw)
      if (!message || message.role !== 'assistant') continue
      const usage = asRecord(message.usage)
      if (!usage) continue
      const counters = readCounters(usage)
      if (!counters) continue
      pushRecord(
        out,
        seen,
        `${sessionKey}:${str(message.responseId) || num(message.timestamp)}`,
        message,
        event,
        counters
      )
    }
  }
}

function readMessages(text: string, sessionKey: string, out: RawRecord[], seen: Set<string>): void {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const event = asRecord(parsed)
    const message = event ? asRecord(event.message) : null
    if (!event || !message || message.role !== 'assistant') continue
    const usage = asRecord(message.usage)
    if (!usage) continue
    const counters = readCounters(usage)
    if (!counters) continue
    pushRecord(out, seen, `${sessionKey}:${str(event.message_id) || str(event.turn_id)}`, message, event, counters)
  }
}

/** 会话目录（含用量载体的叶子），限制递归深度 */
async function collectSessionDirs(root: string, depth = 0): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH) return []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const names = new Set(entries.map((entry) => entry.name))
  if (names.has('ledger.jsonl') || names.has('messages.jsonl')) return [root]
  const dirs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    dirs.push(...(await collectSessionDirs(join(root, entry.name), depth + 1)))
  }
  return dirs
}

async function readTextIfSane(path: string): Promise<string | null> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) return null
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/** 收集一个会话根下的记录 */
async function collectRecords(root: string): Promise<RawRecord[]> {
  const records: RawRecord[] = []
  const seen = new Set<string>()
  for (const dir of await collectSessionDirs(root)) {
    const ledger = await readTextIfSane(join(dir, 'ledger.jsonl'))
    if (ledger != null) {
      readLedger(ledger, dir, records, seen)
      continue
    }
    const messages = await readTextIfSane(join(dir, 'messages.jsonl'))
    if (messages != null) readMessages(messages, dir, records, seen)
  }
  return records
}

/**
 * 读 MiniMax Code 的本地用量，返回 graph 形状的 payload；没有用量返回 null。
 * 最佳努力：目录缺失、文件被重写中的读失败都只影响本次扫描。
 */
export async function readMiniMaxCodeUsage(home: string): Promise<unknown | null> {
  try {
    const roots = [join(home, ...SESSIONS_REL), join(home, '.mavis', 'v2', 'sessions')]
    let raw: RawRecord[] = []
    for (const root of roots) {
      raw = await collectRecords(root)
      if (raw.length > 0) break
    }
    const records: LocalUsageRecord[] = raw
      .filter((record) => record.tsMs > 0)
      .map((record) => ({
        client: CLIENT_ID,
        date: localDay(record.tsMs),
        modelId: record.modelId,
        providerId: record.providerId,
        input: record.input,
        output: record.output,
        cacheRead: record.cacheRead,
        cacheWrite: record.cacheWrite
      }))
    return records.length > 0 ? buildGraphPayload(records) : null
  } catch {
    return null
  }
}
