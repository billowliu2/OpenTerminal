/**
 * Subscription-card persistence (P7a), two files:
 *
 *  - `<userData>/usage-subscriptions.json` — enabled/order lists plus the manual
 *    credentials of the four opt-in console cards (`opendesign` cookie,
 *    `alibaba` / `qwen` / `alitoken` pasted cURL). A credential is only ever
 *    written as safeStorage ciphertext; an unpackaged build without a keychain
 *    falls back to `plain:`, a packaged build refuses to save at all, and a
 *    packaged build with a keychain re-encrypts any leftover `plain:` record.
 *    The public settings shape carries presence flags only.
 *
 *  - `<userData>/usage-quota-cache.json` — the last KNOWN-GOOD outcome per card,
 *    so a card paints immediately on the next launch. A failure never
 *    overwrites a good reading; entries older than 30 days are dropped on load;
 *    writes are coalesced (a refresh settles a dozen probes at once) and the
 *    coalescing timer is unref-ed.
 *
 * Electron surface: `safeStorage` and `app.isPackaged` only, both already stubbed
 * by `tests/electron-stub.cjs`, so the whole file is exercised headlessly.
 */

import { app, safeStorage } from 'electron'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'

import type {
  ManualCredentialCard,
  QuotaOutcome,
  QuotaSnapshot,
  QuotaSnapshotEntry,
  SubscriptionSettings
} from '../../../shared/usage/subscriptionCards'
import {
  isManualCredentialCard,
  sanitizeSubscriptionKeys,
  sanitizeSubscriptionSettings
} from '../../../shared/usage/subscriptionCards'
import { writeJson } from '../../store'
import { appLog } from '../../appLog'

const PLAIN_PREFIX = 'plain:'
const SETTINGS_VERSION = 1
const CACHE_VERSION = 1

/** A credential blob longer than this is not a cookie or a cURL command. */
export const MAX_CREDENTIAL_CHARS = 65_536

/** Every process warns once: a per-read warning would only flood the log. */
let warnedPlainCredentials = false

function encryptSecret(plain: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    return safeStorage.encryptString(plain).toString('base64')
  }
  if (app.isPackaged) {
    throw new Error('usage: cannot save a subscription credential without an OS keychain')
  }
  console.warn('[usage:subscriptions] safeStorage unavailable - storing plain: prefixed credential (dev only)')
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

/** Keep a corrupt file for inspection before the next save overwrites it. */
function backupUnparseable(file: string, error: unknown): void {
  try {
    if (!existsSync(file)) return
    const bak = `${file}.bak`
    if (existsSync(bak)) return
    copyFileSync(file, bak)
    console.warn(
      `[usage:subscriptions] ${file} unparseable (${
        error instanceof Error ? error.message : String(error)
      }) — original kept at ${bak}`
    )
  } catch {
    // A backup is best effort and must never make loading fail.
  }
}

interface SettingsFile {
  version: number
  /**
   * `null` = the file never recorded a list (first run, or written before this
   * key existed). An empty array is a real "the user disabled everything" and
   * must not be turned back into the upgrade default.
   */
  enabled: string[] | null
  order: string[]
  credentials: Partial<Record<ManualCredentialCard, string>>
}

function emptySettingsFile(): SettingsFile {
  return { version: SETTINGS_VERSION, enabled: null, order: [], credentials: {} }
}

function sanitizeCredentialMap(raw: unknown): Partial<Record<ManualCredentialCard, string>> {
  const out: Partial<Record<ManualCredentialCard, string>> = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (!isManualCredentialCard(key)) continue
    const value = (raw as Record<string, unknown>)[key]
    if (typeof value === 'string' && value.length > 0) out[key] = value
  }
  return out
}

/** Reject hostile / oversized pasted text before it is ever encrypted. */
export function sanitizeCredentialText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.replace(/\r\n/g, '\n').trim()
  if (text === '' || text.length > MAX_CREDENTIAL_CHARS) return null
  // Control characters other than tab/newline never belong in a pasted request
  // or a Cookie header, and a NUL would truncate a native consumer.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null
  return text
}

export class SubscriptionSettingsStore {
  constructor(private readonly filePath: string) {}

  private load(): SettingsFile {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch (error) {
      if (existsSync(this.filePath)) backupUnparseable(this.filePath, error)
      return emptySettingsFile()
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      backupUnparseable(this.filePath, new Error('usage-subscriptions.json shape mismatch'))
      return emptySettingsFile()
    }
    const record = raw as Record<string, unknown>
    const file: SettingsFile = {
      version: SETTINGS_VERSION,
      enabled: Array.isArray(record.enabled) ? sanitizeSubscriptionKeys(record.enabled) : null,
      order: Array.isArray(record.order) ? sanitizeSubscriptionKeys(record.order) : [],
      credentials: sanitizeCredentialMap(record.credentials)
    }
    // `enabled: null` means "this file never recorded a list", which the public
    // boundary turns into the upgrade default. An explicit empty array stays
    // empty (a user who turned every card off must not get them back).
    return this.migratePlainCredentials(file)
  }

  private save(file: SettingsFile): void {
    writeJson(this.filePath, file)
  }

  /**
   * `plain:` records must be rewritten once a keychain is available, or a
   * packaged build keeps reading recoverable plaintext from disk. Without one,
   * the records stay readable and the process warns once.
   */
  private migratePlainCredentials(file: SettingsFile): SettingsFile {
    const canMigrate = app.isPackaged && safeStorage.isEncryptionAvailable()
    let plain = 0
    let migrated = 0
    for (const [card, value] of Object.entries(file.credentials)) {
      if (typeof value !== 'string' || !value.startsWith(PLAIN_PREFIX)) continue
      plain += 1
      if (!canMigrate) continue
      const secret = Buffer.from(value.slice(PLAIN_PREFIX.length), 'base64').toString('utf8')
      try {
        file.credentials[card as ManualCredentialCard] = encryptSecret(secret)
        migrated += 1
      } catch {
        // The keychain failed between the check and the call: keep it readable.
      }
    }
    if (migrated > 0) {
      try {
        this.save(file)
        void appLog('main', `usage: re-encrypted ${migrated} plaintext subscription credential(s)`)
      } catch {
        // The in-memory value is ciphertext; the next load retries.
      }
    } else if (plain > 0 && !warnedPlainCredentials) {
      warnedPlainCredentials = true
      void appLog(
        'main',
        `usage: ${plain} subscription credential(s) are still stored as plain: — no OS keychain, readable but not encrypted at rest`
      )
    }
    return file
  }

  /** Public, secret-free settings shape. */
  getSettings(): SubscriptionSettings {
    const file = this.load()
    const settings = sanitizeSubscriptionSettings({
      // `null` = the file never recorded a list (first run / an older build), so
      // the sanitizer supplies the upgrade default. An explicit empty array is a
      // real "the user disabled everything" and is kept as such.
      ...(file.enabled === null ? {} : { enabled: file.enabled }),
      order: file.order
    })
    const credentials: Partial<Record<ManualCredentialCard, boolean>> = {}
    for (const card of Object.keys(file.credentials)) {
      if (isManualCredentialCard(card)) credentials[card] = true
    }
    return { ...settings, credentials }
  }

  /** Update `enabled` / `order`; unknown fields are ignored. */
  updateSettings(raw: unknown): SubscriptionSettings {
    const file = this.load()
    const patch = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
    // Only an ARRAY patch replaces a list: a malformed IPC payload must not be
    // read as "the user emptied it".
    if (Array.isArray(patch.enabled)) file.enabled = sanitizeSubscriptionKeys(patch.enabled)
    if (Array.isArray(patch.order)) file.order = sanitizeSubscriptionKeys(patch.order)
    this.save(file)
    return this.getSettings()
  }

  /** The decrypted credential, main-process only; never crosses IPC. */
  getCredential(card: unknown): string | null {
    if (!isManualCredentialCard(card)) return null
    return decryptSecret(this.load().credentials[card]) ?? null
  }

  hasCredential(card: unknown): boolean {
    if (!isManualCredentialCard(card)) return false
    return typeof this.load().credentials[card] === 'string'
  }

  /**
   * Encrypt and store a pasted credential. Returns `no-keystore` when a packaged
   * build has no safeStorage, `invalid` for text that is not a credential, and
   * `write-failed` when the file cannot be written.
   */
  saveCredential(
    card: unknown,
    rawText: unknown
  ): { ok: true } | { ok: false; reason: 'invalid' | 'no-keystore' | 'write-failed' } {
    if (!isManualCredentialCard(card)) return { ok: false, reason: 'invalid' }
    const text = sanitizeCredentialText(rawText)
    if (text === null) return { ok: false, reason: 'invalid' }
    let blob: string
    try {
      blob = encryptSecret(text)
    } catch {
      return { ok: false, reason: 'no-keystore' }
    }
    const file = this.load()
    file.credentials[card] = blob
    try {
      this.save(file)
      return { ok: true }
    } catch {
      return { ok: false, reason: 'write-failed' }
    }
  }

  clearCredential(card: unknown): void {
    if (!isManualCredentialCard(card)) return
    const file = this.load()
    if (file.credentials[card] === undefined) return
    delete file.credentials[card]
    try {
      this.save(file)
    } catch {
      // A failed clear leaves the old blob; the next save overwrites it anyway.
    }
  }
}

// ---------------------------------------------------------------------------
// Quota snapshot cache
// ---------------------------------------------------------------------------

const CACHE_WRITE_DELAY_MS = 300
/** Entries older than this are dropped at load; a month-old percentage is noise. */
export const QUOTA_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60_000
/** The registry has 25 cards; a few extra slots tolerate key drift. */
export const QUOTA_CACHE_MAX_ENTRIES = 32

interface CacheFile {
  version: number
  entries: QuotaSnapshot
}

/**
 * A provider id as a cache key: lowercase letters, digits and dashes, bounded.
 * A credential digest must never be persisted, and an unexpected key means a
 * file this build did not write.
 */
const KEY_RE = /^[a-z0-9-]{1,40}$/

/**
 * The IDE's slot was `antigravity` before the three-flavour split; that reading
 * belongs to `antigravity-ide` now. Version 1 is the split.
 */
const IDE_SLOT = 'antigravity-ide'
const APP_SLOT = 'antigravity'

function sanitizeSnapshot(raw: unknown, now: number): QuotaSnapshot {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: QuotaSnapshot = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!KEY_RE.test(key)) continue
    if (value === null || typeof value !== 'object') continue
    const entry = value as { at?: unknown; result?: unknown }
    const at = typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : null
    const result = entry.result
    if (at == null || result === null || typeof result !== 'object') continue
    // A future stamp (clock correction) or an ancient one cannot describe a
    // reading this build should paint.
    if (at > now + 24 * 60 * 60_000 || now - at > QUOTA_CACHE_MAX_AGE_MS) continue
    const outcome = result as QuotaOutcome
    if (outcome.available !== true || typeof outcome.body !== 'string') continue
    out[key] = { at, result: { available: true, body: outcome.body } }
    if (Object.keys(out).length >= QUOTA_CACHE_MAX_ENTRIES) break
  }
  return out
}

export class QuotaSnapshotStore {
  private entries: QuotaSnapshot = {}
  private loaded = false
  private pending: NodeJS.Timeout | null = null

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
    private readonly writeDelayMs = CACHE_WRITE_DELAY_MS
  ) {}

  /** Load what the previous run left behind (dropping stale / failed entries). */
  init(): void {
    let upgraded = false
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as {
        version?: unknown
        entries?: unknown
      }
      this.entries = sanitizeSnapshot(parsed?.entries, this.now())
      const older = typeof parsed?.version !== 'number' || parsed.version < CACHE_VERSION
      if (older && this.entries[APP_SLOT] !== undefined) {
        // Only an older file is touched: one written by a newer build may use
        // the slot for the app already. The IDE's own reading wins when both
        // exist (the pre-split slot then holds the IDE's older reading).
        if (this.entries[IDE_SLOT] === undefined) this.entries[IDE_SLOT] = this.entries[APP_SLOT]
        delete this.entries[APP_SLOT]
        upgraded = true
      }
    } catch (error) {
      if (existsSync(this.filePath)) backupUnparseable(this.filePath, error)
      this.entries = {}
    }
    this.loaded = true
    if (upgraded) this.writeNow()
  }

  read(): QuotaSnapshot {
    return this.loaded ? { ...this.entries } : {}
  }

  /** Record a successful outcome; a failure is ignored on purpose. */
  save(cardKey: string, result: QuotaOutcome): void {
    if (!KEY_RE.test(cardKey)) return
    if (result.available !== true || typeof result.body !== 'string') return
    this.entries[cardKey] = { at: this.now(), result: { available: true, body: result.body } }
    this.scheduleWrite()
  }

  /** Drop one card's cached reading (after its credential changed). */
  drop(cardKey: string): void {
    if (this.entries[cardKey] === undefined) return
    delete this.entries[cardKey]
    this.scheduleWrite()
  }

  private scheduleWrite(): void {
    if (this.pending) return
    this.pending = setTimeout(() => {
      this.pending = null
      this.writeNow()
    }, this.writeDelayMs)
    this.pending.unref()
  }

  private writeNow(): void {
    try {
      writeJson(this.filePath, { version: CACHE_VERSION, entries: this.entries } satisfies CacheFile)
    } catch {
      // A cache that cannot be written is not a failure the user must see; the
      // next refresh tries again.
    }
  }

  /** Wait for a queued write (tests and the normal quit path). */
  flush(): void {
    if (this.pending) {
      clearTimeout(this.pending)
      this.pending = null
    }
    if (this.loaded) this.writeNow()
  }

  /** Header of an entry, or null — the service paints these before probing. */
  entry(cardKey: string): QuotaSnapshotEntry | null {
    return this.entries[cardKey] ?? null
  }
}

export function defaultSubscriptionSettingsPath(userDataPath: string): string {
  return `${userDataPath}/usage-subscriptions.json`
}

export function defaultQuotaCachePath(userDataPath: string): string {
  return `${userDataPath}/usage-quota-cache.json`
}
