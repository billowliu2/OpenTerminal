import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

import { asRecord, buildGraphPayload, localDay, num, str, type LocalUsageRecord } from './payload'

/**
 * DeepSeek Harness（`dsh`）本地用量读取器。
 *
 * tokscale 的 DSH 读取器是 fail-closed 的：一条解析不了的事件就丢弃整份
 * transcript（实测一份 21 MB 会话因此整份归零），所以 `dsh` 不再交给 CLI，
 * 由这里直接读。
 *
 * 存储：`<root>/sessions/<project>/<session>/session[.vN].jsonl[.zstd]`，
 * 同一会话目录可能留着多个版本 + 硬链别名，只读版本号最高的那份。
 * 计费事件：`assistant/message`、`assistant/attempt`、`compaction/summary`，
 * 带 `data.usage = { inputTokens, outputTokens, cacheReadTokens, totalTokens }`。
 * fork 复制来的前缀由 `session/end-seed`（`data.inherited: true`）或旧布局的
 * `header.seedLength` 标出，一律跳过。
 *
 * 应用删/归档的会话只剩自己的用量插件记录
 * （`<root>/storages/dsh-app-plugin-usage/usage.jsonl`），两份按事件合并：
 * transcript 认得的事件（计数、继承、被后快照覆盖）已被认领，插件里未认领的
 * 行才是丢失的历史。
 *
 * `.jsonl.zstd` 是追加写拼接的多帧，Node 的 zstd 解码器只解第一帧，所以按帧
 * 魔数切分逐帧解，坏帧跳过而不是作废整份。
 *
 * 隐私：只读计数、模型/供应商 id 与时间戳。
 */

const CLIENT_ID = 'dsh'
const VENDOR_PROVIDER = 'dsh'
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const MAX_WALK_DEPTH = 4
const MAX_FILE_BYTES = 256 * 1024 * 1024
const MAX_STORE_BYTES = 64 * 1024 * 1024
const MAX_FRAME_RETRY = 4
const MAX_FRAME_OUTPUT_BYTES = 64 * 1024 * 1024

export interface ParsedTranscript {
  records: UsageRecord[]
  /** 这份 transcript 能认领的 `sessionId#seq`（计数 / 继承 / 被后快照覆盖） */
  claimedKeys: string[]
}

interface UsageRecord {
  key: string
  identity: string
  tsMs: number
  providerId: string
  modelId: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** `channel/model` → provider + model；model 只留路由前缀后的短尾 */
function splitModel(provider: string, model: string): { providerId: string; modelId: string } {
  const providerId = provider.trim() || VENDOR_PROVIDER
  const slash = model.lastIndexOf('/')
  const modelId = slash >= 0 ? model.slice(slash + 1) : model
  return { providerId, modelId: modelId || 'unknown' }
}

/** 解一份追加写的 zstd transcript：所有拼接帧按顺序解出来 */
export function decodeZstdFrames(raw: Buffer): { text: string; droppedFrames: number } {
  const offsets: number[] = []
  let at = 0
  while ((at = raw.indexOf(ZSTD_MAGIC, at)) !== -1) {
    offsets.push(at)
    at += ZSTD_MAGIC.length
  }
  if (offsets.length === 0) return { text: '', droppedFrames: raw.length > 0 ? 1 : 0 }
  if (offsets[0] !== 0) offsets.unshift(0)

  const parts: Buffer[] = []
  let droppedFrames = 0
  let index = 0
  while (index < offsets.length) {
    let next = index + 1
    let decoded: Buffer | null = null
    while (next <= offsets.length && next - index <= MAX_FRAME_RETRY) {
      const slice = raw.subarray(offsets[index], next < offsets.length ? offsets[next] : raw.length)
      try {
        decoded = zstdDecompressSync(slice, { maxOutputLength: MAX_FRAME_OUTPUT_BYTES })
        break
      } catch {
        next++
      }
    }
    if (decoded) {
      parts.push(decoded)
      index = next
    } else {
      droppedFrames++
      index++
    }
  }
  return { text: Buffer.concat(parts).toString('utf8'), droppedFrames }
}

/**
 * 解析一份 transcript。永不抛错：坏行跳过，缺 header 只是没有 seed 边界。
 * `claimedKeys` 只在真正能交代该事件时才认领，否则插件的行仍可补上。
 */
export function parseDshTranscript(text: string, sessionId = ''): ParsedTranscript {
  const records: UsageRecord[] = []
  const byIdentity = new Map<string, number>()
  const lines: Record<string, unknown>[] = []

  let seedLength = 0
  let headerRead = false
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const entry = asRecord(parsed)
    if (!entry) continue
    lines.push(entry)
    if (!headerRead) {
      headerRead = true
      if (str(entry.type) === 'session') seedLength = num(entry.seedLength)
    }
    if (str(entry.type) === 'session/end-seed' && asRecord(entry.data)?.inherited === true) {
      seedLength = num(entry.seq)
    }
  }

  const claimedKeys: string[] = []
  const pendingStubs: Array<{ key: string; identity: string }> = []
  for (const entry of lines) {
    const type = str(entry.type)
    if (type !== 'assistant/message' && type !== 'assistant/attempt' && type !== 'compaction/summary') continue

    const seq = num(entry.seq)
    const key = `${sessionId}#${seq}`
    if (seedLength > 0 && seq < seedLength) {
      claimedKeys.push(key)
      continue
    }

    const data = asRecord(entry.data)
    const message = asRecord(data?.message)
    const messageId = str(message?.id)
    const identity = messageId ? `id:${messageId}` : ''

    const usage = asRecord(data?.usage)
    if (!usage) {
      if (identity) pendingStubs.push({ key, identity })
      continue
    }
    const input = num(usage.inputTokens)
    const output = num(usage.outputTokens)
    const cacheRead = num(usage.cacheReadTokens)
    const cacheWrite = num(usage.cacheWriteTokens)
    const tsMs = num(entry.time)
    if (input + output + cacheRead + cacheWrite === 0 || tsMs <= 0) {
      if (identity) pendingStubs.push({ key, identity })
      continue
    }

    // assistant 消息在 `data.message.source` 里报通道；compaction summary 直接
    // 挂在 `data` 上（它也是一次计费的供应商调用）
    const messageSource = asRecord(message?.source)
    const providerRaw = str(messageSource?.provider) || str(data?.provider)
    const modelRaw = str(messageSource?.model) || str(data?.model)
    const { providerId, modelId } = splitModel(providerRaw, modelRaw)
    claimedKeys.push(key)
    const recordKey = identity || key
    const record: UsageRecord = { key, identity, tsMs, providerId, modelId, input, output, cacheRead, cacheWrite }
    const previous = byIdentity.get(recordKey)
    if (previous === undefined) {
      byIdentity.set(recordKey, records.length)
      records.push(record)
    } else {
      records[previous] = record
    }
  }

  for (const stub of pendingStubs) {
    if (byIdentity.has(stub.identity)) claimedKeys.push(stub.key)
  }

  return { records, claimedKeys }
}

interface SessionFile {
  path: string
  version: number
}

async function collectSessionFiles(
  dir: string,
  depth = 0,
  out: Map<string, SessionFile> = new Map()
): Promise<Map<string, SessionFile>> {
  if (depth > MAX_WALK_DEPTH) return out
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectSessionFiles(path, depth + 1, out)
      continue
    }
    const match = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(entry.name)
    if (!match || !entry.isFile()) continue
    const version = match[1] ? Number(match[1]) : 0
    const existing = out.get(dir)
    if (!existing || version > existing.version) out.set(dir, { path, version })
  }
  return out
}

async function readTranscriptText(path: string): Promise<string | null> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) return null
    const raw = await readFile(path)
    return path.endsWith('.zstd') ? decodeZstdFrames(raw).text : raw.toString('utf8')
  } catch {
    return null
  }
}

/** 应用自己的用量插件留下的行（应用删掉的会话唯一的存证），按 session 分组 */
async function readPluginRows(root: string): Promise<Map<string, UsageRecord[]>> {
  const out = new Map<string, UsageRecord[]>()
  const path = join(root, 'storages', 'dsh-app-plugin-usage', 'usage.jsonl')
  let text: string
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size === 0 || info.size > MAX_STORE_BYTES) return out
    text = await readFile(path, 'utf8')
  } catch {
    return out
  }
  const seen = new Set<string>()
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let row: Record<string, unknown> | null
    try {
      row = asRecord(JSON.parse(trimmed))
    } catch {
      continue
    }
    if (!row) continue
    const sessionId = str(row.sessionId)
    const seq = num(row.seq)
    const tsMs = num(row.time)
    const input = num(row.inputTokens)
    const output = num(row.outputTokens)
    const cacheRead = num(row.cacheReadTokens)
    const cacheWrite = num(row.cacheWriteTokens)
    if (!sessionId || seq <= 0 || tsMs <= 0) continue
    if (input + output + cacheRead + cacheWrite === 0) continue
    const { providerId, modelId } = splitModel(str(row.provider), str(row.model))
    const key = `${sessionId}#${seq}`
    if (seen.has(key)) continue
    seen.add(key)
    const record: UsageRecord = { key, identity: key, tsMs, providerId, modelId, input, output, cacheRead, cacheWrite }
    const list = out.get(sessionId)
    if (list) list.push(record)
    else out.set(sessionId, [record])
  }
  return out
}

/**
 * 读 DSH 的本地用量。`home` 是用户主目录；`DSH_HOME` 覆盖根（与 DSH 自己一致）。
 * transcript 与插件存储按事件合并：transcript 认得的事件已被认领，插件只补
 * 未被认领的行 —— 两个方向都诚实（插件不能复活已计数事件，只有插件记得的
 * 事件也不会因为 transcript 恰好可读而丢失）。
 */
export async function readDshUsage(home: string): Promise<unknown | null> {
  try {
    const root = process.env.DSH_HOME?.trim() || join(home, '.dsh')
    const files = await collectSessionFiles(join(root, 'sessions'))
    const pluginRows = await readPluginRows(root)
    const records: UsageRecord[] = []
    // 两个命名空间刻意分开：插件行按 `sessionId#seq`，transcript 去重按消息 id
    const claimedEventKeys = new Set<string>()
    const seenMessageIds = new Set<string>()

    for (const [dir, file] of files) {
      const text = await readTranscriptText(file.path)
      if (text == null) continue
      const parsed = parseDshTranscript(text, basename(dir))
      for (const key of parsed.claimedKeys) claimedEventKeys.add(key)
      for (const record of parsed.records) {
        if (record.identity) {
          if (seenMessageIds.has(record.identity)) continue
          seenMessageIds.add(record.identity)
        }
        claimedEventKeys.add(record.key)
        records.push(record)
      }
    }

    for (const rows of pluginRows.values()) {
      for (const record of rows) {
        if (claimedEventKeys.has(record.key)) continue
        claimedEventKeys.add(record.key)
        records.push(record)
      }
    }

    const mapped: LocalUsageRecord[] = records.map((record) => ({
      client: CLIENT_ID,
      date: localDay(record.tsMs),
      modelId: record.modelId,
      providerId: record.providerId,
      input: record.input,
      output: record.output,
      cacheRead: record.cacheRead,
      cacheWrite: record.cacheWrite
    }))
    return mapped.length > 0 ? buildGraphPayload(mapped) : null
  } catch {
    return null
  }
}
