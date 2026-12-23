/**
 * Native agent-chat view model self-test.
 *
 * Loads the import-free TypeScript view model directly through Node's native
 * type stripping (no bundle, no Electron, no network):
 *
 *   - replay order (session → user → thought → message → usage → turn_end);
 *   - out-of-order seq dropped; generation switch resets the view;
 *   - tool_call upsert, permission/question + resolved, notices cap, error fatal;
 *   - `renderSegments` fenced code splitting;
 *   - four dictionaries: identical `workspace.chat.*` key sets, no empty
 *     strings, every key referenced by the chat components exists;
 *   - structural locks on Workspace.tsx / AgentChatTab.tsx (agent chat component
 *     registered, close on remove, snapshot kind 'chat', single launcher onLaunch).
 *
 * Run: node tests/agent-chat-view.mjs  (must exit 0)
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AGENT_CHAT_MAX_NOTICES,
  applyAgentChatReplay,
  initialAgentChatView,
  parseChatMarkdown,
  parseInlineMarkdown,
  reduceAgentChatEvent,
  renderSegments,
  summarizeToolRun,
  toolCategoryOf
} from '../src/renderer/src/workspace/agentChatViewModel.ts'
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

const env = (seq, event, generation = 1) => ({ chatId: 'c1', generation, seq, event })
const fold = (events, generation = 1) => {
  let state = initialAgentChatView()
  events.forEach((event, index) => {
    state = reduceAgentChatEvent(state, env(index, event, generation))
  })
  return state
}

const config = {
  models: [{ value: 'kimi/k2', name: 'K2' }],
  currentModel: 'kimi/k2',
  thinking: [{ value: 'high', name: 'High' }],
  currentThinking: 'high',
  modes: [{ id: 'default', name: 'Default' }],
  currentMode: 'default'
}

console.log('[reducer] replay order: session → turn_start → user → thought → message → usage → turn_end')
{
  const state = fold([
    { type: 'status', status: 'ready' },
    { type: 'session', providerSessionId: 'session_abc', cwd: '/repo', config },
    { type: 'turn_start' },
    { type: 'user_message', text: 'hello' },
    { type: 'thought_delta', text: 'thinking… ' },
    { type: 'message_delta', text: 'Hi ' },
    { type: 'message_delta', text: 'there' },
    { type: 'usage', used: 120, size: 1000 },
    { type: 'turn_end', stopReason: 'end_turn' }
  ])
  eq(state.status, 'ready', 'status ready kept')
  eq(state.config, config, 'session config stored')
  eq(state.providerSessionId, 'session_abc', 'providerSessionId learned')
  eq(state.cwd, '/repo', 'cwd learned')
  eq(state.messages.length, 2, 'user + assistant messages')
  eq(state.messages[0].role, 'user', 'first message is the user turn')
  eq(state.messages[0].text, 'hello', 'user text preserved')
  eq(state.messages[1].role, 'assistant', 'second message is the assistant turn')
  eq(state.messages[1].thought, 'thinking… ', 'thought deltas appended')
  eq(state.messages[1].text, 'Hi there', 'message deltas appended')
  eq(state.messages[1].streaming, false, 'turn_end ends streaming')
  eq(state.usage, { used: 120, size: 1000 }, 'usage stored')
  eq(state.busy, false, 'turn_end clears busy')
  eq(state.stopReason, 'end_turn', 'stop reason stored')
  eq([state.lastSeq, state.generation], [8, 1], 'lastSeq/generation tracked')
}

console.log('[reducer] streaming flag + busy from status')
{
  const state = fold([
    { type: 'turn_start' },
    { type: 'message_delta', text: 'partial' }
  ])
  ok(state.busy === true && state.messages[0].streaming === true, 'turn_start + delta → streaming assistant, busy')
  const fromStatus = reduceAgentChatEvent(initialAgentChatView(), env(0, { type: 'status', status: 'streaming' }))
  eq(fromStatus.busy, true, 'status streaming sets busy')
  const closed = reduceAgentChatEvent(fromStatus, env(1, { type: 'status', status: 'closed' }))
  eq([closed.status, closed.busy], ['closed', false], 'status closed clears busy')
}

console.log('[reducer] out-of-order seq dropped; same reference returned')
{
  const base = fold([{ type: 'status', status: 'ready' }, { type: 'user_message', text: 'a' }])
  const stale = reduceAgentChatEvent(base, env(1, { type: 'user_message', text: 'stale' }))
  ok(stale === base, 'seq ≤ lastSeq returns the same state reference')
  eq(stale.messages.length, 1, 'stale event not applied')
  const duplicate = reduceAgentChatEvent(base, env(base.lastSeq, { type: 'message_delta', text: 'x' }))
  ok(duplicate === base, 'equal seq also dropped')
}

console.log('[reducer] generation switch resets the view before applying')
{
  const first = fold([
    { type: 'status', status: 'ready' },
    { type: 'user_message', text: 'old chat' }
  ], 1)
  const switched = reduceAgentChatEvent(first, env(0, { type: 'status', status: 'ready' }, 2))
  eq(switched.messages, [], 'messages from the old generation cleared')
  eq(switched.lastSeq, 0, 'lastSeq restarts from the new generation')
  eq(switched.generation, 2, 'generation updated')
  const replayed = applyAgentChatReplay(initialAgentChatView(), [
    { type: 'session', providerSessionId: 'session_x', cwd: '/w', config },
    { type: 'turn_start' },
    { type: 'user_message', text: 'hi' },
    { type: 'message_delta', text: 'yo' },
    { type: 'turn_end', stopReason: 'end_turn' }
  ], 3)
  eq(replayed.generation, 3, 'applyAgentChatReplay adopts the generation')
  eq(replayed.messages.map((m) => m.text), ['hi', 'yo'], 'replay folds events in order')
  eq(replayed.lastSeq, 5, 'replay seq starts at firstSeq (default 1)')
  const live = reduceAgentChatEvent(replayed, env(6, { type: 'message_delta', text: 'more' }, 3))
  eq(live.messages[1].text, 'yomore', 'live event continues after the replay')
  const oldGenLive = reduceAgentChatEvent(replayed, env(9, { type: 'message_delta', text: 'ghost' }, 2))
  eq(oldGenLive.messages.map((m) => m.text), ['ghost'], 'a different generation resets before applying (plan contract)')
  eq(oldGenLive.generation, 2, 'generation follows the incoming envelope')
}

console.log('[replay] live events before open return converge with replay (defect: lost assistant reply)')
{
  // Restart recovery: live seq 1,2 arrive before open's response carrying the
  // replay (status → user_message → message_delta → status → session-style),
  // then live seq 3,4,5; the final transcript must still be [user, assistant].
  const replayEvents = [
    { type: 'status', status: 'starting' },
    { type: 'user_message', text: 'question' },
    { type: 'message_delta', text: 'answer' },
    { type: 'status', status: 'ready' },
    { type: 'session', providerSessionId: 'session_restored', cwd: '/repo', config }
  ]
  let live = initialAgentChatView()
  live = reduceAgentChatEvent(live, env(1, { type: 'status', status: 'starting' }))
  live = reduceAgentChatEvent(live, env(2, { type: 'user_message', text: 'question' }))
  const converged = applyAgentChatReplay(live, replayEvents, 1, 1)
  eq(converged.messages.map((m) => [m.role, m.text]), [['user', 'question'], ['assistant', 'answer']], 'replay fills the assistant reply despite live events racing ahead')
  eq(converged.lastSeq, 5, 'lastSeq after converged replay')
  eq(converged.providerSessionId, 'session_restored', 'replay session survives the race')
  let after = converged
  after = reduceAgentChatEvent(after, env(3, { type: 'message_delta', text: 'answer' }, 1))
  after = reduceAgentChatEvent(after, env(4, { type: 'status', status: 'ready' }, 1))
  after = reduceAgentChatEvent(after, env(5, { type: 'turn_end', stopReason: 'end_turn' }, 1))
  ok(after === converged, 'live events 3,4,5 that the replay already covered are dropped')
  eq(after.messages.map((m) => [m.role, m.text]), [['user', 'question'], ['assistant', 'answer']], 'final messages stay [user, assistant]')
  const next = reduceAgentChatEvent(after, env(6, { type: 'message_delta', text: ' more' }, 1))
  eq(next.messages[1].text, 'answer more', 'live event after replay still applies')

  // Replay only (no live events first), with firstSeq > 1 after a trimmed buffer.
  const trimmedReplay = [
    { type: 'message_delta', text: 'rest' },
    { type: 'turn_end', stopReason: 'end_turn' }
  ]
  const onlyReplay = applyAgentChatReplay(initialAgentChatView(), trimmedReplay, 1, 40)
  eq(onlyReplay.messages.length, 1, 'replay-only creates the assistant message')
  eq(onlyReplay.messages[0].text, 'rest', 'replay-only text preserved')
  eq(onlyReplay.lastSeq, 41, 'replay-only lastSeq = firstSeq + index')
}

console.log('[replay] history replay never leaves a streaming bubble or busy view')
{
  // History replay has no turn_end: the reducer alone would leave the last
  // assistant message streaming. applyAgentChatReplay must settle the view.
  const history = applyAgentChatReplay(initialAgentChatView(), [
    { type: 'status', status: 'starting' },
    { type: 'user_message', text: 'question' },
    { type: 'message_delta', text: 'answer' },
    { type: 'status', status: 'ready' },
    { type: 'session', providerSessionId: 'session_history', cwd: '/repo', config }
  ], 1, 1)
  eq(history.messages.map((m) => [m.role, m.streaming]), [['user', false], ['assistant', false]], 'replayed messages are not streaming')
  eq(history.busy, false, 'replay view is not busy')
  ok(history.messages.every((m) => !(m.role === 'assistant' && m.streaming)), 'no assistant message streams after replay')
  // Live turn after resume still opens a fresh streaming assistant bubble.
  const live = reduceAgentChatEvent(history, env(6, { type: 'turn_start' }, 1))
  eq(live.busy, true, 'live turn_start sets busy again')
  eq(live.messages[live.messages.length - 1].role, 'assistant', 'live turn_start appends an assistant message')
  eq(live.messages[live.messages.length - 1].streaming, true, 'live turn_start creates a streaming message')
  eq(live.messages.length, 3, 'history preserved beside the new streaming message')
}

console.log('[replay] multi-turn restored session keeps each user turn beside its own assistant bubble')
{
  // Real `session/load` history has no `turn_start` placeholder between turns:
  // every turn after the first must open a new assistant bubble instead of
  // patching the previous turn's assistant message.
  const state = applyAgentChatReplay(initialAgentChatView(), [
    { type: 'status', status: 'ready' },
    { type: 'session', providerSessionId: 'session_multi', cwd: '/repo', config },
    { type: 'user_message', text: '请只回复四个字：恢复测试成功' },
    { type: 'message_delta', text: '恢复测试成功' },
    { type: 'user_message', text: '请运行 shell 命令 echo final-check' },
    { type: 'thought_delta', text: 'need a shell call ' },
    { type: 'tool_call', call: { toolCallId: 'bash-1', title: 'Bash', status: 'completed', text: 'final-check' } },
    { type: 'message_delta', text: 'final-check' },
    { type: 'user_message', text: '请创建文件 a.txt' },
    { type: 'thought_delta', text: 'write the file ' },
    { type: 'tool_call', call: { toolCallId: 'write-1', title: 'Write', status: 'completed', text: 'a.txt' } },
    { type: 'message_delta', text: 'done' }
  ], 1, 1)
  eq(
    state.messages.map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'],
    'six messages: three user turns each followed by its assistant turn'
  )
  eq(
    state.messages.map((m) => m.text),
    ['请只回复四个字：恢复测试成功', '恢复测试成功', '请运行 shell 命令 echo final-check', 'final-check', '请创建文件 a.txt', 'done'],
    'assistant text stays on its own turn'
  )
  eq(
    state.messages.map((m) => (m.role === 'assistant' ? m.tools.length : -1)),
    [-1, 0, -1, 1, -1, 1],
    'tool calls land on the right assistant bubble (0 / 1 / 1)'
  )
  eq(
    state.messages.filter((m) => m.role === 'assistant').map((m) => m.tools.map((t) => t.title)),
    [[], ['Bash'], ['Write']],
    'tool identities stay on their own turn'
  )
  eq(
    state.messages.filter((m) => m.role === 'assistant').map((m) => m.thought),
    ['', 'need a shell call ', 'write the file '],
    'thought deltas stay on their own turn'
  )
  ok(state.messages.every((m) => !m.streaming), 'replayed turns are settled')
}

console.log('[reducer] live path unchanged: turn_start placeholder → user before placeholder → delta appends')
{
  const state = fold([
    { type: 'turn_start' },
    { type: 'user_message', text: 'later prompt' },
    { type: 'thought_delta', text: 'plan' },
    { type: 'tool_call', call: { toolCallId: 't1', title: 'Bash', status: 'pending' } },
    { type: 'message_delta', text: 'answer' },
    { type: 'turn_end', stopReason: 'end_turn' }
  ])
  eq(state.messages.map((m) => m.role), ['user', 'assistant'], 'user prompt seated ahead of the turn_start placeholder')
  eq(state.messages[0].text, 'later prompt', 'user text on the first message')
  eq(state.messages[1].thought, 'plan', 'thought appended to placeholder')
  eq(state.messages[1].tools.length, 1, 'tool appended to placeholder')
  eq(state.messages[1].text, 'answer', 'delta appended to placeholder')
  eq(state.messages[1].streaming, false, 'turn_end settles the assistant')

  // A live delta arriving after a user message with no turn_start opens a fresh bubble.
  const stray = fold([
    { type: 'user_message', text: 'first' },
    { type: 'message_delta', text: 'reply 1' },
    { type: 'user_message', text: 'second' },
    { type: 'message_delta', text: 'reply 2' }
  ])
  eq(
    stray.messages.map((m) => [m.role, m.text]),
    [['user', 'first'], ['assistant', 'reply 1'], ['user', 'second'], ['assistant', 'reply 2']],
    'delta after a trailing user message starts a new assistant bubble'
  )
}

console.log('[reducer] message_delta before turn_start creates an assistant message')
{
  const state = fold([{ type: 'message_delta', text: 'orphan' }])
  eq(state.messages.length, 1, 'assistant message created')
  eq(state.messages[0].role, 'assistant', 'created as assistant')
  eq(state.messages[0].streaming, true, 'created streaming')
  const noop = fold([{ type: 'message_delta', text: '' }])
  eq(noop.messages, [], 'empty delta ignored')
}

console.log('[reducer] tool_call upsert by toolCallId')
{
  const state = fold([
    { type: 'turn_start' },
    { type: 'tool_call', call: { toolCallId: 't1', title: 'Read file', status: 'pending' } },
    { type: 'tool_call', call: { toolCallId: 't1', title: 'Read file', status: 'in_progress', text: 'args' } },
    { type: 'tool_call', call: { toolCallId: 't1', title: 'Read file', status: 'completed', text: 'output' } },
    { type: 'tool_call', call: { toolCallId: 't2', title: 'Run tests', status: 'pending' } }
  ])
  eq(state.messages[0].tools.length, 2, 'two distinct tools')
  eq(state.messages[0].tools[0].status, 'completed', 'tool status updated in place')
  eq(state.messages[0].tools[0].text, 'output', 'tool text updated')
  eq(state.messages[0].tools[1].title, 'Run tests', 'second tool appended')
  const partial = fold([
    { type: 'turn_start' },
    { type: 'tool_call', call: { toolCallId: 't1', title: 'Read', status: 'in_progress', text: 'a' } },
    { type: 'tool_call', call: { toolCallId: 't1', title: 'Read', status: 'in_progress' } }
  ])
  eq(partial.messages[0].tools[0].text, 'a', 'a later call without text keeps earlier text')
  const titleFallback = fold([
    { type: 'turn_start' },
    { type: 'tool_call', call: { toolCallId: '1:call_function_5fg_1', title: 'Running: echo hi', status: 'in_progress' } },
    { type: 'tool_call', call: { toolCallId: '1:call_function_5fg_1', title: '1:call_function_5fg_1', status: 'completed', text: 'hi' } }
  ])
  eq(titleFallback.messages[0].tools[0].title, 'Running: echo hi', 'internal id title does not overwrite a real title')
  const fakeTitleOnly = fold([
    { type: 'turn_start' },
    { type: 'tool_call', call: { toolCallId: 'id2', title: 'id2', status: 'pending' } },
    { type: 'tool_call', call: { toolCallId: 'id2', title: 'Bash', status: 'in_progress' } }
  ])
  eq(fakeTitleOnly.messages[0].tools[0].title, 'Bash', 'a real title replacing the id placeholder is kept')
}

console.log('[reducer] permission / question cards + resolved')
{
  const permission = {
    requestId: 'r1',
    toolCallId: 't1',
    title: 'Write file',
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow' }],
    expiresAt: 1000
  }
  const withPermission = fold([{ type: 'permission', request: permission }])
  eq(withPermission.permission, permission, 'permission card stored')
  const resolved = reduceAgentChatEvent(withPermission, env(1, { type: 'permission_resolved', requestId: 'r1', outcome: 'selected' }))
  ok(resolved.permission === undefined, 'matching permission card cleared')
  eq(resolved.permissionResolved, { requestId: 'r1', outcome: 'selected' }, 'permission outcome recorded')
  const rejected = reduceAgentChatEvent(withPermission, env(1, { type: 'permission_resolved', requestId: 'r1', outcome: 'rejected' }))
  ok(rejected.permission === undefined, 'matching permission card cleared on reject')
  eq(rejected.permissionResolved, { requestId: 'r1', outcome: 'rejected' }, 'reject outcome is preserved (not folded into selected)')
  const otherId = reduceAgentChatEvent(withPermission, env(1, { type: 'permission_resolved', requestId: 'r9', outcome: 'cancelled' }))
  eq(otherId.permission, permission, 'resolved for another requestId leaves the card')
  ok(otherId.permissionResolved === undefined, 'other requestId records no outcome')
  const question = {
    requestId: 'q1',
    message: 'Pick one',
    fields: [{ key: 'name', title: 'Name', type: 'string', required: true }],
    expiresAt: 1000
  }
  const withQuestion = fold([{ type: 'question', request: question }])
  eq(withQuestion.question, question, 'question card stored')
  const qResolved = reduceAgentChatEvent(withQuestion, env(1, { type: 'question_resolved', requestId: 'q1', outcome: 'accepted' }))
  ok(qResolved.question === undefined, 'matching question card cleared')
  eq(qResolved.questionResolved, { requestId: 'q1', outcome: 'accepted' }, 'question outcome recorded')
}

console.log('[reducer] notices capped; error fatal vs non-fatal')
{
  const many = []
  for (let i = 0; i < AGENT_CHAT_MAX_NOTICES + 3; i += 1) many.push({ type: 'notice', message: `n${i}` })
  const state = fold(many)
  eq(state.notices.length, AGENT_CHAT_MAX_NOTICES, 'notices capped at 5')
  eq(state.notices[0], `n${many.length - AGENT_CHAT_MAX_NOTICES}`, 'oldest notices dropped')

  const streaming = fold([{ type: 'turn_start' }, { type: 'status', status: 'streaming' }])
  const soft = reduceAgentChatEvent(streaming, env(2, { type: 'error', message: 'busy', fatal: false }))
  eq(soft.error, 'busy', 'non-fatal error recorded')
  eq([soft.status, soft.busy], ['streaming', true], 'non-fatal error keeps status and busy')
  const fatal = reduceAgentChatEvent(streaming, env(2, { type: 'error', message: 'crashed', fatal: true }))
  eq([fatal.status, fatal.busy], ['error', false], 'fatal error sets status error and clears busy')
  eq(fatal.messages[0].streaming, false, 'fatal error stops the streaming message')
}

console.log('[reducer] immutability')
{
  const base = initialAgentChatView()
  const next = reduceAgentChatEvent(base, env(0, { type: 'user_message', text: 'x' }))
  eq(base.messages.length, 0, 'original state untouched')
  ok(next !== base, 'new state object returned')
}

console.log('[segments] fenced code splitting')
{
  eq(renderSegments(''), [], 'empty text → no segments')
  eq(renderSegments('plain text'), [{ kind: 'text', value: 'plain text' }], 'plain text is one text segment')
  eq(
    renderSegments('before\n```js\nconst a = 1\n```\nafter'),
    [
      { kind: 'text', value: 'before\n' },
      { kind: 'code', value: 'const a = 1', lang: 'js' },
      { kind: 'text', value: '\nafter' }
    ],
    'code fence split into text/code/text with lang'
  )
  eq(
    renderSegments('```\nno lang\n```'),
    [{ kind: 'code', value: 'no lang' }],
    'fence without language omits lang'
  )
  eq(
    renderSegments('```py\nunclosed'),
    [{ kind: 'code', value: 'unclosed', lang: 'py' }],
    'unclosed fence runs to the end'
  )
  const multi = renderSegments('a\n```\n1\n```\nb\n```sh\necho 2\n```')
  eq(multi.map((s) => s.kind), ['text', 'code', 'text', 'code'], 'multiple fences keep segment order')
  eq(multi[3], { kind: 'code', value: 'echo 2', lang: 'sh' }, 'second code block parsed')
}

console.log('[i18n] four dictionaries: identical workspace.chat.* keys, no empty strings')
{
  const DICTS = { 'zh-CN': zhCN, 'zh-TW': zhTW, en, ja }
  const chatKeys = (dict) =>
    Object.keys(dict)
      .filter((key) => key.startsWith('workspace.chat.'))
      .sort()
  const base = chatKeys(zhCN)
  ok(base.length > 0, `zh-CN defines the chat section (${base.length} keys)`)
  for (const [lang, dict] of Object.entries(DICTS)) {
    const keys = chatKeys(dict)
    eq(keys, base, `${lang} has the same workspace.chat.* key set`)
    const empty = keys.filter((key) => (dict[key] ?? '').trim() === '')
    eq(empty, [], `${lang} has no empty chat strings`)
  }
  const expected = [
    'tabTitle', 'emptyTitle', 'emptyDesc', 'composerPlaceholder', 'send', 'stop',
    'starting', 'ready', 'streaming', 'closed', 'retry', 'newConversation',
    'sessionMissing', 'cliMissing', 'openFailed', 'model', 'thinking', 'thinkingDefault',
    'mode', 'permissionTitle', 'permissionDetail', 'permissionTimeout', 'permissionResolved',
    'questionSubmit', 'questionCancel', 'tools', 'thought', 'usage', 'contextLabel'
  ].map((name) => `workspace.chat.${name}`)
  const missing = expected.filter((key) => !(key in zhCN))
  eq(missing, [], 'every B6 chat key exists in zh-CN')
  for (const lang of Object.keys(DICTS)) {
    const missingHere = expected.filter((key) => !(key in DICTS[lang]))
    eq(missingHere, [], `${lang} defines every B6 chat key`)
  }
  // Every key referenced by the chat panel / tab / chat/* components exists in zh-CN.
  const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'renderer', 'src', 'workspace')
  const panelSrc = readFileSync(join(DIR, 'AgentChatPanel.tsx'), 'utf8')
  const tabSrc = readFileSync(join(DIR, 'AgentChatTab.tsx'), 'utf8')
  const chatDir = join(DIR, 'chat')
  const chatSrcs = readdirSync(chatDir)
    .filter((name) => name.endsWith('.tsx'))
    .sort()
    .map((name) => readFileSync(join(chatDir, name), 'utf8'))
  const allChatSrcs = [panelSrc, tabSrc, ...chatSrcs]
  const referenced = new Set()
  for (const src of allChatSrcs) {
    for (const m of src.matchAll(/tFor\(\s*language\s*,\s*'(workspace\.chat\.[A-Za-z0-9.]+)'/g)) {
      referenced.add(m[1])
    }
  }
  ok(referenced.size >= 20, `found ${referenced.size} referenced workspace.chat keys in the components`)
  const missingRefs = [...referenced].filter((key) => !(key in zhCN)).sort()
  eq(missingRefs, [], 'every referenced workspace.chat key exists in zh-CN')
  const hardcoded = allChatSrcs.flatMap((src) => [...src.matchAll(/'workspace\.chat\.([A-Za-z0-9.]+)'/g)])
  const hardcodedMissing = [...new Set(hardcoded.map((m) => m[0].slice(1, m[0].length - 1)))].filter((key) => !(key in zhCN))
  eq(hardcodedMissing, [], 'string-literal chat keys also exist in zh-CN')
}

console.log('[structural] Workspace / chat component source locks')
{
  const DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
  const workspaceSrc = readFileSync(join(DIR, 'src/renderer/src/workspace/Workspace.tsx'), 'utf8')
  const tabSrc = readFileSync(join(DIR, 'src/renderer/src/workspace/AgentChatTab.tsx'), 'utf8')
  ok(/const AGENT_CHAT_COMPONENT = 'agentChat'/.test(workspaceSrc), "Workspace defines the 'agentChat' component constant")
  ok(/\[AGENT_CHAT_COMPONENT\]:/.test(workspaceSrc), 'chat component registered in DOCKVIEW_COMPONENTS')
  ok(/\[AGENT_CHAT_TAB_COMPONENT\]:/.test(workspaceSrc), 'chat tab component registered in DOCKVIEW_TAB_COMPONENTS')
  ok(/const AGENT_CHAT_TAB_COMPONENT = 'agentChatTab'/.test(workspaceSrc), 'chat tab component constant defined')
  ok(/void window\.api\.agentChatClose\(chatId\)/.test(workspaceSrc), 'onDidRemovePanel closes the chat process')
  ok(/kind: chatId \? 'chat'/.test(workspaceSrc), "buildSnapshot produces kind 'chat'")
  ok(/cwd: chatId \? params\?\.cwd/.test(workspaceSrc), 'chat snapshot cwd comes from params.cwd')
  eq((workspaceSrc.match(/<NewTerminalLauncher\b[^>]*onLaunch=\{handleLauncherLaunch\}/g) || []).length, 1, 'exactly one <NewTerminalLauncher onLaunch={handleLauncherLaunch} />')
  ok(/window\.api\.agentChatOpen\(/.test(workspaceSrc), 'addAgentChat calls agentChatOpen')
  ok(/crypto\.randomUUID\(\)/.test(workspaceSrc), 'addAgentChat generates a chatId')
  ok(/panel\.view\.contentComponent !== AGENT_CHAT_COMPONENT/.test(workspaceSrc), 'auto-title dedupe excludes chat panels')
  ok(/panel\.view\.contentComponent !== AGENT_CHAT_COMPONENT/.test(workspaceSrc) && /p\.view\.contentComponent !== AGENT_CHAT_COMPONENT/.test(workspaceSrc), 'retitle + restore dedupe exclude chat panels')
  ok(!/broadcastStore[\s\S]{0,80}chat/i.test(workspaceSrc), 'no broadcast registration for chat panels')
  ok(/LaunchAgentMark/.test(tabSrc) && /size=\{14\}/.test(tabSrc), 'chat tab uses LaunchAgentMark size 14')
  ok(!/needsConfirmFor|closeConfirmTitle/.test(tabSrc), 'chat tab close needs no confirmation')
}

console.log('[markdown] parseChatMarkdown / parseInlineMarkdown')
{
  const flat = (nodes) =>
    nodes
      .map((n) => {
        if (n.type === 'text') return n.text
        if (n.type === 'break') return '\n'
        if (n.type === 'code') return `<code>${n.text}</code>`
        if (n.type === 'strongEm') return `<strong><em>${flat(n.children)}</em></strong>`
        return `<${n.type}>${flat(n.children ?? [])}</${n.type}>`
      })
      .join('')
  const inline = (text) => flat(parseInlineMarkdown(text))
  eq(inline('plain'), 'plain', 'plain text')
  eq(inline('**bold**'), '<strong>bold</strong>', 'strong')
  eq(inline('*it*'), '<em>it</em>', 'em')
  eq(inline('***both***'), '<strong><em>both</em></strong>', 'strongEm nests em')
  eq(inline('~~gone~~'), '<del>gone</del>', 'strikethrough')
  eq(inline('a `code` b'), 'a <code>code</code> b', 'inline code')
  eq(inline('[site](https://example.com)'), '<link>site</link>', 'https link')
  eq(inline('[mail](mailto:a@b.c)'), '<link>mail</link>', 'mailto link')
  eq(parseInlineMarkdown('[x](javascript:alert(1))')[0], { type: 'text', text: '[x](javascript:alert(1))' }, 'javascript: link stays plain text')
  eq(parseInlineMarkdown('[x](file:///etc/passwd)')[0], { type: 'text', text: '[x](file:///etc/passwd)' }, 'file: link stays plain text')
  eq(inline('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>', 'raw HTML stays literal text')
  eq(
    parseInlineMarkdown('https://bare.example/p')[0],
    { type: 'link', href: 'https://bare.example/p', children: [{ type: 'text', text: 'https://bare.example/p' }] },
    'bare url becomes link'
  )
  eq(parseInlineMarkdown('a_b_c')[0], { type: 'text', text: 'a_b_c' }, 'intra-word underscore is not emphasis')

  eq(parseChatMarkdown(''), [], 'empty markdown → no blocks')
  eq(parseChatMarkdown('# Title')[0], { type: 'heading', level: 1, children: [{ type: 'text', text: 'Title' }] }, 'h1 heading')
  eq(parseChatMarkdown('### Sub ##')[0].level, 3, 'h3 heading with trailing hashes')
  eq(parseChatMarkdown('para')[0].type, 'paragraph', 'paragraph')
  eq(parseChatMarkdown('```js\nconst a = 1\n```'), [{ type: 'code', code: 'const a = 1', lang: 'js' }], 'closed fence with lang')
  eq(parseChatMarkdown('```py\nunclosed\nmore'), [{ type: 'code', code: 'unclosed\nmore', lang: 'py' }], 'unclosed fence runs to end')
  eq(parseChatMarkdown('---'), [{ type: 'hr' }], 'hr')
  const quote = parseChatMarkdown('> quoted')
  eq(quote[0].type, 'quote', 'blockquote')
  eq(quote[0].children[0].type, 'paragraph', 'blockquote holds blocks')
  const ul = parseChatMarkdown('- one\n- two\n  - nested\n- three')
  eq(ul[0].type, 'list', 'unordered list')
  eq(ul[0].ordered, false, 'unordered flag')
  eq(ul[0].items.length, 3, 'three top-level items')
  eq(ul[0].items[1].children[1].type, 'list', 'nested list inside second item')
  eq(ul[0].items[1].children[1].items[0].children[0].children[0].text, 'nested', 'nested item text')
  const ol = parseChatMarkdown('1. first\n2. second')
  eq([ol[0].type, ol[0].ordered, ol[0].start, ol[0].items.length], ['list', true, 1, 2], 'ordered list')
  const cont = parseChatMarkdown('- item\n  continued')
  eq(cont[0].items[0].children[0].children[1], { type: 'break' }, 'list item continuation line')
  const table = parseChatMarkdown('| a | b |\n| --- | --- |\n| 1 | 2 |')
  eq(table[0].type, 'table', 'GFM table')
  eq(table[0].header.length, 2, 'two header cells')
  eq(table[0].rows.length, 1, 'one body row')
  eq(table[0].rows[0][1][0].text, '2', 'cell text parsed inline')
  const mixed = parseChatMarkdown('before\n```js\nx\n```\nafter')
  eq(mixed.map((b) => b.type), ['paragraph', 'code', 'paragraph'], 'sequence keeps block order')
}

console.log('[tools] toolCategoryOf + summarizeToolRun')
{
  eq(toolCategoryOf({ title: 'Bash' }), 'command', 'Bash → command')
  eq(toolCategoryOf({ title: 'Running: echo hi' }), 'command', 'Running: prefix → command')
  eq(toolCategoryOf({ title: 'Read file' }), 'read', 'Read → read')
  eq(toolCategoryOf({ title: 'Grep' }), 'read', 'Grep → read')
  eq(toolCategoryOf({ title: 'Write a.txt' }), 'edit', 'Write → edit')
  eq(toolCategoryOf({ title: 'mcp__custom' }), 'other', 'unknown tool → other')
  const done = summarizeToolRun([
    { toolCallId: '1', title: 'Bash', status: 'completed' },
    { toolCallId: '2', title: 'Bash', status: 'completed' },
    { toolCallId: '3', title: 'Read file', status: 'completed' }
  ])
  eq([done.kind, done.total, done.completed, done.failed, done.active], ['completed', 3, 3, 0, 0], 'completed summary')
  eq(done.counts, { command: 2, read: 1, edit: 0, other: 0 }, 'category counts')
  const running = summarizeToolRun([
    { toolCallId: '1', title: 'Bash', status: 'completed' },
    { toolCallId: '2', title: 'Running: ls', status: 'in_progress' }
  ])
  eq([running.kind, running.active, running.activeTitle], ['running', 1, 'Running: ls'], 'running summary tracks latest in-progress title')
  const failedRun = summarizeToolRun([
    { toolCallId: '1', title: 'Bash', status: 'failed' },
    { toolCallId: '2', title: 'Read', status: 'completed' }
  ])
  eq([failedRun.kind, failedRun.failed, failedRun.completed], ['failed', 1, 1], 'failed summary counts failures')
  eq(summarizeToolRun([]).kind, 'empty', 'empty tools → empty summary')
}

if (failed > 0) {
  console.error(`\n[agent-chat-view] ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log('\n[agent-chat-view] ALL CHECKS PASSED')
