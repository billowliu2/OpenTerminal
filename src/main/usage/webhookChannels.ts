import { createHmac, randomUUID } from 'node:crypto'

import type { PushChannelId, PushCredential } from '../../shared/usage/push'

/**
 * Alert-push channel adapters (pure, testable without Electron).
 *
 * The renderer supplies only a channel id and the write-only credential draft;
 * this module owns every platform-specific payload shape so the IPC surface
 * stays a narrow "send through channel X" instead of an open POST proxy.
 * Response semantics differ per platform too — the success check lives here for
 * the same reason.
 *
 * Platform notes (ported from the source project, verified 2026-09/2026-11):
 * - wecom:     POST <webhook> {msgtype:"markdown", markdown:{content}};
 *              HTTP 200 + {"errcode":0}.
 * - feishu:    POST <webhook> {msg_type:"text", content:{text}}; signed bots add
 *              `timestamp` (seconds) + `sign` = base64(HmacSHA256(
 *              key=`${timestamp}\n${secret}`, message empty)).
 * - dingtalk:  POST <webhook> {msgtype:"markdown", markdown:{title,text}};
 *              signed bots append `timestamp=<ms>&sign=<urlEncode(base64(
 *              HmacSHA256(key=secret, msg=`${ms}\n${secret}`)))` to the URL.
 * - discord:   POST <webhook> {content}; success is HTTP 204 No Content.
 * - slack:     POST <hooks.slack.com webhook> {text}; HTTP 2xx and a plain-text
 *              "ok" body.
 * - bark:      POST <server>/<key> {title, body}; {"code":200}.
 * - ntfy:      POST <server>/<topic> with text/plain and X-Title; HTTP 200 with
 *              a JSON publish receipt ({"id":...}).
 * - telegram:  POST https://api.telegram.org/bot<token>/sendMessage
 *              {chat_id, text}; {"ok":true}.
 * - weixin:    POST https://ilinkai.weixin.qq.com/ilink/bot/sendmessage with a
 *              Bearer iLink bot token; fail-closed ack (zero ret/errcode or a
 *              message_id, otherwise the platform silently dropped the message).
 */

/** message_type/message_state constants from the iLink send payload */
const WEIXIN_MESSAGE_TYPE = 2
const WEIXIN_MESSAGE_STATE = 2
/** Weixin item_list text type */
const WEIXIN_TEXT_ITEM = 1

export const WECOM_CONTENT_LIMIT = 3_800
export const DINGTALK_CONTENT_LIMIT = 3_800
export const TELEGRAM_TEXT_LIMIT = 4_000
export const DISCORD_CONTENT_LIMIT = 2_000
export const BARK_BODY_LIMIT = 4_096
export const NTFY_BODY_LIMIT = 4_096
export const NTFY_TITLE_LIMIT = 200
export const WEIXIN_TEXT_LIMIT = 3_500
export const BARK_DEFAULT_SERVER = 'https://api.day.app'
export const NTFY_DEFAULT_SERVER = 'https://ntfy.sh'
export const WEIXIN_SEND_URL = 'https://ilinkai.weixin.qq.com/ilink/bot/sendmessage'

export interface ChannelRequest {
  url: string
  /** Serialized body (JSON, except ntfy's plain text) */
  body: string
  /** Extra headers beyond content-type (e.g. the weixin Bearer token) */
  headers?: Record<string, string>
}

function str(v: string | undefined): string {
  return typeof v === 'string' ? v.trim() : ''
}

/** Feishu signature: HmacSHA256 keyed by `${seconds}\n${secret}` over an empty message, base64 */
export function feishuSign(seconds: number, secret: string): string {
  return createHmac('sha256', `${seconds}\n${secret}`).update('').digest('base64')
}

/** DingTalk signature: HmacSHA256 keyed by the secret over `${ms}\n${secret}`, base64 + urlEncode */
export function dingtalkSign(ms: number, secret: string): string {
  const raw = createHmac('sha256', secret).update(`${ms}\n${secret}`).digest('base64')
  return encodeURIComponent(raw)
}

/** Append the DingTalk signed query parameters to the webhook URL */
function signedDingtalkUrl(url: string, secret: string, nowMs: number): string {
  const joiner = url.includes('?') ? '&' : '?'
  return `${url}${joiner}timestamp=${nowMs}&sign=${dingtalkSign(nowMs, secret)}`
}

/** Assemble the request for one channel; null when the credential is unusable */
export function buildChannelRequest(
  channel: PushChannelId,
  cred: PushCredential,
  title: string,
  body: string,
  nowMs: number = Date.now()
): ChannelRequest | null {
  switch (channel) {
    case 'wecom': {
      const url = str(cred.url)
      if (!url.startsWith('https://')) return null
      const content = `**${title}**\n${body.split('\n').map((line) => `> ${line}`).join('\n')}`
      return {
        url,
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { content: content.slice(0, WECOM_CONTENT_LIMIT) }
        })
      }
    }
    case 'feishu': {
      const url = str(cred.url)
      if (!url.startsWith('https://')) return null
      const secret = str(cred.secret)
      // Compute the second once: two calls can straddle a boundary and send a
      // sign that does not match the timestamp beside it.
      const sign = secret
        ? (() => {
            const seconds = Math.floor(nowMs / 1_000)
            return { timestamp: seconds, sign: feishuSign(seconds, secret) }
          })()
        : {}
      return {
        url,
        body: JSON.stringify({ msg_type: 'text', content: { text: `${title}\n${body}` }, ...sign })
      }
    }
    case 'dingtalk': {
      const url = str(cred.url)
      if (!url.startsWith('https://')) return null
      const secret = str(cred.secret)
      const finalUrl = secret ? signedDingtalkUrl(url, secret, nowMs) : url
      return {
        url: finalUrl,
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { title, text: `**${title}**\n${body}`.slice(0, DINGTALK_CONTENT_LIMIT) }
        })
      }
    }
    case 'discord': {
      const url = str(cred.url)
      if (!url.startsWith('https://')) return null
      return {
        url,
        body: JSON.stringify({ content: `${title}\n${body}`.slice(0, DISCORD_CONTENT_LIMIT) })
      }
    }
    case 'slack': {
      const url = str(cred.url)
      // The Slack App webhook URL is host-bound; anything else is a mis-paste
      if (!url.startsWith('https://hooks.slack.com/')) return null
      return { url, body: JSON.stringify({ text: `${title}\n${body}` }) }
    }
    case 'bark': {
      const key = str(cred.key)
      if (!key) return null
      const server = str(cred.url) || BARK_DEFAULT_SERVER
      if (!server.startsWith('https://')) return null
      return {
        url: `${server.replace(/\/+$/, '')}/${encodeURIComponent(key)}`,
        body: JSON.stringify({ title, body: body.slice(0, BARK_BODY_LIMIT) })
      }
    }
    case 'ntfy': {
      const server = str(cred.url) || NTFY_DEFAULT_SERVER
      const topic = str(cred.topic)
      if (!server.startsWith('https://') || !topic) return null
      return {
        url: `${server.replace(/\/+$/, '')}/${encodeURIComponent(topic)}`,
        headers: { 'Content-Type': 'text/plain', 'X-Title': title.slice(0, NTFY_TITLE_LIMIT) },
        body: body.slice(0, NTFY_BODY_LIMIT)
      }
    }
    case 'telegram': {
      const token = str(cred.token)
      const chatId = str(cred.chatId)
      // Bot tokens look like "123456:ABC-DEF…"; reject obvious garbage early
      if (!/^[\w-]+:[\w-]+$/.test(token) || !chatId) return null
      return {
        url: `https://api.telegram.org/bot${token}/sendMessage`,
        body: JSON.stringify({
          chat_id: chatId,
          // Plain text: alert copy may contain characters Telegram's markdown
          // parser rejects, and a parse error would drop the whole message.
          text: `${title}\n${body}`.slice(0, TELEGRAM_TEXT_LIMIT)
        })
      }
    }
    case 'weixin': {
      const token = str(cred.token)
      const userId = str(cred.userId)
      if (!token || !userId) return null
      const text = `${title}\n${body}`.replace(/\r\n|\r|\n/g, '\r\n')
      return {
        url: WEIXIN_SEND_URL,
        headers: {
          AuthorizationType: 'ilink_bot_token',
          Authorization: `Bearer ${token}`,
          'X-WECHAT-UIN': Buffer.from(
            String(Math.floor(Math.random() * 4_294_967_296)),
            'utf8'
          ).toString('base64')
        },
        body: JSON.stringify({
          base_info: { channel_version: '2.0.0' },
          msg: {
            from_user_id: userId,
            to_user_id: userId,
            client_id: randomUUID(),
            message_type: WEIXIN_MESSAGE_TYPE,
            message_state: WEIXIN_MESSAGE_STATE,
            item_list: [{ type: WEIXIN_TEXT_ITEM, text_item: { text: text.slice(0, WEIXIN_TEXT_LIMIT) } }]
          }
        })
      }
    }
  }
}

/**
 * Whether a channel's HTTP response signals success. `json` is the parsed body
 * when it was valid JSON, null otherwise. `bodyText` is the raw body, needed by
 * Slack whose ack is the plain text "ok".
 */
export function isChannelSuccess(
  channel: PushChannelId,
  httpOk: boolean,
  json: unknown,
  bodyText: string = ''
): boolean {
  if (!httpOk) return false
  // Channels whose success shape is the status alone: Discord answers 204 No
  // Content, Slack a plain-text "ok" — neither is JSON, so the parseable-ack
  // rule below must not swallow them.
  if (channel === 'discord') return true
  if (channel === 'slack') return bodyText.trim().toLowerCase() === 'ok'
  if (channel === 'ntfy') {
    // 200 always carries the JSON {"id":...} publish receipt; an unparseable
    // body (gateway HTML) proves nothing arrived, so ntfy stays fail-closed.
    return json != null && typeof json === 'object'
  }
  if (json == null || typeof json !== 'object') {
    // An unparseable 200 body (gateway HTML page etc.) proves nothing arrived:
    // every remaining channel needs a parseable ack to count success.
    return false
  }
  const obj = json as Record<string, unknown>
  switch (channel) {
    case 'wecom':
    case 'dingtalk':
      return obj.errcode === 0
    case 'feishu':
      return obj.code === 0 || obj.StatusCode === 0
    case 'telegram':
      return obj.ok === true
    case 'bark':
      return obj.code === 200
    case 'weixin': {
      // Fail-closed delivery ack: a real delivery carries either an explicit
      // zero code or a message_id. HTTP 200 with NEITHER is the platform's
      // silent-drop shape (ret=0 without message_id never renders), treating it
      // as success is exactly how "test says ok but nothing arrives" happens.
      const layers = responseLayers(obj)
      if (layers.some(nonzeroCode)) return false
      return layers.some(hasMessageId)
    }
  }
}

/** Short stable error detail for a failed channel response */
export function channelErrorDetail(channel: PushChannelId, status: number, json: unknown): string {
  if (json != null && typeof json === 'object') {
    const layers = responseLayers(json as Record<string, unknown>)
    // No delivery ack anywhere: report what the platform actually said
    // (usually a bare {} or {ret:0}) instead of a misleading bare status.
    // Telegram's failure shape is `{ok:false, description}` with no code, so
    // its description is surfaced before falling back to `-noack`.
    if (!layers.some(hasMessageId) && !layers.some(nonzeroCode)) {
      for (const layer of layers) {
        if (layer.ok === false) {
          const text = messageText(layer)
          if (text) return `${channel}-${status}: ${text}`
        }
      }
      return `${channel}-noack`
    }
    for (const layer of layers) {
      const text = messageText(layer)
      if (text) {
        const code = layer.errcode ?? layer.errCode ?? layer.code ?? layer.ret ?? status
        return `${channel}-${String(code)}: ${text}`
      }
    }
    for (const layer of layers) {
      if (layer.errcode != null) return `${channel}-${String(layer.errcode)}`
      if (layer.errCode != null) return `${channel}-${String(layer.errCode)}`
      if (layer.code != null) return `${channel}-${String(layer.code)}`
      if (layer.ret != null) return `${channel}-${retLabel(layer.ret)}`
    }
  }
  return `HTTP ${status}`
}

/** weixin ret codes carry no message; make the detail less cryptic than a bare number */
function retLabel(ret: unknown): string {
  return typeof ret === 'number' ? `ret${ret}` : String(ret)
}

/** Plain-object view of the root plus the known data/result envelopes */
function responseLayers(obj: Record<string, unknown>): Record<string, unknown>[] {
  return [obj, envelope(obj.data), envelope(obj.result)].filter(
    (layer): layer is Record<string, unknown> => layer !== null
  )
}

function envelope(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** True when the layer carries a delivery ack id (message_id spellings) */
function hasMessageId(o: Record<string, unknown>): boolean {
  for (const key of ['message_id', 'messageId', 'msg_id', 'msgid']) {
    const value = o[key]
    if (typeof value === 'string' ? value !== '' : typeof value === 'number' && Number.isFinite(value)) {
      return true
    }
  }
  return false
}

/** True when the layer carries an explicit nonzero platform code (number or numeric string) */
function nonzeroCode(o: Record<string, unknown>): boolean {
  for (const key of ['ret', 'errcode', 'errCode', 'code']) {
    const value = o[key]
    if (typeof value === 'number' && Number.isFinite(value) && value !== 0) return true
    if (
      typeof value === 'string' &&
      value.trim() !== '' &&
      Number.isFinite(Number(value)) &&
      Number(value) !== 0
    ) {
      return true
    }
  }
  return false
}

/** First human-readable message under any common key spelling (case-insensitive) */
function messageText(o: Record<string, unknown>): string | null {
  for (const [key, value] of Object.entries(o)) {
    if (
      typeof value === 'string' &&
      value &&
      /^(err_?msg|msg|message|description|desc|detail|reason|error)$/i.test(key)
    ) {
      return value
    }
  }
  return null
}
