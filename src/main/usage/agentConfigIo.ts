import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

/**
 * 三家智能体配置文件的安全读写原语。
 *
 * 三家自己的写入器形状相同 —— 读整个文档、改一棵子树、写临时文件、rename 覆盖 ——
 * 所以这层把契约收在一处，并在其上补两条 GUI 必需的保证：
 *
 *   - **compare-and-swap**：写回携带它所派生文本的哈希；期间文件被改过（agent
 *     自己、别的工具、手工编辑）就拒绝写入，而不是覆盖。
 *   - **覆盖前备份**：逐字节副本落在文件旁边，文件名标识本功能，坏写入永远可
 *     恢复，不依赖应用自己的撤销。
 *
 * 三家都没有我们能参与的跨进程锁（kimi 的 `acquire()` 是空操作；mcode 用的
 * lockfile 本进程不持有），所以「发现漂移就拒绝」是唯一诚实的并发策略。
 */

/** 本功能写出的备份前缀 */
export const BACKUP_PREFIX = '.bak-agentconfig-'

export interface ConfigSnapshot {
  path: string
  text: string
  /** `text` 的 sha256（hex）—— CAS 令牌 */
  hash: string
  /** 最后修改时间（epoch ms），用于人类可读的漂移报告 */
  mtimeMs: number
}

export type WriteOutcome =
  | { ok: true; backupPath: string; snapshot: ConfigSnapshot }
  | { ok: false; reason: 'conflict'; expectedHash: string; actualHash: string }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'failed'; message: string }

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 读一个配置文件为快照；不存在时返回 null */
export async function readSnapshot(path: string): Promise<ConfigSnapshot | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return null
  }
  let mtimeMs = 0
  try {
    mtimeMs = statSync(path).mtimeMs
  } catch {
    // 读与 stat 之间文件消失时 mtime 保持 0；CAS 真正依赖的是哈希。
  }
  return { path, text, hash: sha256(text), mtimeMs }
}

/** `config.toml` → `config.toml.bak-agentconfig-20260921-103045` */
function backupPathFor(path: string, at: Date): string {
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
  const stamp =
    `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}` +
    `-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
  return `${path}${BACKUP_PREFIX}${stamp}`
}

/** 把当前文件复制到旁边；返回备份路径 */
export function writeBackup(path: string, at = new Date()): string {
  const backupPath = backupPathFor(path, at)
  copyFileSync(path, backupPath)
  return backupPath
}

/**
 * 每个文件路径一条写队列。
 *
 * 渲染层可能连发两次保存（双击、两个抽屉），两个写入器的备份/rename 交错比串行
 * 更糟。队列是进程内的，正好是本应用拥有的作用域。
 */
const queues = new Map<string, Promise<unknown>>()

function enqueue<T>(path: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(path) ?? Promise.resolve()
  const next = prev.then(task, task)
  // 让链保持存活，同时不把 rejection 漏给下一个写入器。
  queues.set(
    path,
    next.catch(() => undefined)
  )
  return next
}

/**
 * 替换配置文件内容。
 *
 * `expected` 是调用方派生新文本所依据的快照。磁盘上的文件不再匹配时什么都不写，
 * 并告知调用方重新读取 —— 另一种做法（最后写入者胜）会静默摧毁 agent 或用户
 * 期间的修改。
 */
export function writeSnapshot(
  path: string,
  nextText: string,
  expected: ConfigSnapshot
): Promise<WriteOutcome> {
  return enqueue(path, async (): Promise<WriteOutcome> => {
    if (!existsSync(path)) return { ok: false, reason: 'missing' }

    const current = await readSnapshot(path)
    if (!current) return { ok: false, reason: 'missing' }
    if (current.hash !== expected.hash) {
      return { ok: false, reason: 'conflict', expectedHash: expected.hash, actualHash: current.hash }
    }

    const backupPath = writeBackup(path, new Date())
    const tmpPath = `${path}.tmp-agentconfig-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      writeFileSync(tmpPath, nextText, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmpPath, path)
    } catch (e) {
      // 原文件保持不动，临时文件删掉；备份保留，用户能看到尝试前的样子。
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath)
      } catch {
        // 尽力而为 —— 残留临时文件无害
      }
      return { ok: false, reason: 'failed', message: e instanceof Error ? e.message : String(e) }
    }

    const written = await readSnapshot(path)
    if (!written) return { ok: false, reason: 'failed', message: 'config file vanished after write' }
    return { ok: true, backupPath, snapshot: written }
  })
}
