import { buildSync } from 'esbuild'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

import {
  isChatTabTarget,
  needsTabCloseConfirm,
  panelsNeedingCloseConfirm
} from '../src/renderer/src/workspace/tabCloseRules.ts'
import zhCN from '../src/shared/i18n/dicts/zh-CN/workspace.ts'
import zhTW from '../src/shared/i18n/dicts/zh-TW/workspace.ts'
import en from '../src/shared/i18n/dicts/en/workspace.ts'
import ja from '../src/shared/i18n/dicts/ja/workspace.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
}
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)})`)

console.log('[rules] close confirmation classification')
{
  const flags = { confirmTabClose: true, confirmSshTabClose: false }
  const local = { params: { sessionId: 's1', sessionKind: 'local' } }
  const ssh = { params: { sessionId: 's2', sessionKind: 'ssh' } }
  const chat = { params: { chatId: 'c1', agentId: 'kimi' } }
  ok(needsTabCloseConfirm(local, flags), 'local terminal follows confirmTabClose')
  ok(!needsTabCloseConfirm(ssh, flags), 'ssh terminal follows confirmSshTabClose')
  ok(isChatTabTarget(chat) && !needsTabCloseConfirm(chat, flags), 'chat tab never triggers confirm by itself')
  ok(
    !needsTabCloseConfirm(local, { confirmTabClose: false, confirmSshTabClose: true }) &&
      needsTabCloseConfirm(ssh, { confirmTabClose: false, confirmSshTabClose: true }),
    'turned-off local confirm does not leak into ssh tabs'
  )
  eq(
    panelsNeedingCloseConfirm([chat, local, ssh], flags).length,
    1,
    'batch with chat + local + ssh detects only the terminal targets needing confirm'
  )
}

console.log('[store] real zustand store behaviour (shared settings instance)')
{
  const bundle = buildSync({
    stdin: {
      contents: [
        "export { useTabCloseConfirmStore, requestCloseTargets } from './src/renderer/src/workspace/tabCloseConfirmStore.ts'",
        "export { useSettingsStore } from './src/renderer/src/settings/store.ts'",
        "export { DEFAULT_SETTINGS } from './src/shared/settings.ts'"
      ].join('\n'),
      resolveDir: ROOT,
      loader: 'ts'
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    alias: {
      '@renderer': join(ROOT, 'src/renderer/src'),
      '@shared': join(ROOT, 'src/shared')
    }
  })
  const tmpFile = join(tmpdir(), `ot-tab-close-${process.pid}-${Date.now()}.cjs`)
  writeFileSync(tmpFile, bundle.outputFiles[0].text)
  try {
    const { useTabCloseConfirmStore, requestCloseTargets, useSettingsStore, DEFAULT_SETTINGS } = require(tmpFile)
    const setFlags = (confirmTabClose, confirmSshTabClose) => {
      useSettingsStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          terminal: { ...DEFAULT_SETTINGS.terminal, confirmTabClose, confirmSshTabClose }
        }
      })
    }
    const makePanel = (params, title) => {
      const panel = {
        params,
        title,
        group: { panels: [] },
        api: {
          close: () => {
            panel.closedCount = (panel.closedCount ?? 0) + 1
            const i = panel.group.panels.indexOf(panel)
            if (i >= 0) panel.group.panels.splice(i, 1)
          }
        }
      }
      panel.group.panels.push(panel)
      return panel
    }

    setFlags(false, false)
    const a = makePanel({ sessionId: '1', sessionKind: 'local' }, 'local')
    const b = makePanel({ sessionId: '2', sessionKind: 'ssh' }, 'ssh')
    requestCloseTargets([a, b])
    eq([a.closedCount, b.closedCount], [1, 1], 'both flags off close immediately without modal')
    eq(useTabCloseConfirmStore.getState().pending, null, 'modal stays closed when confirmation disabled')

    setFlags(true, false)
    const c = makePanel({ sessionId: '3', sessionKind: 'local' }, 'local-2')
    requestCloseTargets([c, c])
    ok(c.closedCount === undefined, 'confirm-needed local close does not close before OK')
    eq(useTabCloseConfirmStore.getState().pending?.length, 1, 'duplicate targets are deduplicated into one entry')
    useTabCloseConfirmStore.getState().cancel()
    eq(useTabCloseConfirmStore.getState().pending, null, 'Cancel clears pending without closing')
    requestCloseTargets([c])
    useTabCloseConfirmStore.getState().confirm()
    eq(c.closedCount, 1, 'OK closes the confirmed target exactly once')

    setFlags(true, false)
    const chat = makePanel({ chatId: 'chat-1' }, 'chat')
    requestCloseTargets([chat])
    eq(chat.closedCount, 1, 'closing a chat tab itself never opens the modal')
    eq(useTabCloseConfirmStore.getState().pending, null, 'chat self close leaves modal closed')

    const local2 = makePanel({ sessionId: '4', sessionKind: 'local' }, 'local-3')
    const ssh2 = makePanel({ sessionId: '5', sessionKind: 'ssh' }, 'ssh-2')
    requestCloseTargets([chat, local2, ssh2])
    eq(useTabCloseConfirmStore.getState().pending?.length, 3, 'chat-initiated batch close with a local terminal asks once')
    eq(ssh2.closedCount ?? 0, 0, 'SSH target waits behind local confirm dialog')
    // ssh2 disappears before the user confirms -> liveness check skips it.
    ssh2.group.panels.splice(ssh2.group.panels.indexOf(ssh2), 1)
    useTabCloseConfirmStore.getState().confirm()
    eq(local2.closedCount, 1, 'confirm closes the surviving local target')
    eq(ssh2.closedCount ?? 0, 0, 'already-removed target is skipped on confirm')

    setFlags(false, true)
    const local3 = makePanel({ sessionId: '6', sessionKind: 'local' }, 'local-4')
    const ssh3 = makePanel({ sessionId: '7', sessionKind: 'ssh' }, 'ssh-3')
    requestCloseTargets([local3, ssh3])
    eq(useTabCloseConfirmStore.getState().pending?.length, 2, 'SSH-only confirm gate still catches mixed batch')
    useTabCloseConfirmStore.getState().cancel()
    eq([local3.closedCount ?? 0, ssh3.closedCount ?? 0], [0, 0], 'cancel leaves every target open')
  } finally {
    rmSync(tmpFile, { force: true })
  }
}

console.log('[structural] close entry points and launcher cwd wiring')
{
  const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')
  const termTab = read('src/renderer/src/workspace/TerminalTab.tsx')
  const chatTab = read('src/renderer/src/workspace/AgentChatTab.tsx')
  const workspace = read('src/renderer/src/workspace/Workspace.tsx')
  const launcher = read('src/renderer/src/workspace/NewTerminalLauncher.tsx')
  const modal = read('src/renderer/src/workspace/TabCloseConfirmModal.tsx')
  const css = read('src/renderer/src/workspace/newTerminalLauncher.css')

  ok(!/\.api\.close\(/.test(termTab), 'TerminalTab never calls api.close directly (all via requestCloseTargets)')
  ok(!/\.api\.close\(/.test(chatTab), 'AgentChatTab never calls api.close directly (chat batch close no longer bypasses confirm)')
  ok(
    !/closeConfirmTitle/.test(termTab) && /closeConfirmTitle/.test(modal) &&
      (workspace.match(/<TabCloseConfirmModal\s*\/>/g) || []).length === 1,
    'single shared TabCloseConfirmModal rendered once in Workspace'
  )
  ok(chatTab.includes("closeOthers") && chatTab.includes('requestCloseTargets('), 'chat closeOthers routes through shared gate')
  ok(/explicitCwd \?\?/.test(workspace), 'addAgentChat uses explicit cwd override before inheriting')
  ok(workspace.includes('await createSession(cwd ?? inherit, startup, selectedShell)'), 'addTerminal prefers explicit cwd over inherited cwd')
  ok(launcher.includes('window.api?.pickDirectory') && launcher.includes('setCwd(\'\')'), 'launcher has native directory picker and reset-on-open')
  ok(
    launcher.includes("onLaunch(placement, undefined, 'terminal', cwd || undefined)") &&
      launcher.includes("onLaunch(placement, selection, isChat ? 'chat' : 'terminal', cwd || undefined)"),
    'launcher passes chosen cwd for blank terminal, agent terminal and agent chat'
  )
  ok(/\.nt-launcher-cwd\s*\{[^}]*var\(--ot-/.test(css) && !/#[0-9a-fA-F]{3,8}/.test(css.slice(css.indexOf('/* ---- working directory'), css.indexOf('/* ---- footer'))), 'cwd block CSS uses theme vars only')

  const cwdKeys = [
    'workspace.launcher.cwdLabel',
    'workspace.launcher.cwdBrowse',
    'workspace.launcher.cwdReset',
    'workspace.launcher.cwdHomeDefault'
  ]
  for (const [lang, dict] of Object.entries({ 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja })) {
    ok(cwdKeys.every((key) => typeof dict[key] === 'string' && dict[key].trim() !== ''), `${lang} defines all cwd launcher keys non-empty`)
  }
}

if (failed > 0) {
  console.error(`${failed} check(s) failed`)
  process.exit(1)
}
