/**
 * ZMODEM engine (M6) - lives in the MAIN process and only ever runs over an SSH
 * session stream, using zmodem.js@0.1.10.
 *
 * LOCAL PTY SESSIONS ARE DELIBERATELY NOT SUPPORTED: node-pty / Windows ConPTY
 * only hand us UTF-8 strings and are lossy for arbitrary bytes, so a binary
 * ZMODEM stream would be corrupted (and there is no file dialog on the local
 * side anyway). The engine is therefore only ever attached to an ssh2 channel,
 * where we get raw Buffers.
 *
 * Design mirrors pty.ts's dependency-injection pattern: this module holds no
 * Electron import. pty.ts injects `broadcast`/`toTerminal`/`writeStream`, and
 * routes the ssh stream's 'data' through `feedZmodem`. While a transfer is
 * active we suppress the normal terminal data-plane (binary frames must never
 * reach the terminal), and pty.ts's writePty drops user keystrokes via
 * isZmodemActive.
 */
import { basename } from 'path'
import { createReadStream, createWriteStream } from 'fs'
import { stat } from 'fs/promises'
import type { Writable } from 'stream'
import * as Zmodem from 'zmodem.js'
import { Ipc } from '../shared/ipc'
import type { ZmodemDoneEvent, ZmodemResponse } from '../shared/ipc'
import type { TransferProgressEvent } from '../shared/sftp'
import { t } from '../shared/i18n'
import { grantedPaths, type LocalPathPolicy } from './localPathGrants'

/**
 * Local-path admission, same shape and same rationale as sftp.ts's: defaults to
 * the real grant registry so a caller that forgets to inject one is still
 * enforced, and the offline e2e harness swaps in a double because it has no
 * dialog to grant from. Never fed from renderer input.
 */
let pathPolicy: LocalPathPolicy = grantedPaths

export function setLocalPathPolicy(policy: LocalPathPolicy): void {
  pathPolicy = policy
}

/** How long to wait for the renderer to answer a ZMODEM_OFFER (ms). */
const OFFER_TIMEOUT_MS = 120_000
/** Abort a transfer that makes no byte progress for this long (ms). */
const STALL_TIMEOUT_MS = 90_000
/**
 * Progress broadcast floor (ms), same value as sftp.ts. A receive calls
 * on_input once per ZDATA subpacket (1-8KB), so an unthrottled emit is one
 * webContents.send per packet: ~10k-100k events for a 100MB file, and every
 * one of them copies the transfer Map in TransferPanel and re-renders it.
 */
const PROGRESS_THROTTLE_MS = 150

const ABORT_BUFFER = Buffer.from(Zmodem.ZMLIB.ABORT_SEQUENCE)

export interface ZmodemDeps {
  /** Emit a main->renderer broadcast (ZMODEM_OFFER / ZMODEM_DONE / TRANSFER_PROGRESS). */
  broadcast(channel: string, ...args: unknown[]): void
  /**
   * Forward NON-ZMODEM octets back through the normal terminal data path
   * (utf8 decode + replay + session log + PTY_DATA). pty.ts injects this and
   * owns the decoding (per-session StringDecoder — a multi-byte char may be
   * split across TCP chunks); the engine only calls it when no transfer is
   * active.
   */
  toTerminal(sessionId: string, data: Buffer): void
  /**
   * Write bytes out to the ssh stream (zmodem frames + CAN abort sequence).
   * Returns the stream.write() acceptance: false (or a thrown error / vanished
   * session) means the octets only sit in ssh2's unbounded channel queue, so
   * sendOneFile must stop reading until 'drain' instead of reporting progress
   * for bytes the link has not taken. Non-boolean results (legacy injectors)
   * count as accepted.
   */
  writeStream(sessionId: string, data: Buffer): boolean | void
  /**
   * Backpressure over the ssh stream that CARRIES our sent frames. pty.ts owns
   * that channel and injects this, mirroring pauseSource/resumeSource (which
   * stop the bytes FEEDING the sentry on the receive side): when writeStream
   * reports a backed-up stream, the send loop stays paused until this fires.
   *
   * Returns an unsubscribe; the engine must release it on teardown, where the
   * 'drain' may never come. Optional for the same reason pauseSource is: a
   * harness with no real stream must still run — without it the loop keeps
   * reading as before (progress counts every chunk, queue may grow).
   */
  onDrain?(sessionId: string, cb: () => void): () => void
  /**
   * Backpressure over the ssh stream that FEEDS this session's sentry. pty.ts
   * owns that channel and injects these two, mirroring writeStream: the engine
   * has no handle on it, and pausing the source is the only thing that bounds
   * how much a peer can push into a file sink that is over its highWaterMark.
   *
   * Optional so a harness with no real stream still runs (and so an injector
   * that predates this hook keeps working): without it a backed-up sink still
   * stops counting progress, which turns a wedged disk into a stall-watchdog
   * failure instead of an unbounded queue — but the queue itself stays.
   */
  pauseSource?(sessionId: string): void
  resumeSource?(sessionId: string): void
}

interface Engine {
  id: string
  deps: ZmodemDeps
  sentry: Zmodem.Sentry
  detection: Zmodem.Detection | null
  session: Zmodem.SendSession | Zmodem.ReceiveSession | null
  /** True from header detection until the session ends / teardown. */
  active: boolean
  mode: 'send' | 'receive' | null
  dir: string | null
  /** True once the detection is confirmed and files start flowing. */
  confirmed: boolean
  transferId: string
  /** one progress terminal event at most */
  progressEmitted: boolean
  /** Timestamp of the last *running* progress broadcast (throttle window). */
  lastProgressAt: number
  /**
   * True while *we* are tearing the session down (abort). zmodem.js's abort()
   * fires 'session_end' synchronously, and that event must not be read as the
   * peer finishing cleanly — see makeSessionEnd().
   */
  ending: boolean
  doneEmitted: boolean
  offerTimer: NodeJS.Timeout | null
  stallTimer: NodeJS.Timeout | null
  receiveStream: Writable | null
  /** Mirror of receiveStream: the local file we are currently uploading. */
  sendStream: ReturnType<typeof createReadStream> | null
  /** Octets the current file's sink ACCEPTED. A write that only landed in the
   *  WriteStream's or ssh channel's queue (write() returned false) is not
   *  counted here until it drains — see pendingBytes and the on_input/send paths.
   */
  bytes: number
  /** Octets handed to a backed-up sink; folded into `bytes` on drain/teardown. */
  pendingBytes: number
  /** True while the source is paused because the sink is over its highWaterMark. */
  sourcePaused: boolean
  /** True while sendOneFile is parked on the ssh channel's 'drain'. */
  waitingDrain: boolean
  /** Teardown releases the drain wait through this, then clears it. */
  releaseDrain: (() => void) | null
  /** One-shot: the injector supplied no pauseSource, so the pause is a no-op. */
  warnedNoSource: boolean
  /** Acceptance of the most recent write(s) to the ssh channel (false once any write was refused). */
  lastWriteAccepted: boolean
  /** Teardown settles the outer send-file promise so a destroyed source cannot hang runSend. */
  cancelSend: (() => void) | null
  totalBytes: number
}

const engines = new Map<string, Engine>()

function current(sessionId: string): Engine | undefined {
  return engines.get(sessionId)
}

function cancelTimers(engine: Engine): void {
  if (engine.offerTimer) clearTimeout(engine.offerTimer)
  if (engine.stallTimer) clearTimeout(engine.stallTimer)
  engine.offerTimer = null
  engine.stallTimer = null
}

function emitProgress(engine: Engine, patch: Partial<TransferProgressEvent>): void {
  const evt: TransferProgressEvent = {
    transferId: engine.transferId,
    kind: engine.mode === 'receive' ? 'zmodem-download' : 'zmodem-upload',
    state: 'running',
    file: '',
    bytes: engine.bytes,
    totalBytes: engine.totalBytes,
    ...patch
  }
  try {
    engine.deps.broadcast(Ipc.TRANSFER_PROGRESS, evt)
  } catch {
    // never crash the event loop
  }
}

/**
 * Progress broadcast with a 150ms floor (same rule as sftp.ts). `force` is for
 * events that must land no matter what — a file boundary or the final byte
 * count of a transfer — so the UI never stops on a stale number.
 */
function emitProgressThrottled(
  engine: Engine,
  patch: Partial<TransferProgressEvent>,
  force = false
): void {
  // Nothing may report progress once the transfer is over: a late `running`
  // event (a send loop or an accept() callback that outlives the session)
  // would flip the renderer's finished row back to "in progress" with no
  // terminal event left to close it.
  if (!engine.active) return
  const now = Date.now()
  if (!force && now - engine.lastProgressAt < PROGRESS_THROTTLE_MS) return
  engine.lastProgressAt = now
  emitProgress(engine, patch)
}

function emitDone(engine: Engine, ok: boolean, message?: string): void {
  if (engine.doneEmitted) return
  engine.doneEmitted = true
  const evt: ZmodemDoneEvent = { id: engine.id, ok, message }
  try {
    engine.deps.broadcast(Ipc.ZMODEM_DONE, evt)
  } catch {
    // never crash the event loop
  }
}

/** Unblock a parked send loop when the ssh channel drains or teardown releases it. */
function releaseSendDrain(engine: Engine): void {
  const release = engine.releaseDrain
  engine.releaseDrain = null
  if (!release) return
  // Teardown sets active=false first; the callback then settles the send loop
  // without resuming the file stream or counting waiting bytes as progress.
  try {
    release()
  } catch {
    // never crash the event loop from a teardown
  }
}

function releaseSendStream(engine: Engine): void {
  const stream = engine.sendStream
  engine.sendStream = null
  if (stream && !stream.destroyed) {
    try {
      stream.destroy()
    } catch {
      // already closed
    }
  }
}

function finalize(
  engine: Engine,
  ok: boolean,
  message?: string,
  failState: 'cancelled' | 'error' = 'error'
): void {
  engine.active = false
  // Everything below is us ending the session, not the peer: abort() fires
  // 'session_end' synchronously (see makeSessionEnd), and that must not be
  // mistaken for a clean finish.
  engine.ending = true
  cancelTimers(engine)
  // A pause must never outlive its transfer: the 'drain' that would lift it may
  // still be queued, or may never come at all once the sink is ending here.
  releaseSource(engine)
  releaseSendDrain(engine)
  releaseSendStream(engine)
  if (engine.cancelSend) {
    const cancel = engine.cancelSend
    engine.cancelSend = null
    // A destroyed source may not emit 'end'; settle the outer promise so a
    // teardown never leaves runSend() pending forever.
    cancel()
  }
  const stream = engine.receiveStream
  engine.receiveStream = null
  // Clear the slot *before* end(): an errored/destroyed sink must not be ended
  // again (ERR_STREAM_DESTROYED), and the 'error' handler must no longer see
  // this stream as the current one.
  if (stream && !stream.destroyed && !stream.writableEnded) {
    try {
      stream.end()
    } catch {
      // already closed
    }
  }
  if (!ok && engine.session) {
    // Failure paths (stall watchdog, corrupt frame) must stop the peer too:
    // without an abort the remote rz/sz keeps transmitting frames that then
    // leak into the terminal and the session log.
    try {
      engine.session.abort()
    } catch {
      // session already ended
    }
  }
  engine.session = null
  engine.detection = null

  if (!engine.progressEmitted) {
    emitProgress(engine, { state: ok ? 'done' : failState, file: message ?? '' })
  }
  engine.progressEmitted = true

  if (ok) emitDone(engine, true)
  else emitDone(engine, false, message ?? t('main.zmodem.transferFailed'))
}

/**
 * Called by the zsession's own 'session_end' event (its `this` is the session).
 *
 * 'session_end' is the clean-finish signal ONLY when the peer ended it. Our own
 * session.abort() fires it synchronously too, and letting that through re-enters
 * finalize(ok=true) *before* the failing caller emits its own terminal events —
 * which reported every stalled / cancelled / failed transfer as a success
 * (progress state 'done', ZMODEM_DONE ok:true, no error message).
 */
function makeSessionEnd(engine: Engine): () => void {
  return () => {
    if (engine.ending) return
    finalize(engine, true)
  }
}

function touchActivity(engine: Engine): void {
  if (engine.stallTimer) clearTimeout(engine.stallTimer)
  const timer = setTimeout(() => {
    if (engine.stallTimer === null) return // already finalized
    finalize(engine, false, t('main.zmodem.transferTimeout'))
  }, STALL_TIMEOUT_MS)
  engine.stallTimer = timer
}

/**
 * Stop the ssh stream that feeds this engine (receive path only: the send path
 * pushes into the sink instead of pulling from the peer).
 *
 * Idempotent — every subpacket of a blocked window arrives through the same
 * on_input, and pausing an already-paused channel is pointless work on the hot
 * path. The flag is set even when the injector supplied no hook, so the
 * accounting below stays consistent either way.
 */
function pauseSource(engine: Engine): void {
  if (engine.sourcePaused) return
  engine.sourcePaused = true
  if (!engine.deps.pauseSource) {
    // Say it once per transfer instead of silently doing nothing: the hook is
    // the whole mechanism, so an injector that forgot it still has an unbounded
    // sink queue (only the progress accounting below improves).
    if (!engine.warnedNoSource) {
      engine.warnedNoSource = true
      console.warn('[zmodem] receive sink is over its highWaterMark but no pauseSource hook was injected')
    }
    return
  }
  try {
    engine.deps.pauseSource(engine.id)
  } catch {
    // the stream may already be gone
  }
}

/**
 * Undo a backpressure pause, folding the octets that only ever reached the
 * sink's queue into the received count.
 *
 * Called from the sink's 'drain' AND from every teardown path: a pause that
 * outlived its transfer would leave the session's ssh stream stopped for good
 * (terminal output and the peer both look frozen, with no way back), and
 * waiting for a 'drain' that never comes — dead disk, destroyed stream — is
 * exactly how that happens. Returns whether a pause was actually outstanding.
 */
function releaseSource(engine: Engine): boolean {
  if (!engine.sourcePaused) return false
  engine.sourcePaused = false
  engine.bytes += engine.pendingBytes
  engine.pendingBytes = 0
  try {
    engine.deps.resumeSource?.(engine.id)
  } catch {
    // the stream may already be gone
  }
  return true
}

function wireSession(engine: Engine): void {
  const session = engine.session
  if (!session) return
  const sendToPeer = (octets: number[]): void => {
    try {
      // undefined (legacy injector) counts as accepted; false is recorded so
      // sendOneFile can stop reading until the ssh channel drains. A chunk may
      // emit several frames (header + data), so once one is refused the whole
      // chunk stays refused until sendOneFile consumes and resets the flag.
      if (engine.deps.writeStream(engine.id, Buffer.from(octets)) === false) {
        engine.lastWriteAccepted = false
      }
    } catch {
      // stream gone mid-transfer
      engine.lastWriteAccepted = false
    }
  }
  session.set_sender(sendToPeer)
  ;(session as unknown as { on: (event: string, cb: () => void) => void }).on('session_end', makeSessionEnd(engine))
  touchActivity(engine)
}

// ---------------------------------------------------------------------------
// Sending (remote `rz` -> we upload local files)
// ---------------------------------------------------------------------------

async function sendOneFile(
  engine: Engine,
  session: Zmodem.SendSession,
  file: { path: string; name: string; size: number; mtimeMs: number }
): Promise<void> {
  // Guard at the CALLER, never inside sendToPeer: finalize() sets active=false
  // first and then relies on the sender to carry session.abort()'s cancel
  // sequence to the peer. After teardown nothing may open a new file, let
  // alone a ReadStream that could park forever.
  if (!engine.active) return
  // The offer promise only settles on the peer's ZRPOS/ZSKIP, and a teardown
  // cannot deliver either: abort() makes every later consume() throw, so the
  // handler would never fire. Register a canceller BEFORE awaiting so finalize()
  // can reject the wait; once the offer resolves it is rebound to the file-phase
  // settle() below.
  let cancelOffer: (() => void) | null = null
  engine.cancelSend = () => cancelOffer?.()
  let xfer: Zmodem.Transfer | undefined
  try {
    xfer = await Promise.race([
      session.send_offer({
        name: file.name,
        size: file.size,
        mtime: new Date(file.mtimeMs),
        mode: undefined
      }),
      new Promise<never>((_, reject) => {
        cancelOffer = () => reject(new Error(t('main.zmodem.sessionClosed')))
      })
    ])
  } finally {
    cancelOffer = null
  }
  if (!xfer) {
    engine.cancelSend = null
    return // receiver skipped the file
  }
  engine.pendingBytes = 0
  engine.waitingDrain = false
  engine.releaseDrain = null
  // Forced: a file boundary must always be visible even if the previous chunk
  // just consumed the throttle window.
  emitProgressThrottled(
    engine,
    { file: file.name, bytes: engine.bytes, totalBytes: engine.totalBytes },
    true
  )

  await new Promise<void>((resolve, reject) => {
    const rs = createReadStream(file.path)
    engine.sendStream = rs
    let settled = false
    const settle = (err?: unknown): void => {
      if (settled) return
      settled = true
      if (engine.sendStream === rs) engine.sendStream = null
      // A read error while parked must also lift the parked once('drain')
      // listener, not just forget the callback: releaseSendDrain calls it, and
      // the code after `await waitForDrain()` bails out on `settled`.
      releaseSendDrain(engine)
      engine.waitingDrain = false
      engine.cancelSend = null
      if (err) reject(err instanceof Error ? err : new Error(t('main.zmodem.sendFailed')))
      else resolve()
    }
    engine.cancelSend = () => settle() // teardown already emitted the terminal events

    // Serialize chunk handling so 'end' can never call xfer.end() while a chunk
    // is still parked on a backed-up ssh channel.
    let chain = Promise.resolve()
    const enqueue = (work: () => Promise<void> | void): void => {
      chain = chain.then(work).catch((err: unknown) => {
        rs.destroy()
        settle(err)
      })
    }

    const accept = (n: number): void => {
      engine.bytes += n
      emitProgressThrottled(engine, {
        file: file.name,
        bytes: engine.bytes,
        totalBytes: engine.totalBytes
      })
      // Not throttled: the stall watchdog measures byte progress, not UI events.
      touchActivity(engine)
    }

    const waitForDrain = (): Promise<void> =>
      new Promise<void>((wake) => {
        let unsubscribe: (() => void) | null = null
        let woken = false
        const wakeOnce = (): void => {
          if (woken) return
          woken = true
          engine.releaseDrain = null
          engine.waitingDrain = false
          if (unsubscribe) {
            try {
              unsubscribe()
            } catch {
              // the stream may already be gone
            }
          }
          wake()
        }
        engine.releaseDrain = wakeOnce
        try {
          unsubscribe = engine.deps.onDrain?.(engine.id, wakeOnce) ?? null
        } catch {
          // stream gone mid-transfer: teardown will release the wait
        }
      })

    rs.on('data', (chunk: string | Buffer) => {
      // A paused source may still have a queued 'data' event; an in-flight wait
      // must never start a second read or interleave two file chunks.
      if (settled || engine.waitingDrain) return
      rs.pause()
      enqueue(async () => {
        if (!engine.active || settled) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        engine.lastWriteAccepted = true
        try {
          xfer.send(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
        } catch (err) {
          settle(err)
          return
        }
        if (engine.lastWriteAccepted) {
          accept(buf.length)
          rs.resume()
          return
        }
        if (!engine.deps.onDrain) {
          // Legacy injector with no drain hook: keep the old unbounded behavior.
          accept(buf.length)
          rs.resume()
          return
        }
        // ssh2's channel queue is over its highWaterMark: these octets have not
        // reached the peer. Park the read stream, do NOT touchActivity (a stalled
        // link must still trip the watchdog), and count them only on drain.
        engine.pendingBytes += buf.length
        engine.waitingDrain = true
        await waitForDrain()
        if (!engine.active || settled) return // teardown: no resume, no end()
        accept(engine.pendingBytes)
        engine.pendingBytes = 0
        rs.resume()
      })
    })
    rs.on('end', () => {
      enqueue(async () => {
        if (!engine.active || settled) return
        await xfer.end()
        settle()
      })
    })
    rs.on('error', (err: Error) => {
      if (engine.sendStream === rs) engine.sendStream = null
      settle(err)
    })
  })
}

/**
 * Upload the approved local files. `paths` are the paths the policy accepted
 * *and* resolved, so `createReadStream` opens exactly what was checked; the
 * name offered to the peer is the basename of that resolved path.
 */
async function runSend(engine: Engine, paths: string[]): Promise<void> {
  try {
    const session = engine.session as Zmodem.SendSession
    const files = await Promise.all(
      paths.map(async (p) => {
        const s = await stat(p)
        return { path: p, name: basename(p), size: s.size, mtimeMs: s.mtimeMs }
      })
    )
    engine.totalBytes = files.reduce((acc, f) => acc + f.size, 0)

    for (const f of files) {
      // A teardown between files (detach, watchdog, peer abort) ends the loop;
      // sendOneFile would otherwise offer the next file to a dead session.
      if (!engine.active) return
      emitProgressThrottled(
        engine,
        { file: f.name, bytes: engine.bytes, totalBytes: engine.totalBytes },
        true
      )
      await sendOneFile(engine, session, f)
    }
    // Forced: the last running progress must show the true total before the
    // terminal event lands.
    emitProgressThrottled(
      engine,
      { file: '', bytes: engine.totalBytes, totalBytes: engine.totalBytes },
      true
    )
    // A peer OVER_AND_OUT fires session_end -> finalize(ok=true) WITHOUT abort(),
    // so the sender is still live here: close() would write a ZFIN into the
    // stream and return a promise that never settles. Stop before that.
    if (!engine.active) return
    // Final state + ZMODEM_DONE come from the session_end event fired by close().
    await session.close()
  } catch (err) {
    finalize(engine, false, err instanceof Error ? err.message : t('main.zmodem.uploadFailed'))
  }
}

// ---------------------------------------------------------------------------
// Receiving (remote `sz` -> we download into a chosen local directory)
// ---------------------------------------------------------------------------

function handleOffer(engine: Engine, offer: Zmodem.Offer): void {
  const details = offer.get_details()
  // The offered name is the PEER's string, so it is display data only: the path
  // actually written is decided by the policy below, which refuses anything that
  // is not a plain leaf inside the directory the user granted. `basename` keeps
  // the UI honest for a peer that sends a path rather than a name.
  const name = basename(String(details.name ?? 'file'))
  const dest = pathPolicy.writeTarget(engine.dir, name)
  if (dest === null) {
    // Refusing one file must not silently look like success: end the transfer
    // with the reason, which also stops the peer (finalize aborts the session).
    finalize(engine, false, t('main.zmodem.savePathNotAllowed', { name }))
    return
  }
  if (details.size) engine.totalBytes += details.size

  const stream = createWriteStream(dest)
  engine.receiveStream = stream
  emitProgress(engine, { file: name, bytes: engine.bytes, totalBytes: engine.totalBytes })

  // A dead sink (ENOSPC, EACCES, path deleted mid-transfer) must end the
  // transfer right here. Without this listener the 'error' event is unhandled
  // and takes the process down; even with a listener, skipping finalize leaves
  // the engine `active` — terminal output stays suppressed and keystrokes keep
  // being swallowed until the 90s stall watchdog finally fires.
  stream.on('error', (err: Error) => {
    // Only the stream the engine still owns may end the transfer: a late error
    // from a file a later offer already replaced (or from a finished transfer)
    // must not tear down the new one. It is still *handled* either way — an
    // unhandled 'error' is fatal.
    if (engine.receiveStream !== stream) return
    engine.receiveStream = null
    finalize(engine, false, err instanceof Error ? err.message : t('main.zmodem.receiveFailed'))
  })

  // Backpressure release. The sink's queue is empty again, so the octets that
  // were parked there are really written, the peer may push more, and this is
  // the ONLY progress signal while blocked — it must therefore also reset the
  // stall watchdog (a slow but working disk is not a stalled transfer).
  stream.on('drain', () => {
    if (engine.receiveStream !== stream) return
    if (releaseSource(engine)) touchActivity(engine)
  })

  offer
    .accept({
      on_input: (payload: Uint8Array | number[]) => {
        // zmodem.js delivers the payload as a plain octet Array (not a
        // Uint8Array); coerce defensively to a Buffer before writing.
        const buf = Array.isArray(payload) ? Buffer.from(payload) : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
        const writable = !stream.destroyed && !stream.closed
        if (writable && stream.write(buf)) {
          engine.bytes += buf.byteLength
          // Not throttled: the stall watchdog measures byte progress, not UI events.
          touchActivity(engine)
        } else if (writable) {
          // write() === false: the sink is over its highWaterMark, so these
          // octets only sit in Node's queue — for a 100MB file into a slow disk
          // the whole file would end up there. Pausing the ssh stream makes the
          // peer wait instead; counting the bytes or touching the watchdog now
          // would report progress for data that has not reached the disk yet.
          engine.pendingBytes += buf.byteLength
          pauseSource(engine)
        }
        emitProgressThrottled(engine, {
          file: name,
          bytes: engine.bytes,
          totalBytes: engine.totalBytes
        })
      }
    })
    .then(() => {
      // The sink may already be dead (write error, session teardown): end() on
      // a destroyed stream raises ERR_STREAM_DESTROYED.
      if (stream.destroyed || stream.writableEnded) return
      stream.end(() => {
        if (engine.receiveStream === stream) engine.receiveStream = null
        emitProgressThrottled(
          engine,
          { file: name, bytes: engine.bytes, totalBytes: engine.totalBytes },
          true
        )
      })
    })
    .catch((err: unknown) => {
      try {
        stream.destroy()
      } catch {
        // already gone
      }
      finalize(engine, false, err instanceof Error ? err.message : t('main.zmodem.receiveFailed'))
    })
}

// ---------------------------------------------------------------------------
// Public API (used by pty.ts / ipc.ts)
// ---------------------------------------------------------------------------

/**
 * Attach a ZMODEM Sentry to an ssh session. Only call for ssh sessions (see
 * module docs: local ptys are unsupported by design). deps are injected by
 * pty.ts so this module stays Electron-free.
 */
export function attachZmodem(sessionId: string, deps: ZmodemDeps): void {
  const engine: Engine = {
    id: sessionId,
    deps,
    sentry: new Zmodem.Sentry({
      to_terminal: (octets: number[]) => {
        // Analysis: also defensive against active http-parsing leftovers.
        if (engine.active) return // suppress binary terminal output during transfer
        try {
          deps.toTerminal(sessionId, Buffer.from(octets))
        } catch {
          // never crash the event loop
        }
      },
      on_detect: (detection: Zmodem.Detection) => {
        const role = detection.get_session_role()
        engine.mode = role === 'receive' ? 'receive' : 'send'
        engine.detection = detection
        engine.active = true
        // A detect is the start of a fresh transfer on this session, so the
        // one-shot flags of the previous one must go with it. Leaving `confirmed`
        // set made the *second* `sz`/`rz` on a session a no-op: respondZmodem
        // bailed out, the engine stayed `active` (swallowing every keystroke and
        // all terminal data) until the stall timer finally fired.
        engine.confirmed = false
        engine.progressEmitted = false
        engine.doneEmitted = false
        engine.dir = null
        engine.session = null
        engine.receiveStream = null
        engine.sendStream = null
        engine.pendingBytes = 0
        engine.waitingDrain = false
        engine.releaseDrain = null
        engine.cancelSend = null
        engine.lastWriteAccepted = true
        engine.bytes = 0
        engine.totalBytes = 0
        engine.transferId = `zm-${sessionId}`
        // 0 = window open, so the first data chunk of the new transfer is
        // reported immediately instead of being swallowed by the previous
        // transfer's throttle window.
        engine.lastProgressAt = 0
        // The previous transfer may have ended by our own abort; this one starts
        // fresh, so its peer-driven 'session_end' must count again.
        engine.ending = false
        emitProgress(engine, { file: '', bytes: 0, totalBytes: 0 })
        try {
          deps.broadcast(Ipc.ZMODEM_OFFER, { id: sessionId, mode: engine.mode })
        } catch {
          // never crash the event loop
        }
        // Clear any previous offer timer first: a re-detect while an earlier
        // offer is still pending overwrites engine.offerTimer, and the orphaned
        // timer would fire at its original deadline and abort a legitimate
        // pending offer ahead of its own timeout.
        if (engine.offerTimer) clearTimeout(engine.offerTimer)
        engine.offerTimer = setTimeout(() => {
          if (engine.detection && !engine.confirmed) {
            abortWithoutSession(engine, t('main.zmodem.offerTimedOut'))
          }
        }, OFFER_TIMEOUT_MS)
      },
      on_retract: () => {
        // The detected "session" turned out not to be ZMODEM; return to normal.
        engine.detection = null
        engine.mode = null
        engine.active = false
        cancelTimers(engine)
      },
      sender: (octets: number[]) => {
        try {
          // The sentry-level sender carries handshake/abort frames; its result
          // matters only for the next send loop's bookkeeping.
          if (deps.writeStream(sessionId, Buffer.from(octets)) === false) {
            engine.lastWriteAccepted = false
          }
        } catch {
          // stream gone mid-transfer
          engine.lastWriteAccepted = false
        }
      }
    }),
    detection: null,
    session: null,
    active: false,
    mode: null,
    dir: null,
    confirmed: false,
    transferId: `zm-${sessionId}`,
    progressEmitted: false,
    lastProgressAt: 0,
    ending: false,
    doneEmitted: false,
    offerTimer: null,
    stallTimer: null,
    receiveStream: null,
    sendStream: null,
    bytes: 0,
    pendingBytes: 0,
    sourcePaused: false,
    waitingDrain: false,
    releaseDrain: null,
    warnedNoSource: false,
    lastWriteAccepted: true,
    cancelSend: null,
    totalBytes: 0
  }
  engines.set(sessionId, engine)
}

/**
 * Abort an unconfirmed (or pre-session) offer. No live zsession yet, so we write
 * the CAN abort sequence directly so the remote program exits.
 */
function abortWithoutSession(engine: Engine, message: string): void {
  engine.ending = true
  try {
    engine.detection?.deny()
  } catch {
    // already retracted or confirmed
  }
  engine.detection = null
  try {
    engine.deps.writeStream(engine.id, ABORT_BUFFER)
  } catch {
    // stream may be gone
  }
  engine.active = false
  cancelTimers(engine)
  if (!engine.progressEmitted) emitProgress(engine, { state: 'cancelled', file: message })
  engine.progressEmitted = true
  emitDone(engine, false, message)
}

/** Abort a confirmed session cleanly (sends CAN so remote rz/sz exits). */
function abortSession(engine: Engine, message: string): void {
  // Set before abort(): the abort fires 'session_end' synchronously and that
  // must not be taken as the peer completing the transfer.
  engine.ending = true
  try {
    engine.session?.abort()
  } catch {
    // fall through to write the abort sequence ourselves
  }
  try {
    engine.deps.writeStream(engine.id, ABORT_BUFFER)
  } catch {
    // stream may be gone
  }
  finalize(engine, false, message, 'cancelled')
}

/** Feed raw ssh-stream bytes into the engine. Only call when isZmodemActive(). */
export function feedZmodem(sessionId: string, data: Buffer): void {
  const engine = current(sessionId)
  if (!engine) return
  try {
    engine.sentry.consume(data)
  } catch (err) {
    // A zmodem.js Error (peer abort / corrupt frame) ends the session.
    if (!engine.doneEmitted) {
      finalize(engine, false, err instanceof Error ? err.message : t('main.zmodem.abnormal'))
    }
  }
}

/** Whether a zmodem transfer is active (pty.ts suppresses user writes while true). */
export function isZmodemActive(sessionId: string): boolean {
  return current(sessionId)?.active ?? false
}

/**
 * Test seam: the send loop's own byte accounting. The broadcast stream cannot
 * express it while the source is parked — emitProgressThrottled drops events
 * inside a 150ms window, so a chunk counted up front may never be broadcast
 * before the transfer ends. Read-only; production has no caller.
 */
export function getZmodemSendState(
  sessionId: string
): { bytes: number; pendingBytes: number; waitingDrain: boolean } | null {
  const engine = current(sessionId)
  if (!engine) return null
  return {
    bytes: engine.bytes,
    pendingBytes: engine.pendingBytes,
    waitingDrain: engine.waitingDrain
  }
}

/**
 * The renderer answered an offer (via ipc.ts). `cancelled` aborts; otherwise
 * the flow proceeds according to the detected mode.
 */
export function respondZmodem(resp: ZmodemResponse): void {
  const engine = current(resp.id)
  if (!engine || !engine.active || engine.confirmed) return

  if (resp.cancelled) {
    abortWithoutSession(engine, t('main.zmodem.cancelled'))
    return
  }

  const detection = engine.detection
  if (!detection || !detection.is_valid()) {
    abortWithoutSession(engine, t('main.zmodem.sessionInvalid'))
    return
  }

  engine.confirmed = true
  // The offer was answered — stop the offer watchdog; the stall timer takes over.
  if (engine.offerTimer) {
    clearTimeout(engine.offerTimer)
    engine.offerTimer = null
  }
  engine.session = detection.confirm()
  if (!engine.session) {
    abortWithoutSession(engine, t('main.zmodem.sessionCreateFailed'))
    return
  }
  wireSession(engine)

  if (engine.mode === 'receive') {
    if (!resp.dir) {
      abortSession(engine, t('main.zmodem.noSaveDir'))
      return
    }
    // The save directory came from the renderer: only one the user granted
    // through the dialog is usable (localPathGrants.ts). Resolved once here, so
    // every file of the transfer is written into the directory that was checked.
    const dir = pathPolicy.readDirectory(resp.dir)
    if (dir === null) {
      abortSession(engine, t('main.zmodem.saveDirNotAllowed'))
      return
    }
    engine.dir = dir
    const session = engine.session as Zmodem.ReceiveSession
    session.on('offer', (offer) => handleOffer(engine, offer))
    void session
      .start()
      .catch((err) =>
        finalize(engine, false, err instanceof Error ? err.message : t('main.zmodem.receiveFailed'))
      )
  } else {
    // Same for the files to send: the renderer supplies the paths, so each one
    // must be a file the user picked. Checked before the transfer starts —
    // rejecting mid-stream would leave the peer waiting on an abort.
    const paths = Array.isArray(resp.paths) ? resp.paths : []
    if (paths.length === 0) {
      abortSession(engine, t('main.zmodem.noFiles'))
      return
    }
    // All or nothing. Dropping just the refused entries would run a transfer
    // that reports success while quietly shipping fewer files than the user
    // selected.
    const allowed: string[] = []
    for (const p of paths) {
      const source = pathPolicy.readSource(p)
      if (source === null) {
        abortSession(engine, t('main.zmodem.filesNotAllowed'))
        return
      }
      allowed.push(source)
    }
    void runSend(engine, allowed)
  }
}

/**
 * Detach + clean up (session close / kill). Safe to call any number of times.
 *
 * A live transfer dies with the session, so it must be finalized here: nothing
 * else will ever answer the pending offer or finish the progress row, and the
 * renderer would keep its ZMODEM offer modal (and a `running` transfer entry)
 * up forever. Only `active` engines are finalized — an idle engine never
 * announced anything, and emitting a terminal event for every session close
 * would spam the UI with failures that never happened. finalize()/emitDone()
 * are one-shot, so a second detach (or a detach after the normal session_end)
 * emits nothing.
 */
export function detachZmodem(sessionId: string): void {
  const engine = current(sessionId)
  if (!engine) return
  if (engine.active) {
    finalize(engine, false, t('main.zmodem.sessionClosed'), 'cancelled')
  }
  // The engine is about to be dropped: a pause still outstanding here would
  // never be lifted (finalize already released the active one; this covers the
  // path where it was not active).
  releaseSource(engine)
  releaseSendDrain(engine)
  releaseSendStream(engine)
  if (engine.cancelSend) {
    const cancel = engine.cancelSend
    engine.cancelSend = null
    cancel()
  }
  engine.active = false
  cancelTimers(engine)
  const stream = engine.receiveStream
  engine.receiveStream = null
  if (stream && !stream.destroyed && !stream.writableEnded) {
    try {
      stream.end()
    } catch {
      // ignore
    }
  }
  engine.session = null
  engine.detection = null
  engines.delete(sessionId)
}