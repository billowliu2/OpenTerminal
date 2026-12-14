import type { PushFetch } from '../../shared/usage/push'

/**
 * WeChat iLink bot platform client (the subset P4b push needs).
 *
 * Ported from the source project's `weixin-ilink.ts` WITHOUT the QR login /
 * activation flow: this app only stores a bot token the user already has, so
 * the login endpoints and the `qrcode` dependency stay out.
 *
 * Protocol (reversed from ZCode's bundled renderer; no public docs):
 * - getupdates: POST /ilink/bot/getupdates `{base_info, get_updates_buf}`
 *   authenticated with the bot token. It doubles as the session keep-alive
 *   (the platform "prepares" the send path while an authenticated poll is
 *   live) and as the cursor source: the next opaque buffer hides under
 *   get_updates_buf/buf/next_buf/…
 * - sendmessage: see `webhookChannels.ts`; it answers
 *   `{ret:-2,errmsg:"prepare failed"}` against an unprepared session.
 *
 * The token crosses into this module but is never logged and never persisted
 * here; only the opaque cursor lands on disk (see `weixinSession.ts`).
 */

const ILINK_BASE = 'https://ilinkai.weixin.qq.com'
const ILINK_PREFIX = '/ilink/bot'
/** getupdates is a SERVER-SIDE LONG POLL; an unscanned/unfed session holds ~30s. */
export const ILINK_POLL_TIMEOUT_MS = 45_000

export interface IlinkUpdatesResult {
  /** The from_user_id of an incoming message, when one arrived this round */
  userId?: string
  /** Opaque cursor to send on the next getupdates (get_updates_buf family) */
  nextBuf?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readString(o: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = o[key]
    if (typeof value === 'string' && value) return value
  }
  return ''
}

function readNumber(o: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = o[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

/** Unwrap {data: {...}} envelopes and fail on nonzero ret/errcode */
function unwrap(payload: unknown, what: string): Record<string, unknown> {
  const root = isRecord(payload) ? payload : {}
  const data = isRecord(root.data) ? { ...root, ...root.data } : root
  const ret = readNumber(data, 'ret')
  const errcode = readNumber(data, 'errcode')
  if ((ret != null && ret !== 0) || (errcode != null && errcode !== 0)) {
    throw new Error(
      `${what} failed: ${
        readString(data, 'errmsg', 'message') || `ret=${ret ?? ''} errcode=${errcode ?? ''}`
      }`
    )
  }
  return data
}

async function postJson(
  fetcher: PushFetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  // Compose an optional caller abort with the per-request timeout
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout
  const res = await fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: combined
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return unwrap(await res.json(), url.slice(url.lastIndexOf('/') + 1))
}

/** Auth headers every authenticated /ilink/bot call needs (mirrors ZCode) */
export function ilinkAuthHeaders(botToken: string): Record<string, string> {
  return {
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${botToken}`,
    'X-WECHAT-UIN': Buffer.from(
      String(Math.floor(Math.random() * 4_294_967_296)),
      'utf8'
    ).toString('base64')
  }
}

/**
 * Read the opaque getupdates cursor ZCode tracks as get_updates_buf/buf/….
 * Persisting it across restarts is what stops the server replaying the whole
 * backlog and keeps its view of client progress sane.
 */
function readNextBuf(data: Record<string, unknown>): string | undefined {
  const container = isRecord(data.data) ? { ...data, ...data.data } : data
  for (const key of ['get_updates_buf', 'buf', 'next_buf', 'nextBuf', 'getUpdatesBuf', 'syncKey']) {
    const value = container[key]
    if (typeof value === 'string' && value) return value
  }
  return undefined
}

/**
 * One getupdates round with an explicit cursor. The keep-alive loop feeds the
 * persisted cursor; recovery/activation passes whatever it has.
 *
 * Response shape mirrors ZCode's parser: after unwrapping `data`, the message
 * list hides under one of msgs/messages/updates/items/list, each item carrying
 * the sender in from_user_id/from/from_user/fromUser/user/user_id/userId (or
 * nested from/sender objects with id/wxid). Items with message_type 2 are the
 * bot's OWN sends — never an incoming activation message.
 */
export async function ilinkGetUpdates(
  fetcher: PushFetch,
  botToken: string,
  buf: string,
  timeoutMs: number = ILINK_POLL_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<IlinkUpdatesResult> {
  const data = await postJson(
    fetcher,
    `${ILINK_BASE}${ILINK_PREFIX}/getupdates`,
    ilinkAuthHeaders(botToken),
    // base_info rides on EVERY /ilink/bot request in ZCode's client — omitting
    // it made getupdates come back with an empty message list
    { base_info: { channel_version: '2.0.0' }, get_updates_buf: buf },
    timeoutMs,
    signal
  )
  const containers: unknown[] = [
    data.msgs,
    data.messages,
    data.updates,
    data.items,
    data.list,
    data.item_list,
    data.msg_list,
    isRecord(data.msg) ? data.msg.item_list : undefined,
    isRecord(data.message) ? data.message.item_list : undefined
  ]
  for (const list of containers) {
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      if (!isRecord(raw)) continue
      const inner = isRecord(raw.msg) ? raw.msg : isRecord(raw.message) ? raw.message : undefined
      const candidates = [raw, ...(inner ? [inner] : [])]
      for (const candidate of candidates) {
        // message_type 2 = the bot's own outgoing messages; never activation
        if (candidate.message_type === 2) continue
        const userId =
          readString(
            candidate,
            'from_user_id',
            'from',
            'from_user',
            'fromUser',
            'user',
            'user_id',
            'userId'
          ) ||
          (isRecord(candidate.from) ? readString(candidate.from, 'id', 'wxid') : '') ||
          (isRecord(candidate.sender) ? readString(candidate.sender, 'id', 'wxid') : '')
        if (userId) return { userId, nextBuf: readNextBuf(data) }
      }
    }
  }
  return { nextBuf: readNextBuf(data) }
}

/** True when the platform answered with its "prepare failed" shape */
export function isIlinkPrepareFailed(json: unknown): boolean {
  if (json == null || typeof json !== 'object') return false
  const obj = json as Record<string, unknown>
  const layers = [obj, obj.data, obj.result].filter(
    (layer): layer is Record<string, unknown> =>
      layer != null && typeof layer === 'object' && !Array.isArray(layer)
  )
  return layers.some((layer) => {
    const ret = layer.ret
    const msg =
      typeof layer.errmsg === 'string'
        ? layer.errmsg
        : typeof layer.message === 'string'
          ? layer.message
          : ''
    return ret === -2 || ret === '-2' || /prepare failed/i.test(msg)
  })
}
