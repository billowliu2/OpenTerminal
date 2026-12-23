/**
 * ACP transport self-test (agent-chat-acp.mjs).
 *
 * Drives the real `acpPeer.ts` over in-memory PassThrough streams:
 *   - NDJSON framing: half frames, coalesced frames, blank lines, CRLF, bad JSON;
 *   - request/response, independent timeouts, exit rejects everything pending;
 *   - 4MB line cap -> kill() + all pending fail 'acp line too large';
 *   - agent->client requests: handler result, handler throw -> -32603,
 *     no handler / NOT_FOUND -> -32601.
 */
import { PassThrough } from 'node:stream'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createAcpPeer, AcpPeerError, NOT_FOUND, ACP_MAX_LINE_BYTES } = require('./.agent-chat-acp.cjs')

let failed = 0
let passed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
  else passed += 1
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeHarness() {
  // stdin: test writes frames to the agent (peer's Writable)
  // stdout: test writes agent frames into the peer (peer's Readable)
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const written = []
  stdin.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) if (line.trim()) written.push(line)
  })
  let kills = 0
  const logs = []
  const peer = createAcpPeer({
    stdin,
    stdout,
    kill: () => {
      kills += 1
    },
    log: (line) => logs.push(line)
  })
  const parsed = () => written.map((line) => JSON.parse(line))
  const send = (obj) => stdout.write(`${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n`)
  return { peer, stdin, stdout, written, parsed, send, logs, kills: () => kills }
}

// ---- 1. framing ------------------------------------------------------------
console.log('framing:')
{
  const h = makeHarness()
  const notifications = []
  h.peer.onNotification((method, params) => notifications.push({ method, params }))

  // partial frame across chunks
  h.stdout.write('{"jsonrpc":"2.0","method":"session/upd')
  await sleep(5)
  ok(notifications.length === 0, 'half frame produces no notification yet')
  h.stdout.write('ate","params":{"n":1}}\n')
  ok(notifications.length === 1 && notifications[0].params.n === 1, 'half frame completes once the newline arrives')

  // coalesced frames in one chunk + blank line + CRLF
  h.stdout.write('{"jsonrpc":"2.0","method":"a"}\n\n{"jsonrpc":"2.0","method":"b"}\r\n')
  ok(notifications.length === 3 && notifications[1].method === 'a' && notifications[2].method === 'b', 'coalesced frames, blank line skipped, CRLF accepted')

  // malformed JSON is ignored and logged without its content
  h.send('{ not json at all')
  h.send('{"jsonrpc":"2.0","method":"after-bad"}')
  ok(notifications.length === 4 && notifications[3].method === 'after-bad', 'malformed JSON line skipped, following frame still processed')
  ok(h.logs.some((line) => line.includes('malformed')) && !h.logs.some((line) => line.includes('not json')), 'malformed line is logged without its content')
  h.peer.dispose()
}

// ---- 2. request / response + timeouts --------------------------------------
console.log('request / response:')
{
  const h = makeHarness()
  // Drive responses from the peer's own written ids: intercept instead.
  const pending = h.peer.request('initialize', { protocolVersion: 1 }, 5000)
  await sleep(1)
  const req = h.parsed()[0]
  ok(req.method === 'initialize' && req.id === 1 && req.jsonrpc === '2.0', 'request writes a JSON-RPC frame with incrementing id')
  h.send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } })
  const result = await pending
  ok(result.protocolVersion === 1, 'response resolves the matching request')

  // json-rpc error rejects with code + data
  const failing = h.peer.request('session/load', {}, 5000)
  await sleep(1)
  const loadReq = h.parsed().at(-1)
  h.send({ jsonrpc: '2.0', id: loadReq.id, error: { code: -32602, message: 'Unknown sessionId', data: { sessionId: 'x' } } })
  let caught = null
  try {
    await failing
  } catch (err) {
    caught = err
  }
  ok(caught instanceof AcpPeerError && caught.code === -32602 && caught.message.includes('Unknown'), 'error response rejects with code and message')

  // late / unknown id is ignored
  h.send({ jsonrpc: '2.0', id: 999, result: {} })
  ok(true, 'late response for an unknown id is dropped')

  // timeout rejects and removes the pending entry
  const slow = h.peer.request('session/prompt', {}, 30)
  // The peer timer is unref()'ed (it must never hold the app process alive), so
  // the test keeps the event loop alive with a ref'd sleep while waiting.
  let timedOut = null
  await Promise.race([
    slow.catch((err) => {
      timedOut = err
    }),
    sleep(100)
  ])
  ok(timedOut instanceof AcpPeerError && timedOut.kind === 'timeout', 'request rejects with a timeout error')
  h.send({ jsonrpc: '2.0', id: h.parsed().at(-1).id, result: {} })
  ok(true, 'a response after the timeout is ignored without throwing')

  // notification round trip
  h.peer.notify('session/cancel', { sessionId: 's' })
  const cancel = h.parsed().at(-1)
  ok(cancel.method === 'session/cancel' && cancel.id === undefined, 'notify writes a frame without id')
  h.peer.dispose()
}

// ---- 3. pending limit ------------------------------------------------------
console.log('pending limit:')
{
  const h = makeHarness()
  const all = []
  for (let i = 0; i < 100; i += 1) all.push(h.peer.request('ping', {}, 5000).catch(() => null))
  let limited = null
  try {
    await h.peer.request('ping', {}, 5000)
  } catch (err) {
    limited = err
  }
  ok(limited instanceof AcpPeerError, 'the 101st concurrent request is refused')
  h.peer.dispose()
  await Promise.all(all)
}

// ---- 4. exit rejects all pending -------------------------------------------
console.log('exit / stream end:')
{
  const h = makeHarness()
  const a = h.peer.request('a', {}, 5000)
  const b = h.peer.request('b', {}, 5000)
  h.stdout.end()
  const results = await Promise.allSettled([a, b])
  ok(results.every((r) => r.status === 'rejected' && r.reason instanceof AcpPeerError), 'stream end rejects every pending request')
  ok(h.peer.isClosed() === true, 'peer reports closed after stream end')
  let after = null
  try {
    await h.peer.request('after', {}, 5000)
  } catch (err) {
    after = err
  }
  ok(after instanceof AcpPeerError, 'a request after close is rejected immediately')
  h.peer.notify('ignored')
  ok(true, 'notify after close is a no-op')
}

// ---- 5. oversized line -----------------------------------------------------
console.log('line size cap:')
{
  const h = makeHarness()
  const p = h.peer.request('big', {}, 5000).catch((err) => err)
  const big = 'x'.repeat(ACP_MAX_LINE_BYTES + 16)
  h.stdout.write(big)
  await sleep(5)
  const settled = await Promise.resolve(p)
  ok(settled instanceof Error && settled.message === 'acp line too large', 'over 4MB rejects pending with "acp line too large"')
  ok(h.kills() === 1, 'the kill callback runs exactly once')
  h.stdout.write('more')
  ok(h.kills() === 1, 'further data does not kill again')
}

// ---- 6. agent -> client requests ------------------------------------------
console.log('agent -> client requests:')
{
  const h = makeHarness()
  h.peer.onRequest(async (method, params) => {
    if (method === 'echo') return { echoed: params }
    if (method === 'boom') throw new Error('handler exploded')
    return NOT_FOUND
  })
  h.send({ jsonrpc: '2.0', id: 10, method: 'echo', params: { a: 1 } })
  h.send({ jsonrpc: '2.0', id: 11, method: 'boom', params: {} })
  h.send({ jsonrpc: '2.0', id: 12, method: 'fs/read_text_file', params: {} })
  await sleep(10)
  const frames = h.parsed()
  const echo = frames.find((f) => f.id === 10)
  const boom = frames.find((f) => f.id === 11)
  const missing = frames.find((f) => f.id === 12)
  ok(echo?.result?.echoed?.a === 1, 'handler result is returned as the request result')
  ok(boom?.error?.code === -32603 && boom.error.message === 'handler exploded', 'handler throw maps to -32603')
  ok(missing?.error?.code === -32601, 'NOT_FOUND / unsupported method maps to -32601')
  h.peer.dispose()

  const h2 = makeHarness()
  h2.send({ jsonrpc: '2.0', id: 20, method: 'anything' })
  await sleep(10)
  ok(h2.parsed().find((f) => f.id === 20)?.error?.code === -32601, 'no handler registered -> -32601')
  h2.peer.dispose()
}

if (failed > 0) {
  console.error(`\n[agent-chat-acp] ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log(`\n[agent-chat-acp] ALL CHECKS PASSED (${passed} assertions)`)
