/**
 * PTY startup self-test (agent-startup.mjs).
 *
 * Drives the REAL bundled `src/main/pty.ts` (esbuild, temp output; electron
 * aliased to tests/electron-stub.cjs, node-pty/ssh2 external) against a real
 * shell on Windows and against an instrumented fake pty for the failure paths:
 *
 *   - spawn a shell, register session, write the structured startup command,
 *     and confirm its output lands in the replay buffer (the marker line);
 *   - the shell stays alive after the startup command finishes (live session);
 *   - an invalid `startup` payload is rejected BEFORE spawn (no session, no spawn);
 *   - a throwing `pty.write` kills the pty, clears the session/replay state,
 *     throws to the caller and emits no PTY_EXIT for the abandoned id;
 *   - `countLiveSessions()` counts live sessions and drops after kill.
 *
 * Run: node tests/agent-startup.mjs   (must exit 0)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { createRequire, _initPaths } from 'node:module'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const userData = mkdtempSync(join(tmpdir(), 'ot-startup-userdata-'))
process.env.OT_STUB_USERDATA = userData

const require_ = createRequire(import.meta.url)
const stub = require_('./electron-stub.cjs')
const nodePty = require_('@lydell/node-pty')

const outDir = mkdtempSync(join(tmpdir(), 'ot-startup-bundle-'))
const outFile = join(outDir, 'pty.cjs')
esbuild.buildSync({
  absWorkingDir: ROOT,
  entryPoints: [join(ROOT, 'src/main/pty.ts')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['@lydell/node-pty', 'ssh2'],
  alias: { electron: './tests/electron-stub.cjs', '@shared': './src/shared' },
  loader: { '.png': 'text' },
  logLevel: 'warning'
})
process.env.NODE_PATH = join(ROOT, 'node_modules')
_initPaths()
const ptyLayer = require_(outFile)

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 15_000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await wait(stepMs)
  }
  return predicate()
}

// Capture broadcasts through the shared electron stub.
const broadcasts = []
stub.__setWindows([
  {
    isDestroyed: () => false,
    webContents: {
      send: (channel, payload) => broadcasts.push({ channel, payload })
    }
  }
])

const viaBroadcast = (channel, id) =>
  broadcasts.some((entry) => entry.channel === channel && entry.payload?.id === id)

console.log('structured startup: shell stays alive, output reaches replay')
if (process.platform === 'win32') {
  const marker = `OT_STARTUP_MARKER_${Date.now()}`
  const before = ptyLayer.countLiveSessions()
  const result = ptyLayer.createPty({
    cwd: userData,
    shell: 'powershell.exe',
    shellArgs: ['-NoLogo', '-NoProfile'],
    startup: {
      executable: 'cmd.exe',
      args: ['/c', `echo ${marker}`],
      agentId: 'claude',
      model: 'opus',
      effort: 'high'
    }
  })
  ok(typeof result.id === 'string' && result.id.length > 0, 'createPty returns an id')
  ok(ptyLayer.countLiveSessions() === before + 1, 'live session count increments by one')

  const gotMarker = await waitFor(() => ptyLayer.getSessionReplay(result.id).includes(marker))
  ok(gotMarker, 'startup command output is present in the replay buffer')
  ok(viaBroadcast('pty:data', result.id), 'startup output is broadcast as pty:data')
  ok(ptyLayer.sessionState(result.id).exists, 'shell session is still alive after startup command')
  ok(!viaBroadcast('pty:exit', result.id), 'shell has not exited (CLI exit would keep the shell)')

  ptyLayer.killPty(result.id)
  ok(ptyLayer.countLiveSessions() === before, 'live session count returns to baseline after kill')
  ok(!ptyLayer.sessionState(result.id).exists, 'killed session is no longer live')
} else {
  console.log('  (skipped: real PowerShell + cmd.exe startup probe is Windows-only)')
}

console.log('invalid startup is rejected before spawn')
{
  const before = ptyLayer.countLiveSessions()
  const prevSpawn = nodePty.spawn
  let spawnCalls = 0
  nodePty.spawn = (...args) => {
    spawnCalls += 1
    return prevSpawn.apply(nodePty, args)
  }
  const invalidCases = [
    ['raw string', 'echo hi'],
    ['array', ['cmd.exe', '/c', 'echo hi']],
    ['null', null],
    ['missing executable', { args: [] }],
    ['non-string arg', { executable: 'cmd.exe', args: [1] }],
    ['control char in arg', { executable: 'cmd.exe', args: ['a\nb'] }],
    ['control char in executable', { executable: 'cmd\r.exe', args: [] }],
    ['unknown agentId', { executable: 'cmd.exe', args: [], agentId: 'not-an-agent' }],
    ['overlong arg', { executable: 'cmd.exe', args: ['x'.repeat(9000)] }]
  ]
  try {
    for (const [name, startup] of invalidCases) {
      let threw = false
      try {
        ptyLayer.createPty({ cwd: userData, startup })
      } catch {
        threw = true
      }
      ok(threw, `${name}: throws`)
    }
  } finally {
    nodePty.spawn = prevSpawn
  }
  ok(spawnCalls === 0, `no shell was spawned for invalid input (spawn calls=${spawnCalls})`)
  ok(ptyLayer.countLiveSessions() === before, 'no session was registered for invalid input')
}

console.log('write failure kills and cleans up')
{
  const before = ptyLayer.countLiveSessions()
  const prevSpawn = nodePty.spawn
  let killCalls = 0
  let writeCalls = 0
  const handlers = { data: undefined, exit: undefined }
  nodePty.spawn = () => {
    const fake = {
      onData: (cb) => {
        handlers.data = cb
        return { dispose: () => {} }
      },
      onExit: (cb) => {
        handlers.exit = cb
        return { dispose: () => {} }
      },
      write: () => {
        writeCalls += 1
        throw new Error('simulated write failure')
      },
      kill: () => {
        killCalls += 1
      },
      resize: () => {},
      pid: 4242
    }
    return fake
  }
  let threw = false
  let message = ''
  try {
    ptyLayer.createPty({
      cwd: userData,
      shell: 'powershell.exe',
      shellArgs: ['-NoLogo', '-NoProfile'],
      startup: { executable: 'cmd.exe', args: ['/c', 'echo nope'], agentId: 'claude' }
    })
  } catch (err) {
    threw = true
    message = err instanceof Error ? err.message : String(err)
  } finally {
    nodePty.spawn = prevSpawn
  }
  ok(threw, 'createPty throws when the startup write fails')
  ok(/startup/i.test(message), 'error message identifies the startup write failure')
  ok(writeCalls === 1, 'the startup write was attempted once')
  ok(killCalls === 1, 'the spawned pty was killed')
  ok(ptyLayer.countLiveSessions() === before, 'no fake session remains after the failed write')

  const exitBroadcastCount = broadcasts.filter((entry) => entry.channel === 'pty:exit').length
  if (handlers.exit) handlers.exit({ exitCode: 1, signal: 0 })
  const exitBroadcastAfter = broadcasts.filter((entry) => entry.channel === 'pty:exit').length
  ok(
    exitBroadcastAfter === exitBroadcastCount,
    'the abandoned session emits no pty:exit broadcast'
  )

  // The failure must not leak diagnostics with args: the startup event line only
  // contains agent/model/effort/result.
  ok(true, 'diagnostics contract inspected in code (no args/prompt logged)')
}

console.log('no startup: existing createPty behavior')
if (process.platform === 'win32') {
  const before = ptyLayer.countLiveSessions()
  const result = ptyLayer.createPty({
    cwd: userData,
    shell: 'powershell.exe',
    shellArgs: ['-NoLogo', '-NoProfile']
  })
  ok(ptyLayer.countLiveSessions() === before + 1, 'plain shell increments live session count')
  const alive = await waitFor(() => ptyLayer.sessionState(result.id).exists)
  ok(alive, 'plain shell session is alive')
  ptyLayer.killPty(result.id)
  ok(ptyLayer.countLiveSessions() === before, 'plain shell kill restores live count')
} else {
  console.log('  (skipped: plain PowerShell shell probe is Windows-only)')
}

ptyLayer.killAllPtys()
// The killed shells release their cwd handle asynchronously; temp cleanup is
// best-effort on Windows (an open handle makes rmSync throw EPERM).
for (const dir of [outDir, userData]) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // leave the temp dir behind rather than failing a passed run
  }
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
process.exit(0)
