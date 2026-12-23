/**
 * New-terminal launcher quick action row (top icon strip).
 *
 * Pure module with zero runtime imports (loaded directly by
 * `tests/launcher-quick-actions.mjs` via Node's type stripping).
 *
 * Mirrors Orac's tab-bar create row: a row of 28×28 icon buttons for the
 * shells and entry points OpenTerminal genuinely supports. Only show a shell
 * when it really exists on the platform — `powershell.exe` and `cmd.exe` are
 * guaranteed on Windows; nothing else is advertised without a detection API.
 */

export type LauncherQuickActionId =
  | 'shell-default'
  | 'shell-cmd'
  | 'blank'
  | 'ssh'
  | 'agent-settings'

export interface LauncherQuickAction {
  id: LauncherQuickActionId
  /** `shell` launches a terminal with the given shell (undefined = default). */
  kind: 'shell' | 'action'
  /** Executable name passed through to `createPty`, or undefined for default. */
  shell?: string
  /** i18n key under `workspace.launcher.*`. */
  labelKey: string
}

/** i18n key for each quick action's tooltip + aria-label. */
const LABEL_KEYS: Record<LauncherQuickActionId, string> = {
  'shell-default': 'workspace.launcher.quickDefaultShell',
  'shell-cmd': 'workspace.launcher.quickCmd',
  blank: 'workspace.launcher.quickBlank',
  ssh: 'workspace.launcher.quickSsh',
  'agent-settings': 'workspace.launcher.quickSettings'
}

const DEFAULT_SHELL: LauncherQuickAction = {
  id: 'shell-default',
  kind: 'shell',
  labelKey: LABEL_KEYS['shell-default']
}

const CMD_SHELL: LauncherQuickAction = {
  id: 'shell-cmd',
  kind: 'shell',
  shell: 'cmd.exe',
  labelKey: LABEL_KEYS['shell-cmd']
}

const BLANK_SHELL: LauncherQuickAction = {
  id: 'blank',
  kind: 'shell',
  labelKey: LABEL_KEYS.blank
}

const SSH_ACTION: LauncherQuickAction = {
  id: 'ssh',
  kind: 'action',
  labelKey: LABEL_KEYS.ssh
}

const SETTINGS_ACTION: LauncherQuickAction = {
  id: 'agent-settings',
  kind: 'action',
  labelKey: LABEL_KEYS['agent-settings']
}

/**
 * Quick actions available on a platform.
 *
 * - `win32`: default shell (PowerShell), CMD, blank terminal, SSH, settings.
 * - everything else (darwin / linux): default shell, blank terminal, SSH,
 *   settings — CMD is Windows-only.
 */
export function quickActionsForPlatform(platform: string): LauncherQuickAction[] {
  const isWindows = String(platform ?? '').toLowerCase().startsWith('win')
  if (isWindows) {
    return [DEFAULT_SHELL, CMD_SHELL, BLANK_SHELL, SSH_ACTION, SETTINGS_ACTION]
  }
  return [DEFAULT_SHELL, BLANK_SHELL, SSH_ACTION, SETTINGS_ACTION]
}

/**
 * Resolve the action at `index`, wrapping around the list (for ←/→ keyboard
 * navigation). Out-of-range or non-integer indexes clamp into the list.
 */
export function quickActionAt(
  actions: readonly LauncherQuickAction[],
  index: number
): LauncherQuickAction | undefined {
  if (!Array.isArray(actions) || actions.length === 0) return undefined
  const raw = Number.isFinite(index) ? Math.trunc(index) : 0
  const wrapped = ((raw % actions.length) + actions.length) % actions.length
  return actions[wrapped]
}

/** Next index after pressing ←/→; wraps around the row. */
export function moveQuickActionIndex(
  length: number,
  currentIndex: number,
  delta: number
): number {
  if (!Number.isFinite(length) || length <= 0) return 0
  const step = delta < 0 ? -1 : 1
  const current = Number.isFinite(currentIndex) ? Math.trunc(currentIndex) : 0
  return (((current + step) % length) + length) % length
}
