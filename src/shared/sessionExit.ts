export function normalizeExitCode(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  // Windows hands out non-exit-status numbers: node-pty's ConPTY agent
  // reports -1 when the pty connection itself fails, and a killed pty
  // surfaces the NTSTATUS (e.g. -1073741510 / 0xC000013A). Neither is the
  // shell's exit status, so both are "unknown" rather than a bogus code.
  return value < 0 ? null : value
}

export type SessionTerminationReason = 'renderer-request' | 'renderer-gone' | 'app-quit'

/**
 * The signal an exit carried: a numeric signal (POSIX) is kept as is, an
 * ssh2 style name like "SIGTERM" is kept verbatim when it is well-formed,
 * anything else is reported as unknown. Deliberately NOT routed through
 * normalizeExitCode: that is for exit statuses, and would turn every
 * signal name into "unknown".
 */
function formatSignal(signal: unknown): string {
  if (typeof signal === 'number' && Number.isFinite(signal)) return String(signal)
  if (typeof signal === 'string' && /^SIG[A-Z0-9]+$/.test(signal)) return signal
  return 'unknown'
}

export function sessionExitLog(kind: 'local' | 'ssh', id: string, exitCode: unknown, signal?: unknown): string {
  return `session exit kind=${kind} id=${id.slice(0, 8)} code=${normalizeExitCode(exitCode) ?? 'unknown'} signal=${formatSignal(signal)}`
}

export function sessionTerminationLog(reason: SessionTerminationReason, id: string): string {
  return `session termination id=${id.slice(0, 8)} reason=${reason}`
}
