import { readFileSync, writeFileSync } from 'node:fs'

import type { PushFetch } from '../../shared/usage/push'
import { ILINK_POLL_TIMEOUT_MS, ilinkGetUpdates } from './weixinIlink'

/**
 * WeChat iLink bot session keeper (main process).
 *
 * iLink's sendmessage answers `{ret:-2,errmsg:"prepare failed"}` unless the bot
 * session has been "prepared" by a recent authenticated round-trip. ZCode keeps
 * a continuous getupdates long-poll alive for exactly that reason; this app is
 * opened on demand, so the keeper mirrors the contract only for the current run:
 *
 *  - start() spins a background getupdates loop as soon as a token is known;
 *  - ensureWarm() waits for that loop's request to sit with the server, which
 *    is the signal that keeps the session fresh (a short ping does NOT — it
 *    answers happily against a stale session);
 *  - on prepare-failed, recover() re-issues the poll and lets the caller retry;
 *    an idle hold counts, because the server holding our authenticated poll is
 *    the prepared state;
 *  - the get_updates_buf cursor is persisted so restarts do not replay the
 *    whole backlog or confuse the server about client progress.
 *
 * Every internal timer is unref()'ed: a background keep-alive must never hold
 * the app process open. Nothing here holds the token on disk — only the opaque
 * cursor does, keyed by a non-reversible hash of the token.
 */

/** A successful round within this window means the session is still hot */
const WARM_STALE_MS = 2 * 60_000
/** Long-poll timeout for the background loop (ZCode uses 90s) */
const LOOP_TIMEOUT_MS = 90_000
/**
 * Recovery getupdates: one idle hold, then let the caller retry. The hold is
 * the point — the server keeps an idle poll open, so waiting the full loop
 * timeout would only delay the retry.
 */
const RECOVER_TIMEOUT_MS = 15_000
/** How long ensureWarm waits for the loop's poll to settle with the server */
const WARM_WAIT_MS = 20_000
/** A poll the server has been holding this long counts as "session is fresh". */
const POLL_SETTLE_MS = 2_000
const WARM_POLL_MS = 250
/** Backoff after a failed loop round before polling again */
const LOOP_ERROR_BACKOFF_MS = 5_000

interface SessionState {
  token: string
  /** Persisted get_updates_buf cursor (opaque server token) */
  buf: string
  /** Epoch ms of the last successful authenticated round-trip */
  lastOkAt: number
  /** Epoch ms the in-flight getupdates was dispatched; 0 when none is in flight */
  pollStartedAt: number
  running: boolean
  abort: AbortController | null
  /** True while recover() owns the connection — the background loop must wait */
  recovering: boolean
}

export interface IlinkSessionDeps {
  fetchImpl: PushFetch
  /** `<userData>/weixin-ilink-cursor.json` */
  cursorPath: string
  now?: () => number
  /** Timer seam; the default unref()s every sleep. */
  sleep?: (ms: number) => Promise<void>
}

export interface IlinkSession {
  ensureWarm(token: string): Promise<boolean>
  recover(token: string): Promise<boolean>
  stop(): Promise<void>
  isWarm(): boolean
  dispose(): void
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

function tokenHint(token: string): string {
  // Stable map key without storing any usable token material on disk
  let hash = 0
  for (let i = 0; i < token.length; i++) hash = (hash * 31 + token.charCodeAt(i)) | 0
  return `t${(hash >>> 0).toString(16)}`
}

/** AbortError / TimeoutError from AbortSignal.timeout or an explicit abort */
function isAbortError(error: unknown): boolean {
  if (error == null || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  return name === 'AbortError' || name === 'TimeoutError'
}

export function createIlinkSession(deps: IlinkSessionDeps): IlinkSession {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? defaultSleep
  let state: SessionState | null = null

  function loadCursor(token: string): string {
    try {
      const raw: unknown = JSON.parse(readFileSync(deps.cursorPath, 'utf8'))
      if (raw && typeof raw === 'object') {
        const value = (raw as Record<string, unknown>)[tokenHint(token)]
        if (typeof value === 'string') return value
      }
    } catch {
      // first run / corrupt file — empty cursor is always safe
    }
    return ''
  }

  function saveCursor(token: string, buf: string): void {
    try {
      let map: Record<string, unknown> = {}
      try {
        const raw: unknown = JSON.parse(readFileSync(deps.cursorPath, 'utf8'))
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) map = raw as Record<string, unknown>
      } catch {
        // rebuild
      }
      map[tokenHint(token)] = buf
      writeFileSync(deps.cursorPath, JSON.stringify(map), 'utf8')
    } catch {
      // best-effort: a lost cursor only means the next getupdates starts fresh
    }
  }

  function markOk(): void {
    if (state) state.lastOkAt = now()
  }

  function isWarm(): boolean {
    return state != null && state.lastOkAt > 0 && now() - state.lastOkAt < WARM_STALE_MS
  }

  function isPollSettled(): boolean {
    return state != null && state.pollStartedAt > 0 && now() - state.pollStartedAt >= POLL_SETTLE_MS
  }

  async function stop(): Promise<void> {
    const current = state
    if (!current) return
    current.running = false
    current.abort?.abort()
    current.abort = null
    state = null
    await Promise.resolve()
  }

  async function start(token: string): Promise<void> {
    if (state?.token === token && state.running) return
    await stop()
    const next: SessionState = {
      token,
      buf: loadCursor(token),
      lastOkAt: 0,
      pollStartedAt: 0,
      running: true,
      abort: null,
      recovering: false
    }
    state = next
    void runLoop(next)
  }

  async function ensureWarm(token: string): Promise<boolean> {
    if (state?.token !== token) await start(token)
    if (isWarm() || isPollSettled()) return true
    const deadline = now() + WARM_WAIT_MS
    while (now() < deadline) {
      if (isWarm() || isPollSettled()) return true
      if (!state?.running) return false
      await sleep(WARM_POLL_MS)
    }
    return isWarm() || isPollSettled()
  }

  async function recover(token: string): Promise<boolean> {
    if (state?.token !== token) await start(token)
    const current = state
    if (!current) return false
    // A poll the server is already holding means the session is prepared
    if (isPollSettled()) return true
    // Cancel the background hold so this recovery round owns the connection
    current.recovering = true
    current.abort?.abort()
    current.abort = null
    const startedAt = now()
    try {
      const result = await ilinkGetUpdates(
        deps.fetchImpl,
        token,
        current.buf,
        RECOVER_TIMEOUT_MS
      )
      if (result.nextBuf && result.nextBuf !== current.buf) {
        current.buf = result.nextBuf
        saveCursor(token, result.nextBuf)
      }
      markOk()
      return true
    } catch (error) {
      // A timeout/abort means the server kept the poll open — that IS the
      // prepared state, so the retry is worth spending.
      const held = now() - startedAt >= RECOVER_TIMEOUT_MS - 1_000
      if (held || isAbortError(error)) {
        markOk()
        return true
      }
      return false
    } finally {
      current.recovering = false
      // The original runLoop (if any) observes recovering=false and resumes;
      // never spawn a second loop here or two long-polls would race the token.
    }
  }

  /** Background keep-alive: serial long-polls until stop() aborts the token */
  async function runLoop(session: SessionState): Promise<void> {
    while (session.running && state === session) {
      // Recover owns the connection — idle briefly instead of stacking polls
      if (session.recovering) {
        await sleep(200)
        continue
      }
      const abort = new AbortController()
      session.abort = abort
      // Stamp the dispatch time: an idle poll is answered by the server holding
      // it open, so "in flight past the settle window" is the strongest
      // available evidence that the platform is prepared for sendmessage.
      session.pollStartedAt = now()
      const startedAt = session.pollStartedAt
      try {
        const result = await ilinkGetUpdates(
          deps.fetchImpl,
          session.token,
          session.buf,
          LOOP_TIMEOUT_MS,
          abort.signal
        )
        if (!session.running || state !== session) return
        session.pollStartedAt = 0
        if (result.nextBuf && result.nextBuf !== session.buf) {
          session.buf = result.nextBuf
          saveCursor(session.token, result.nextBuf)
        }
        markOk()
      } catch (error) {
        if (!session.running || state !== session) return
        session.pollStartedAt = 0
        // Recover aborted this round on purpose — loop back and wait
        if (session.recovering) continue
        // A poll our own timeout ended is a healthy idle round (the server held
        // it open and simply had nothing to deliver), so it counts as a
        // successful keep-alive and the next round re-arms immediately.
        if (now() - startedAt >= LOOP_TIMEOUT_MS - 1_000) {
          markOk()
          continue
        }
        // Transient network / platform blip: rest briefly then poll again.
        // Auth failures also land here; the send path surfaces them.
        await sleep(LOOP_ERROR_BACKOFF_MS)
      }
    }
  }

  return {
    ensureWarm,
    recover,
    stop,
    isWarm,
    dispose: () => {
      const current = state
      state = null
      if (!current) return
      current.running = false
      current.abort?.abort()
      current.abort = null
    }
  }
}

export { ILINK_POLL_TIMEOUT_MS }
