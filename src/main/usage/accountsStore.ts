/**
 * 套餐账号存储（<userData>/usage-accounts.json）。
 *
 * 与 connectionsStore 同一套密钥边界：apiKey 只以 safeStorage 密文（`apiKey_enc`）
 * 落盘，公开形状只给 `hasKey`；非打包版无 keychain 时用 `plain:` 前缀兜底，
 * 打包版无 keychain 直接抛错拒绝保存。加载时把遗留 `plain:` 记录重加密。
 */

import { app, safeStorage } from 'electron'
import { randomUUID } from 'crypto'
import { copyFileSync, existsSync, readFileSync } from 'fs'
import type { UsageAccount, UsageAccountInput } from '../../shared/usage'
import { sanitizeUsageAccountInput } from '../../shared/usage'
import { writeJson } from '../store'
import { appLog } from '../appLog'

const PLAIN_PREFIX = 'plain:'
const ENC_FIELD = 'apiKey_enc'
/** 每个进程只告警一次：每次读取都刷日志没有意义。 */
let warnedPlainKeys = false

interface StoredUsageAccount {
  id: string
  providerId: string
  label?: string
  regionId?: string
  /** 自建网关的站点根地址；缺省时不写该键（与公开形状一致） */
  baseUrl?: string
  userId?: string
  currency?: UsageAccount['currency']
  enabled: boolean
  createdAt: number
  apiKey_enc?: string
}

function encryptSecret(plain: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.encryptString(plain).toString('base64')
  }
  if (app.isPackaged) {
    throw new Error('usage: cannot save an API key without an OS keychain')
  }
  console.warn('[usage] safeStorage unavailable - storing plain: prefixed base64 key (dev only)')
  return PLAIN_PREFIX + Buffer.from(plain, 'utf8').toString('base64')
}

function decryptSecret(stored: string | undefined): string | undefined {
  if (typeof stored !== 'string' || stored.length === 0) return undefined
  if (stored.startsWith(PLAIN_PREFIX)) {
    return Buffer.from(stored.slice(PLAIN_PREFIX.length), 'base64').toString('utf8')
  }
  if (safeStorage.isEncryptionAvailable()) {
    try {
      return safeStorage.decryptString(Buffer.from(stored, 'base64'))
    } catch {
      return undefined
    }
  }
  return undefined
}

function toPublic(stored: StoredUsageAccount): UsageAccount {
  return {
    id: stored.id,
    providerId: stored.providerId,
    label: stored.label,
    regionId: stored.regionId,
    ...(stored.baseUrl !== undefined ? { baseUrl: stored.baseUrl } : {}),
    ...(stored.userId !== undefined ? { userId: stored.userId } : {}),
    ...(stored.currency !== undefined ? { currency: stored.currency } : {}),
    enabled: stored.enabled,
    hasKey: typeof stored.apiKey_enc === 'string' && stored.apiKey_enc.length > 0
  }
}

/**
 * 文件存在但读不出来时先留一份 `.bak`：下一次写入会以空列表覆盖原文件，
 * 没有备份就等于把所有账号和密文一起丢掉。首次运行（ENOENT）保持安静。
 */
function backupUnparseable(file: string, err: unknown): void {
  try {
    if (!existsSync(file)) return
    const bak = `${file}.bak`
    if (existsSync(bak)) return
    copyFileSync(file, bak)
    console.warn(
      `[usage] ${file} unparseable (${err instanceof Error ? err.message : String(err)}) — original kept at ${bak}`
    )
  } catch {
    // 备份是尽力而为，绝不能因此让加载失败
  }
}

function discardFile(file: string, err: unknown): StoredUsageAccount[] {
  backupUnparseable(file, err)
  return []
}

function isStoredAccount(value: unknown): value is StoredUsageAccount {
  if (value === null || typeof value !== 'object') return false
  const x = value as Record<string, unknown>
  return typeof x.id === 'string' && x.id.length > 0 && typeof x.providerId === 'string'
}

export class UsageAccountsStore {
  constructor(private readonly filePath: string) {}

  private load(): StoredUsageAccount[] {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (Array.isArray(raw)) {
        return this.migratePlainKeys(raw.filter(isStoredAccount))
      }
      return discardFile(this.filePath, new Error('usage-accounts.json shape mismatch: expected an array'))
    } catch (err) {
      return discardFile(this.filePath, err)
    }
  }

  private save(list: StoredUsageAccount[]): void {
    writeJson(this.filePath, list)
  }

  /**
   * plain: 记录在 keychain 可用后必须回写密文，否则打包版会一直从磁盘读到
   * 可逆明文。只在「打包版 + keychain 可用」时迁移；否则记录保持可读并告警一次。
   */
  private migratePlainKeys(list: StoredUsageAccount[]): StoredUsageAccount[] {
    let plain = 0
    let migrated = 0
    for (const stored of list) {
      const value = stored.apiKey_enc
      if (typeof value !== 'string' || !value.startsWith(PLAIN_PREFIX)) continue
      plain += 1
      if (!app.isPackaged || !safeStorage.isEncryptionAvailable()) continue
      const secret = Buffer.from(value.slice(PLAIN_PREFIX.length), 'base64').toString('utf8')
      try {
        stored.apiKey_enc = encryptSecret(secret)
        migrated += 1
      } catch {
        // keychain 在检查与调用之间失效：保持可读，别让加载失败
      }
    }
    if (migrated > 0) {
      try {
        this.save(list)
        void appLog('main', `usage: re-encrypted ${migrated} plaintext API key(s) with the OS keychain`)
      } catch {
        // 写入失败时内存里已经是密文，下次加载会重试
      }
    } else if (plain > 0 && !warnedPlainKeys) {
      warnedPlainKeys = true
      void appLog(
        'main',
        `usage: ${plain} API key(s) are still stored as plain: — no OS keychain available, so they stay readable but are not encrypted at rest`
      )
    }
    return list
  }

  listAccounts(): UsageAccount[] {
    return this.load().map(toPublic)
  }

  /** 仅主进程刷新链路使用；不得经 IPC 返回。 */
  getSecret(accountId: string): string | undefined {
    const found = this.load().find((a) => a.id === accountId)
    return found ? decryptSecret(found.apiKey_enc) : undefined
  }

  saveAccount(raw: unknown): UsageAccount {
    const input = sanitizeUsageAccountInput(raw)
    if (input.providerId.length === 0) throw new Error('usage: providerId is required')
    const list = this.load()
    let stored: StoredUsageAccount | undefined

    if (input.id.length > 0) stored = list.find((a) => a.id === input.id)

    if (stored) {
      stored.providerId = input.providerId
      stored.label = input.label
      stored.regionId = input.regionId
      // 省略 = 用户清空了该字段（sanitizer 已把空串折成 undefined），
      // 与 regionId 的效果一致：键不落盘，而不是留一个空串。
      if (input.baseUrl !== undefined) stored.baseUrl = input.baseUrl
      else delete stored.baseUrl
      if (input.userId !== undefined) stored.userId = input.userId
      else delete stored.userId
      if (input.currency !== undefined) stored.currency = input.currency
      else delete stored.currency
      stored.enabled = input.enabled
    } else {
      stored = {
        id: input.id.length > 0 ? input.id : randomUUID(),
        providerId: input.providerId,
        label: input.label,
        regionId: input.regionId,
        ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
        ...(input.currency !== undefined ? { currency: input.currency } : {}),
        enabled: input.enabled,
        createdAt: Date.now()
      }
      list.push(stored)
    }

    // 省略 / 空串 = 保留旧密钥；非空才替换
    if (input.apiKey !== undefined) {
      stored.apiKey_enc = encryptSecret(input.apiKey)
    }

    this.save(list)
    return toPublic(stored)
  }

  deleteAccount(id: string): void {
    const list = this.load()
    const next = list.filter((a) => a.id !== id)
    if (next.length < list.length) this.save(next)
  }
}

export function defaultUsageAccountsPath(userDataPath: string): string {
  return `${userDataPath}/usage-accounts.json`
}
