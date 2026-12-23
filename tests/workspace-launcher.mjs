/**
 * Workspace 启动器接入自测（workspace-launcher.mjs）。
 *
 * 零依赖：经 Node 原生类型剥离直连零 import 的 terminalPlacement.ts 做可执行断言，
 * 再对 Workspace.tsx 做结构性检查，锁定「工作区记忆不回归」的硬约束：
 *   1) placement → dockview position 的映射（group / split / default / 失效引用回退）；
 *   2) 自动标题去重只处理可反解的自动编号标题，自定义/智能体标题不参与；
 *   3) boot 兜底直接 addTerminal()，不经过启动器 store；
 *   4) snapshot params 不新增 startup/prompt，rebind 不传 startup；
 *   5) 所有用户新建入口走启动器，Shift+点击走 requestBlank。
 *
 * Run: node tests/workspace-launcher.mjs   (must exit 0)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  planAutoTitleDedupe,
  positionForPlacement,
  refsFromDockview
} from '../src/renderer/src/workspace/terminalPlacement.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const workspaceSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/workspace/Workspace.tsx'), 'utf8')

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const j = (v) => JSON.stringify(v)

console.log('placement → position: default')
ok(positionForPlacement(undefined) === undefined, 'undefined placement → no position')
ok(positionForPlacement({ kind: 'default' }) === undefined, 'default → no position')

console.log('placement → position: group')
ok(
  j(positionForPlacement({ kind: 'group', groupId: 'g1' })) ===
    j({ referenceGroup: 'g1', direction: 'within' }),
  'group → { referenceGroup, direction: within }'
)
ok(
  positionForPlacement({ kind: 'group', groupId: 'g1' }, { hasGroup: () => true }) !== undefined,
  'existing group passes'
)
ok(
  positionForPlacement({ kind: 'group', groupId: 'g1' }, { hasGroup: () => false }) === undefined,
  'missing group falls back to default'
)
ok(positionForPlacement({ kind: 'group', groupId: '' }) === undefined, 'blank groupId falls back')

console.log('placement → position: split')
for (const direction of ['right', 'below']) {
  ok(
    j(positionForPlacement({ kind: 'split', referencePanelId: 'p1', direction })) ===
      j({ referencePanel: 'p1', direction }),
    `split ${direction} → { referencePanel, direction }`
  )
}
ok(
  positionForPlacement(
    { kind: 'split', referencePanelId: 'p1', direction: 'right' },
    { hasPanel: () => true }
  ) !== undefined,
  'existing panel passes'
)
ok(
  positionForPlacement(
    { kind: 'split', referencePanelId: 'p1', direction: 'right' },
    { hasPanel: () => false }
  ) === undefined,
  'missing reference panel falls back to default'
)
ok(
  positionForPlacement({ kind: 'split', referencePanelId: '', direction: 'below' }) === undefined,
  'blank referencePanelId falls back'
)

console.log('refsFromDockview')
ok(j(refsFromDockview(undefined)) === j({}), 'undefined api → empty refs')
const api = {
  getGroup: (id) => (id === 'g' ? {} : undefined),
  getPanel: (id) => (id === 'p' ? {} : undefined)
}
const refs = refsFromDockview(api)
ok(refs.hasGroup('g') === true && refs.hasGroup('x') === false, 'hasGroup mirrors getGroup')
ok(refs.hasPanel('p') === true && refs.hasPanel('x') === false, 'hasPanel mirrors getPanel')
const throwing = {
  getGroup: () => {
    throw new Error('boom')
  },
  getPanel: () => {
    throw new Error('boom')
  }
}
const safe = refsFromDockview(throwing)
ok(safe.hasGroup('g') === false && safe.hasPanel('p') === false, 'throwing lookups fail closed to default')
ok(
  positionForPlacement({ kind: 'group', groupId: 'g' }, refsFromDockview({ getGroup: () => undefined, getPanel: () => undefined })) === undefined,
  'api without group → default'
)

console.log('auto-title dedupe: auto titles keep old dedupe behavior')
// 用测试侧的实现模拟「可反解自动编号 + 最低空闲编号」，不依赖 i18n 字典。
const AUTO_RE = /^(?:终端|Terminal|終端機|ターミナル) ([1-9]\d*)$/
const autoNumber = (t) => {
  const m = AUTO_RE.exec(t)
  return m ? Number(m[1]) : undefined
}
const nextTitle = (used) => {
  const nums = new Set()
  for (const t of used) {
    const n = autoNumber(t)
    if (n !== undefined) nums.add(n)
  }
  let n = 1
  while (nums.has(n)) n++
  return `Terminal ${n}`
}
const run = (entries) => {
  const renames = planAutoTitleDedupe(entries, autoNumber, nextTitle)
  return {
    renames: Object.fromEntries(renames),
    final: entries.map((e) => ({ ...e, title: renames.get(e.id) ?? e.title }))
  }
}

ok(
  j(run([
    { id: 'a', title: 'Terminal 1' },
    { id: 'b', title: 'Terminal 1' }
  ]).renames) === j({ b: 'Terminal 2' }),
  'duplicate auto title: later panel gets lowest free number'
)
ok(
  j(run([
    { id: 'a', title: 'Terminal 1' },
    { id: 'b', title: 'Terminal 2' },
    { id: 'c', title: 'Terminal 1' },
    { id: 'd', title: 'Terminal 1' }
  ]).renames) === j({ c: 'Terminal 3', d: 'Terminal 4' }),
  'repeated duplicates each take the next free number'
)
const unchanged = run([{ id: 'a', title: 'Terminal 1' }])
ok(Object.keys(unchanged.renames).length === 0, 'unique auto title unchanged')

console.log('auto-title dedupe: custom / agent titles never participate')
ok(
  Object.keys(run([
    { id: 'a', title: 'Claude' },
    { id: 'b', title: 'Claude' }
  ]).renames).length === 0,
  'two same-named agent panels keep their title'
)
ok(
  j(run([
    { id: 'a', title: 'Claude' },
    { id: 'b', title: 'Claude' },
    { id: 'c', title: 'Terminal 1' },
    { id: 'd', title: 'Terminal 1' }
  ]).renames) === j({ d: 'Terminal 2' }),
  'custom titles neither renamed nor counted as auto numbers'
)
ok(
  Object.keys(run([
    { id: 'a', title: 'My Terminal 1' },
    { id: 'b', title: 'My Terminal 1' }
  ]).renames).length === 0,
  'user-authored lookalike titles are untouched'
)
ok(
  Object.keys(run([
    { id: 'a', title: '' },
    { id: 'b', title: '' }
  ]).renames).length === 0,
  'empty titles skipped'
)

console.log('structural: Workspace wiring')
const count = (re) => (workspaceSrc.match(re) || []).length

ok(
  count(/<NewTerminalLauncher\b[^>]*onLaunch=\{handleLauncherLaunch\}/g) === 1,
  'exactly one <NewTerminalLauncher onLaunch={handleLauncherLaunch} />'
)
ok(
  count(/request\(\{ kind: 'default' \}, anchorRectFromEvent\(e\)\)/g) >= 2,
  'empty-state / rail entries request the launcher with default placement and serialized anchor'
)
ok(
  /if \(e\?\.shiftKey\) store\.requestBlank\(placement\)\s*else store\.request\(placement, anchorRectFromEvent\(e\)\)/.test(workspaceSrc),
  'tab-bar + passes the serialized anchor rect'
)
ok(
  /request\(placement, anchor\)/.test(workspaceSrc) &&
    /const anchor = anchorRectFromEvent\(domEvent\)/.test(workspaceSrc),
  'split menu serializes the click target before requesting'
)
ok(
  !/currentTarget/.test(workspaceSrc) && !/getBoundingClientRect/.test(workspaceSrc),
  'Workspace only passes serialized rect data, never DOM nodes/events to the store'
)
ok(
  /requestBlank\(\{ kind: 'default' \}\)/.test(workspaceSrc) &&
    /requestBlank\(placement\)/.test(workspaceSrc),
  'Shift+click escape hatches call requestBlank'
)
ok(
  /kind: 'group', groupId: group\.id/.test(workspaceSrc),
  'tab-bar + requests group placement'
)
ok(
  /kind: 'split', referencePanelId: reference\.id, direction/.test(workspaceSrc) &&
    /reference\s*\?/.test(workspaceSrc),
  'split requests split placement and falls back to default without active panel'
)
ok(
  /blankRequestId/.test(workspaceSrc) && /\.subscribe\(/.test(workspaceSrc),
  'Workspace subscribes to blankRequestId changes'
)
ok(
  /MutationObserver/.test(workspaceSrc) && /attributeFilter: \['data-locked'\]/.test(workspaceSrc) &&
    /observer\.disconnect\(\)/.test(workspaceSrc),
  'lock observer closes the launcher and is disconnected'
)
const launcherEffects = workspaceSrc.slice(
  workspaceSrc.indexOf('blankRequestId'),
  workspaceSrc.indexOf('const layoutMenu')
)
ok(
  launcherEffects.length > 0 && !/preventDefault|addEventListener\(['"]keydown/.test(launcherEffects),
  'launcher wiring has no window key handler / preventDefault'
)

console.log('structural: workspace memory invariants')
// boot fallback stays a direct blank addTerminal() — never opens the launcher.
const bootIdx = workspaceSrc.indexOf('if (!restored && !current.panels.some((p) => sessionIdOf(p))) await addTerminal()')
ok(bootIdx >= 0, 'boot fallback calls addTerminal() directly')
const bootBlock = workspaceSrc.slice(Math.max(0, bootIdx - 200), bootIdx + 120)
ok(!/NewTerminalLauncherStore|request\(|requestBlank\(/.test(bootBlock), 'boot fallback does not touch launcher store')

ok(
  /params: \{ sessionId, sessionKind: 'local', \.\.\.\(launch \? \{ agentId: launch\.agentId \} : \{\}\) \}/.test(workspaceSrc) &&
    !/params: \{[^}]*startup/.test(workspaceSrc) &&
    !/params: \{[^}]*prompt/.test(workspaceSrc),
  'addTerminal params stay { sessionId, sessionKind } (+ optional agentId) with no startup/prompt'
)
ok(
  /updateParameters\(\{ sessionId: nextSessionId, sessionKind: 'local' \}\)/.test(workspaceSrc),
  'bindPanelSession (rebind) still writes only sessionId/sessionKind'
)
ok(
  !/bindPanelSession\([^)]*startup/.test(workspaceSrc) && !/rebind[^(]*\([^)]*startup/.test(workspaceSrc),
  'rebind paths never pass startup'
)
ok(
  /buildSnapshot/.test(workspaceSrc) &&
    /version: 1,\s*savedAt: Date\.now\(\),/.test(workspaceSrc) &&
    /lastLocalCwdRef\.current \?\? undefined/.test(workspaceSrc),
  'buildSnapshot schema untouched (version 1, layout, panels, lastLocalCwd)'
)
ok(
  /if \(!bootDoneRef\.current\) return/.test(workspaceSrc) &&
    /bootDoneRef\.current = true/.test(workspaceSrc),
  'bootDoneRef guard/timing untouched'
)
ok(
  /api\.onDidAddPanel\(\(\) => \{\s*recountAll\(\)\s*scheduleSave\(\)\s*\}\)/.test(workspaceSrc),
  'onDidAddPanel → scheduleSave preserved'
)
ok(
  /getSessionCwd\(sessionIdOf\(activeTerminalPanelRef\.current\)\) \?\? lastLocalCwdRef\.current \?\? undefined/.test(workspaceSrc),
  'cwd inheritance unchanged'
)
ok(
  !/useNewTerminalLauncherStore[\s\S]{0,80}(snapshot|sessionState|saveSessionState)/.test(workspaceSrc),
  'launcher state is never written into session snapshot'
)
ok(
  /getLaunchAgent\(launch\.agentId\)/.test(workspaceSrc) &&
    /buildLaunchArgs\(spec,/.test(workspaceSrc) &&
    /title = spec\.label/.test(workspaceSrc),
  'agent launch resolves spec, builds args, titles with spec.label'
)
ok(
  /async \(cwd\?: string, startup\?: PtyStartup, shell\?: string\)/.test(workspaceSrc) &&
    /\.\.\.\(shell \? \{ shell \} : \{\}\)/.test(workspaceSrc) &&
    /window\.api\.createPty\(opts\)/.test(workspaceSrc),
  'createSession takes an optional shell and passes it to createPty'
)
ok(
  /const selectedShell = shell \?\? launch\?\.shell/.test(workspaceSrc) &&
    /await createSession\(cwd \?\? inherit, startup, selectedShell\)/.test(workspaceSrc),
  'addTerminal forwards explicit cwd (else inherited cwd) and launch.shell / quick-shell into createSession'
)
ok(
  /const handleLauncherQuickShell = useCallback\(/.test(workspaceSrc) &&
    /addTerminal\(placement, undefined, shell\)/.test(workspaceSrc) &&
    /<NewTerminalLauncher\s+onLaunch=\{handleLauncherLaunch\}\s+onQuickShell=\{handleLauncherQuickShell\}/.test(workspaceSrc),
  'quick shell launches route through addTerminal without touching handleLauncherLaunch'
)

console.log('structural: launcher re-entry guard')
const launcherSrc = fs.readFileSync(
  path.join(ROOT, 'src/renderer/src/workspace/NewTerminalLauncher.tsx'),
  'utf8'
)
const openResetEffectStart = launcherSrc.indexOf('useEffect(() => {\n    if (!open) {\n      wasOpenRef.current = false')
const openResetEffectEnd = launcherSrc.indexOf('}, [open, requestId, detect])')
const openResetEffect =
  openResetEffectStart >= 0 && openResetEffectEnd > openResetEffectStart
    ? launcherSrc.slice(openResetEffectStart, openResetEffectEnd)
    : ''
const guardIdx = openResetEffect.indexOf('if (launchingRef.current) return')
const launchingStateResetIdx = openResetEffect.indexOf('setLaunching(false)')
const launchingRefResetIdx = openResetEffect.indexOf('launchingRef.current = false')
const detectIdx = openResetEffect.indexOf('void detect(false)')
ok(
  openResetEffect.length > 0 &&
    guardIdx >= 0 &&
    launchingStateResetIdx > guardIdx &&
    launchingRefResetIdx > guardIdx &&
    detectIdx > guardIdx,
  'open/requestId effect guards on launchingRef before resetting launching state or re-detecting'
)

if (failed > 0) {
  console.error(`\n[workspace-launcher] ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log('\n[workspace-launcher] ALL CHECKS PASSED')
