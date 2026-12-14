import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { asRecord, buildGraphPayload, localDay, num, str, type LocalUsageRecord } from './payload'

/**
 * CodeBuddy CN IDE（`codebuddy`）本地用量读取器。
 *
 * tokscale 只扫 CodeBuddy CLI 的 `~/.codebuddy/projects`；CN IDE 的聊天存在
 * `%LOCALAPPDATA%/CodeBuddyExtension/Data/<userId>/CodeBuddyIDE/<userId>/history/
 * <workspaceHash>/<conversationId>/messages/<messageId>.json`，两者来源互不重叠，
 * 所以主进程**无条件合并**（`mergeAlways`），CLI 与 IDE 两半都算。
 *
 * 每条消息 `{ id, role, message, extra, createdAt }`，`message`/`extra` 本身是
 * JSON 字符串；只有 assistant 且带 `extra.statsSnapshot` 的才有计数。
 * `credit` 没有 graph 口径，刻意丢弃（只算 token）。
 *
 * 隐私：只读计数与模型 id，消息正文从不解析。
 */

const CLIENT_ID = 'codebuddy'
const PROVIDER_ID = 'tencent'
const EXTENSION_REL = ['CodeBuddyExtension', 'Data'] as const
const IDE_SEGMENT = 'CodeBuddyIDE'
const MAX_WALK_DEPTH = 6
const MAX_FILE_BYTES = 8 * 1024 * 1024

/** 没有 vendor 前缀时按模型名推断供应商（与 tokscale 的推断一致） */
export function inferProvider(model: string): string {
  const name = model.toLowerCase()
  if (name.startsWith('minimax')) return 'minimax'
  if (name.startsWith('glm') || name.startsWith('zai') || name.startsWith('z-ai')) return 'zhipu'
  if (name.startsWith('deepseek')) return 'deepseek'
  if (name.startsWith('kimi') || name.startsWith('moonshot')) return 'moonshot'
  if (name.startsWith('claude')) return 'anthropic'
  if (name.startsWith('gpt') || name.startsWith('o1') || name.startsWith('o3')) return 'openai'
  if (name.startsWith('gemini')) return 'google'
  if (name.startsWith('qwen')) return 'qwen'
  if (name.startsWith('grok')) return 'xai'
  return PROVIDER_ID
}

function splitVendorModel(model: string): { providerId: string; modelId: string } {
  const slash = model.indexOf('/')
  if (slash <= 0) return { providerId: inferProvider(model), modelId: model }
  return { providerId: model.slice(0, slash), modelId: model.slice(slash + 1) }
}

interface Counters {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

function readCounters(extra: Record<string, unknown>): Counters | null {
  const snapshot = asRecord(extra.statsSnapshot)
  if (!snapshot) return null
  const totalInput = num(snapshot.inputTokens)
  const cacheRead = num(snapshot.cachedInputTokens)
  const miss = num(snapshot.cacheMissTokens)
  // inputTokens = cached + miss；miss 缺失时推导，未缓存列才不会把命中部分再算一次
  const input = miss > 0 ? miss : Math.max(0, totalInput - cacheRead)
  const output = num(snapshot.outputTokens)
  const cacheWrite = num(snapshot.cacheWriteTokens)
  if (input + output + cacheRead + cacheWrite === 0) return null
  return { input, output, cacheRead, cacheWrite }
}

async function collectConversationDirs(root: string, depth = 0): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH) return []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const names = new Set(entries.map((entry) => entry.name))
  if (names.has('messages') && names.has('index.json')) return [root]
  const dirs: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    dirs.push(...(await collectConversationDirs(join(root, entry.name), depth + 1)))
  }
  return dirs
}

interface MessageRecord extends Counters {
  tsMs: number
  modelId: string
}

async function readMessageFile(path: string): Promise<MessageRecord | null> {
  let raw: string
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) return null
    raw = await readFile(path, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const file = asRecord(parsed)
  const extraRaw = file ? str(file.extra) : ''
  if (!file || !extraRaw) return null
  let extraParsed: unknown
  try {
    extraParsed = JSON.parse(extraRaw)
  } catch {
    return null
  }
  const extra = asRecord(extraParsed)
  if (!extra) return null
  const counters = readCounters(extra)
  if (!counters) return null
  const tsMs = Date.parse(str(file.createdAt))
  if (!Number.isFinite(tsMs) || tsMs <= 0) return null
  return { tsMs, modelId: str(extra.modelId) || 'unknown', ...counters }
}

/**
 * 读 CodeBuddy CN IDE 的本地用量；没有用量（或没装）返回 null。
 * 最佳努力：目录缺失与读失败只影响本次扫描。
 */
export async function readCodeBuddyUsage(home: string): Promise<unknown | null> {
  try {
    const localBase = process.env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    const dataRoot = join(localBase, ...EXTENSION_REL)
    const userIds = await readdir(dataRoot, { withFileTypes: true }).catch(() => [])
    const records: LocalUsageRecord[] = []
    for (const userId of userIds) {
      if (!userId.isDirectory()) continue
      const ideRoots = await readdir(join(dataRoot, userId.name, IDE_SEGMENT), { withFileTypes: true }).catch(
        () => []
      )
      for (const ideRoot of ideRoots) {
        if (!ideRoot.isDirectory()) continue
        const historyRoot = join(dataRoot, userId.name, IDE_SEGMENT, ideRoot.name, 'history')
        for (const convDir of await collectConversationDirs(historyRoot)) {
          const messagesDir = join(convDir, 'messages')
          const files = await readdir(messagesDir, { withFileTypes: true }).catch(() => [])
          for (const file of files) {
            if (!file.isFile() || !file.name.endsWith('.json')) continue
            const record = await readMessageFile(join(messagesDir, file.name))
            if (!record) continue
            const { providerId, modelId } = splitVendorModel(record.modelId)
            records.push({
              client: CLIENT_ID,
              date: localDay(record.tsMs),
              modelId,
              providerId,
              input: record.input,
              output: record.output,
              cacheRead: record.cacheRead,
              cacheWrite: record.cacheWrite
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
