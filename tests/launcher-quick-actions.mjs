/**
 * Launcher quick action row self-test (launcher-quick-actions.mjs).
 *
 * Loads the zero-import TypeScript module directly through Node's native type
 * stripping. Asserts:
 *   - win32 row: default shell, CMD, blank, SSH, agent settings;
 *   - darwin/linux rows: no CMD (Windows-only);
 *   - shell fields: default/blank carry no shell override, CMD carries cmd.exe;
 *   - quickActionAt wraps / clamps out-of-range and non-integer indexes;
 *   - moveQuickActionIndex wraps both directions;
 *   - four dictionaries define identical workspace.launcher.quick* key sets;
 *   - NewTerminalLauncher renders the row with Tooltip/aria-label/tabIndex
 *     roving and ←/→ keyboard navigation.
 *
 * Run: node tests/launcher-quick-actions.mjs  (must exit 0)
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  moveQuickActionIndex,
  quickActionAt,
  quickActionsForPlatform
} from '../src/renderer/src/workspace/launcherQuickActions.ts'
import zhCN from '../src/shared/i18n/dicts/zh-CN/workspace.ts'
import zhTW from '../src/shared/i18n/dicts/zh-TW/workspace.ts'
import en from '../src/shared/i18n/dicts/en/workspace.ts'
import ja from '../src/shared/i18n/dicts/ja/workspace.ts'

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const eq = (actual, expected, msg) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(same, msg)
  if (!same) console.log(`    actual:   ${JSON.stringify(actual)}\n    expected: ${JSON.stringify(expected)}`)
}

console.log('[platforms] quick action lists')
{
  const win = quickActionsForPlatform('win32')
  eq(
    win.map((a) => a.id),
    ['shell-default', 'shell-cmd', 'blank', 'ssh', 'agent-settings'],
    'win32 exposes default shell, CMD, blank, SSH and settings in order'
  )
  eq(
    win.map((a) => a.labelKey),
    [
      'workspace.launcher.quickDefaultShell',
      'workspace.launcher.quickCmd',
      'workspace.launcher.quickBlank',
      'workspace.launcher.quickSsh',
      'workspace.launcher.quickSettings'
    ],
    'each win32 action maps to a dedicated i18n key'
  )
  eq(quickActionsForPlatform('Win32').map((a) => a.id), win.map((a) => a.id), 'platform matching is case-insensitive prefix')
  const mac = quickActionsForPlatform('darwin')
  eq(
    mac.map((a) => a.id),
    ['shell-default', 'blank', 'ssh', 'agent-settings'],
    'darwin has no CMD entry'
  )
  const linux = quickActionsForPlatform('linux')
  eq(
    linux.map((a) => a.id),
    ['shell-default', 'blank', 'ssh', 'agent-settings'],
    'linux has no CMD entry'
  )
  eq(
    quickActionsForPlatform('').map((a) => a.id),
    ['shell-default', 'blank', 'ssh', 'agent-settings'],
    'unknown platform degrades to the non-Windows row'
  )
  ok(
    win.filter((a) => a.id === 'shell-cmd').length === 1 &&
      mac.every((a) => a.id !== 'shell-cmd') &&
      linux.every((a) => a.id !== 'shell-cmd'),
    'CMD appears on win32 only'
  )
  eq(
    win.filter((a) => a.id === 'shell-default' || a.id === 'blank').map((a) => a.shell),
    [undefined, undefined],
    'default shell and blank carry no shell override (platform default)'
  )
  eq(win.find((a) => a.id === 'shell-cmd')?.shell, 'cmd.exe', 'CMD entry passes shell: cmd.exe')
  eq(
    win.filter((a) => a.kind === 'action').map((a) => a.id),
    ['ssh', 'agent-settings'],
    'SSH and settings are actions, the rest launch shells'
  )
}

console.log('[index helpers] quickActionAt + moveQuickActionIndex')
{
  const actions = quickActionsForPlatform('win32')
  eq(quickActionAt(actions, 0)?.id, 'shell-default', 'index 0 resolves first action')
  eq(quickActionAt(actions, 4)?.id, 'agent-settings', 'last index resolves last action')
  eq(quickActionAt(actions, 5)?.id, 'shell-default', 'index past the end wraps to first')
  eq(quickActionAt(actions, -1)?.id, 'agent-settings', 'negative index wraps to last')
  eq(quickActionAt(actions, 12)?.id, 'blank', 'large positive index wraps by length')
  eq(quickActionAt(actions, -7)?.id, 'ssh', 'large negative index wraps by length')
  eq(quickActionAt(actions, NaN)?.id, 'shell-default', 'NaN index clamps to first')
  eq(quickActionAt(actions, 1.9)?.id, 'shell-cmd', 'fractional index truncates')
  eq(quickActionAt([], 0), undefined, 'empty action list yields undefined')

  eq(moveQuickActionIndex(5, 0, 1), 1, 'right moves forward one')
  eq(moveQuickActionIndex(5, 4, 1), 0, 'right wraps from last to first')
  eq(moveQuickActionIndex(5, 0, -1), 4, 'left wraps from first to last')
  eq(moveQuickActionIndex(5, 2, -1), 1, 'left moves back one')
  eq(moveQuickActionIndex(5, 99, 1), 0, 'out-of-range current wraps before stepping')
  eq(moveQuickActionIndex(0, 0, 1), 0, 'empty row returns 0')
}

console.log('[i18n] four dictionaries share the quick keys without empty strings')
{
  const DICTS = { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja }
  const keys = Object.keys(zhCN)
    .filter((key) => key.startsWith('workspace.launcher.quick'))
    .sort()
  ok(keys.length >= 6, `zh-CN defines the quick keys (${keys.length})`)
  for (const name of [
    'quickRowLabel',
    'quickDefaultShell',
    'quickCmd',
    'quickBlank',
    'quickSsh',
    'quickSettings'
  ]) {
    ok(`workspace.launcher.${name}` in zhCN, `zh-CN defines workspace.launcher.${name}`)
  }
  for (const [lang, dict] of Object.entries(DICTS)) {
    const langKeys = Object.keys(dict)
      .filter((key) => key.startsWith('workspace.launcher.quick'))
      .sort()
    eq(langKeys, keys, `${lang} has the same workspace.launcher.quick* key set`)
    const empty = keys.filter((key) => (dict[key] ?? '').trim() === '')
    eq(empty, [], `${lang} has no empty quick strings`)
  }
  ok(
    zhCN['workspace.launcher.quickCmd'] !== en['workspace.launcher.quickCmd'] &&
      zhTW['workspace.launcher.quickSsh'] !== ja['workspace.launcher.quickSsh'],
    'quick strings are translated rather than copied across languages'
  )
}

console.log('[structure] NewTerminalLauncher quick row')
{
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'src/renderer/src/workspace/NewTerminalLauncher.tsx'),
    'utf8'
  )
  ok(source.includes("import {\n  moveQuickActionIndex,\n  quickActionsForPlatform"), 'launcher imports the pure quick-action helpers')
  ok(source.includes('onQuickShell?: (shell: string | undefined) => Promise<void>'), 'onQuickShell prop is optional and carries the shell')
  ok(source.includes('quickActionsForPlatform(rendererPlatformName())'), 'quick actions are chosen per platform')
  ok(source.includes('className="nt-launcher-quick-row"') && source.includes('role="toolbar"'), 'quick row renders as a toolbar')
  ok(
    source.includes('className={`nt-launcher-quick-btn') &&
      source.includes('data-quick-action={action.id}') &&
      source.includes('aria-label={label}'),
    'each quick button carries class, data attribute and aria-label'
  )
  ok(
    source.includes('tabIndex={isActive ? 0 : -1}') && source.includes('onFocus={() => setActiveQuick(index)}'),
    'roving tabindex tracks the active quick action'
  )
  ok(
    source.includes("event.key === 'ArrowLeft' || event.key === 'ArrowRight'") &&
      source.includes('moveQuickActionIndex(quickCount, activeQuickIndex, delta)') &&
      source.includes('quickButtonRefs.current[next]?.focus()'),
    '←/→ moves the roving focus around the row'
  )
  ok(
    source.includes("if (action.id === 'ssh')") &&
      source.includes("useWorkspaceModeStore.getState().setMode('ssh')") &&
      source.includes("if (action.id === 'agent-settings')") &&
      source.includes('openAgentSettings'),
    'SSH switches workspace mode and settings reuses openAgentSettings'
  )
  ok(
    source.includes('if (typeof onQuickShell === \'function\') await onQuickShell(shell)') &&
      source.includes('catch (error) {\n        message.error(errorText(error) || t(\'workspace.launcher.launchFailed\'))'),
    'quick shell launch calls onQuickShell and surfaces errors through message.error'
  )
  const hoverBlock = source.slice(
    source.indexOf('className="nt-launcher-quick-row"'),
    source.indexOf('className={`nt-launcher${')
  )
  ok(
    hoverBlock.length > 0 &&
      hoverBlock.includes('<Tooltip') &&
      hoverBlock.includes('←/→') &&
      !/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(hoverBlock),
    'quick row icons have Tooltip with keyboard hint and no raw colour literals'
  )
}

if (failed > 0) {
  console.error(`\n[launcher-quick-actions] ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log('\n[launcher-quick-actions] ALL CHECKS PASSED')
