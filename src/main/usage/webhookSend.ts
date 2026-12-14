import { net } from 'electron'

import type {
  PushChannelId,
  PushCredential,
  PushFetch,
  PushSendResult
} from '../../shared/usage/push'
import {
  buildChannelRequest,
  channelErrorDetail,
  isChannelSuccess
} from './webhookChannels'
import { isIlinkPrepareFailed } from './weixinIlink'
import type { IlinkSession } from './weixinSession'

/**
 * Delivers one alert batch through one channel.
 *
 * Every send — the background engine and the "send test" button — goes through
 * the same function, so a cold-start iLink push warms/recovers its session
 * exactly like an interactive test does. Arguments arrive from IPC and from
 * internal callers, so they are validated here once.
 *
 * Transport policy:
 *  - 15s per attempt, `redirect: 'error'` (a 307/308 would replay the alert
 *    body to whatever host Location names);
 *  - one retry on a transport-level failure — the iLink endpoint occasionally
 *    black-holes one request while the next answers instantly;
 *  - a deterministic platform rejection is returned immediately, never retried;
 *  - a weixin `prepare failed` spends the retry slot after one recovery round.
 *
 * Error text must be safe to show and to log: known credential values are
 * replaced, every URL is stripped, and the result is one bounded line.
 */

const SEND_TIMEOUT_MS = 15_000
const ERROR_MAX = 300

export interface WebhookSenderDeps {
  /** Production default: Electron's net.fetch (main process, no CORS). */
  fetchImpl?: PushFetch
  /** WeChat session keeper; a token-only no-op when omitted. */
  ilink?: Pick<IlinkSession, 'ensureWarm' | 'recover'> | null
  /** Diagnostic sink; defaults to console.error (never logs credential values). */
  logger?: (line: string) => void
}

export type WebhookSender = (
  channel: PushChannelId,
  cred: PushCredential,
  title: string,
  body: string
) => Promise<PushSendResult>

function defaultFetch(url: string, init?: RequestInit): Promise<Response> {
  return net.fetch(url, init)
}

/**
 * Remove credential material from any message that leaves this module. The
 * platform's own error text is usually safe, but a misconfigured gateway can
 * echo the request URL back — the alert body and the webhook URL must not end
 * up in a notification or the diagnostics log.
 */
export function redactPushError(message: string, cred: PushCredential): string {
  let out = typeof message === 'string' ? message : String(message)
  for (const value of [cred.url, cred.token, cred.secret, cred.key, cred.topic, cred.userId]) {
    if (typeof value === 'string' && value.trim().length >= 4) {
      out = out.split(value.trim()).join('[redacted]')
    }
  }
  out = out.replace(/https?:\/\/\S+/gi, '[url]')
  out = out.replace(/\s+/g, ' ').trim()
  if (out.length === 0) return 'transport-error'
  return out.length > ERROR_MAX ? `${out.slice(0, ERROR_MAX)}…` : out
}

function isCredential(cred: unknown): cred is PushCredential {
  return cred !== null && typeof cred === 'object'
}

export function createWebhookSender(deps: WebhookSenderDeps = {}): WebhookSender {
  const fetchImpl = deps.fetchImpl ?? defaultFetch
  const ilink = deps.ilink ?? null
  const log = deps.logger ?? ((line: string): void => console.error(line))

  return async function sendWebhook(channel, cred, title, body): Promise<PushSendResult> {
    if (
      typeof channel !== 'string' ||
      !isCredential(cred) ||
      typeof title !== 'string' ||
      title.length === 0 ||
      typeof body !== 'string' ||
      body.length === 0
    ) {
      return { ok: false, status: 0, error: 'invalid-request' }
    }
    const request = buildChannelRequest(channel, cred, title, body)
    if (!request) return { ok: false, status: 0, error: 'invalid-credential' }

    const weixinToken = channel === 'weixin' ? (cred.token ?? '').trim() : ''
    if (weixinToken && ilink) {
      // The return value matters: a bare send against an unprepared session is
      // the deterministic {ret:-2} this whole path exists to avoid. When warming
      // fails we still try — the platform occasionally accepts it — but the log
      // line is what makes a cold-start failure diagnosable.
      const warm = await ilink.ensureWarm(weixinToken)
      if (!warm) log('[usage:push] channel=weixin warm=fail, sending anyway')
    }

    let lastError = ''
    let weixinRecovered = false
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetchImpl(request.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(request.headers ?? {}) },
          body: request.body,
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          // Refuse redirects: these endpoints are direct POST APIs, so a
          // redirect is a misconfiguration, not something to follow silently.
          redirect: 'error'
        })
        const text = await res.text()
        let json: unknown = null
        try {
          json = JSON.parse(text)
        } catch {
          // Non-JSON error page (gateway etc.) — the HTTP status carries it
        }
        const ok = isChannelSuccess(channel, res.ok, json, text)
        if (!ok) {
          // Cold-start / idle-session rejection: re-prepare via getupdates and
          // spend the retry slot on the same payload (the first attempt never
          // delivered, so this is not a duplicate logical message).
          if (
            weixinToken &&
            ilink &&
            !weixinRecovered &&
            isIlinkPrepareFailed(json)
          ) {
            weixinRecovered = true
            const recovered = await ilink.recover(weixinToken)
            log(`[usage:push] channel=weixin prepare-failed, recover=${recovered ? 'ok' : 'fail'}`)
            if (recovered) continue
          }
          const detail = redactPushError(channelErrorDetail(channel, res.status, json), cred)
          log(`[usage:push] channel=${channel} status=${res.status} detail=${detail}`)
          // A platform rejection is deterministic — retrying would just
          // duplicate the failure, so return immediately.
          return { ok: false, status: res.status, error: detail }
        }
        return { ok: true, status: res.status }
      } catch (error) {
        lastError = redactPushError(error instanceof Error ? error.message : String(error), cred)
      }
    }
    return { ok: false, status: 0, error: lastError }
  }
}
