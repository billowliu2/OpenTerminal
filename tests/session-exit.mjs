import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { normalizeExitCode, sessionExitLog, sessionTerminationLog } from '../src/shared/sessionExit.ts'

const require = createRequire(import.meta.url)
const { tFor } = require('./.i18n.cjs')
let failed = 0
const ok = (condition, message) => {
  console.log(`  ${condition ? 'ok' : 'FAIL'}: ${message}`)
  if (!condition) failed += 1
}

console.log('numeric exit codes survive, absent, unusable and non-status values become unknown')
for (const [value, expected] of [
  [0, 0],
  [42, 42],
  // node-pty on Windows: -1 = the ConPTY connection itself failed, and a
  // killed pty surfaces the NTSTATUS (0xC000013A). Neither is an exit status.
  [-1, null],
  [-1073741510, null],
  [undefined, null],
  [null, null],
  [NaN, null],
  [Infinity, null],
  ['42', null]
]) {
  ok(normalizeExitCode(value) === expected, `${String(value)} -> ${String(expected)}`)
}

console.log('diagnostic lines carry only bounded session metadata')
ok(
  sessionExitLog('local', 'abcdefgh-session-id', 42, 9) ===
    'session exit kind=local id=abcdefgh code=42 signal=9',
  'local exit metadata includes numeric code and signal'
)
ok(
  sessionExitLog('ssh', 'abcdefgh-session-id', undefined) ===
    'session exit kind=ssh id=abcdefgh code=unknown signal=unknown',
  'missing values are explicitly unknown'
)
ok(
  sessionTerminationLog('renderer-gone', 'abcdefgh-session-id') ===
    'session termination id=abcdefgh reason=renderer-gone',
  'termination records the cleanup path'
)

console.log('a signal name is kept verbatim, not flattened into unknown')
ok(
  sessionExitLog('ssh', 'abcdefgh-session-id', null, 'SIGTERM') ===
    'session exit kind=ssh id=abcdefgh code=unknown signal=SIGTERM',
  "an exit-signal is reported as its name (ssh2's second 'exit' argument)"
)
ok(
  sessionExitLog('ssh', 'abcdefgh-session-id', 1, 'not-a-signal') ===
    'session exit kind=ssh id=abcdefgh code=1 signal=unknown',
  'a signal name outside the SIG<NAME> shape is reported as unknown'
)
ok(
  sessionExitLog('local', 'abcdefgh-session-id', 0, 9) ===
    'session exit kind=local id=abcdefgh code=0 signal=9',
  'a numeric POSIX signal is still reported as a number'
)

console.log('the dead-session message never exposes an unresolved placeholder')
for (const language of ['zh-CN', 'zh-TW', 'en', 'ja']) {
  const message = tFor(language, 'terminal.dead.message', {
    code: normalizeExitCode(undefined) ?? tFor(language, 'terminal.dead.unknownCode')
  })
  ok(!message.includes('{code}'), `${language}: ${message}`)
  ok(!message.endsWith('terminal.dead.unknownCode'), `${language} has a translated unknown-code label`)
}

console.log('the production pane uses the unknown-code label, not a fake zero')
{
  const source = readFileSync('src/renderer/src/terminal/TerminalView.tsx', 'utf8')
  ok(source.includes("const markDead = (code: number | null): void =>"), 'markDead preserves a missing exit code')
  ok(source.includes('markDead(state.exitCode)'), 'the late-subscriber path does not turn unknown into zero')
  ok(
    source.includes("code: exitCode ?? tFor(language, 'terminal.dead.unknownCode')"),
    'the rendered message substitutes the translated unknown-code label'
  )
}

if (failed > 0) {
  console.error(`[session-exit] ${failed} assertion(s) failed`)
  process.exit(1)
}
console.log('[session-exit] ALL CHECKS PASSED')
