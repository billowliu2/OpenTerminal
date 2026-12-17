import { t } from '../shared/i18n'
import { spawn, type IPty } from '@lydell/node-pty'
import { randomUUID } from 'crypto'
import { homedir } from 'os'
import { StringDecoder } from 'string_decoder'
import { Ipc, type PtyCreateOptions, type PtyCreateResult, type SessionStateResult } from '../shared/ipc'
import type { SessionOpenOptions, HostKeyPromptEvent, SshConnection } from '../shared/connections'
import { broadcast } from './broadcast'
import { connectSsh, type SshSessionHandle } from './ssh'
import type { HostKeyCheckResult } from './knownHosts'
import { configureSysinfo, registerSysinfoClient, forceStopPolling } from './sysinfo'
import { registerSftpClientProvider, closeSftp } from './sftp'
import { attachZmodem, detachZmodem, feedZmodem, isZmodemActive } from './zmodem'
import { pickAdapter } from './shellIntegration'
import { loadSettings } from './settingsStore'
import { statSync } from 'fs'
import { normalizeExitCode, sessionExitLog, sessionTerminationLog, type SessionTerminationReason } from '../shared/sessionExit'
import { LAUNCH_AGENTS, buildStartupCommand, type LaunchStartup } from '../shared/agentLaunch'
import type { PtyStartup } from '../shared/ipc'

// Re-export so the session-layer loopback bundle (tests/*-e2e.mjs) can drive the
// M3 polling engine without importing src/main/sysinfo.ts separately.
export { startPolling, stopPolling, forceStopPolling } from './sysinfo'

/**
 * M5 command-store / log-service hooks (injected once by ipc.ts). Mirrors the
 * sysinfo injection pattern so pty.ts routes PTY data into the session log
 * without importing the store directly. `log` runs on every onData chunk (the
 * logger itself decides whether a session is actively logging), `stop` runs on
 * session close / kill to finalize the log file.
 */
type DataLogger = (id: string, data: string) => void
let dataLogger: DataLogger | undefined
let logStopper: (id: string) => void | undefined
let sessionEventLogger: ((line: string) => void) | undefined

export function registerLogHooks(log: DataLogger, stop: (id: string) => void, event?: (line: string) => void): void {
  dataLogger = log
  logStopper = stop
  sessionEventLogger = event
}

function reportSessionEvent(line: string): void {
  try {
    sessionEventLogger?.(line)
  } catch {
    // Diagnostics must never interfere with session cleanup.
  }
}

function safeLog(id: string, data: string): void {
  try {
    dataLogger?.(id, data)
  } catch {
    // never crash the event loop
  }
}

function safeStopLog(id: string): void {
  try {
    logStopper?.(id)
  } catch {
    // never crash the event loop
  }
}

/**
 * Session routing table. A session is either a local pty or an established ssh
 * shell; the generic PTY_* (data plane) channels address both. PTY_DATA /
 * PTY_EXIT broadcasts are identical for both kinds.
 */
type Session = { kind: 'local'; pty: IPty; owner?: number } | { kind: 'ssh'; ssh: SshSessionHandle; owner?: number }

/** The live ssh2 client behind an ssh session, or undefined. */
export function getSshClient(id: string): SshSessionHandle['client'] | undefined {
  const session = sessions.get(id)
  return session?.kind === 'ssh' ? session.ssh.client : undefined
}

const sessions = new Map<string, Session>()

/**
 * Per-session replay of recent output (capped). Late subscribers — a terminal
 * view mounting after the shell already printed its banner, or a panel rebound
 * by template apply — read this instead of losing the head of the stream.
 */
const REPLAY_CAP = 64 * 1024
const replayBuffers = new Map<string, string>()

/**
 * Per-session UTF-8 decoder for the ssh data plane. ssh2 hands out raw TCP
 * chunks, so a multi-byte character split across a chunk boundary must be
 * held over by the decoder instead of decoding each chunk alone (which turns
 * the split char into U+FFFD — systematic for CJK output).
 */
const sshDecoders = new Map<string, StringDecoder>()

function appendReplay(id: string, data: string): void {
  const prev = replayBuffers.get(id) ?? ''
  const combined = prev + data
  let next = combined.length > REPLAY_CAP ? combined.slice(combined.length - REPLAY_CAP) : combined
  if (next !== combined) {
    // The cut may have landed inside an escape sequence or a surrogate pair.
    // Resync at the next ESC (which starts a complete sequence) and drop a
    // leading lone low surrogate so xterm neither swallows later output nor
    // renders a replacement char.
    const esc = next.indexOf('\x1b')
    if (esc > 0 && esc < 64) next = next.slice(esc)
    const code = next.charCodeAt(0)
    if (code >= 0xdc00 && code <= 0xdfff) next = next.slice(1)
  }
  replayBuffers.set(id, next)
}

/** Recent output of a session ('' when unknown). */
export function getSessionReplay(id: string): string {
  return replayBuffers.get(id) ?? ''
}

/**
 * Exit codes of sessions that are already gone. PTY_EXIT is broadcast exactly
 * once and never replayed, so a pane that subscribes after its shell died
 * would sit blank forever — the renderer compensates by querying SESSION_STATE
 * once its subscription is in place. Insertion-ordered: the oldest entry is
 * evicted first, and the cap only has to cover the panes that are still
 * catching up.
 */
const MAX_SESSION_EXITS = 512
const sessionExits = new Map<string, number | null>()

function rememberSessionExit(id: string, exitCode: number | null): void {
  // Re-inserting keeps the map in "most recently exited last" order.
  sessionExits.delete(id)
  sessionExits.set(id, exitCode)
  while (sessionExits.size > MAX_SESSION_EXITS) {
    const oldest = sessionExits.keys().next().value
    if (oldest === undefined) break
    sessionExits.delete(oldest)
  }
}

/**
 * What the main process knows about a session id: alive, exited (with its code),
 * or unknown — a temp id from an aborted connect, or an evicted exit record.
 */
export function sessionState(id: string): SessionStateResult {
  if (sessions.has(id)) return { exists: true, exited: false, exitCode: null }
  if (!sessionExits.has(id)) return { exists: false, exited: false, exitCode: null }
  return { exists: false, exited: true, exitCode: sessionExits.get(id) ?? null }
}

/**
 * In-flight ssh connects, keyed by a temp id. Until `connectSsh` resolves there
 * is no entry in `sessions`, so an owner that vanished during the handshake
 * (renderer crash) or an app quit used to leave the connect running: it
 * completed later and registered a session nobody owns. The attempt is
 * registered up front so killPtysByOwner / killAllPtys can abort it — the
 * client is ended, and openSession tears down whatever still comes back
 * instead of adopting it.
 */
interface PendingOpen {
  owner?: number
  client?: SshSessionHandle['client']
  aborted: boolean
}

const pendingOpens = new Map<string, PendingOpen>()

/** Concurrent SSH opens. Each one spawns a real handshake, and the renderer can
 * ask for as many as it likes — bound it so a runaway renderer cannot turn
 * into a resource exhaustion. The exit map carries the same discipline. */
const MAX_PENDING_OPENS = 16

function abortPendingOpens(matches: (pending: PendingOpen) => boolean): void {
  for (const pending of pendingOpens.values()) {
    if (!matches(pending)) continue
    pending.aborted = true
    try {
      pending.client?.end()
    } catch {
      // best effort
    }
  }
}

/**
 * Dependencies injected once by ipc.ts (configureSessionRuntime) so pty.ts
 * stays free of store / known-hosts imports and the ssh service can remain
 * decoupled from Electron.
 */
export interface SessionRuntimeDeps {
  /** resolve a bookmark by id (throws a Chinese message when missing) */
  getConnection(connectionId: string): SshConnection
  /** decrypt a stored secret for a connection */
  getSecret(conn: SshConnection, field: 'password' | 'keyContent' | 'passphrase'): string | undefined
  /** mark a bookmark as recently connected */
  touch(connectionId: string): void
  /** host key pinning: check against the store, record an accepted key */
  knownHosts: {
    check(host: string, port: number, key: Buffer): HostKeyCheckResult
    accept(host: string, port: number, key: Buffer, fingerprint: string): void
  }
  /** ask the renderer to decide an unknown / changed host key */
  promptHostKey(prompt: HostKeyPromptEvent): void
  broadcast(channel: string, ...args: unknown[]): void
}

let runtimeDeps: SessionRuntimeDeps | undefined

/** Wire the real stores + renderer prompt. Called once during app startup. */
export function configureSessionRuntime(deps: SessionRuntimeDeps): void {
  runtimeDeps = deps
  configureSysinfo({
    broadcast: (channel, ...args) => deps.broadcast(channel, ...args)
  })
  registerSysinfoClient((id) => {
    const session = sessions.get(id)
    if (session?.kind === 'ssh') return session.ssh.client
    return undefined
  })
  registerSftpClientProvider((id) => {
    const session = sessions.get(id)
    if (session?.kind === 'ssh') return session.ssh.client
    return undefined
  })
}

function existingDir(candidate: string | undefined): string | null {
  if (!candidate || !candidate.trim()) return null
  try {
    return statSync(candidate).isDirectory() ? candidate : null
  } catch {
    return null
  }
}

function defaultShell(): string {
  switch (process.platform) {
    case 'win32':
      return 'powershell.exe'
    case 'darwin':
      return process.env.SHELL || '/bin/zsh'
    default:
      return process.env.SHELL || '/bin/bash'
  }
}

const LAUNCH_AGENT_IDS = new Set<string>(LAUNCH_AGENTS.map((spec) => spec.id))
/** A single argv token: 8KB covers the launcher's prompt ceiling, nothing else. */
const MAX_STARTUP_ARG_LEN = 8192
const MAX_STARTUP_ARGS = 128
const MAX_STARTUP_EXECUTABLE_LEN = 4096
const MAX_STARTUP_LABEL_LEN = 120
// C0 controls (including CR/LF/ESC), DEL. A typed startup line must be one line.
const STARTUP_CONTROL_RE = /[\x00-\x1f\x7f]/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidStartup(message: string): Error {
  return new Error(`invalid startup request: ${message}`)
}

function validateStartupLabel(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidStartup(`${field} must be a string`)
  if (value.length > MAX_STARTUP_LABEL_LEN) throw invalidStartup(`${field} is too long`)
  if (STARTUP_CONTROL_RE.test(value)) throw invalidStartup(`${field} contains control characters`)
  return value
}

/**
 * Validate the renderer-supplied structured startup. Only executable + argv
 * cross the boundary; a raw shell command is never accepted.
 */
function validateStartup(raw: unknown): PtyStartup {
  if (!isPlainObject(raw)) throw invalidStartup('startup must be an object')
  const { executable, args, agentId, model, effort } = raw
  if (typeof executable !== 'string') throw invalidStartup('executable must be a string')
  if (executable.trim() === '') throw invalidStartup('executable is empty')
  if (executable.length > MAX_STARTUP_EXECUTABLE_LEN) throw invalidStartup('executable is too long')
  if (STARTUP_CONTROL_RE.test(executable)) throw invalidStartup('executable contains control characters')
  if (!Array.isArray(args)) throw invalidStartup('args must be an array')
  if (args.length > MAX_STARTUP_ARGS) throw invalidStartup('too many args')
  const cleanArgs: string[] = []
  for (const arg of args) {
    if (typeof arg !== 'string') throw invalidStartup('every arg must be a string')
    if (arg.length > MAX_STARTUP_ARG_LEN) throw invalidStartup('arg is too long')
    if (STARTUP_CONTROL_RE.test(arg)) throw invalidStartup('arg contains control characters')
    cleanArgs.push(arg)
  }
  let cleanAgentId: PtyStartup['agentId']
  if (agentId !== undefined) {
    if (typeof agentId !== 'string' || !LAUNCH_AGENT_IDS.has(agentId)) {
      throw invalidStartup('unknown agentId')
    }
    cleanAgentId = agentId as PtyStartup['agentId']
  }
  const cleanModel = validateStartupLabel(model, 'model')
  const cleanEffort = validateStartupLabel(effort, 'effort')
  return {
    executable,
    args: cleanArgs,
    ...(cleanAgentId !== undefined ? { agentId: cleanAgentId } : {}),
    ...(cleanModel !== undefined ? { model: cleanModel } : {}),
    ...(cleanEffort !== undefined ? { effort: cleanEffort } : {})
  }
}

/** One-line diagnostic label; never carries args or prompts. */
function startupLogLabel(value: string | undefined, fallback: string): string {
  if (value === undefined || value === '') return fallback
  const safe = value.replace(/[^A-Za-z0-9._:@/+-]/g, '_').slice(0, 64)
  return safe || fallback
}

function describeStartupError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200)
}

type WindowsShellKind = 'powershell' | 'cmd'

/**
 * Which Windows shell a path points at. Only the basename matters: the
 * setting may hold a full path (`C:\Windows\System32\cmd.exe`).
 */
function windowsShellKind(shell: string): WindowsShellKind | null {
  const base = shell.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '')
  if (base === 'powershell' || base === 'pwsh') return 'powershell'
  if (base === 'cmd') return 'cmd'
  return null
}

/**
 * A cmd token that needs no quoting: no whitespace, no cmd metacharacter and
 * no trailing backslash (cmd swallows a backslash that stands in front of a
 * space). Everything else has to be quoted to survive cmd's own parser.
 */
function isBareCmdToken(value: string): boolean {
  return value !== '' && !/[\s"&|<>()^,;=!%]/.test(value) && !value.endsWith('\\')
}

/**
 * The startup line as cmd has to read it.
 *
 * cmd re-parses the command line it is handed, so the quoting rules differ
 * from the ones used for the typed path: a program name in quotes is not
 * resolved when it follows another command in a chain (cmd then hands the
 * rest of the line to the child and the child never sees its own switch),
 * and tokens are only quoted when they really need it.
 */
function cmdStartupCommand(startup: PtyStartup): string {
  const quote = (value: string): string =>
    isBareCmdToken(value) ? value : `"${value.replace(/(\\+)$/, '$1$1')}"`
  return [startup.executable, ...startup.args].map(quote).join(' ')
}

/**
 * cmd reads the /K line itself: when that line starts with a quote and holds
 * more than two quotes, cmd drops the leading and the last quote and the
 * command it runs is no longer the one that was written.
 */
function cmdManglesQuotes(startupCommand: string, hook: string | undefined): boolean {
  if (hook !== undefined) return false
  if (!startupCommand.startsWith('"')) return false
  return (startupCommand.match(/"/g) || []).length > 2
}

export function createPty(opts: PtyCreateOptions = {}, owner?: number): PtyCreateResult {
  const id = randomUUID()
  const shell = opts.shell ?? defaultShell()
  // A remembered directory can be gone by the next launch (renamed, unmounted,
  // another machine's path after syncing settings) — fall back to home rather
  // than failing the spawn.
  const cwd = existingDir(opts.cwd) ?? homedir()
  // Advertise color capability + terminal identity so TUIs (e.g. kimi CLI)
  // use their full-color theme instead of the degraded white/amber fallback.
  const env = {
    ...process.env,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'OpenTerminal',
    ...opts.env
  } as Record<string, string>
  // NO_COLOR (no-color.org) leaks in from whatever launched the app — an agent
  // CLI, an IDE, a CI shell. Every library that honors it (chalk and friends)
  // then prints uncolored output, which reads as "this terminal is broken".
  // The pty we hand out does truecolor, so the opt-out is dropped. Same for the
  // explicit FORCE_COLOR=0 form of the same request.
  delete env.NO_COLOR
  if (env.FORCE_COLOR === '0') delete env.FORCE_COLOR
  // Electron's own plumbing must not leak into the user's shell either:
  // ELECTRON_RUN_AS_NODE would turn this app's own exe into plain node, and
  // NODE_OPTIONS would be applied to every node process started from here.
  // OT_UPDATE_TOKEN is the updater credential — the updater is the only thing
  // that has a reason to see it, not every shell the user opens.
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  delete env.OT_UPDATE_TOKEN

  // Shell integration (opt-in): let the shell announce its own cwd over OSC 7 so
  // the remembered path is exact instead of inferred from typed `cd` commands.
  // Every platform/shell difference lives in the adapter table, not here.
  const args = [...(opts.shellArgs ?? [])]
  if (opts.shellArgs === undefined && loadSettings().system.shellIntegration) {
    const adapter = pickAdapter(shell)
    if (adapter) {
      args.push(...adapter.args(shell))
      Object.assign(env, adapter.env?.() ?? {})
    }
  }

  // Validate + build the startup line BEFORE spawning: a malformed request or
  // one the shell cannot quote safely must fail without leaving a shell behind.
  let startup: PtyStartup | undefined
  let startupCommand: string | undefined
  if (opts.startup !== undefined) {
    startup = validateStartup(opts.startup)
    try {
      startupCommand = buildStartupCommand(
        { executable: startup.executable, args: [...startup.args] } satisfies LaunchStartup,
        shell,
        process.platform
      )
    } catch (err) {
      throw new Error(`invalid startup command: ${describeStartupError(err)}`)
    }
    if (typeof startupCommand !== 'string' || startupCommand === '' || /[\r\n]/.test(startupCommand)) {
      throw new Error('invalid startup command: not a single line')
    }
  }

  // The Windows default shells run the startup line as part of their own
  // argv instead of typing it into the PTY: typing depends on the prompt
  // being ready and on the profile having finished, and a CLI that exits
  // leaves the typed line sitting in the input buffer. An explicit shellArgs
  // keeps the typed path (the caller asked for a specific invocation), and so
  // does every POSIX shell.
  let startupInShellArgs = false
  // cmd.exe parses its own command line, so it gets the whole /K line as a raw
  // command line: node-pty escapes the inner double quotes of an argv element
  // as \", which cmd does not understand.
  let spawnArgs: string[] | string = args
  if (startupCommand !== undefined && startup !== undefined && process.platform === 'win32' && opts.shellArgs === undefined) {
    const kind = windowsShellKind(shell)
    if (kind === 'powershell') {
      const commandIndex = args.findIndex((arg) => arg.toLowerCase() === '-command')
      if (commandIndex >= 0 && commandIndex + 1 < args.length) {
        // Shell integration already runs a -Command hook: the startup joins
        // that very command instead of adding a second -Command.
        args[commandIndex + 1] = `${args[commandIndex + 1]}; ${startupCommand}`
      } else {
        args.push('-NoExit', '-Command', startupCommand)
      }
      startupInShellArgs = true
    } else if (kind === 'cmd') {
      const hookIndex = args.findIndex((arg) => arg.toLowerCase() === '/k')
      const hook = hookIndex >= 0 && hookIndex + 1 < args.length ? args[hookIndex + 1] : undefined
      const cmdStartup = cmdStartupCommand(startup)
      // A hook with a double quote cannot be merged into the /K line without
      // changing what cmd reads, and a /K line cmd would mangle keeps the
      // typed path: such a shell never loses the startup.
      if ((hook === undefined || !hook.includes('"')) && !cmdManglesQuotes(cmdStartup, hook)) {
        spawnArgs = `/K ${hook === undefined ? cmdStartup : `${hook} & ${cmdStartup}`}`
        startupInShellArgs = true
      }
    }
  }

  const pty = spawn(shell, spawnArgs, { name: 'xterm-256color', cols: 80, rows: 24, cwd, env })
  sessions.set(id, { kind: 'local', pty, owner })
  replayBuffers.set(id, '')

  // Set when the startup write fails: the caller never receives `id`, so the
  // exit of the killed shell must not broadcast a session nobody knows.
  let startupAbandoned = false

  pty.onData((data) => {
    try {
      appendReplay(id, data)
      safeLog(id, data)
      broadcast(Ipc.PTY_DATA, { id, data })
    } catch {
      // never crash the event loop
    }
  })

  pty.onExit(({ exitCode, signal }) => {
    if (startupAbandoned) return
    reportSessionEvent(sessionExitLog('local', id, exitCode, signal))
    try {
      const normalizedExitCode = normalizeExitCode(exitCode)
      sessions.delete(id)
      // The session is gone: drop its replay buffer too (killPty was the only
      // path that did, so naturally-exiting shells leaked up to 64KB each).
      replayBuffers.delete(id)
      // Remember the code for panes that subscribe after this broadcast.
      rememberSessionExit(id, normalizedExitCode)
      safeStopLog(id)
      broadcast(Ipc.PTY_EXIT, { id, exitCode: normalizedExitCode })
    } catch {
      // never crash the event loop
    }
  })

  if (startupCommand !== undefined && startup !== undefined) {
    const agentLabel = startupLogLabel(startup.agentId, 'unknown')
    const modelLabel = startupLogLabel(startup.model, '-')
    const effortLabel = startupLogLabel(startup.effort, '-')
    if (!startupInShellArgs) {
      try {
        pty.write(`${startupCommand}\r`)
      } catch (err) {
        startupAbandoned = true
        sessions.delete(id)
        replayBuffers.delete(id)
        sshDecoders.delete(id)
        try {
          pty.kill()
        } catch {
          // best effort
        }
        reportSessionEvent(
          `session startup agent=${agentLabel} model=${modelLabel} effort=${effortLabel} result=failed`
        )
        throw new Error(`startup write failed: ${describeStartupError(err)}`)
      }
    }
    reportSessionEvent(
      `session startup agent=${agentLabel} model=${modelLabel} effort=${effortLabel} result=ok`
    )
  }

  return { id, shell, cwd }
}

/** Live local + SSH sessions; in-flight SSH opens are not sessions yet. */
export function countLiveSessions(): number {
  return sessions.size
}

/**
 * Open a session. `local` reuses createPty; `ssh` goes through the ssh service
 * and resolves only once the shell stream is ready to stream data.
 */
export async function openSession(opts: SessionOpenOptions, owner?: number): Promise<{ id: string }> {
  if (opts.kind === 'local') {
    return { id: createPty(undefined, owner).id }
  }

  const deps = runtimeDeps
  if (!deps) {
    throw new Error(t('main.pty.serviceNotReady'))
  }
  if (!opts.connectionId) {
    throw new Error(t('main.pty.missingConnectionId'))
  }

  const conn = deps.getConnection(opts.connectionId)
  // Register the attempt before the handshake: until it resolves there is no
  // session entry, so this is the only handle an owner-based kill has on it.
  const tempId = randomUUID()
  if (pendingOpens.size >= MAX_PENDING_OPENS) {
    throw new Error(t('main.pty.tooManyPendingOpens'))
  }
  const pending: PendingOpen = { owner, aborted: false }
  pendingOpens.set(tempId, pending)

  let handle: SshSessionHandle
  try {
    handle = await connectSsh(conn, opts.secretOverride, {
      connections: {
        getSecret: (c, field) => deps.getSecret(c, field),
        touch: (id: string) => {
          // Successful connect: record lastConnectedAt on the bookmark.
          try {
            deps.touch(id)
          } catch {
            // store write failure must not break the session
          }
        }
      },
      knownHosts: deps.knownHosts,
      broadcast: deps.broadcast,
      promptHostKey: deps.promptHostKey,
      // Earliest reference to the client, so an abort can end it mid-handshake.
      onClient: (client) => {
        pending.client = client
      }
    })
  } catch (err) {
    // An aborted attempt is our own teardown, not a connect failure: whoever
    // asked for the session is already gone (owner crash / app quit), so the
    // answer is the temp id — nothing was ever registered under it.
    if (!pending.aborted) throw err
    return { id: tempId }
  } finally {
    pendingOpens.delete(tempId)
  }

  // The owner died while the handshake was in flight. Nothing has been
  // registered yet, so the teardown is the transport alone — same order as
  // killSession (stream first, then client) and no session-scoped cleanups.
  if (pending.aborted) {
    try {
      handle.stream.close()
    } catch {
      // best effort
    }
    try {
      handle.client.end()
    } catch {
      // best effort
    }
    return { id: tempId }
  }

  sessions.set(handle.id, { kind: 'ssh', ssh: handle, owner })
  sshDecoders.set(handle.id, new StringDecoder('utf8'))

  // ZMODEM (M6): attach the in-process engine to the raw ssh stream. Only ssh
  // sessions are supported -- node-pty/Windows ConPTY hands out UTF-8 strings
  // only and would corrupt binary frames. The sentry inspects every data chunk:
  // non-ZMODEM traffic is routed back through toTerminal below; once a ZMODEM
  // header is spotted the transfer suppresses the terminal data plane (and
  // writePty drops user keystrokes while isZmodemActive is true).
  attachZmodem(handle.id, {
    broadcast: (channel, ...args) => deps.broadcast(channel, ...args),
    toTerminal: (id, data) => {
      const text = sshDecoders.get(id)?.write(data) ?? data.toString('utf8')
      if (!text) return // the chunk was entirely a partial multi-byte char
      appendReplay(id, text)
      safeLog(id, text)
      deps.broadcast(Ipc.PTY_DATA, { id, data: text })
    },
    writeStream: (id, data): boolean => {
      const s = sessions.get(id)
      if (s?.kind === 'ssh') {
        try {
          return s.ssh.stream.write(data)
        } catch {
          // stream may already be dead
        }
      }
      return false
    },
    // Send-side backpressure: writeStream's boolean says when the channel is
    // backed up; the engine pauses the file source until 'drain'. Teardown
    // calls the returned unsubscribe so a dead stream cannot keep a listener.
    onDrain: (id, cb) => {
      const s = sessions.get(id)
      if (s?.kind !== 'ssh') {
        // No stream to watch: wake on a microtask so teardown can proceed.
        queueMicrotask(cb)
        return () => {}
      }
      try {
        s.ssh.stream.once('drain', cb)
        return () => {
          try {
            s.ssh.stream.off('drain', cb)
          } catch {
            // stream may already be dead
          }
        }
      } catch {
        queueMicrotask(cb)
        return () => {}
      }
    },
    // Receive-side backpressure: pausing the ssh stream stops the bytes that
    // feed the zmodem sentry, so a slow local disk cannot pile the whole
    // transfer up in the fs WriteStream's unbounded buffer.
    pauseSource: (id) => {
      const s = sessions.get(id)
      if (s?.kind === 'ssh') {
        try {
          s.ssh.stream.pause()
        } catch {
          // stream may already be dead
        }
      }
    },
    resumeSource: (id) => {
      const s = sessions.get(id)
      if (s?.kind === 'ssh') {
        try {
          s.ssh.stream.resume()
        } catch {
          // stream may already be dead
        }
      }
    }
  })

  handle.stream.on('data', (data: Buffer) => {
    // Route through the ZMODEM sentry. It forwards non-ZMODEM bytes to
    // deps.toTerminal and absorbs the transfer untouched; while a transfer is
    // active the engine suppresses the normal data plane entirely.
    feedZmodem(handle.id, data)
  })

  handle.stream.on('exit', (code: number | null | undefined, signal?: string) => {
    // ssh2 reports the remote command's real exit status here, before 'close'.
    // An exit-signal carries code = null plus the signal name as the second
    // argument (ssh2/lib/client.js CHANNEL_REQUEST 'exit-signal').
    if (typeof code === 'number') handle.exitCode = code
    if (signal) handle.exitSignal = signal
  })

  // One teardown for both terminal events. ssh2 emits 'close' after an 'error'
  // (and killSession closes the stream directly), so the path must be
  // idempotent: the flag guarantees PTY_EXIT is broadcast exactly once and the
  // polling / SFTP / ZMODEM / log cleanups run at most once per session.
  let sshClosed = false
  const teardownSshStream = (exitCode: number | null): void => {
    if (sshClosed) return
    sshClosed = true
    reportSessionEvent(sessionExitLog('ssh', handle.id, exitCode, handle.exitSignal))
    try {
      const normalizedExitCode = normalizeExitCode(exitCode)
      // Session is gone: no shared poll may survive any remaining panel refs.
      forceStopPolling(handle.id)
      closeSftp(handle.id)
      detachZmodem(handle.id)
      safeStopLog(handle.id)
      sessions.delete(handle.id)
      replayBuffers.delete(handle.id)
      sshDecoders.delete(handle.id)
      rememberSessionExit(handle.id, normalizedExitCode)
      deps.broadcast(Ipc.PTY_EXIT, { id: handle.id, exitCode: normalizedExitCode })
    } catch {
      // never crash the event loop
    }
  }

  handle.stream.on('close', () => {
    teardownSshStream(handle.exitCode)
  })

  handle.stream.on('error', (err: Error) => {
    // 'close' follows an 'error', but rely on the idempotent teardown instead
    // of waiting for it: a dead stream must release its session slot at once.
    try {
      console.warn(`[pty] ssh stream error (${handle.id}): ${err.message}`)
      // A transport-level error is not an exit status: leave a missing code
      // as null so the pane reports "unknown" instead of a fabricated one.
      teardownSshStream(handle.exitCode)
    } catch {
      // never crash the event loop
    }
  })

  return { id: handle.id }
}

export function writePty(id: string, data: string): void {
  // While a ZMODEM transfer is active the stream carries binary frames; user
  // keystrokes must be dropped (they would corrupt the transfer).
  if (isZmodemActive(id)) return
  const session = sessions.get(id)
  if (!session) return
  try {
    if (session.kind === 'local') session.pty.write(data)
    else session.ssh.stream.write(data)
  } catch {
    // session may already be dead
  }
}

export function resizePty(id: string, cols: number, rows: number): void {
  const session = sessions.get(id)
  if (!session) return
  try {
    if (session.kind === 'local') session.pty.resize(cols, rows)
    // ssh2 Channel.setWindow(rows, cols, height, width)
    else session.ssh.stream.setWindow(rows, cols, 0, 0)
  } catch {
    // session may already be dead
  }
}

function killSession(id: string, reason: SessionTerminationReason = 'renderer-request'): void {
  // Forced: the session is being destroyed, so the shared poll must stop even
  // if split panels still hold references.
  forceStopPolling(id)
  closeSftp(id)
  detachZmodem(id)
  safeStopLog(id)
  replayBuffers.delete(id)
  sshDecoders.delete(id)
  const session = sessions.get(id)
  // Only a live session has a termination to report: an id that already exited
  // (or a connect that never registered) would otherwise write a second, fake
  // "session termination" record for a session nobody killed. The cleanup above
  // still runs for those ids — it is idempotent and must not be skipped.
  if (!session) return
  reportSessionEvent(sessionTerminationLog(reason, id))
  if (session.kind === 'ssh') {
    try {
      session.ssh.stream.close()
    } catch {
      // best effort
    }
    try {
      session.ssh.client.end()
    } catch {
      // best effort
    }
  } else {
    try {
      session.pty.kill()
    } catch {
      // best effort
    }
  }
  sessions.delete(id)
}

export function killPty(id: string): void {
  killSession(id)
}

/** Kill every session owned by a renderer that crashed or was destroyed
 *  without running its own cleanup — normal close/reload kills its own
 *  sessions via beforeunload before we ever get here. */
export function killPtysByOwner(owner: number): void {
  for (const id of [...sessions.keys()]) {
    if (sessions.get(id)?.owner !== owner) continue
    killSession(id, 'renderer-gone')
  }
  // A connect that has not resolved yet has no session entry to match on, so it
  // would finish later and register an orphan.
  abortPendingOpens((pending) => pending.owner === owner)
}

export function killAllPtys(): void {
  abortPendingOpens(() => true)
  for (const id of sessions.keys()) {
    reportSessionEvent(sessionTerminationLog('app-quit', id))
    forceStopPolling(id)
    closeSftp(id)
    detachZmodem(id)
    safeStopLog(id)
    const session = sessions.get(id)
    if (!session) continue
    if (session.kind === 'ssh') {
      try {
        session.ssh.stream.close()
      } catch {
        // best effort
      }
      try {
        session.ssh.client.end()
      } catch {
        // best effort
      }
    } else {
      try {
        session.pty.kill()
      } catch {
        // best effort
      }
    }
  }
  sessions.clear()
  replayBuffers.clear()
  sshDecoders.clear()
}