import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { buildGraphPayload, localDay, type LocalUsageRecord } from './payload'

/**
 * Antigravity 本地用量读取器（`antigravity-ide` / `antigravity` /
 * `antigravity-cli` 各一行）。
 *
 * tokscale 自带的 Antigravity 读取器只覆盖 `~/.gemini/antigravity-cli/`，IDE 与
 * 2.0 应用把会话存在别处；三个根各自成行，与三张订阅卡对齐。
 *
 * 布局：`<home>/.gemini/<root>/conversations/<conversationId>.db`，每个会话一个
 * SQLite 库，`gen_metadata` 表一行一次模型生成，`data` 是无标注的 protobuf。
 * 字段号来自 agent 自己的描述符，并与两个独立实现交叉核对：
 *
 *   gen_metadata.data
 *     #1  chatModel
 *           #4  usage
 *                 #1  固定 system-prompt tokens（计费输入）
 *                 #2  新处理的（未缓存）输入 tokens
 *                 #3  输出总量 —— 必须等于 #9 + #10
 *                 #5  缓存读 tokens
 *                 #9  可见输出 tokens
 *                 #10 思考 tokens
 *                 #11 response id（重试会重复，做去重键）
 *           #19 内部模型 id
 *           #21 展示模型名
 *
 * **生成日期**：2.0 应用与 CLI 都不写每代时间戳，所以按「会话库的最后写入日」
 * 归档整份会话。代价是一个跨多天的长会话全部记在最后写入那天；相比伪造时间戳
 * 或重复计数，这是可解释的近似（面板每次扫描从磁盘重算，不累积，所以不会重复）。
 *
 * 每行都先用存储的输出总量校验（#3 == #9 + #10）；不一致的行丢弃（格式变了），
 * 没有 #3 的行无法校验也丢弃。输入字段的静默改义是无法校验的已知残余风险。
 *
 * 隐私：只读计数、模型名与行顺序，消息正文从不触碰。
 */

const SESSION_ROOTS = [
  { dir: 'antigravity-ide', client: 'antigravity-ide' },
  { dir: 'antigravity', client: 'antigravity' },
  { dir: 'antigravity-cli', client: 'antigravity-cli' }
] as const

/** 一个会话库最多几千代 */
const MAX_DB_BYTES = 512 * 1024 * 1024

interface WireField {
  field: number
  wire: number
  value: number
  bytes?: Buffer
}

/** 解析一段消息的字段；畸形输入返回已读到的部分 */
function readFields(buf: Buffer): WireField[] {
  const out: WireField[] = []
  let i = 0
  while (i < buf.length) {
    let shift = 0
    let tag = 0
    while (i < buf.length) {
      const byte = buf[i++]!
      tag |= (byte & 0x7f) << shift
      shift += 7
      if (!(byte & 0x80)) break
    }
    if (shift > 35 || tag === 0) break
    const field = tag >>> 3
    const wire = tag & 7
    if (wire === 0) {
      let value = 0
      shift = 0
      while (i < buf.length) {
        const byte = buf[i++]!
        value |= (byte & 0x7f) << shift
        shift += 7
        if (!(byte & 0x80)) break
      }
      out.push({ field, wire, value })
    } else if (wire === 2) {
      let len = 0
      shift = 0
      while (i < buf.length) {
        const byte = buf[i++]!
        len |= (byte & 0x7f) << shift
        shift += 7
        if (!(byte & 0x80)) break
      }
      if (len < 0 || i + len > buf.length) break
      out.push({ field, wire, value: len, bytes: buf.subarray(i, i + len) })
      i += len
    } else if (wire === 1) {
      i += 8
    } else if (wire === 5) {
      i += 4
    } else {
      break
    }
  }
  return out
}

function msgField(fields: WireField[], n: number): WireField[] | null {
  const hit = fields.find((f) => f.field === n && f.bytes)
  return hit?.bytes ? readFields(hit.bytes) : null
}

function numField(fields: WireField[], n: number): number {
  const hit = fields.find((f) => f.field === n && f.bytes === undefined)
  return hit ? hit.value : 0
}

function strField(fields: WireField[], n: number): string {
  const hit = fields.find((f) => f.field === n && f.bytes)
  return hit?.bytes ? hit.bytes.toString('utf8') : ''
}

interface Generation {
  responseId: string
  modelId: string
  input: number
  output: number
  cacheRead: number
}

/** 解析一代生成；字段布局对不上返回 null（宁可漏也不写错数） */
export function parseGeneration(blob: Buffer): Generation | null {
  const chat = msgField(readFields(blob), 1)
  const usage = chat ? msgField(chat, 4) : null
  if (!chat || !usage) return null

  const input = numField(usage, 1) + numField(usage, 2)
  const outputText = numField(usage, 9)
  const thinking = numField(usage, 10)
  const total = numField(usage, 3)
  if (total === 0) return null
  if (total !== outputText + thinking) return null

  // 展示名更好读，去掉档位后缀（`Gemini 3.5 Flash (High)` → `Gemini 3.5 Flash`）
  const display = strField(chat, 21) || strField(chat, 19) || 'unknown'
  const modelId = display.replace(/\s*\([^)]*\)\s*$/, '').trim() || 'unknown'
  return {
    responseId: strField(usage, 11).trim(),
    modelId,
    input,
    output: outputText + thinking,
    cacheRead: numField(usage, 5)
  }
}

/** 生成真正来自哪家：Antigravity 代理多家厂商，只能从模型名判断 */
export function providerForModel(modelId: string): string {
  const id = modelId.toLowerCase()
  if (id.includes('claude')) return 'anthropic'
  if (id.includes('gpt') || /(^|[^a-z])o[34]($|[^a-z])/.test(id)) return 'openai'
  return 'google'
}

interface ConversationRows {
  rows: Array<{ data: Uint8Array }>
}

async function readConversationRows(path: string): Promise<ConversationRows> {
  // 懒加载：没有 node:sqlite 的运行时降级成「没有 Antigravity 数据」
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = db
      .prepare('SELECT data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx')
      .all() as Array<{ data: Uint8Array | null }>
    return {
      rows: rows
        .filter((row): row is { data: Uint8Array } => row.data != null)
        .map((row) => ({ data: row.data }))
    }
  } finally {
    db.close()
  }
}

/**
 * 读 Antigravity 的本地用量。没有会话库（没装）或全部解析失败返回 null。
 * 所有根之间按 response id 去重（同一会话可能在两个根下各有一份）。
 */
export async function readAntigravityUsage(home: string): Promise<unknown | null> {
  try {
    const records: LocalUsageRecord[] = []
    const seenResponses = new Set<string>()
    for (const root of SESSION_ROOTS) {
      const dir = join(home, '.gemini', root.dir, 'conversations')
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        continue // 没装这个形态
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.db')) continue
        const path = join(dir, entry.name)
        let info
        try {
          info = await stat(path)
        } catch {
          continue
        }
        if (!info.isFile() || info.size === 0 || info.size > MAX_DB_BYTES) continue
        // 没有逐代时间戳的形态按会话库最后写入日归档整份会话
        const date = localDay(info.mtimeMs)
        let read: ConversationRows
        try {
          read = await readConversationRows(path)
        } catch {
          continue // 被占用 / schema 变了：跳过这一个会话
        }
        for (const row of read.rows) {
          const generation = parseGeneration(
            Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength)
          )
          if (!generation) continue
          if (generation.input + generation.output + generation.cacheRead === 0) continue
          if (generation.responseId) {
            if (seenResponses.has(generation.responseId)) continue
            seenResponses.add(generation.responseId)
          }
          records.push({
            client: root.client,
            date,
            modelId: generation.modelId,
            providerId: providerForModel(generation.modelId),
            input: generation.input,
            output: generation.output,
            cacheRead: generation.cacheRead,
            cacheWrite: 0
          })
        }
      }
    }
    return records.length > 0 ? buildGraphPayload(records) : null
  } catch {
    return null
  }
}
