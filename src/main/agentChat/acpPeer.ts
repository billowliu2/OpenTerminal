import { StringDecoder } from 'node:string_decoder'
import type { Readable, Writable } from 'node:stream'

/**
 * NDJSON JSON-RPC 2.0 peer for an ACP agent child process.
 *
 * Transport-agnostic: the caller supplies stdin/stdout and a kill callback, so
 * tests drive it with PassThrough streams and production wires it to a spawned
 * `kimi acp` child. Nothing here touches child_process.
 */

export const ACP_MAX_LINE_BYTES = 4 * 1024 * 1024
export const ACP_MAX_PENDING = 100

export type AcpPeerErrorKind = 'protocol' | 'timeout' | 'closed' | 'write' | 'too-large'

export class AcpPeerError extends Error {
  readonly code?: number
  readonly data?: unknown
  readonly kind: AcpPeerErrorKind

  constructor(
    message: string,
    options: { code?: number; data?: unknown; kind?: AcpPeerErrorKind } = {}
  ) {
    super(message)
    this.name = 'AcpPeerError'
    this.code = options.code
    this.data = options.data
    this.kind = options.kind ?? 'protocol'
  }
}

export type AcpRequestHandler = (method: string, params: unknown) => unknown | Promise<unknown>
export type AcpNotificationListener = (method: string, params: unknown) => void

export interface AcpPeerOptions {
  stdin: Writable
  stdout: Readable
  kill: () => void
  now?: () => number
  /** Metadata-only diagnostics sink: never pass payload contents. */
  log?: (line: string) => void
}

export interface AcpPeer {
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>
  notify(method: string, params?: unknown): void
  onNotification(cb: AcpNotificationListener): () => void
  onRequest(handler: AcpRequestHandler): void
  /** Mark closed and reject every pending request without killing the child. */
  dispose(): void
  isClosed(): boolean
}

interface PendingRequest {
  method: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function createAcpPeer(options: AcpPeerOptions): AcpPeer {
  const { stdin, stdout, kill } = options
  const log = options.log ?? ((): void => undefined)
  let nextId = 1
  let closed = false
  const pending = new Map<number, PendingRequest>()
  const notificationListeners = new Set<AcpNotificationListener>()
  let requestHandler: AcpRequestHandler | undefined

  const decoder = new StringDecoder('utf8')
  let buffer = ''

  function writeLine(payload: unknown): boolean {
    if (closed) return false
    try {
      const line = JSON.stringify(payload)
      if (stdin.destroyed || stdin.writableEnded) return false
      stdin.write(`${line}\n`)
      return true
    } catch (error) {
      log(`acp write failed: ${errorMessage(error)}`)
      return false
    }
  }

  function rejectAll(error: Error): void {
    for (const [id, entry] of pending) {
      pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  function markClosed(reason: string): void {
    if (closed) return
    closed = true
    rejectAll(new AcpPeerError(reason, { kind: 'closed' }))
  }

  function failTooLarge(): void {
    log('acp line exceeded limit')
    buffer = ''
    const wasClosed = closed
    closed = true
    rejectAll(new AcpPeerError('acp line too large', { kind: 'too-large' }))
    if (!wasClosed) {
      try {
        kill()
      } catch {
        /* the kill callback must not throw into the stream handler */
      }
    }
    try {
      stdout.destroy()
    } catch {
      /* already destroyed */
    }
  }

  function handleResponse(message: Record<string, unknown>): void {
    const id = message.id
    if (typeof id !== 'number') {
      log('acp response with non-numeric id ignored')
      return
    }
    const entry = pending.get(id)
    if (!entry) {
      log(`acp late response id=${id} ignored`)
      return
    }
    pending.delete(id)
    if (entry.timer) clearTimeout(entry.timer)
    if (message.error !== undefined) {
      const err = isRecord(message.error) ? message.error : {}
      const code = typeof err.code === 'number' ? err.code : undefined
      const msg = typeof err.message === 'string' ? err.message : 'acp request failed'
      entry.reject(new AcpPeerError(msg, { code, data: err.data, kind: 'protocol' }))
    } else {
      entry.resolve(message.result ?? null)
    }
  }

  function sendResult(id: unknown, result: unknown): void {
    writeLine({ jsonrpc: '2.0', id, result })
  }

  function sendError(id: unknown, code: number, message: string): void {
    writeLine({ jsonrpc: '2.0', id, error: { code, message } })
  }

  function handleAgentRequest(message: Record<string, unknown>): void {
    const id = message.id
    const method = typeof message.method === 'string' ? message.method : ''
    if (!requestHandler) {
      sendError(id, -32601, 'Method not found')
      return
    }
    let outcome: unknown | Promise<unknown>
    try {
      outcome = requestHandler(method, message.params)
    } catch (error) {
      sendError(id, -32603, errorMessage(error))
      return
    }
    if (outcome && typeof (outcome as Promise<unknown>).then === 'function') {
      ;(outcome as Promise<unknown>).then(
        (value) => {
          if (value === NOT_FOUND) sendError(id, -32601, 'Method not found')
          else sendResult(id, value)
        },
        (error) => sendError(id, -32603, errorMessage(error))
      )
    } else if (outcome === NOT_FOUND) {
      sendError(id, -32601, 'Method not found')
    } else {
      sendResult(id, outcome)
    }
  }

  function handleLine(rawLine: string): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim() === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      log('acp malformed line ignored')
      return
    }
    if (!isRecord(parsed)) {
      log('acp non-object frame ignored')
      return
    }
    const hasId = parsed.id !== undefined && parsed.id !== null
    const hasMethod = typeof parsed.method === 'string'
    if (hasMethod && hasId) {
      handleAgentRequest(parsed)
    } else if (hasId) {
      handleResponse(parsed)
    } else if (hasMethod) {
      const method = parsed.method as string
      for (const listener of [...notificationListeners]) {
        try {
          listener(method, parsed.params)
        } catch (error) {
          log(`acp notification handler failed: ${errorMessage(error)}`)
        }
      }
    } else {
      log('acp frame with neither method nor id ignored')
    }
  }

  function onData(chunk: Buffer | string): void {
    if (closed && buffer === '') return
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    buffer += text
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      if (Buffer.byteLength(buffer.slice(0, index), 'utf8') > ACP_MAX_LINE_BYTES) {
        failTooLarge()
        return
      }
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      handleLine(line)
      if (closed) return
      index = buffer.indexOf('\n')
    }
    if (Buffer.byteLength(buffer, 'utf8') > ACP_MAX_LINE_BYTES) {
      failTooLarge()
    }
  }

  stdout.on('data', onData)
  stdout.on('end', () => markClosed('acp stream ended'))
  stdout.on('error', (error) => {
    log(`acp stdout error: ${errorMessage(error)}`)
    markClosed('acp stream error')
  })
  stdout.on('close', () => markClosed('acp stream closed'))
  stdin.on('error', (error) => log(`acp stdin error: ${errorMessage(error)}`))

  function request(method: string, params?: unknown, timeoutMs = 60_000): Promise<unknown> {
    if (closed) return Promise.reject(new AcpPeerError('acp peer closed', { kind: 'closed' }))
    if (pending.size >= ACP_MAX_PENDING) {
      return Promise.reject(new AcpPeerError('acp pending limit reached', { kind: 'protocol' }))
    }
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const entry = pending.get(id)
              if (!entry) return
              pending.delete(id)
              entry.reject(new AcpPeerError(`acp request timed out: ${method}`, { kind: 'timeout' }))
            }, timeoutMs)
          : undefined
      if (timer) timer.unref()
      pending.set(id, { method, resolve, reject, timer })
      const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method }
      if (params !== undefined) payload.params = params
      if (!writeLine(payload)) {
        pending.delete(id)
        if (timer) clearTimeout(timer)
        reject(new AcpPeerError('acp write failed', { kind: 'write' }))
      }
    })
  }

  function notify(method: string, params?: unknown): void {
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method }
    if (params !== undefined) payload.params = params
    writeLine(payload)
  }

  function onNotification(cb: AcpNotificationListener): () => void {
    notificationListeners.add(cb)
    return () => {
      notificationListeners.delete(cb)
    }
  }

  function onRequest(handler: AcpRequestHandler): void {
    requestHandler = handler
  }

  function dispose(): void {
    markClosed('acp peer disposed')
  }

  return { request, notify, onNotification, onRequest, dispose, isClosed: () => closed }
}

/** Sentinel a request handler returns to answer `-32601 Method not found`. */
export const NOT_FOUND = Symbol('acp-not-found')
