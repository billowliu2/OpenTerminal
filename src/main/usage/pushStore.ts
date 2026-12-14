/**
 * Push-channel store (`<userData>/usage-push.json`).
 *
 * One file holds everything the background sender needs across restarts:
 * encrypted channel credentials, the per-(channel, alert) cooldown table, the
 * per-channel failure backoff table and the bounded attempt log.
 *
 * Credential boundary mirrors `accountsStore`: values are only ever written as
 * safeStorage ciphertext (`cred_enc`); an unpackaged build without a keychain
 * uses the `plain:` dev fallback, a packaged build refuses to save at all, and
 * loading re-encrypts leftover `plain:` records once a keychain is available.
 * The public shape derived here never carries a credential value.
 */

import { app, safeStorage } from 'electron'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'

import {
  PUSH_CHANNELS,
  PUSH_COOLDOWN_MS,
  PUSH_CREDENTIAL_FIELDS,
  PUSH_FAIL_BACKOFF_MS,
  PUSH_MAX_BACKOFF_ENTRIES,
  PUSH_MAX_COOLDOWN_ENTRIES,
  PUSH_MAX_LOG_ENTRIES,
  isPushChannelId,
  isPushCredentialComplete,
  mergePushCredential,
  publicPushChannel,
  sanitizePushCredential,
  sanitizePushError,
  sanitizePushLogEntries,
  sanitizePushLogEntry,
  sanitizePushSettingsUpdate,
  type PushChannelId,
  type PushCredential,
  type PushLogEntry,
  type PushSettingsUpdate,
  type UsagePushSettings
} from '../../shared/usage/push'
import { writeJson } from '../store'
import { appLog } from '../appLog'

const PLAIN_PREFIX = 'plain:'
const STORE_VERSION = 1
const COOLDOWN_KEY_MAX = 512

interface StoredChannel {
  enabled: boolean
  cred_enc?: string
  updatedAt?: number
}

interface PushStoreFile {
  version: number
  channels: Partial<Record<PushChannelId, StoredChannel>>
  cooldown: Record<string, number>
  backoff: Record<string, number>
  logs: PushLogEntry[]
}

/** Every process warns once: a per-read warning would only flood the log. */
let warnedPlainCredentials = false

function emptyFile(): PushStoreFile {
  return { version: STORE_VERSION, channels: {}, cooldown: {}, backoff: {}, logs: [] }
}

function encryptSecret(plain: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.encryptString(plain).toString('base64')
  }
  if (app.isPackaged) {
    throw new Error('usage: cannot save push credentials without an OS keychain')
  }
  console.warn('[usage:push] safeStorage unavailable - storing plain: prefixed credentials (dev only)')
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

function decryptCredential(stored: string | undefined): PushCredential | undefined {
  const json = decryptSecret(stored)
  if (json === undefined) return undefined
  try {
    return sanitizePushCredential(JSON.parse(json))
  } catch {
    return undefined
  }
}

function encryptCredential(cred: PushCredential): string {
  return encryptSecret(JSON.stringify(cred))
}

/** Keep a corrupt file for inspection before the next save overwrites it. */
function backupUnparseable(file: string, error: unknown): void {
  try {
    if (!existsSync(file)) return
    const bak = `${file}.bak`
    if (existsSync(bak)) return
    copyFileSync(file, bak)
    console.warn(
      `[usage:push] ${file} unparseable (${
        error instanceof Error ? error.message : String(error)
      }) — original kept at ${bak}`
    )
  } catch {
    // 备份是尽力而为，绝不能因此让加载失败
  }
}

function numericTable(raw: unknown, limit: number): Record<string, number> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries: [string, number][] = []
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    entries.push([key, value])
  }
  // Keep the newest entries when pruning; Object insertion order is not a
  // reliable "newest" signal after hand edits.
  entries.sort((a, b) => b[1] - a[1])
  return Object.fromEntries(entries.slice(0, limit))
}

function sanitizeChannels(raw: unknown): Partial<Record<PushChannelId, StoredChannel>> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const src = raw as Record<string, unknown>
  const out: Partial<Record<PushChannelId, StoredChannel>> = {}
  for (const channel of PUSH_CHANNELS) {
    const value = src[channel]
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const stored: StoredChannel = { enabled: record.enabled === true }
    if (typeof record.cred_enc === 'string' && record.cred_enc.length > 0) {
      stored.cred_enc = record.cred_enc
    }
    if (typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)) {
      stored.updatedAt = record.updatedAt
    }
    out[channel] = stored
  }
  return out
}

export class UsagePushStore {
  constructor(private readonly filePath: string) {}

  private load(): PushStoreFile {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch (error) {
      if (existsSync(this.filePath)) backupUnparseable(this.filePath, error)
      return emptyFile()
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      backupUnparseable(this.filePath, new Error('usage-push.json shape mismatch: expected an object'))
      return emptyFile()
    }
    const src = raw as Record<string, unknown>
    const file: PushStoreFile = {
      version: STORE_VERSION,
      channels: sanitizeChannels(src.channels),
      cooldown: numericTable(src.cooldown, PUSH_MAX_COOLDOWN_ENTRIES),
      backoff: numericTable(src.backoff, PUSH_MAX_BACKOFF_ENTRIES),
      logs: sanitizePushLogEntries(src.logs)
    }
    return this.migratePlainCredentials(file)
  }

  private save(file: PushStoreFile): void {
    writeJson(this.filePath, file)
  }

  /**
   * `plain:` records must be rewritten once a keychain is available, or a
   * packaged build keeps reading recoverable plaintext from disk. Without one,
   * the records stay readable and the process warns once.
   */
  private migratePlainCredentials(file: PushStoreFile): PushStoreFile {
    const canMigrate = app.isPackaged && safeStorage.isEncryptionAvailable()
    let plain = 0
    let migrated = 0
    for (const stored of Object.values(file.channels)) {
      const value = stored?.cred_enc
      if (typeof value !== 'string' || !value.startsWith(PLAIN_PREFIX)) continue
      plain += 1
      if (!canMigrate) continue
      const secret = Buffer.from(value.slice(PLAIN_PREFIX.length), 'base64').toString('utf8')
      try {
        stored.cred_enc = encryptSecret(secret)
        migrated += 1
      } catch {
        // keychain failed between the check and the call: keep it readable
      }
    }
    if (migrated > 0) {
      try {
        this.save(file)
        void appLog('main', `usage: re-encrypted ${migrated} plaintext push credential(s)`)
      } catch {
        // The in-memory value is ciphertext; the next load retries.
      }
    } else if (plain > 0 && !warnedPlainCredentials) {
      warnedPlainCredentials = true
      void appLog(
        'main',
        `usage: ${plain} push credential(s) are still stored as plain: — no OS keychain, readable but not encrypted at rest`
      )
    }
    return file
  }

  private pruneCooldown(table: Record<string, number>): Record<string, number> {
    return numericTable(table, PUSH_MAX_COOLDOWN_ENTRIES)
  }

  /** Public, secret-free channel settings for the renderer. */
  getSettings(): UsagePushSettings {
    const file = this.load()
    return {
      channels: PUSH_CHANNELS.map((channel) => {
        const stored = file.channels[channel]
        return publicPushChannel(
          channel,
          stored?.enabled === true,
          decryptCredential(stored?.cred_enc),
          stored?.updatedAt
        )
      })
    }
  }

  /** Save a draft set; empty fields keep the stored value unless clearSecrets. */
  updateSettings(raw: unknown): UsagePushSettings {
    const update: Required<PushSettingsUpdate> = sanitizePushSettingsUpdate(raw)
    const file = this.load()
    let changed = false
    for (const channel of PUSH_CHANNELS) {
      const draft = update.channels[channel]
      if (draft === undefined) continue
      const stored: StoredChannel = file.channels[channel] ?? { enabled: false }
      if (typeof draft.enabled === 'boolean') stored.enabled = draft.enabled
      if (draft.clearSecrets === true) {
        delete stored.cred_enc
      } else {
        const existing = decryptCredential(stored.cred_enc)
        const draftHasCredential = PUSH_CREDENTIAL_FIELDS.some(
          (field) => draft[field] !== undefined
        )
        // `decryptCredential` cannot distinguish "nothing stored" from "no
        // keychain right now". Toggling `enabled` while the keychain is
        // temporarily unavailable must not delete a credential the user never
        // touched: with no draft credential fields, keep the ciphertext as is.
        const keepLockedCiphertext =
          existing === undefined &&
          typeof stored.cred_enc === 'string' &&
          stored.cred_enc.length > 0 &&
          !draftHasCredential
        if (!keepLockedCiphertext) {
          const known = existing ?? {}
          const merged = mergePushCredential(known, draft)
          if (merged === null) {
            delete stored.cred_enc
          } else if (JSON.stringify(merged) !== JSON.stringify(known)) {
            stored.cred_enc = encryptCredential(merged)
          }
        }
      }
      stored.updatedAt = Date.now()
      file.channels[channel] = stored
      changed = true
    }
    if (changed) this.save(file)
    return this.getSettings()
  }

  /** Main-process only; never crosses IPC. */
  getCredential(channel: PushChannelId): PushCredential | undefined {
    if (!isPushChannelId(channel)) return undefined
    const stored = this.load().channels[channel]
    return decryptCredential(stored?.cred_enc)
  }

  /** Channels the background sender may use right now. */
  usableChannels(): { channel: PushChannelId; cred: PushCredential }[] {
    const file = this.load()
    const out: { channel: PushChannelId; cred: PushCredential }[] = []
    for (const channel of PUSH_CHANNELS) {
      const stored = file.channels[channel]
      if (stored?.enabled !== true) continue
      const cred = decryptCredential(stored.cred_enc)
      if (!cred || !isPushCredentialComplete(channel, cred)) continue
      out.push({ channel, cred })
    }
    return out
  }

  // ---- cooldown / backoff -----------------------------------------------------

  canPush(channel: PushChannelId, alertId: string, now: number): boolean {
    const file = this.load()
    const key = `${channel}:${alertId}`.slice(0, COOLDOWN_KEY_MAX)
    const at = file.cooldown[key]
    return typeof at !== 'number' || now - at > PUSH_COOLDOWN_MS
  }

  recordSuccess(channel: PushChannelId, alertIds: readonly string[], now: number): void {
    const file = this.load()
    for (const alertId of alertIds) {
      const key = `${channel}:${alertId}`.slice(0, COOLDOWN_KEY_MAX)
      file.cooldown[key] = now
    }
    file.cooldown = this.pruneCooldown(file.cooldown)
    delete file.backoff[channel]
    this.save(file)
  }

  isBackedOff(channel: PushChannelId, now: number): boolean {
    const at = this.load().backoff[channel]
    return typeof at === 'number' && at > now
  }

  recordFailure(channel: PushChannelId, now: number): void {
    const file = this.load()
    file.backoff[channel] = now + PUSH_FAIL_BACKOFF_MS
    file.backoff = numericTable(file.backoff, PUSH_MAX_BACKOFF_ENTRIES)
    this.save(file)
  }

  // ---- attempt log ------------------------------------------------------------

  listLogs(): PushLogEntry[] {
    return [...this.load().logs]
  }

  appendLog(raw: unknown): PushLogEntry | null {
    const entry = sanitizePushLogEntry(raw)
    if (entry === null) return null
    const file = this.load()
    file.logs = [entry, ...file.logs].slice(0, PUSH_MAX_LOG_ENTRIES)
    this.save(file)
    return entry
  }

  clearLogs(): void {
    const file = this.load()
    if (file.logs.length === 0) return
    file.logs = []
    this.save(file)
  }

  /** Test seam: read the persisted tables without exposing credentials. */
  snapshotTables(): { cooldown: Record<string, number>; backoff: Record<string, number> } {
    const file = this.load()
    return { cooldown: { ...file.cooldown }, backoff: { ...file.backoff } }
  }
}

export function defaultUsagePushPath(userDataPath: string): string {
  return `${userDataPath}/usage-push.json`
}

export { sanitizePushError }
