import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { asRecord, buildGraphPayload, localDay, numFrom, str, type LocalUsageRecord } from './payload'

/**
 * Qoder（`qoder` / `qoder-global`）本地用量读取器。
 *
 * tokscale 没有 Qoder 读取器。Qoder CLI 与 IDE 共用一个会话库：Claude-Code
 * 形状的 transcript 在 `<config>/projects/<project>/<sessionId>.jsonl`，
 * `<config>` 是 `~/.qoder`（国际版）或 `~/.qoder-cn`（国内版），可用
 * `QODER_CONFIG_DIR` 覆盖。
 *
 * 国际版上报**零 token** 并按 **credits** 计费（四个 token 计数全 0，usage 里
 * 带 `credits` / `original_credits`）；所以 tokens 或 credits 任一非零都算真实
 * 用量，credits 单独作为一列传下去 —— 折进 tokens 会凭空造出 token 数。
 *
 * 隐私：只读计数、credits、模型 id 与时间戳。
 */

const DOMESTIC_CLIENT_ID = 'qoder'
const GLOBAL_CLIENT_ID = 'qoder-global'
const PROVIDER_ID = 'qoder'
const MAX_FILE_BYTES = 64 * 1024 * 1024

interface TranscriptRecord {
  tsMs: number
  modelId: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  credits: number
}

/** `vendor/model` → provider + model；`byok:` 前缀只取尾部真实模型名 */
function splitVendorModel(model: string): { providerId: string; modelId: string } {
  if (model.startsWith('byok:')) {
    const escapedOrSlash = model.split('/').pop() ?? model
    const decoded = escapedOrSlash.replace(/%2F/gi, '/').replace(/%252F/gi, '/')
    const tail = decoded.includes('/') ? decoded.slice(decoded.lastIndexOf('/') + 1) : decoded
    return { providerId: PROVIDER_ID, modelId: tail || model }
  }
  const slash = model.indexOf('/')
  if (slash <= 0) return { providerId: PROVIDER_ID, modelId: model }
  return { providerId: model.slice(0, slash), modelId: model.slice(slash + 1) }
}

function lineTsMs(line: Record<string, unknown>): number {
  const raw = line.timestamp ?? line.time ?? line.created_at ?? line.createdAt
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

/**
 * 一代生成的稳定 id。Claude-Code 形状的 transcript 会在流式过程中多次追加
 * 同一条 assistant 消息，每行计数递增；只有最终那条是完整报告。
 */
function lineIdentity(line: Record<string, unknown>, message: Record<string, unknown> | null): string {
  const candidates = [
    message?.id,
    line.messageId,
    line.message_id,
    line.requestId,
    line.request_id,
    line.uuid,
    line.id
  ]
  for (const candidate of candidates) {
    const value = str(candidate)
    if (value) return value
  }
  return ''
}

function readLineUsage(
  line: Record<string, unknown>
): { model: string; tsMs: number; identity: string; input: number; output: number; cacheRead: number; cacheWrite: number; credits: number } | null {
  const type = str(line.type) || str(line.role)
  if (type !== 'assistant') return null
  const message = asRecord(line.message)
  const usage = asRecord(message?.usage) ?? asRecord(line.usage)
  if (!usage) return null
  const input = numFrom(usage, 'input_tokens', 'inputTokens', 'input')
  const output = numFrom(usage, 'output_tokens', 'outputTokens', 'output')
  const cacheRead = numFrom(usage, 'cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read', 'cacheRead')
  const cacheWrite = numFrom(
    usage,
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
    'cache_write',
    'cacheWrite'
  )
  // `credits` 存在但不是数字属于格式漂移：此时不回退 original_credits，
  // 否则打折的请求会按原价计数。
  const hasBilled = usage.credits != null
  const billed = typeof usage.credits === 'number' && Number.isFinite(usage.credits) ? usage.credits : 0
  const credits = hasBilled ? billed : numFrom(usage, 'original_credits', 'originalCredits')
  if (input + output + cacheRead + cacheWrite === 0 && credits <= 0) return null
  return {
    model: str(message?.model) || str(line.model) || 'unknown',
    tsMs: lineTsMs(line),
    identity: lineIdentity(line, message),
    input,
    output,
    cacheRead,
    cacheWrite,
    credits
  }
}

/**
 * 解析一份 transcript。去重范围是会话文件名（会话 id），不是路径：迁移出来的
 * 副本持有同一会话，仍只算一次。
 */
async function readTranscript(
  path: string,
  key: string,
  fileId: string,
  out: TranscriptRecord[],
  seen: Set<string>
): Promise<void> {
  let text: string
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) return
    text = await readFile(path, 'utf8')
  } catch {
    return
  }
  const byIdentity = new Map<string, number>()
  let index = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes('"usage"')) {
      index++
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      index++
      continue
    }
    const record = asRecord(parsed)
    const usage = record ? readLineUsage(record) : null
    if (usage && usage.tsMs > 0) {
      const { model, tsMs, identity, ...counters } = usage
      const entry: TranscriptRecord = { tsMs, modelId: model, ...counters }
      const dedupeKey = identity ? `${fileId}:id:${identity}` : `${key}:${index}`
      const previous = identity ? byIdentity.get(identity) : undefined
      if (previous === undefined) {
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey)
          if (identity) byIdentity.set(identity, out.length)
          out.push(entry)
        }
      } else {
        out[previous] = entry
      }
    }
    index++
  }
}

/**
 * 读一个构建的 Qoder 用量。`options.client` 只保留指定那一行，让「tokscale
 * 已覆盖该客户端就跳过」的规则逐构建生效。
 */
export async function readQoderUsage(home: string, options?: { client?: string }): Promise<unknown | null> {
  try {
    const cnRoot = join(home, '.qoder-cn')
    const globalRoot = join(home, '.qoder')
    const roots: Array<{ client: string; root: string }> = []
    const claimed = new Set<string>()
    const addRoot = (client: string, root: string): void => {
      if (options?.client && options.client !== client) return
      const id = root.toLowerCase()
      if (claimed.has(id)) return
      claimed.add(id)
      roots.push({ client, root })
    }
    const override = process.env.QODER_CONFIG_DIR?.trim()
    if (override) {
      const resolved = override.toLowerCase().replace(/[\\/]+$/, '')
      const isGlobal = resolved === globalRoot.toLowerCase().replace(/[\\/]+$/, '')
      addRoot(isGlobal ? GLOBAL_CLIENT_ID : DOMESTIC_CLIENT_ID, override)
    }
    addRoot(DOMESTIC_CLIENT_ID, cnRoot)
    addRoot(GLOBAL_CLIENT_ID, globalRoot)

    const records: LocalUsageRecord[] = []
    const seen = new Set<string>()
    for (const { client, root } of roots) {
      const projects = join(root, 'projects')
      let projectDirs
      try {
        projectDirs = await readdir(projects, { withFileTypes: true })
      } catch {
        continue
      }
      for (const project of projectDirs) {
        if (!project.isDirectory()) continue
        const projectDir = join(projects, project.name)
        let files
        try {
          files = await readdir(projectDir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const file of files) {
          if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
          const parsed: TranscriptRecord[] = []
          await readTranscript(join(projectDir, file.name), `${projectDir}:${file.name}`, file.name, parsed, seen)
          for (const record of parsed) {
            const { providerId, modelId } = splitVendorModel(record.modelId)
            records.push({
              client,
              date: localDay(record.tsMs),
              modelId,
              providerId,
              input: record.input,
              output: record.output,
              cacheRead: record.cacheRead,
              cacheWrite: record.cacheWrite,
              credits: record.credits
            })
          }
        }
      }
    }
    return records.length > 0 ? buildGraphPayload(records) : null
  } catch {
    return null
  }
}
