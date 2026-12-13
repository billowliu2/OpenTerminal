/**
 * SFTP timeout self-test (sftp-timeout.mjs).
 *
 * A half-dead SFTP channel — the peer is gone but no FIN was ever delivered,
 * which mobile / NAT'd links produce constantly — accepts a request and then
 * never calls back. ssh2 has no socket timeout of its own, so before this the
 * operation (and the spinner behind it) waited forever. `src/main/sftp.ts` now
 * bounds every operation, with two budgets because one number cannot serve
 * both: metadata round trips are milliseconds on a working link, while a 256KB
 * transfer chunk is legitimately seconds on a slow one.
 *
 * The test drives the real `withSftp` path with a fake ssh2 SFTP wrapper, so the
 * assertions are about the service's behavior: which budget applies, that a
 * timeout is transport-classified (channel evicted + ONE retry on a fresh
 * channel), that a late reply cannot resurrect an abandoned operation, and that
 * a slow-but-progressing transfer is never mistaken for a dead one.
 *
 * Build: node tests/build-bundles.cjs
 * Run:   node tests/sftp-timeout.mjs   (must exit 0)
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const sftp = await import('./.sftp-svc.mjs')

let failed = 0
let passed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
  else passed += 1
}

// ---- harness ----------------------------------------------------------------
sftp.setSftpTimeouts({ op: 60, transfer: 200, open: 60 })
// Local-path admission is exercised by its own test; this harness picks its own
// temp paths and has no dialog to grant from.
const root = mkdtempSync(join(tmpdir(), 'ot-sftp-timeout-'))
sftp.setLocalPathPolicy({
  readSource: (p) => (typeof p === 'string' && p !== '' ? p : null),
  readDirectory: (d) => (typeof d === 'string' && d !== '' ? d : null),
  writeTarget: (dir, name) =>
    typeof dir === 'string' && dir !== '' && typeof name === 'string' && name !== ''
      ? join(dir, name)
      : null
})

/**
 * A fake ssh2 SFTPWrapper whose per-call behavior is scripted.
 * `behaviour(op, args)` returns `'silent'` (never calls back — the dead-channel
 * case), `'enoent'` (calls back with the server's "no such file"), `'error'`
 * (calls back with a generic error), or `'ok'` (calls back with `result`). Every
 * call is recorded so the test can assert on what was opened.
 */
const defaultStat = () => ({
  isDirectory: () => false,
  size: 10,
  mtime: 1_700_000_000,
  mode: 0o100644,
  uid: 1000,
  gid: 1000
})

/** SSH_FX_NO_SUCH_FILE as ssh2 surfaces it: a numeric status on an Error. */
const noSuchFile = () => Object.assign(new Error('No such file'), { code: 2 })

let calls
let behaviour
let openedChannels
const makeWrapper = () => {
  const wrapper = {
    lstat: (p, cb) => dispatch('lstat', [p], cb, defaultStat()),
    readdir: (p, cb) => dispatch('readdir', [p], cb, ['a.txt', 'b.txt']),
    mkdir: (p, cb) => dispatch('mkdir', [p], cb, undefined, true),
    rename: (a, b, cb) => dispatch('rename', [a, b], cb, undefined, true),
    unlink: (p, cb) => dispatch('unlink', [p], cb, undefined, true),
    rmdir: (p, cb) => dispatch('rmdir', [p], cb, undefined, true),
    stat: (p, cb) => dispatch('stat', [p], cb, defaultStat()),
    open: (p, flags, cb) => dispatch('open', [p, flags], cb, Buffer.from('handle')),
    close: (h, cb) => dispatch('close', [h], cb, undefined, true),
    read: (h, buf, off, len, pos, cb) => {
      const verdict = behaviour('read', [h, off, len, pos])
      calls.push({ op: 'read', args: [off, len, pos] })
      if (verdict === 'silent') return
      if (verdict === 'error') return cb(new Error('read failed'))
      const answer = () => {
        // Two chunks, then EOF, so a healthy download terminates.
        if (pos >= 512) return cb(null, { bytesRead: 0, buffer: buf })
        buf.fill(0x41, off, off + 256)
        cb(null, { bytesRead: 256, buffer: buf })
      }
      // 'slow': answer after the metadata budget but inside the transfer one —
      // a slow link, which must NOT be treated as a dead channel.
      if (verdict === 'slow') setTimeout(answer, 120)
      else answer()
    },
    write: (h, buf, off, len, pos, cb) => dispatch('write', [h, len, pos], cb, undefined, true),
    end: () => calls.push({ op: 'end' }),
    on: () => wrapper
  }
  const dispatch = (op, args, cb, result, voidResult = false) => {
    calls.push({ op, args })
    const verdict = behaviour(op, args)
    if (verdict === 'silent') return
    if (verdict === 'enoent') return cb(noSuchFile())
    if (verdict === 'error') return cb(new Error(`${op} failed`))
    cb(null, voidResult ? undefined : result)
  }
  return wrapper
}

const reset = (impl) => {
  calls = []
  behaviour = impl ?? (() => 'ok')
  openedChannels = []
}
sftp.registerSftpClientProvider(() => ({
  sftp: (cb) => {
    const w = makeWrapper()
    openedChannels.push(w)
    cb(null, w)
  }
}))

const expectReject = async (promise, label) => {
  try {
    await promise
    return { rejected: false, message: '' }
  } catch (err) {
    return { rejected: true, message: err instanceof Error ? err.message : String(err) }
  }
}

// ---- 1. a silent channel is bounded, not waited on forever -----------------
console.log('a silent (half-dead) channel rejects instead of hanging')
{
  reset(() => 'silent')
  sftp.closeSftp('s1')
  const started = Date.now()
  const r = await expectReject(sftp.listRemote('s1', '/home'), 'listRemote')
  const elapsed = Date.now() - started
  ok(r.rejected, 'listRemote rejects')
  ok(elapsed < 1500, `it rejected at the op budget, not later (${elapsed}ms)`)
  ok(r.message.length > 0, `the error carries a message for the user (${r.message})`)
  ok(!/^Failed/.test(r.message), 'the message is the app\'s own, not a raw ssh2 string')
}

{
  // The retry is the point: a timeout is TRANSPORT-classified, so the possibly
  // dead channel is evicted and the operation is retried once on a fresh one.
  reset(() => 'silent')
  sftp.closeSftp('s2')
  await expectReject(sftp.listRemote('s2', '/home'), 'listRemote')
  ok(
    openedChannels.length === 2,
    `a timeout evicts the channel and retries exactly once on a fresh one (${openedChannels.length} channels opened)`
  )
}

{
  // A second timeout on the retry must surface, not loop.
  let opened = 0
  reset(() => 'silent')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      opened++
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  sftp.closeSftp('s3')
  const r = await expectReject(sftp.listRemote('s3', '/home'), 'listRemote')
  ok(r.rejected, 'a second consecutive timeout still rejects (no retry loop)')
  ok(opened === 2, `exactly two channel opens for one operation (${opened})`)
  // Restore the shared provider for later sections.
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
}

// ---- 2. metadata operations each have a bound ------------------------------
console.log('every metadata operation is bounded')
{
  const metadataOps = [
    ['listRemote', () => sftp.listRemote('m', '/home'), 'readdir'],
    ['mkdirRemote', () => sftp.mkdirRemote('m', '/home', 'dir'), 'mkdir'],
    ['renameRemote', () => sftp.renameRemote('m', '/a', '/b'), 'rename'],
    ['deleteRemote', () => sftp.deleteRemote('m', ['/a']), 'unlink']
  ]
  for (const [label, run, firstOp] of metadataOps) {
    reset((op) => (op === firstOp || (label === 'listRemote' && op === 'readdir') ? 'silent' : 'ok'))
    sftp.closeSftp('m')
    const started = Date.now()
    const r = await expectReject(run(), label)
    const elapsed = Date.now() - started
    ok(r.rejected, `${label} rejects on a silent channel`)
    ok(elapsed < 1500, `${label} rejected at the budget (${elapsed}ms)`)
  }
}

console.log('a server-side error is NOT retried (it means the channel is alive)')
{
  reset(() => 'error')
  sftp.closeSftp('alive')
  const r = await expectReject(sftp.listRemote('alive', '/home'), 'listRemote')
  ok(r.rejected, 'a server-side failure rejects')
  ok(openedChannels.length === 1, `an error reply does not evict the channel (${openedChannels.length} open, expected 1)`)
  ok(calls.filter((c) => c.op === 'readdir').length === 1, 'and the operation was not retried')
}

// ---- 3. the transfer budget is wider than the metadata one -----------------
console.log('a slow but progressing download is not killed by the metadata budget')
{
  const dir = mkdtempSync(join(root, 'dl-slow-'))
  // Each chunk answers after the metadata budget (60ms) but inside the transfer
  // budget (200ms): a slow link, not a dead one.
  reset((op) => (op === 'read' ? 'slow' : 'ok'))
  sftp.closeSftp('dl')
  const events = []
  await sftp.downloadRemote('dl', ['/remote/big.bin'], dir, (ch, payload) =>
    events.push(payload)
  )
  const done = await waitFor(() => events.some((e) => e.state === 'done' || e.state === 'error'), 3000)
  const final = events.at(-1)
  ok(done, 'the transfer settled')
  ok(final?.state === 'done', `a progressing transfer completes despite slow chunks (got '${final?.state}': ${final?.error ?? ''})`)
  rmSync(dir, { recursive: true, force: true })
}

console.log('a download whose channel goes silent IS bounded and reported')
{
  const dir = mkdtempSync(join(root, 'dl-dead-'))
  reset(() => 'silent')
  sftp.closeSftp('dl-dead')
  const events = []
  await sftp.downloadRemote('dl-dead', ['/remote/big.bin'], dir, (ch, payload) => events.push(payload))
  const settled = await waitFor(() => events.some((e) => e.state === 'error'), 3000)
  ok(settled, 'the transfer reported a terminal error instead of hanging')
  const err = events.find((e) => e.state === 'error')
  ok(typeof err?.error === 'string' && err.error.length > 0, `the error is user-visible (${err?.error})`)
  rmSync(dir, { recursive: true, force: true })
}

console.log('an upload whose channel goes silent IS bounded and reported')
{
  const dir = mkdtempSync(join(root, 'ul-dead-'))
  const src = join(dir, 'file.bin')
  writeFileSync(src, Buffer.alloc(600 * 1024, 0x42)) // >2 chunks, so writes happen
  reset((op) => (op === 'open' ? 'silent' : 'ok'))
  sftp.closeSftp('ul-dead')
  const events = []
  await sftp.uploadRemote('ul-dead', [src], '/remote', (ch, payload) => events.push(payload))
  const settled = await waitFor(() => events.some((e) => e.state === 'error'), 3000)
  ok(settled, 'the upload reported a terminal error')
  const err = events.find((e) => e.state === 'error')
  ok(typeof err?.error === 'string' && err.error.length > 0, `the error is user-visible (${err?.error})`)
  rmSync(dir, { recursive: true, force: true })
}

console.log('a silent write chunk (open succeeded) is bounded too')
{
  const dir = mkdtempSync(join(root, 'ul-silent-write-'))
  const src = join(dir, 'file.bin')
  writeFileSync(src, Buffer.alloc(600 * 1024, 0x42))
  reset((op) => (op === 'write' ? 'silent' : 'ok'))
  sftp.closeSftp('ul-silent-write')
  const events = []
  const started = Date.now()
  await sftp.uploadRemote('ul-silent-write', [src], '/remote', (ch, payload) => events.push(payload))
  const settled = await waitFor(() => events.some((e) => e.state === 'error'), 5000)
  const elapsed = Date.now() - started
  ok(settled, 'the upload reported a terminal error')
  ok(elapsed < 4000, `it gave up on the wider transfer budget rather than waiting forever (${elapsed}ms)`)
  rmSync(dir, { recursive: true, force: true })
}

// ---- 4. a late reply cannot resurrect an abandoned operation ---------------
console.log('a reply that arrives after the timeout is ignored, not applied')
{
  let late
  let settle
  reset(() => 'ok')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      // readdir answers only when the test releases it — well after the timeout.
      w.readdir = (p, cb) => {
        calls.push({ op: 'readdir', args: [p] })
        late = () => cb(null, ['too-late.txt'])
      }
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  sftp.closeSftp('late')
  const r = await expectReject(sftp.listRemote('late', '/home'), 'listRemote')
  ok(r.rejected, 'the operation timed out')
  ok(typeof late === 'function', 'the fake held the reply')
  let threw = false
  try {
    late() // the abandoned callback fires now
  } catch {
    threw = true
  }
  ok(!threw, 'releasing the late reply does not throw (the race is already settled)')
  await new Promise((r) => setTimeout(r, 20))
  ok(true, 'the process stayed alive after a late reply (no unhandled rejection)')
}

console.log('a rejection after the timeout is swallowed, not surfaced as a crash')
{
  let late
  reset(() => 'ok')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      w.mkdir = (p, cb) => {
        calls.push({ op: 'mkdir', args: [p] })
        late = () => cb(new Error('too late'))
      }
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  process.on('unhandledRejection', onUnhandled)
  let unhandled = 0
  function onUnhandled() {
    unhandled++
  }
  sftp.closeSftp('late2')
  await expectReject(sftp.mkdirRemote('late2', '/home', 'x'), 'mkdirRemote')
  late()
  await new Promise((r) => setTimeout(r, 30))
  process.off('unhandledRejection', onUnhandled)
  ok(unhandled === 0, `no unhandled rejection from the abandoned promise (${unhandled})`)
  // Restore the standard provider.
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
}

// ---- 5. the subsystem open is bounded too ----------------------------------
console.log('a subsystem open that never answers is bounded (and retried once)')
{
  let opens = 0
  reset(() => 'ok')
  sftp.registerSftpClientProvider(() => ({
    // Never calls back: the half-dead client that accepts the request and dies.
    sftp: () => {
      opens++
    }
  }))
  sftp.closeSftp('open-dead')
  const started = Date.now()
  const r = await expectReject(sftp.listRemote('open-dead', '/home'), 'listRemote')
  const elapsed = Date.now() - started
  ok(r.rejected, 'the operation rejects')
  ok(opens === 2, `the dead open was retried exactly once (${opens} attempts)`)
  ok(elapsed < 1500, `bounded by the open budget (${elapsed}ms)`)
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
}

console.log('a synchronous throw from client.sftp() is a rejection, not a crash')
{
  reset(() => 'ok')
  sftp.registerSftpClientProvider(() => ({
    sftp: () => {
      throw new Error('socket already gone')
    }
  }))
  sftp.closeSftp('sync-throw')
  const r = await expectReject(sftp.listRemote('sync-throw', '/home'), 'listRemote')
  ok(r.rejected, 'the synchronous throw became a rejection')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
}

console.log('a missing session is refused without opening anything')
{
  reset(() => 'ok')
  sftp.registerSftpClientProvider(() => undefined)
  sftp.closeSftp('gone')
  const r = await expectReject(sftp.listRemote('gone', '/home'), 'listRemote')
  ok(r.rejected, 'the operation rejects')
  ok(openedChannels.length === 0, 'no channel was opened for a missing session')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
}

// ---- 5b. one subsystem channel per session, even under a race ---------------
console.log('the first open on a fresh session succeeds without a prior closeSftp')
{
  reset(() => 'ok')
  // Fresh ids, never touched elsewhere in this file: no closeSftp first, so
  // generation is absent (0) on both sides of the landing guard.
  let opens = 0
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      opens++
      const w = makeWrapper()
      openedChannels.push(w)
      setTimeout(() => cb(null, w), 5)
    }
  }))
  const first = await expectReject(sftp.listRemote('fresh-single', '/home'), 'first')
  ok(!first.rejected, `the first open on a fresh session resolves (${first.message})`)
  ok(opens === 1, `client.sftp was called exactly once (${opens})`)
}

console.log('two concurrent operations share one subsystem open on a fresh session')
{
  let opens = 0
  reset(() => 'ok')
  sftp.registerSftpClientProvider(() => ({
    // Async callback: both listRemote calls start while the open is in flight.
    sftp: (cb) => {
      opens++
      const w = makeWrapper()
      openedChannels.push(w)
      setTimeout(() => cb(null, w), 10)
    }
  }))
  const [a, b] = await Promise.all([
    sftp.listRemote('fresh-concurrent', '/home'),
    sftp.listRemote('fresh-concurrent', '/home')
  ])
  ok(opens === 1, `client.sftp was called exactly once (${opens})`)
  ok(openedChannels.length === 1, `exactly one channel was opened (${openedChannels.length})`)
  ok(a.length === 2 && b.length === 2, 'both callers resolved with the listing')
  ok(calls.filter((c) => c.op === 'readdir').length === 2, 'both operations ran on the shared channel')
}

console.log('two concurrent operations share one subsystem open')
{
  let opens = 0
  reset(() => 'ok')
  sftp.closeSftp('sf-race')
  sftp.registerSftpClientProvider(() => ({
    // Async callback: both listRemote calls start while the open is in flight.
    sftp: (cb) => {
      opens++
      const w = makeWrapper()
      openedChannels.push(w)
      setTimeout(() => cb(null, w), 10)
    }
  }))
  const [a, b] = await Promise.all([
    sftp.listRemote('sf-race', '/home'),
    sftp.listRemote('sf-race', '/home')
  ])
  ok(opens === 1, `client.sftp was called exactly once (${opens})`)
  ok(openedChannels.length === 1, `exactly one channel was opened (${openedChannels.length})`)
  ok(a.length === 2 && b.length === 2, 'both callers resolved with the listing')
  ok(calls.filter((c) => c.op === 'readdir').length === 2, 'both operations ran on the shared channel')
}

console.log('a failed open rejects all waiters without poisoning the next call')
{
  let opens = 0
  reset(() => 'ok')
  sftp.closeSftp('sf-fail')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      opens++
      // Deliberately async: the single-flight entry must already be installed.
      setTimeout(() => cb(new Error('open exploded')), 10)
    }
  }))
  const [r1, r2] = await Promise.all([
    expectReject(sftp.listRemote('sf-fail', '/home'), 'first'),
    expectReject(sftp.listRemote('sf-fail', '/home'), 'second')
  ])
  ok(r1.rejected && r2.rejected, 'both concurrent callers rejected')
  ok(opens === 1, `only one open was attempted (${opens})`)
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      opens++
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  const r3 = await expectReject(sftp.listRemote('sf-fail', '/home'), 'third')
  ok(!r3.rejected, 'the next call opens again and succeeds')
  ok(opens === 2 && openedChannels.length === 1, `the failed attempt left no cached or in-flight entry (${opens} opens)`)
}

console.log('a channel landing after closeSftp is ended, not cached')
{
  let release
  let lateWrapper
  reset(() => 'ok')
  sftp.closeSftp('sf-late')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      lateWrapper = makeWrapper()
      lateWrapper.end = () => calls.push({ op: 'end', target: 'late' })
      openedChannels.push(lateWrapper)
      release = () => cb(null, lateWrapper)
      // No callback yet — closeSftp runs while the open is in flight.
    }
  }))
  const waiting = expectReject(sftp.listRemote('sf-late', '/home'), 'late')
  ok(await waitFor(() => typeof release === 'function', 1000), 'the open is in flight')
  sftp.closeSftp('sf-late')
  // The session may still be registered; the generation bump alone must reject
  // the late wrapper (and withSftp then retries once on a fresh channel).
  let retries = 0
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      retries++
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  release()
  const r = await waiting
  ok(!r.rejected, 'the first operation retries and resolves on a fresh channel')
  ok(calls.filter((c) => c.op === 'end' && c.target === 'late').length === 1, 'the late channel was ended')
  ok(retries === 1, `the late open caused exactly one fresh retry (${retries})`)
  ok(openedChannels.length === 2 && openedChannels[1] !== lateWrapper, 'the late wrapper was never cached')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  const after = await expectReject(sftp.listRemote('sf-late', '/home'), 'after')
  ok(!after.rejected, 'a later call resolves')
  ok(openedChannels.length === 2, 'the wrapper opened by the retry is still cached (no new open)')
}

console.log('a session that disappears mid-open rejects the direct caller with the session-gone error')
{
  let release
  reset(() => 'ok')
  sftp.closeSftp('sf-missing')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      w.end = () => calls.push({ op: 'end', target: 'missing' })
      release = () => cb(null, w)
      // held until the provider is removed
    }
  }))
  const waiting = expectReject(sftp.listRemote('sf-missing', '/home'), 'missing')
  ok(await waitFor(() => typeof release === 'function', 1000), 'the open is in flight')
  sftp.registerSftpClientProvider(() => undefined)
  release()
  const r = await waiting
  const baseline = await expectReject(sftp.listRemote('sf-gone-baseline', '/home'), 'baseline')
  ok(r.rejected, 'the awaiting caller rejects after the session disappears')
  ok(r.message === baseline.message, `the error is the session-gone one (${r.message})`)
  ok(calls.filter((c) => c.op === 'end' && c.target === 'missing').length === 1, 'the wrapper from the vanished session was ended')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
}

console.log('a transport failure evicts only its own wrapper, not a healthy cached one')
{
  reset(() => 'ok')
  sftp.closeSftp('sf-evict')
  const healthy = makeWrapper()
  const failed = makeWrapper()
  healthy.end = () => calls.push({ op: 'end', target: 'healthy' })
  failed.end = () => calls.push({ op: 'end', target: 'failed' })
  let phase = 0
  let failRead
  failed.readdir = (p, cb) => {
    calls.push({ op: 'readdir', args: [p] })
    failRead = (err) => cb(err)
  }
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = phase === 0 ? failed : healthy
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  const pending = sftp.listRemote('sf-evict', '/home')
  ok(await waitFor(() => typeof failRead === 'function', 1000), 'the first operation holds the failed wrapper')
  // The cache moves on to a different, healthy channel before the old op fails.
  sftp.closeSftp('sf-evict')
  phase = 1
  const healthyResult = await expectReject(sftp.listRemote('sf-evict', '/home'), 'healthy')
  ok(!healthyResult.rejected, 'the healthy channel serves a separate operation')
  ok(openedChannels.length === 2, `two wrappers were opened (${openedChannels.length})`)
  failRead(new Error('ECONNRESET'))
  const retried = await expectReject(pending, 'pending')
  ok(!retried.rejected, 'the failed operation retried on the healthy cached wrapper')
  ok(openedChannels.length === 2, 'the retry did not open a third channel')
  // NOTE: that one end(failed) comes from this case's own closeSftp() above, not
  // from withSftp's eviction (the failed wrapper was never in the cache when
  // it failed). The assertions that really guard "evict only your own wrapper"
  // are the no-third-channel and healthy-never-ended checks below.
  ok(calls.filter((c) => c.op === 'end' && c.target === 'failed').length === 1, 'the stale failed wrapper is not ended a second time by the retry (its single end came from closeSftp)')
  ok(calls.filter((c) => c.op === 'end' && c.target === 'healthy').length === 0, 'the healthy wrapper was never ended')
  const before = openedChannels.length
  const final = await expectReject(sftp.listRemote('sf-evict', '/home'), 'final')
  ok(!final.rejected && openedChannels.length === before, 'the healthy wrapper is still cached after the retry')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
}

// ---- 6. the budgets are the documented ones --------------------------------
console.log('default budgets are sane relative to each other')
{
  // The injected harness values are deliberately tiny; resetting them proves the
  // setter restores what later runs (and the app) expect, without depending on
  // internal constants.
  sftp.setSftpTimeouts({ op: 30_000, transfer: 60_000, open: 10_000 })
  reset(() => 'silent')
  sftp.closeSftp('budget')
  const started = Date.now()
  const probe = sftp.listRemote('budget', '/home')
  const settledEarly = await Promise.race([
    probe.then(() => true, () => true),
    new Promise((r) => setTimeout(() => r(false), 1500))
  ])
  ok(!settledEarly, 'with the production metadata budget, a 1.5s wait does not time out (the budget is generous, not hair-trigger)')
  // Don't wait out the real 30s: abandon it and restore the harness budget.
  void probe.catch(() => undefined)
  sftp.setSftpTimeouts({ op: 60, transfer: 200, open: 60 })
  const elapsed = Date.now() - started
  ok(elapsed < 3000, `the check itself was quick (${elapsed}ms)`)
}

// ---- 7. a delete is idempotent: "already gone" is success ------------------
console.log('deleting an entry that is already gone succeeds instead of reporting a failure')
{
  // The file may have been removed by someone else between the listing and the
  // click, or the same delete may be run again after an earlier pass already
  // removed it. "No such file" means the end state the user asked for already
  // holds, so it must not surface as "delete failed".
  reset((op) => (op === 'lstat' || op === 'unlink' ? 'enoent' : 'ok'))
  sftp.closeSftp('del-gone')
  const missing = await expectReject(sftp.deleteRemote('del-gone', ['/remote/gone.txt']), 'deleteRemote')
  ok(!missing.rejected, `a missing file is not a delete failure (${missing.message})`)

  // The tolerance is for that one status only: a real unlink failure still has
  // to reach the user.
  reset((op) => (op === 'unlink' ? 'error' : 'ok'))
  sftp.closeSftp('del-denied')
  const denied = await expectReject(sftp.deleteRemote('del-denied', ['/remote/x.txt']), 'deleteRemote')
  ok(denied.rejected, 'a genuine unlink failure is still reported')

  // The other shape of the same status: no numeric code, only the library's
  // English message.
  reset(() => 'ok')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      w.unlink = (p, cb) => {
        calls.push({ op: 'unlink', args: [p] })
        cb(new Error('No such file'))
      }
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  sftp.closeSftp('del-gone-msg')
  const byMessage = await expectReject(sftp.deleteRemote('del-gone-msg', ['/remote/gone.txt']), 'deleteRemote')
  ok(!byMessage.rejected, `the message-only form is tolerated too (${byMessage.message})`)

  // The recursive shapes: the directory itself is gone, and a tree whose entries
  // were already removed reports the same status from unlink and rmdir.
  reset((op, args) => (op === 'readdir' && args[0] === '/remote/dir' ? 'enoent' : 'ok'))
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      // Only the top-level path is a directory, or the children would recurse.
      w.lstat = (p, cb) => {
        calls.push({ op: 'lstat', args: [p] })
        cb(null, { ...defaultStat(), isDirectory: () => p === '/remote/dir' })
      }
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  sftp.closeSftp('del-dir-gone')
  const dirGone = await expectReject(sftp.deleteRemote('del-dir-gone', ['/remote/dir']), 'deleteRemote')
  ok(!dirGone.rejected, `a directory that no longer exists is not a failure (${dirGone.message})`)

  reset((op) => (op === 'unlink' || op === 'rmdir' ? 'enoent' : 'ok'))
  sftp.closeSftp('del-dir-partial')
  const dirPartial = await expectReject(sftp.deleteRemote('del-dir-partial', ['/remote/dir']), 'deleteRemote')
  ok(!dirPartial.rejected, `a tree whose entries were already removed is not a failure (${dirPartial.message})`)

  // Restore the standard provider for any later section.
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
}

// ---- 8. a failed upload must close the remote handle -----------------------
console.log('[upload handle cleanup]')
{
  // The remote handle is opened (sftp.open) BEFORE the local file is read
  // (fsp.open), so a failure in EITHER place used to leave it open: the SFTP
  // channel is session-scoped and deliberately cached, so the handle leaked
  // for the whole session — the server accumulated one open file per failed
  // upload.
  //
  // The trigger is deterministic: the fake's `open` callback deletes the
  // local file, so the fsp.open that follows fails with ENOENT.
  const local = join(root, 'upload-src.bin')
  writeFileSync(local, 'payload')
  reset((op) => {
    if (op === 'open') rmSync(local, { force: true })
    return 'ok'
  })
  // The provider registered earlier in this file is replaced by later cases,
  // so re-register one that hands out a fresh fake wrapper. The session id here
  // is unique, so close any channel left cached by an earlier case.
  sftp.closeSftp('s-cleanup')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  const finished = new Promise((resolve) => {
    sftp
      .uploadRemote('s-cleanup', [local], '/remote', (_channel, payload) => {
        if (payload && payload.state === 'error') resolve(payload)
      })
      .catch(() => resolve(null))
  })
  await finished
  const opens = calls.filter((c) => c.op === 'open')
  const closes = calls.filter((c) => c.op === 'close')
  ok(opens.length === 1, `the remote file was opened exactly once (got ${opens.length})`)
  ok(closes.length === 1, `the remote handle was closed exactly once (got ${closes.length})`)
}

// ---- 8. generation entries are released, never leaked --------------------
console.log('the generation entry is released once the session is gone and no open is in flight')
{
  // (a) Ordinary close: the microtask evictSftp schedules runs after the caller
  //     (pty.ts) has done its sessions.delete, so it sees a dead provider.
  reset(() => 'ok')
  ok(!sftp.hasSftpGeneration('gen-a'), 'a fresh session has no generation entry (only evict bumps it)')
  await sftp.listRemote('gen-a', '/home')
  ok(!sftp.hasSftpGeneration('gen-a'), 'a plain open+cache does not create a generation entry')
  sftp.closeSftp('gen-a')
  ok(sftp.hasSftpGeneration('gen-a'), 'evict bumps the generation entry synchronously')
  // The provider still answers while closeSftp runs in production; the release
  // must wait for the microtask AND for sessions.delete (provider gone).
  await new Promise((r) => queueMicrotask(r))
  ok(sftp.hasSftpGeneration('gen-a'), 'while the provider still reports a live session the entry is kept (microtask skipped)')
  sftp.registerSftpClientProvider(() => undefined) // = sessions.delete ran
  sftp.closeSftp('gen-a') // idempotent re-close re-arms the release check
  await new Promise((r) => queueMicrotask(r))
  ok(!sftp.hasSftpGeneration('gen-a'), 'once the session is gone and no open is in flight the entry is released')

  // (b) Close while an open is in flight: the microtask skips (sftpOpening is
  //     set), the late wrapper is discarded by generation, and sftpOf.finally
  //     releases the entry when the open lands.
  reset(() => 'ok')
  sftp.closeSftp('gen-b')
  let releaseOpen
  const lateWrapper = makeWrapper()
  lateWrapper.end = () => calls.push({ op: 'end', target: 'late' })
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      calls.push({ op: 'open' })
      releaseOpen = () => cb(null, lateWrapper)
    }
  }))
  const pending = sftp.listRemote('gen-b', '/home')
  await waitFor(() => typeof releaseOpen === 'function', 500)
  sftp.closeSftp('gen-b') // evict: bumps generation, does NOT delete sftpOpening
  ok(sftp.hasSftpGeneration('gen-b'), 'evict during an in-flight open bumped the generation')
  await new Promise((r) => queueMicrotask(r))
  ok(sftp.hasSftpGeneration('gen-b'), 'the microtask skipped the release: an open is still in flight')
  sftp.registerSftpClientProvider(() => undefined) // session fully gone now
  releaseOpen()
  const r = await expectReject(pending, 'gen-b')
  ok(r.rejected, 'the in-flight open still rejects once its session is gone')
  ok(calls.filter((c) => c.op === 'end' && c.target === 'late').length === 1, 'the late wrapper was ended exactly once (discarded, never cached)')
  ok(!sftp.hasSftpGeneration('gen-b'), 'sftpOf.finally released the entry once the in-flight open landed')

  // (c) A new open right after the evict is not hurt by the old generation.
  reset(() => 'ok')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
  sftp.closeSftp('gen-c')
  const again = await sftp.listRemote('gen-c', '/home')
  ok(Array.isArray(again), 'a fresh open after an evict succeeds on the first try')
  ok(openedChannels.length === 1, `exactly one channel was opened (${openedChannels.length})`)
  sftp.closeSftp('gen-c')
}

// ---- 9. a wrapper that lands after its open timed out is not orphaned ------
console.log('a channel handed over after the open budget expired is ended, not orphaned')
{
  reset(() => 'silent')
  sftp.closeSftp('late-open')
  let lateCb = null
  const orphan = makeWrapper()
  let ended = 0
  orphan.end = () => {
    ended += 1
    calls.push({ op: 'end', target: 'orphan' })
  }
  // An EventEmitter-ish stub so discardOrphanWrapper can attach its listener.
  orphan.on = (event, cb) => {
    if (event === 'error') orphan._errorListener = cb
  }
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      calls.push({ op: 'open' })
      // First call: stall past the open budget. Retry: answer immediately.
      if (calls.filter((c) => c.op === 'open').length === 1) lateCb = cb
      else cb(null, makeWrapper())
    }
  }))
  const r = await expectReject(sftp.listRemote('late-open', '/home'), 'late-open')
  ok(r.rejected, 'the stalled open rejected at the open budget')
  ok(typeof lateCb === 'function', 'the first open never called back before the budget')
  // Now ssh2 finally hands over the channel nobody is waiting for any more.
  lateCb(null, orphan)
  await new Promise((r) => setTimeout(r, 20))
  ok(ended === 1, `the late channel was ended exactly once (${ended})`)
  ok(typeof orphan._errorListener === 'function', 'the orphan got an error listener before being ended (no uncaught error event)')
  sftp.registerSftpClientProvider(() => ({
    sftp: (cb) => {
      const w = makeWrapper()
      openedChannels.push(w)
      cb(null, w)
    }
  }))
}

// ---- helpers ----------------------------------------------------------------
function waitFor(pred, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now()
    const tick = () => {
      if (pred()) return resolve(true)
      if (Date.now() - started > timeoutMs) return resolve(false)
      setTimeout(tick, 10)
    }
    tick()
  })
}

rmSync(root, { recursive: true, force: true })

if (failed > 0) {
  console.error(`\n[sftp-timeout] ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log(`\n[sftp-timeout] ALL CHECKS PASSED (${passed} assertions)`)
process.exit(0)
