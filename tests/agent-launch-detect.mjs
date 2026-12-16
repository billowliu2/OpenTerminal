/**
 * Launch-agent detection self-test (agent-launch-detect.mjs).
 *
 * Drives the REAL bundled `src/main/agentLaunchDetect.ts` (esbuild, temp output)
 * with an injected environment, home directory, PATH, platform and file-probe
 * seam — no real user profile is read, and the agent table comes from
 * `src/shared/agentLaunch.ts` rather than a copied list.
 *
 * Covered:
 *   - one record per LAUNCH_AGENTS entry (46, unique, untrimmed);
 *   - Windows extension resolution (PATHEXT, .exe/.cmd/.bat, extensionless shim)
 *     returning the absolute commandPath;
 *   - known install dirs: npm %APPDATA%\npm, kimi ~/.kimi-code/bin and
 *     KIMI_CODE_HOME/bin, mcode ~/.minimax-code;
 *   - aliases (second command name) and dsh's dual-command requirement;
 *   - missing file = not-installed, permission/read error = unknown with a
 *     single-line sanitized error (no paths);
 *   - POSIX executable lookup;
 *   - 45s cache, force bypass and shared in-flight probe.
 *
 * Run: node tests/agent-launch-detect.mjs   (must exit 0)
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'
import { LAUNCH_AGENTS } from '../src/shared/agentLaunch.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = mkdtempSync(join(tmpdir(), 'ot-detect-bundle-'))
const outFile = join(outDir, 'agentLaunchDetect.cjs')
esbuild.buildSync({
  absWorkingDir: ROOT,
  entryPoints: [join(ROOT, 'src/main/agentLaunchDetect.ts')],
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  logLevel: 'warning'
})
const require_ = createRequire(import.meta.url)
const detectModule = require_(outFile)

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}

function errWithCode(code) {
  const err = new Error(`simulated ${code}`)
  err.code = code
  return err
}

/** Virtual file system for the injected stat seam (lookup is case-insensitive). */
function fakeFs(files = {}) {
  const entries = new Map()
  const calls = []
  const norm = (path) => path.toLowerCase()
  const put = (path, mode = 0o755) => entries.set(norm(path), { kind: 'file', mode })
  const putDir = (path) => entries.set(norm(path), { kind: 'dir', mode: 0o755 })
  const putError = (path, err) => entries.set(norm(path), { kind: 'error', err })
  for (const [path, value] of Object.entries(files)) {
    if (value === 'dir') putDir(path)
    else if (typeof value === 'number') put(path, value)
    else put(path)
  }
  const statImpl = (path) => {
    calls.push(path)
    const entry = entries.get(norm(path))
    if (!entry) throw errWithCode('ENOENT')
    if (entry.kind === 'error') throw entry.err
    return {
      isFile: () => entry.kind === 'file',
      mode: entry.mode
    }
  }
  return { statImpl, put, putDir, putError, calls, entries }
}

const SPEC = Object.fromEntries(LAUNCH_AGENTS.map((spec) => [spec.id, spec]))
const byId = (results, id) => results.find((entry) => entry.id === id)
/** Windows lookups are case-insensitive, and PATHEXT keeps its casing. */
const sameWinPath = (actual, expected) =>
  typeof actual === 'string' && actual.toLowerCase() === expected.toLowerCase()

console.log('full table, never trimmed')
{
  ok(LAUNCH_AGENTS.length === 46, `LAUNCH_AGENTS has 46 entries (got ${LAUNCH_AGENTS.length})`)
  const ids = LAUNCH_AGENTS.map((spec) => spec.id)
  ok(new Set(ids).size === ids.length, 'LAUNCH_AGENTS ids are unique')
  const fs = fakeFs()
  const results = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '' },
    homeDir: '/virtual/home',
    platform: 'linux',
    pathEnv: '',
    statImpl: fs.statImpl,
    now: () => 1_000
  })
  ok(results.length === LAUNCH_AGENTS.length, `returns one record per agent (${results.length})`)
  ok(
    results.every((entry, index) => entry.id === LAUNCH_AGENTS[index].id),
    'records preserve LAUNCH_AGENTS order'
  )
  ok(
    results.every((entry) => ['installed', 'not-installed', 'unknown'].includes(entry.state)),
    'every state is one of the three states'
  )
  ok(results.every((entry) => entry.state === 'not-installed'), 'empty filesystem: nothing installed')
  ok(results.every((entry) => entry.commandPath === undefined), 'not-installed carries no commandPath')
}

console.log('Windows extension resolution + PATH')
{
  const home = '/w/home'
  const pathDirs = ['/w/tools', '/w/other']
  const fs = fakeFs()
  fs.put(join('/w/tools', 'claude.cmd'))
  fs.put(join('/w/tools', 'claude.exe'))
  fs.put(join('/w/other', 'codex.bat'))
  fs.put(join('/w/other', 'pi'))
  const results = await detectModule.detectAgentLaunch(true, {
    env: { PATH: pathDirs.join(';'), PATHEXT: '.EXE;.CMD;.BAT' },
    homeDir: home,
    platform: 'win32',
    pathEnv: pathDirs.join(';'),
    statImpl: fs.statImpl,
    now: () => 2_000
  })
  const claude = byId(results, 'claude')
  ok(claude.state === 'installed', 'claude found via Windows extensions')
  ok(
    claude.commandPath?.toLowerCase() === join('/w/tools', 'claude.exe').toLowerCase(),
    `claude resolves to the PATHEXT-preferred absolute .exe path (${claude.commandPath})`
  )
  const codex = byId(results, 'codex')
  ok(codex.state === 'installed' && sameWinPath(codex.commandPath, join('/w/other', 'codex.bat')), 'codex resolves .bat on PATH')
  const pi = byId(results, 'pi')
  ok(pi.state === 'installed' && sameWinPath(pi.commandPath, join('/w/other', 'pi')), 'extensionless shim resolves')
  // A custom PATHEXT extension also counts (e.g. .com or a vendor extension).
  const customFs = fakeFs()
  customFs.put(join('/w/tools', 'gemini.cmd'))
  const custom = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '/w/tools', PATHEXT: '.CMD' },
    homeDir: home,
    platform: 'win32',
    pathEnv: '/w/tools',
    statImpl: customFs.statImpl,
    now: () => 2_500
  })
  ok(
    byId(custom, 'gemini').state === 'installed' &&
      byId(custom, 'gemini').commandPath?.toLowerCase() === join('/w/tools', 'gemini.cmd').toLowerCase(),
    'PATHEXT-only extension resolves'
  )
}

console.log('Windows directory named like a command is not a file')
{
  const fs = fakeFs()
  fs.putDir(join('/w/bin', 'gemini.exe'))
  fs.put(join('/w/bin', 'gemini.cmd'))
  const results = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '/w/bin' },
    homeDir: '/w/home',
    platform: 'win32',
    pathEnv: '/w/bin',
    statImpl: fs.statImpl,
    now: () => 2_100
  })
  const gemini = byId(results, 'gemini')
  ok(
    gemini.state === 'installed' && gemini.commandPath === join('/w/bin', 'gemini.cmd'),
    'directory is skipped and the next extension wins'
  )
}

console.log('known install directories')
{
  const home = '/home/user'
  const appData = join(home, 'AppData', 'Roaming')
  const kimiHome = '/custom/kimi'
  const fs = fakeFs()
  fs.put(join(appData, 'npm', 'claude.cmd'))
  fs.put(join(home, '.kimi-code', 'bin', 'kimi.exe'))
  fs.put(join(kimiHome, 'bin', 'kimi.exe'))
  fs.put(join(home, '.minimax-code', 'mcode.cmd'))
  const results = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '', APPDATA: appData, KIMI_CODE_HOME: kimiHome },
    homeDir: home,
    platform: 'win32',
    pathEnv: '',
    statImpl: fs.statImpl,
    now: () => 3_000
  })
  ok(
    byId(results, 'claude').commandPath === join(appData, 'npm', 'claude.cmd'),
    'npm %APPDATA%\\npm covers claude'
  )
  ok(
    byId(results, 'kimi').commandPath === join(kimiHome, 'bin', 'kimi.exe'),
    'KIMI_CODE_HOME/bin takes precedence for kimi'
  )
  ok(
    byId(results, 'minimax-code').commandPath === join(home, '.minimax-code', 'mcode.cmd'),
    '~/.minimax-code covers mcode'
  )

  const fs2 = fakeFs()
  fs2.put(join(home, '.kimi-code', 'bin', 'kimi.exe'))
  const results2 = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '', APPDATA: appData },
    homeDir: home,
    platform: 'win32',
    pathEnv: '',
    statImpl: fs2.statImpl,
    now: () => 3_100
  })
  ok(
    byId(results2, 'kimi').commandPath === join(home, '.kimi-code', 'bin', 'kimi.exe'),
    '~/.kimi-code/bin covers kimi without KIMI_CODE_HOME'
  )
}

console.log('aliases and dsh dual command')
{
  const aliasSpec = LAUNCH_AGENTS.find(
    (spec) => spec.commands.length > 1 && (spec.requiredCommands?.length ?? 0) === 0
  )
  ok(aliasSpec !== undefined, 'table contains at least one aliased agent without extra requirements')
  if (aliasSpec) {
    const alias = aliasSpec.commands[1]
    const fs = fakeFs()
    fs.put(join('/a/bin', `${alias}.exe`))
    const results = await detectModule.detectAgentLaunch(true, {
      env: { PATH: '/a/bin' },
      homeDir: '/a/home',
      platform: 'win32',
      pathEnv: '/a/bin',
      statImpl: fs.statImpl,
      now: () => 4_000
    })
    const found = byId(results, aliasSpec.id)
    ok(
      found.state === 'installed' && sameWinPath(found.commandPath, join('/a/bin', `${alias}.exe`)),
      `alias ${alias} satisfies ${aliasSpec.id}`
    )
  }

  const dsh = SPEC.dsh
  ok(dsh !== undefined, 'dsh spec exists')
  ok(
    dsh.requiredCommands.includes('dsh') && !dsh.commands.includes('dsh'),
    'dsh spec requires dsh as a separate required command'
  )
  const fs = fakeFs()
  fs.put(join('/d/bin', 'dsh-tui.exe'))
  fs.put(join('/d/bin', 'dst.cmd'))
  const partial = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '/d/bin' },
    homeDir: '/d/home',
    platform: 'win32',
    pathEnv: '/d/bin',
    statImpl: fs.statImpl,
    now: () => 4_100
  })
  ok(
    byId(partial, 'dsh').state === 'not-installed',
    'dsh-tui without dsh is not installed'
  )
  fs.put(join('/d/bin', 'dsh.exe'))
  const both = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '/d/bin' },
    homeDir: '/d/home',
    platform: 'win32',
    pathEnv: '/d/bin',
    statImpl: fs.statImpl,
    now: () => 4_200
  })
  const dshResult = byId(both, 'dsh')
  ok(
    dshResult.state === 'installed' && dshResult.commandPath === join('/d/bin', 'dsh-tui.exe'),
    'dsh with both commands reports installed with dsh-tui path'
  )

  const aliasOnly = fakeFs()
  aliasOnly.put(join('/e/bin', 'dst.exe'))
  const aliasPartial = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '/e/bin' },
    homeDir: '/e/home',
    platform: 'win32',
    pathEnv: '/e/bin',
    statImpl: aliasOnly.statImpl,
    now: () => 4_300
  })
  ok(
    byId(aliasPartial, 'dsh').state === 'not-installed',
    'dsh alias dst without dsh is not installed'
  )
  aliasOnly.put(join('/e/bin', 'dsh.exe'))
  const aliasBoth = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '/e/bin' },
    homeDir: '/e/home',
    platform: 'win32',
    pathEnv: '/e/bin',
    statImpl: aliasOnly.statImpl,
    now: () => 4_400
  })
  ok(byId(aliasBoth, 'dsh').state === 'installed', 'dsh alias dst + dsh is installed')
}

console.log('errors are unknown, never not-installed, and stay sanitized')
{
  const fs = fakeFs()
  fs.putError(join('/p/bin', 'gemini.exe'), errWithCode('EACCES'))
  const results = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '/p/bin' },
    homeDir: '/p/home',
    platform: 'win32',
    pathEnv: '/p/bin',
    statImpl: fs.statImpl,
    now: () => 5_000
  })
  const gemini = byId(results, 'gemini')
  ok(gemini.state === 'unknown', 'permission error yields unknown')
  ok(typeof gemini.error === 'string' && gemini.error.length > 0, 'unknown carries an error string')
  ok(!/[\r\n]/.test(gemini.error), 'error is single-line')
  ok(!gemini.error.includes('/p/bin'), 'error does not leak the probed path')
  ok(gemini.commandPath === undefined, 'unknown carries no commandPath')
  ok(gemini.error.includes('EACCES'), 'error keeps the error code for diagnosis')

  const dshFs = fakeFs()
  dshFs.put(join('/p/bin', 'dsh-tui.exe'))
  dshFs.putError(join('/p/bin', 'dsh.exe'), errWithCode('EIO'))
  const results2 = await detectModule.detectAgentLaunch(true, {
    env: { PATH: '/p/bin' },
    homeDir: '/p/home',
    platform: 'win32',
    pathEnv: '/p/bin',
    statImpl: dshFs.statImpl,
    now: () => 5_100
  })
  ok(byId(results2, 'dsh').state === 'unknown', 'required-command probe error yields unknown')
}

console.log('POSIX executable lookup')
{
  const fs = fakeFs()
  fs.put(join('/usr/local/bin', 'claude'), 0o755)
  fs.put(join('/usr/local/bin', 'codex'), 0o644)
  const results = await detectModule.detectAgentLaunch(true, {
    env: {},
    homeDir: '/posix/home',
    platform: 'linux',
    pathEnv: '/usr/local/bin:/usr/bin',
    statImpl: fs.statImpl,
    now: () => 6_000
  })
  ok(
    byId(results, 'claude').state === 'installed' &&
      byId(results, 'claude').commandPath === join('/usr/local/bin', 'claude'),
    'POSIX executable resolves without extensions'
  )
  ok(byId(results, 'codex').state === 'not-installed', 'non-executable file is not installed')
}

console.log('45s cache, force bypass, in-flight sharing')
{
  const fs = fakeFs()
  let now = 10_000
  const options = {
    env: { PATH: '/c/bin' },
    homeDir: '/c/home',
    platform: 'win32',
    pathEnv: '/c/bin',
    statImpl: fs.statImpl,
    now: () => now
  }
  const first = await detectModule.detectAgentLaunch(true, options)
  ok(byId(first, 'claude').state === 'not-installed', 'first probe: not installed')

  fs.put(join('/c/bin', 'claude.exe'))
  const callsAfterInstall = fs.calls.length
  const cached = await detectModule.detectAgentLaunch(false, options)
  ok(byId(cached, 'claude').state === 'not-installed', 'cached result is served within TTL')
  ok(fs.calls.length === callsAfterInstall, 'cached call performs no probes')

  now += 44_999
  const stillCached = await detectModule.detectAgentLaunch(false, options)
  ok(byId(stillCached, 'claude').state === 'not-installed', '44.999s is still cached')

  now += 2
  const expired = await detectModule.detectAgentLaunch(false, options)
  ok(byId(expired, 'claude').state === 'installed', 'after 45s the probe runs again')

  // force bypasses the cache immediately.
  fs.put(join('/c/bin', 'codex.exe'))
  const beforeForce = fs.calls.length
  const forced = await detectModule.detectAgentLaunch(true, options)
  ok(byId(forced, 'codex').state === 'installed', 'force bypasses the cache')
  ok(fs.calls.length > beforeForce, 'force performs fresh probes')

  // Callers that pass different contexts do not share a cache entry, so use a
  // fresh context with its own counter to observe in-flight sharing.
  const shared = fakeFs()
  shared.put(join('/s/bin', 'claude.exe'))
  const sharedOptions = {
    env: { PATH: '/s/bin' },
    homeDir: '/s/home',
    platform: 'win32',
    pathEnv: '/s/bin',
    statImpl: shared.statImpl,
    now: () => 20_000
  }
  const p1 = detectModule.detectAgentLaunch(true, sharedOptions)
  const p2 = detectModule.detectAgentLaunch(false, sharedOptions)
  const [r1, r2] = await Promise.all([p1, p2])
  ok(byId(r1, 'claude').state === 'installed' && byId(r2, 'claude').state === 'installed', 'both callers get the result')
  const singlePass = shared.calls.length
  await detectModule.detectAgentLaunch(true, sharedOptions)
  ok(
    shared.calls.length > singlePass,
    'a later force call probes again (controls for call count)'
  )
  const third = await detectModule.detectAgentLaunch(true, {
    ...sharedOptions,
    now: () => 30_000
  })
  ok(byId(third, 'claude').state === 'installed', 'fresh probe still finds the CLI')

  // In-flight: concurrent non-forced calls share one probe pass.
  const shared2 = fakeFs()
  shared2.put(join('/s2/bin', 'claude.exe'))
  let passes = 0
  const countingStat = (path) => {
    const entry = shared2.entries.get(path.toLowerCase())
    if (entry === undefined) passes += 1
    return shared2.statImpl(path)
  }
  const shared2Options = {
    env: { PATH: '/s2/bin' },
    homeDir: '/s2/home',
    platform: 'win32',
    pathEnv: '/s2/bin',
    statImpl: countingStat,
    now: () => 40_000
  }
  const a = detectModule.detectAgentLaunch(false, shared2Options)
  const b = detectModule.detectAgentLaunch(false, shared2Options)
  const [rA, rB] = await Promise.all([a, b])
  ok(byId(rA, 'claude').state === 'installed', 'first caller sees the installed CLI')
  ok(byId(rB, 'claude').state === 'installed', 'second caller gets the shared result')
  const afterShared = passes
  await detectModule.detectAgentLaunch(false, shared2Options)
  ok(passes === afterShared, 'the settled probe is served from the cache')
  await detectModule.detectAgentLaunch(true, shared2Options)
  ok(passes > afterShared, 'force probes again after settlement')
}

console.log('generation guard: a late non-forced probe cannot overwrite a newer force result')
{
  detectModule.clearAgentLaunchDetectCache()
  const fs = fakeFs()
  const bin = '/g/bin'
  const exe = join(bin, 'claude.exe')
  fs.put(exe)
  const baseOptions = {
    env: { PATH: bin },
    homeDir: '/g/home',
    platform: 'win32',
    pathEnv: bin,
    statImpl: fs.statImpl,
    now: () => 60_000
  }
  let releaseA
  const gateA = new Promise((resolve) => {
    releaseA = resolve
  })
  const a = detectModule.detectAgentLaunch(false, { ...baseOptions, beforeProbe: () => gateA })
  const b = detectModule.detectAgentLaunch(true, { ...baseOptions, beforeProbe: () => undefined })
  const bResult = await b
  ok(byId(bResult, 'claude').state === 'installed', 'forced B completes first with installed claude')

  // Make A's eventual probe disagree with B so overwrite is observable.
  fs.entries.delete(exe.toLowerCase())
  releaseA()
  const aResult = await a
  ok(byId(aResult, 'claude').state === 'not-installed', 'stale A still returns its own caller result')
  const beforeCached = fs.calls.length
  const cached = await detectModule.detectAgentLaunch(false, baseOptions)
  ok(byId(cached, 'claude').state === 'installed', 'cached result stays B (installed), not overwritten by A')
  ok(fs.calls.length === beforeCached, 'cache hit after race performs no probes')

  // Clearing cache also clears generation state so a late pre-clear probe cannot write.
  let releaseC
  const gateC = new Promise((resolve) => {
    releaseC = resolve
  })
  const c = detectModule.detectAgentLaunch(false, { ...baseOptions, beforeProbe: () => gateC })
  detectModule.clearAgentLaunchDetectCache()
  releaseC()
  await c
  const beforeProbeAgain = fs.calls.length
  const afterClear = await detectModule.detectAgentLaunch(false, {
    ...baseOptions,
    beforeProbe: () => undefined
  })
  ok(fs.calls.length > beforeProbeAgain, 'a pre-clear in-flight probe does not populate the cleared cache')
  ok(byId(afterClear, 'claude').state === 'not-installed', 'post-clear probe reflects current filesystem')
}

rmSync(outDir, { recursive: true, force: true })

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`)
  process.exit(1)
}
console.log('\nall checks passed')
process.exit(0)
