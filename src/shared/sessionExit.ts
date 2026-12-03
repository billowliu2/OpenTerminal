export function normalizeExitCode(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export type SessionTerminationReason = 'renderer-request' | 'renderer-gone' | 'app-quit'

export function sessionExitLog(kind: 'local' | 'ssh', id: string, exitCode: unknown, signal?: unknown): string {
  return `session exit kind=${kind} id=${id.slice(0, 8)} code=${normalizeExitCode(exitCode) ?? 'unknown'} signal=${normalizeExitCode(signal) ?? 'unknown'}`
}

export function sessionTerminationLog(reason: SessionTerminationReason, id: string): string {
  return `session termination id=${id.slice(0, 8)} reason=${reason}`
}
