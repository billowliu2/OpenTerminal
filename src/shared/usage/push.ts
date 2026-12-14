/**
 * Alert-push contract (P4b): the nine external channels, the write-only draft
 * shape the renderer may send, the sanitized public shape it gets back, the
 * push log and the cooldown/backoff constants.
 *
 * PURE module: no imports and no side effects, so the renderer, the main
 * process and `tests/usage-webhook-channels.mjs` (Node type stripping) all read
 * the same catalogue. Credential values are never part of the public shape —
 * `has` only says which pieces are stored, `host`/`target` are display values
 * with every secret path segment stripped.
 */

export const PUSH_CHANNELS = [
  'wecom',
  'feishu',
  'dingtalk',
  'discord',
  'slack',
  'bark',
  'ntfy',
  'telegram',
  'weixin'
] as const

export type PushChannelId = (typeof PUSH_CHANNELS)[number]

const CHANNEL_SET: ReadonlySet<string> = new Set(PUSH_CHANNELS)

export function isPushChannelId(value: unknown): value is PushChannelId {
  return typeof value === 'string' && CHANNEL_SET.has(value)
}

/** Credential pieces for any channel; only the relevant fields are used. */
export interface PushCredential {
  /** wecom / feishu / dingtalk / discord / slack webhook URL; bark / ntfy server base */
  url?: string
  /** telegram bot token / weixin iLink bot token */
  token?: string
  /** telegram chat id */
  chatId?: string
  /** weixin: ilink_user_id push target */
  userId?: string
  /** dingtalk / feishu signature secret (机器人安全设置里的加签密钥) */
  secret?: string
  /** bark push key */
  key?: string
  /** ntfy topic */
  topic?: string
}

export const PUSH_CREDENTIAL_FIELDS = [
  'url',
  'token',
  'chatId',
  'userId',
  'secret',
  'key',
  'topic'
] as const

export type PushCredentialField = (typeof PUSH_CREDENTIAL_FIELDS)[number]

/** Write draft. An empty/omitted field keeps the stored value. */
export interface PushChannelDraft extends PushCredential {
  enabled?: boolean
  /** Explicitly drop every stored credential piece for this channel. */
  clearSecrets?: boolean
}

export interface PushSettingsUpdate {
  channels?: Partial<Record<PushChannelId, PushChannelDraft>>
}

/** Which credential pieces are present (never their values). */
export type PushCredentialPresence = Partial<Record<PushCredentialField, boolean>>

/**
 * The only channel shape that crosses IPC toward the renderer. `configured`
 * means "every required piece is stored and passes the channel's own URL/token
 * shape check", so a half-saved draft never claims to be ready.
 */
export interface PushChannelPublic {
  channel: PushChannelId
  enabled: boolean
  configured: boolean
  /** Webhook/self-hosted server host (path and credentials stripped). */
  host?: string
  /** Non-secret target label: telegram chatId, masked WeChat user id. */
  target?: string
  has: PushCredentialPresence
  updatedAt?: number
}

export interface UsagePushSettings {
  channels: PushChannelPublic[]
}

export interface PushSendResult {
  ok: boolean
  status: number
  error?: string
}

/**
 * The transport seam: production uses Electron's `net.fetch`, tests inject a
 * local fixture. Same shape as `fetch`, so no wrapper type can drift.
 */
export type PushFetch = (url: string, init?: RequestInit) => Promise<Response>

/** Newest-first attempt history; bounded to {@link PUSH_MAX_LOG_ENTRIES}. */
export interface PushLogEntry {
  id: string
  ts: number
  channel: PushChannelId
  ok: boolean
  isTest: boolean
  /** How many alerts this attempt carried (1 for a manual test). */
  count: number
  error?: string
}

// ---- bounds -----------------------------------------------------------------

/** The same alert id re-pushes at most once per channel per cooldown window. */
export const PUSH_COOLDOWN_MS = 4 * 60 * 60_000
/** After a failed auto-push a channel rests instead of hammering the platform. */
export const PUSH_FAIL_BACKOFF_MS = 30 * 60_000
/** Hourly re-offer of the still-unread set (works even with refreshMinutes 0). */
export const PUSH_RESEND_INTERVAL_MS = 60 * 60_000

export const PUSH_MAX_COOLDOWN_ENTRIES = 500
export const PUSH_MAX_BACKOFF_ENTRIES = 20
export const PUSH_MAX_LOG_ENTRIES = 30

const URL_MAX = 2_048
const TOKEN_MAX = 1_024
const CHAT_ID_MAX = 128
const USER_ID_MAX = 256
const SECRET_MAX = 1_024
const KEY_MAX = 256
const TOPIC_MAX = 256
const LOG_ID_MAX = 128
const LOG_ERROR_MAX = 300

// ---- channel catalogue (display order = render order) -----------------------

export interface PushFieldMeta {
  key: PushCredentialField
  labelKey: string
  placeholderKey: string
}

export interface PushChannelMeta {
  id: PushChannelId
  nameKey: string
  hintKey: string
  fields: readonly PushFieldMeta[]
}

const webhookUrlField = (placeholderKey: string): PushFieldMeta => ({
  key: 'url',
  labelKey: 'usage.push.field.webhookUrl',
  placeholderKey
})
const secretField = (placeholderKey: string): PushFieldMeta => ({
  key: 'secret',
  labelKey: 'usage.push.field.secret',
  placeholderKey
})
const serverField = (placeholderKey: string): PushFieldMeta => ({
  key: 'url',
  labelKey: 'usage.push.field.server',
  placeholderKey
})

export const PUSH_CHANNEL_META: readonly PushChannelMeta[] = [
  {
    id: 'wecom',
    nameKey: 'usage.push.channels.wecom.name',
    hintKey: 'usage.push.channels.wecom.hint',
    fields: [webhookUrlField('usage.push.ph.wecom')]
  },
  {
    id: 'feishu',
    nameKey: 'usage.push.channels.feishu.name',
    hintKey: 'usage.push.channels.feishu.hint',
    fields: [webhookUrlField('usage.push.ph.feishu'), secretField('usage.push.ph.feishuSecret')]
  },
  {
    id: 'dingtalk',
    nameKey: 'usage.push.channels.dingtalk.name',
    hintKey: 'usage.push.channels.dingtalk.hint',
    fields: [webhookUrlField('usage.push.ph.dingtalk'), secretField('usage.push.ph.dingtalkSecret')]
  },
  {
    id: 'discord',
    nameKey: 'usage.push.channels.discord.name',
    hintKey: 'usage.push.channels.discord.hint',
    fields: [webhookUrlField('usage.push.ph.discord')]
  },
  {
    id: 'slack',
    nameKey: 'usage.push.channels.slack.name',
    hintKey: 'usage.push.channels.slack.hint',
    fields: [webhookUrlField('usage.push.ph.slack')]
  },
  {
    id: 'bark',
    nameKey: 'usage.push.channels.bark.name',
    hintKey: 'usage.push.channels.bark.hint',
    fields: [
      serverField('usage.push.ph.barkServer'),
      { key: 'key', labelKey: 'usage.push.field.key', placeholderKey: 'usage.push.ph.barkKey' }
    ]
  },
  {
    id: 'ntfy',
    nameKey: 'usage.push.channels.ntfy.name',
    hintKey: 'usage.push.channels.ntfy.hint',
    fields: [
      serverField('usage.push.ph.ntfyServer'),
      { key: 'topic', labelKey: 'usage.push.field.topic', placeholderKey: 'usage.push.ph.ntfyTopic' }
    ]
  },
  {
    id: 'telegram',
    nameKey: 'usage.push.channels.telegram.name',
    hintKey: 'usage.push.channels.telegram.hint',
    fields: [
      { key: 'token', labelKey: 'usage.push.field.botToken', placeholderKey: 'usage.push.ph.telegramToken' },
      { key: 'chatId', labelKey: 'usage.push.field.chatId', placeholderKey: 'usage.push.ph.telegramChatId' }
    ]
  },
  {
    id: 'weixin',
    nameKey: 'usage.push.channels.weixin.name',
    hintKey: 'usage.push.channels.weixin.hint',
    fields: [
      { key: 'token', labelKey: 'usage.push.field.botToken', placeholderKey: 'usage.push.ph.weixinToken' },
      { key: 'userId', labelKey: 'usage.push.field.userId', placeholderKey: 'usage.push.ph.weixinUserId' }
    ]
  }
]

export function pushChannelMeta(channel: PushChannelId): PushChannelMeta {
  return PUSH_CHANNEL_META.find((meta) => meta.id === channel) ?? PUSH_CHANNEL_META[0]
}

/** Telegram bot tokens look like `123456:ABC-DEF…`; reject obvious garbage early. */
export function isTelegramTokenShape(token: string): boolean {
  return /^[\w-]+:[\w-]+$/.test(token)
}

function nonEmpty(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Whether the stored credential can build a request. Mirrors the per-channel
 * checks in `webhookChannels.buildChannelRequest`; kept here so the public
 * `configured` flag never disagrees with what the sender would accept.
 */
export function isPushCredentialComplete(channel: PushChannelId, cred: PushCredential): boolean {
  const url = nonEmpty(cred.url)
  switch (channel) {
    case 'wecom':
    case 'feishu':
    case 'dingtalk':
    case 'discord':
      return url.startsWith('https://')
    case 'slack':
      return url.startsWith('https://hooks.slack.com/')
    case 'bark': {
      const key = nonEmpty(cred.key)
      return key.length > 0 && (url.length === 0 || url.startsWith('https://'))
    }
    case 'ntfy': {
      const topic = nonEmpty(cred.topic)
      return topic.length > 0 && (url.length === 0 || url.startsWith('https://'))
    }
    case 'telegram':
      return isTelegramTokenShape(nonEmpty(cred.token)) && nonEmpty(cred.chatId).length > 0
    case 'weixin':
      return nonEmpty(cred.token).length > 0 && nonEmpty(cred.userId).length > 0
  }
}

function bounded(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function boundedField(field: PushCredentialField, value: unknown): string | undefined {
  switch (field) {
    case 'url':
      return bounded(value, URL_MAX)
    case 'token':
      return bounded(value, TOKEN_MAX)
    case 'chatId':
      return bounded(value, CHAT_ID_MAX)
    case 'userId':
      return bounded(value, USER_ID_MAX)
    case 'secret':
      return bounded(value, SECRET_MAX)
    case 'key':
      return bounded(value, KEY_MAX)
    case 'topic':
      return bounded(value, TOPIC_MAX)
  }
}

/** Sanitize a credential read from disk / IPC: known string fields only. */
export function sanitizePushCredential(raw: unknown): PushCredential {
  const src = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out: PushCredential = {}
  for (const field of PUSH_CREDENTIAL_FIELDS) {
    const value = boundedField(field, src[field])
    if (value !== undefined) out[field] = value
  }
  return out
}

/** Sanitize one write draft; empty strings are dropped so they keep the old value. */
export function sanitizePushChannelDraft(raw: unknown): PushChannelDraft {
  const src = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out: PushChannelDraft = { ...sanitizePushCredential(src) }
  if (typeof src.enabled === 'boolean') out.enabled = src.enabled
  if (src.clearSecrets === true) out.clearSecrets = true
  return out
}

export function sanitizePushSettingsUpdate(raw: unknown): Required<PushSettingsUpdate> {
  const src = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const rawChannels =
    src.channels !== null && typeof src.channels === 'object' && !Array.isArray(src.channels)
      ? (src.channels as Record<string, unknown>)
      : {}
  const channels: Partial<Record<PushChannelId, PushChannelDraft>> = {}
  for (const channel of PUSH_CHANNELS) {
    const value = rawChannels[channel]
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    channels[channel] = sanitizePushChannelDraft(value)
  }
  return { channels }
}

/**
 * Merge a draft over the stored credential. Returns null when the result would
 * carry no credential at all (an empty draft over an empty record, or an
 * explicit clear), which the store turns into "not configured".
 */
export function mergePushCredential(
  existing: PushCredential,
  draft: PushChannelDraft
): PushCredential | null {
  if (draft.clearSecrets === true) return null
  const merged: PushCredential = {}
  for (const field of PUSH_CREDENTIAL_FIELDS) {
    const value = draft[field] ?? existing[field]
    if (value !== undefined && value.length > 0) merged[field] = value
  }
  return PUSH_CREDENTIAL_FIELDS.some((field) => merged[field] !== undefined) ? merged : null
}

function safeHost(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  try {
    return new URL(raw.trim()).host || undefined
  } catch {
    return undefined
  }
}

function maskUserId(raw: string | undefined): string | undefined {
  const value = nonEmpty(raw)
  if (value.length === 0) return undefined
  return value.length > 6 ? `…${value.slice(-6)}` : '…'
}

/** Build the public (secret-free) view of one channel. */
export function publicPushChannel(
  channel: PushChannelId,
  enabled: boolean,
  cred: PushCredential | undefined,
  updatedAt?: number
): PushChannelPublic {
  const safe = cred ?? {}
  const has: PushCredentialPresence = {}
  for (const field of PUSH_CREDENTIAL_FIELDS) {
    if (nonEmpty(safe[field]).length > 0) has[field] = true
  }
  const out: PushChannelPublic = {
    channel,
    enabled,
    configured: isPushCredentialComplete(channel, safe),
    has
  }
  const host = safeHost(safe.url)
  if (host !== undefined) out.host = host
  if (channel === 'telegram') {
    const chatId = nonEmpty(safe.chatId)
    if (chatId.length > 0) out.target = chatId
  } else if (channel === 'weixin') {
    const target = maskUserId(safe.userId)
    if (target !== undefined) out.target = target
  }
  if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0) {
    out.updatedAt = updatedAt
  }
  return out
}

/** All nine channels, disabled and unconfigured. */
export function defaultPushSettings(): UsagePushSettings {
  return {
    channels: PUSH_CHANNELS.map((channel) => publicPushChannel(channel, false, undefined))
  }
}

/** Normalize a log error: single line, bounded, and never a URL. */
export function sanitizePushError(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const line = raw.replace(/\s+/g, ' ').trim()
  if (line.length === 0) return undefined
  const withoutUrl = line.replace(/https?:\/\/\S+/gi, '[url]')
  return withoutUrl.length > LOG_ERROR_MAX ? `${withoutUrl.slice(0, LOG_ERROR_MAX)}…` : withoutUrl
}

export function sanitizePushLogEntry(raw: unknown): PushLogEntry | null {
  const src = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const id = bounded(src.id, LOG_ID_MAX)
  const ts = typeof src.ts === 'number' && Number.isFinite(src.ts) ? src.ts : null
  if (id === undefined || ts === null || !isPushChannelId(src.channel)) return null
  if (typeof src.ok !== 'boolean') return null
  const count =
    typeof src.count === 'number' && Number.isFinite(src.count)
      ? Math.max(0, Math.round(src.count))
      : 0
  const entry: PushLogEntry = {
    id,
    ts,
    channel: src.channel,
    ok: src.ok,
    isTest: src.isTest === true,
    count
  }
  if (!src.ok) {
    const error = sanitizePushError(src.error)
    if (error !== undefined) entry.error = error
  }
  return entry
}

/** Newest-first, de-duplicated, capped log history. */
export function sanitizePushLogEntries(raw: unknown): PushLogEntry[] {
  if (!Array.isArray(raw)) return []
  const out: PushLogEntry[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= PUSH_MAX_LOG_ENTRIES) break
    const entry = sanitizePushLogEntry(item)
    if (entry === null || seen.has(entry.id)) continue
    seen.add(entry.id)
    out.push(entry)
  }
  return out
}
