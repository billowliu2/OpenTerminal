/**
 * Agent-chat service self-test (agent-chat-service.mjs).
 *
 * Drives the REAL service against a scripted fake ACP agent wired through
 * in-memory PassThrough streams (no real CLI, no network):
 *   - open(new) emits starting -> ready -> session -> config in order;
 *   - prompt streams thought / message / tool_call / usage / turn_end;
 *   - permission: selected / cancelled / timeout all resolve the same request;
 *   - elicitation: accept / cancel / unsupported field type;
 *   - cancel sends session/cancel; setConfig (success + rejected);
 *   - open is idempotent per chatId (replay, no second spawn);
 *   - close terminates the child; resume -> session/load; unknown -> resume-unknown;
 *   - concurrent chat limit; prompt validation; capabilities version parsing.
 */
import { PassThrough } from 'node:stream'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createAgentChatService } = require('./.agent-chat-service.cjs')

let failed = 0
let passed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? 'ok' : 'FAIL'}: ${msg}`)
  if (!cond) failed += 1
  else passed += 1
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Scripted Kimi ACP agent behind a fake spawn. The test pushes notifications
 * and client requests through `agent.send`, and observes every frame the
 * service wrote via `agent.frames`.
 */
function createFakeAgent(options = {}) {
  const fromService = new PassThrough()
  const toService = new PassThrough()
  const frames = []
  let killed = 0
  let spawnCount = 0
  const listeners = { exit: [], error: [] }

  const spawnImpl = (command, args, opts) => {
    spawnCount += 1
    const handle = {
      stdin: fromService,
      stdout: toService,
      stderr: new PassThrough(),
      on: (event, fn) => {
        if (listeners[event]) listeners[event].push(fn)
        return handle
      },
      kill: () => {
        killed += 1
        for (const fn of listeners.exit) fn(null, 'SIGTERM')
        return true
      }
    }
    return handle
  }

  fromService.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (!line.trim()) continue
      const frame = JSON.parse(line)
      frames.push(frame)
      void onFrame(frame)
    }
  })

  const send = (obj) => toService.write(`${JSON.stringify(obj)}\n`)
  const notifications = (sessionUpdate, extra = {}) => {
    const sessionId = options.sessionId ?? 'session_test-1'
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate, ...extra } }
    })
  }

  let version = options.version ?? '2.10.1'
  let loadUnknown = options.loadUnknown ?? false
  let rejectModel = options.rejectModel ?? false
  const config = options.config ?? {
    models: [
      { value: 'acme/one', name: 'One' },
      { value: 'acme/two', name: 'Two' }
    ],
    thinking: [
      { value: 'off', name: 'Off' },
      { value: 'high', name: 'High' }
    ],
    modes: [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' }
    ]
  }
  const configOptions = [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: 'acme/one',
      options: config.models
    },
    {
      type: 'select',
      id: 'thinking',
      name: 'Thinking',
      category: 'thought_level',
      currentValue: 'high',
      options: config.thinking
    }
  ]
  const modes = {
    currentModeId: 'default',
    availableModes: config.modes
  }

  let pendingPrompt = null
  const onFrame = async (frame) => {
    if (frame.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: frame.id,
        result: {
          protocolVersion: options.protocolVersion ?? 1,
          agentInfo: { name: 'Kimi Code CLI', version },
          agentCapabilities: {}
        }
      })
      return
    }
    if (frame.method === 'session/new') {
      send({
        jsonrpc: '2.0',
        id: frame.id,
        result: { sessionId: options.sessionId ?? 'session_test-1', configOptions, modes }
      })
      return
    }
    if (frame.method === 'session/load') {
      if (loadUnknown || frame.params.sessionId === 'session_unknown') {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: 'Unknown sessionId' } })
        return
      }
      notifications('user_message_chunk', { content: { type: 'text', text: 'earlier question' } })
      notifications('agent_message_chunk', { content: { type: 'text', text: 'earlier answer' } })
      send({ jsonrpc: '2.0', id: frame.id, result: { configOptions, modes } })
      return
    }
    if (frame.method === 'session/set_config_option') {
      if (rejectModel) {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'model not found' } })
        return
      }
      send({ jsonrpc: '2.0', id: frame.id, result: { configOptions } })
      return
    }
    if (frame.method === 'session/set_mode') {
      if (frame.params.modeId === 'nope') {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: 'unknown mode' } })
        return
      }
      notifications('current_mode_update', { currentModeId: frame.params.modeId })
      send({ jsonrpc: '2.0', id: frame.id, result: {} })
      return
    }
    if (frame.method === 'session/prompt') {
      pendingPrompt = frame
      if (options.promptScript) {
        options.promptScript(frame, { notifications, send })
      } else {
      // Scripted streamed turn unless the caller has a custom script.
      notifications('agent_thought_chunk', { content: { type: 'text', text: 'thinking...' } })
      notifications('agent_thought_chunk', { content: { type: 'text', text: '' } })
      notifications('agent_message_chunk', { content: { type: 'text', text: 'hello' } })
      notifications('tool_call', {
        toolCallId: 'tc-1',
        title: 'read file',
        kind: 'read',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'partial' } }]
      })
      notifications('tool_call_update', {
        toolCallId: 'tc-1',
        title: 'read file',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'done' } }]
      })
      notifications('usage_update', { used: 120, size: 1000 })
      }
      setTimeout(() => {
        if (pendingPrompt === frame) {
          send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } })
          pendingPrompt = null
        }
      }, 15)
      return
    }
    if (frame.method === 'session/cancel') {
      if (pendingPrompt) {
        send({ jsonrpc: '2.0', id: pendingPrompt.id, result: { stopReason: 'cancelled' } })
        pendingPrompt = null
      }
      return
    }
  }

  return {
    spawnImpl,
    fromService,
    toService,
    frames,
    send,
    notifications,
    setVersion: (v) => {
      version = v
    },
    setLoadUnknown: (v) => {
      loadUnknown = v
    },
    setRejectModel: (v) => {
      rejectModel = v
    },
    killed: () => killed,
    spawns: () => spawnCount,
    emitExit: (code, signal) => {
      for (const fn of listeners.exit) fn(code, signal)
    },
    // Send an agent->client request and resolve with the reply it gets back.
    request: (id, method, params) =>
      new Promise((resolve) => {
        const handler = (chunk) => {
          for (const line of chunk.toString('utf8').split('\n')) {
            if (!line.trim()) return
            try {
              const frame = JSON.parse(line)
              if (frame.id === id) resolve(frame)
            } catch {
              /* ignore */
            }
          }
        }
        fromService.on('data', handler)
        send({ jsonrpc: '2.0', id, method, params })
      })
  }
}

function makeService(agent, options = {}) {
  const events = []
  const logs = []
  const service = createAgentChatService({
    spawnImpl: agent.spawnImpl,
    env: {},
    broadcastImpl: (channel, payload) => {
      events.push({ channel, ...payload })
    },
    log: (line) => logs.push(line),
    ...options
  })
  return { service, events, logs }
}

const BASE = {
  chatId: 'chat-1',
  agentId: 'kimi',
  commandPath: 'C:/fake/kimi.exe',
  cwd: 'C:/fake/cwd'
}

// ---- 1. open(new) event order ----------------------------------------------
console.log('open(new):')
{
  const agent = createFakeAgent()
  const { service, events, logs } = makeService(agent)
  const opened = await service.open(BASE)
  ok(opened.ok === true && opened.chatId === 'chat-1' && opened.generation === 1, 'open resolves with chatId + generation')
  ok(opened.ok === true && opened.firstSeq === 1 && opened.events[0].type === 'status' && opened.events[0].status === 'starting', 'open returns firstSeq = 1 for a fresh chat')
  const types = opened.events.map((e) => e.type)
  ok(types[0] === 'status' && opened.events[0].status === 'starting', 'first event is status: starting')
  const readyIdx = opened.events.findIndex((e) => e.type === 'status' && e.status === 'ready')
  const sessionIdx = opened.events.findIndex((e) => e.type === 'session')
  ok(readyIdx > 0 && sessionIdx === readyIdx + 1, 'status ready is followed by the session event')
  const session = opened.events[sessionIdx]
  ok(session.providerSessionId === 'session_test-1' && session.config.models.length === 2, 'session carries providerSessionId + config.models')
  ok(agent.frames[0].method === 'initialize' && agent.frames[1].method === 'session/new', 'handshake order: initialize -> session/new')
  ok(events.every((e) => e.channel === 'agentChat:event' && e.chatId === 'chat-1'), 'every event is broadcast on AGENT_CHAT_EVENT with chatId')
  ok(events.map((e) => e.seq).every((s, i, arr) => i === 0 || s > arr[i - 1]), 'seq strictly increases')
  ok(logs.every((line) => !line.includes('fake prompt') && !line.includes('secret')), 'logs carry no prompt text')
  await service.close('chat-1')
  ok(agent.killed() === 1, 'close kills the subprocess')
  ok(service.liveCount() === 0, 'closed chat is no longer live')
}

// ---- 2. launch options: model / thinking + notice --------------------------
console.log('launch options:')
{
  const agent = createFakeAgent()
  const { service } = makeService(agent)
  const opened = await service.open({
    ...BASE,
    chatId: 'chat-launch',
    model: 'Two',
    modelChatId: 'acme/two',
    thinking: 'off'
  })
  ok(opened.ok === true, 'open with model/thinking succeeds')
  const setCalls = agent.frames.filter((f) => f.method === 'session/set_config_option')
  ok(setCalls.length === 2, 'model + thinking each issue one set_config_option')
  ok(setCalls[0]?.params.configId === 'model' && setCalls[0]?.params.value === 'acme/two', 'model change sends the provider/model id')
  ok(setCalls[1]?.params.configId === 'thinking' && setCalls[1]?.params.value === 'off', 'thinking change sends thought level')
  await service.close('chat-launch')

  // unknown model -> notice, not failure
  const agent2 = createFakeAgent()
  const s2 = makeService(agent2)
  const opened2 = await s2.service.open({ ...BASE, chatId: 'chat-unknown-model', model: 'Nope' })
  ok(opened2.ok === true, 'unknown launcher model still opens')
  ok(opened2.events.some((e) => e.type === 'notice' && /not offered/i.test(e.message)), 'unknown model emits a notice')
  ok(!agent2.frames.some((f) => f.method === 'session/set_config_option'), 'no set_config_option for an unmatched model')
  await s2.service.close('chat-unknown-model')
}

// ---- 3. prompt streaming ---------------------------------------------------
console.log('prompt streaming:')
{
  const agent = createFakeAgent()
  const { service, events } = makeService(agent)
  await service.open(BASE)
  events.length = 0
  const result = await service.prompt('chat-1', 'do the thing')
  ok(result.ok === true, 'prompt resolves { ok: true } immediately')
  await sleep(60)
  const types = events.map((e) => e.event.type)
  const order = ['status', 'turn_start', 'user_message', 'thought_delta', 'message_delta', 'tool_call', 'usage', 'turn_end']
  let cursor = -1
  let ordered = true
  for (const type of order) {
    const idx = types.indexOf(type, cursor + 1)
    if (idx < 0) {
      ordered = false
      break
    }
    cursor = idx
  }
  ok(ordered, `event order covers ${order.join(' -> ')}`)
  const firstStatus = events[0]?.event
  ok(firstStatus?.type === 'status' && firstStatus.status === 'streaming', 'prompt starts with status: streaming before turn_start')
  ok(events[1]?.event.type === 'turn_start', 'streaming status immediately precedes turn_start')
  const endIdx = events.findIndex((e) => e.event.type === 'turn_end')
  const beforeEnd = events.slice(0, endIdx).filter((e) => e.event.type === 'status')
  ok(beforeEnd.some((e) => e.event.status === 'ready'), 'turn end restores status: ready')
  ok(endIdx >= 0 && events[endIdx + 1] === undefined, 'no events after turn_end for a completed turn')
  ok(events.find((e) => e.event.type === 'message_delta')?.event.text === 'hello', 'message_delta carries the chunk text')
  const thoughts = events.filter((e) => e.event.type === 'thought_delta')
  ok(thoughts.length === 1 && thoughts[0].event.text === 'thinking...', 'empty thought chunk is skipped')
  const toolCalls = events.filter((e) => e.event.type === 'tool_call')
  ok(toolCalls.length === 2 && toolCalls[1].event.call.status === 'completed' && toolCalls[1].event.call.text === 'done', 'tool_call_update upserts the same toolCallId with flattened text')
  ok(events.find((e) => e.event.type === 'turn_end')?.event.stopReason === 'end_turn', 'turn_end carries stopReason')
  ok(agent.frames.some((f) => f.method === 'session/prompt' && f.params.sessionId === 'session_test-1' && f.params.prompt[0].text === 'do the thing'), 'prompt reaches the agent as a text block')
  await service.close('chat-1')
}

// ---- 3b. real Kimi tool frames: title memory + no streamed JSON args -------
console.log('tool call title memory:')
{
  const agent = createFakeAgent({
    promptScript: (frame, { notifications, send }) => {
      notifications('tool_call', {
        toolCallId: '1:call_function_5fgpsuzzq1gq_1',
        title: 'Bash',
        kind: 'execute',
        status: 'pending'
      })
      agent.notifications('tool_call_update', {
        toolCallId: '1:call_function_5fgpsuzzq1gq_1',
        status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: '{"command":"echo tool-pro' } }]
      })
      agent.notifications('tool_call_update', {
        toolCallId: '1:call_function_5fgpsuzzq1gq_1',
        status: 'in_progress',
        title: 'Running: echo tool-probe-ok',
        rawInput: { command: 'echo tool-probe-ok' },
        content: [{ type: 'content', content: { type: 'text', text: '{"command":"echo tool-probe-ok"}' } }]
      })
      agent.notifications('tool_call_update', {
        toolCallId: '1:call_function_5fgpsuzzq1gq_1',
        status: 'completed',
        rawOutput: 'tool-probe-ok',
        content: [{ type: 'content', content: { type: 'text', text: 'tool-probe-ok' } }]
      })
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } })
      }, 15)
    }
  })
  const { service, events } = makeService(agent)
  await service.open(BASE)
  events.length = 0
  await service.prompt('chat-1', 'run a probe')
  await sleep(60)
  const toolEvents = events.filter((e) => e.event.type === 'tool_call').map((e) => e.event.call)
  ok(toolEvents.length === 4, 'all four tool frames are translated')
  ok(toolEvents[0].title === 'Bash', 'first frame keeps the real title')
  ok(toolEvents[1].title === 'Bash', 'a later frame without title keeps the remembered title (not the id)')
  ok(toolEvents[2].title === 'Running: echo tool-probe-ok', 'in-progress update with a real title updates it')
  ok(toolEvents[3].title === 'Running: echo tool-probe-ok', 'completed frame without title keeps the last real title')
  ok(toolEvents.every((call) => call.title !== '1:call_function_5fgpsuzzq1gq_1'), 'the raw toolCallId is never used as a title')
  ok(toolEvents.every((call, i) => i >= 2 || !String(call.text ?? '').includes('{"command":"echo tool-pro')), 'running frames do not expose streamed JSON argument fragments')
  ok(toolEvents[1].text === undefined, 'running frame without rawInput has no text')
  ok(toolEvents[2].text === '{"command":"echo tool-probe-ok"}', 'in-progress frame with rawInput uses its JSON text')
  ok(toolEvents[3].text === 'tool-probe-ok', 'completed frame uses the output text')
  await service.close('chat-1')
}
console.log('permission:')
{
  const agent = createFakeAgent()
  const { service, events } = makeService(agent)
  await service.open(BASE)
  events.length = 0

  const reply = agent.request(401, 'session/request_permission', {
    sessionId: 'session_test-1',
    toolCall: {
      toolCallId: 'tc-9',
      title: 'Run rm -rf',
      content: [{ type: 'content', content: { type: 'text', text: 'deletes temp dir' } }]
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow' },
      { optionId: 'deny', name: 'Deny', kind: 'reject' }
    ]
  })
  await sleep(15)
  const permEvent = events.find((e) => e.event.type === 'permission')
  ok(permEvent !== undefined, 'permission event broadcast')
  const request = permEvent?.event.request
  ok(request.toolCallId === 'tc-9' && request.title === 'Run rm -rf' && request.detail === 'deletes temp dir', 'permission request carries toolCallId/title/detail')
  ok(request.options.length === 2 && request.expiresAt > Date.now(), 'options + expiry are present')
  await service.respondPermission('chat-1', request.requestId, 'allow')
  const answer = await reply
  ok(answer.result?.outcome?.outcome === 'selected' && answer.result.outcome.optionId === 'allow', 'selected option is echoed back')
  ok(events.some((e) => e.event.type === 'permission_resolved' && e.event.outcome === 'selected'), 'permission_resolved(selected) emitted')

  // Kimi prefixes the toolCall content; the card detail drops that prefix.
  events.length = 0
  const replyPrefix = agent.request(404, 'session/request_permission', {
    sessionId: 'session_test-1',
    toolCall: {
      toolCallId: 'tc-12',
      title: 'Write file',
      content: [{ type: 'content', content: { type: 'text', text: 'Requesting approval to Writing perm-probe.txt' } }]
    },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow' }]
  })
  await sleep(15)
  const requestPrefix = events.find((e) => e.event.type === 'permission')?.event.request
  ok(requestPrefix?.detail === 'Writing perm-probe.txt', 'permission detail strips the "Requesting approval to " prefix')
  await service.respondPermission('chat-1', requestPrefix.requestId, 'allow')
  await replyPrefix

  events.length = 0
  const replyEmpty = agent.request(405, 'session/request_permission', {
    sessionId: 'session_test-1',
    toolCall: {
      toolCallId: 'tc-13',
      title: 'Write file',
      content: [{ type: 'content', content: { type: 'text', text: 'Requesting approval to ' } }]
    },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow' }]
  })
  await sleep(15)
  const requestEmpty = events.find((e) => e.event.type === 'permission')?.event.request
  ok(requestEmpty !== undefined && requestEmpty.detail === undefined && !('detail' in requestEmpty), 'prefix-only content leaves no detail')
  await service.respondPermission('chat-1', requestEmpty.requestId, 'allow')
  await replyEmpty

  // reject option: ACP still answers `selected` with the option id, but the
  // resolved event records the chosen option's kind so the UI can say Rejected.
  events.length = 0
  const replyReject = agent.request(406, 'session/request_permission', {
    sessionId: 'session_test-1',
    toolCall: { toolCallId: 'tc-14', title: 'Write file' },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
    ]
  })
  await sleep(15)
  const requestReject = events.find((e) => e.event.type === 'permission')?.event.request
  ok(requestReject?.options.length === 2, 'reject probe exposes both options')
  await service.respondPermission('chat-1', requestReject.requestId, 'reject')
  const answerReject = await replyReject
  ok(answerReject.result?.outcome?.outcome === 'selected' && answerReject.result.outcome.optionId === 'reject', 'reject choice is echoed to ACP as a selected option id')
  ok(events.some((e) => e.event.type === 'permission_resolved' && e.event.outcome === 'rejected'), 'permission_resolved(rejected) emitted for a reject-kind option')

  // cancel (optionId null -> cancelled outcome)
  events.length = 0
  const reply2 = agent.request(402, 'session/request_permission', {
    sessionId: 'session_test-1',
    toolCall: { toolCallId: 'tc-10', title: 'Write file' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow' }]
  })
  await sleep(15)
  const request2 = events.find((e) => e.event.type === 'permission')?.event.request
  await service.respondPermission('chat-1', request2.requestId, null)
  const answer2 = await reply2
  ok(answer2.result?.outcome?.outcome === 'cancelled', 'null option cancels the request')
  await service.close('chat-1')

  // timeout
  const agent3 = createFakeAgent()
  const s3 = makeService(agent3, { permissionTtlMs: 40 })
  await s3.service.open({ ...BASE, chatId: 'chat-timeout' })
  const reply3 = agent3.request(403, 'session/request_permission', {
    sessionId: 'session_test-1',
    toolCall: { toolCallId: 'tc-11', title: 'Slow' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow' }]
  })
  // The permission TTL timer is unref()'ed; keep the loop alive with a ref'd sleep.
  const answer3 = await Promise.race([reply3, sleep(300).then(() => ({ timedOut: true }))])
  ok(answer3.result?.outcome?.outcome === 'cancelled', 'timed-out permission answers cancelled')
  ok(s3.events.some((e) => e.event.type === 'permission_resolved' && e.event.outcome === 'timeout'), 'permission_resolved(timeout) emitted')
  await s3.service.close('chat-timeout')
}

// ---- 5. elicitation: accept / cancel / unsupported -------------------------
console.log('elicitation:')
{
  const agent = createFakeAgent()
  const { service, events } = makeService(agent)
  await service.open(BASE)
  events.length = 0

  const reply = agent.request(501, 'elicitation/create', {
    mode: 'form',
    message: 'Pick a target',
    requestedSchema: {
      properties: {
        target: { type: 'string', title: 'Target' },
        dryRun: { type: 'boolean', title: 'Dry run' },
        level: { type: 'string', title: 'Level', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] }
      },
      required: ['target']
    }
  })
  await sleep(15)
  const question = events.find((e) => e.event.type === 'question')?.event.request
  ok(question !== undefined && question.fields.length === 3, 'question event with 3 fields')
  ok(question.fields.some((f) => f.key === 'target' && f.type === 'string' && f.required), 'string field with required flag')
  ok(question.fields.some((f) => f.key === 'dryRun' && f.type === 'boolean'), 'boolean field mapped')
  ok(question.fields.some((f) => f.key === 'level' && f.type === 'enum' && f.choices?.length === 2), 'oneOf maps to enum choices')
  await service.respondQuestion('chat-1', question.requestId, { target: 'prod', dryRun: false, level: 'a' })
  const answer = await reply
  ok(answer.result?.action === 'accept' && answer.result.content.target === 'prod', 'accept echoes the answers')
  ok(events.some((e) => e.event.type === 'question_resolved' && e.event.outcome === 'accepted'), 'question_resolved(accepted) emitted')

  events.length = 0
  const reply2 = agent.request(502, 'elicitation/create', {
    mode: 'form',
    message: 'Cancel me',
    requestedSchema: { properties: { name: { type: 'string' } } }
  })
  await sleep(15)
  const q2 = events.find((e) => e.event.type === 'question')?.event.request
  await service.respondQuestion('chat-1', q2.requestId, null)
  ok((await reply2).result?.action === 'cancel', 'null answers answer cancel')
  await sleep(15)
  events.length = 0

  // unsupported field type: notice + cancel; the reply can race the notice
  // broadcast, so take the notice promise off the request first.
  const reply3 = agent.request(503, 'elicitation/create', {
    mode: 'form',
    message: 'Weird',
    requestedSchema: { properties: { blob: { type: 'object' } } }
  })
  ok((await reply3).result?.action === 'cancel', 'unsupported field type is cancelled')
  await sleep(5)
  ok(events.some((e) => e.event.type === 'notice' && /unsupported question/.test(e.event.message)), 'unsupported form emits a notice')

  const reply4 = agent.request(504, 'fs/read_text_file', { path: 'x' })
  ok((await reply4).error?.code === -32601, 'unsupported agent->client method answers -32601')
  await service.close('chat-1')
}

// ---- 6. cancel + setConfig -------------------------------------------------
console.log('cancel + setConfig:')
{
  const agent = createFakeAgent()
  const { service, events } = makeService(agent)
  await service.open(BASE)
  await service.prompt('chat-1', 'long prompt')
  await sleep(5)
  ok(service.liveCount() === 1, 'chat is live during a turn')
  const busy = await service.prompt('chat-1', 'second')
  ok(busy.ok === false && busy.reason === 'busy', 'a second prompt while busy is refused')
  await service.cancel('chat-1')
  await sleep(40)
  ok(agent.frames.some((f) => f.method === 'session/cancel'), 'cancel sends session/cancel notification')
  ok(events.some((e) => e.event.type === 'turn_end'), 'cancelled turn still ends with turn_end')

  const setOk = await service.setConfig('chat-1', 'model', 'acme/two')
  ok(setOk.ok === true, 'setConfig(model) succeeds')
  ok(events.some((e) => e.event.type === 'config'), 'a config event follows a successful setConfig')
  const modeOk = await service.setConfig('chat-1', 'mode', 'plan')
  ok(modeOk.ok === true && modeOk.current === 'plan', 'setConfig(mode) succeeds via session/set_mode')
  agent.setRejectModel(true)
  const rejected = await service.setConfig('chat-1', 'model', 'bad/model')
  ok(rejected.ok === false && rejected.reason === 'rejected', 'rejected setConfig maps to reason "rejected"')
  const invalid = await service.setConfig('chat-1', 'temperature', 'x')
  ok(invalid.ok === false && invalid.reason === 'invalid', 'unknown config kind is refused')
  const closed = await service.setConfig('nope', 'model', 'acme/one')
  ok(closed.ok === false && closed.reason === 'not-open', 'setConfig on an unknown chat is not-open')
  await service.close('chat-1')
}

// ---- 7. idempotent open + replay -------------------------------------------
console.log('idempotent open:')
{
  const agent = createFakeAgent()
  const { service } = makeService(agent)
  const first = await service.open(BASE)
  const second = await service.open({ ...BASE, cwd: 'C:/other' })
  ok(agent.spawns() === 1, 'a second open does not spawn again')
  ok(second.ok === true && second.generation === first.generation, 'second open reuses the same generation')
  ok(second.events.length >= first.events.length, 'second open returns the event replay')
  ok(second.events[0].type === 'status' && second.events[0].status === 'starting', 'replay starts at the original opening event')
  ok(second.firstSeq === first.firstSeq && second.firstSeq === 1, 'idempotent open keeps firstSeq')
  await service.close('chat-1')
}

console.log('replay buffer trimming advances firstSeq:')
{
  const agent = createFakeAgent()
  const { service, events } = makeService(agent, { replayLimit: 2 })
  const opened = await service.open(BASE)
  ok(opened.ok === true && opened.events.length === 2, 'replay buffer is trimmed to replayLimit')
  ok(opened.firstSeq === 2, 'firstSeq advances by the number of trimmed events')
  const seqs = events.map((e) => e.seq)
  ok(opened.firstSeq + opened.events.length - 1 === seqs[seqs.length - 1], 'firstSeq + events align with the last emitted seq')
  events.length = 0
  await service.prompt('chat-1', 'hi')
  await sleep(60)
  const again = await service.open(BASE)
  ok(again.ok === true && again.events.length === 2, 'second open returns the trimmed replay')
  ok(again.firstSeq === seqs[seqs.length - 1] - 1 || again.firstSeq > opened.firstSeq, 'firstSeq keeps moving as more events are trimmed')
  const lastSeq = events[events.length - 1]?.seq
  ok(again.ok === true && again.firstSeq + again.events.length - 1 === lastSeq, 'open firstSeq + replay tail matches the latest seq')
  await service.close('chat-1')
}

// ---- 8. resume / load + resume-unknown -------------------------------------
console.log('resume:')
{
  const agent = createFakeAgent()
  const { service, events } = makeService(agent)
  const opened = await service.open({
    ...BASE,
    chatId: 'chat-resume',
    resume: { providerSessionId: 'session_test-1' }
  })
  ok(opened.ok === true, 'open with resume succeeds')
  ok(agent.frames.some((f) => f.method === 'session/load' && f.params.sessionId === 'session_test-1'), 'resume calls session/load with the saved id')
  ok(!agent.frames.some((f) => f.method === 'session/new'), 'resume does not call session/new')
  const types = opened.events.map((e) => e.type)
  ok(types.indexOf('user_message') >= 0 && types.indexOf('message_delta') >= 0, 'loaded history is replayed as events')
  const session = opened.events.find((e) => e.type === 'session')
  ok(session?.providerSessionId === 'session_test-1', 'session uses the requested providerSessionId on load')
  await service.close('chat-resume')

  const agent2 = createFakeAgent({ loadUnknown: true })
  const s2 = makeService(agent2)
  const missing = await s2.service.open({
    ...BASE,
    chatId: 'chat-missing',
    resume: { providerSessionId: 'session_unknown' }
  })
  ok(missing.ok === false && missing.reason === 'resume-unknown', 'unknown session maps to resume-unknown')
  ok(s2.service.liveCount() === 0, 'failed resume leaves no live chat')
}

// ---- 9. open failures map to contract reasons ------------------------------
console.log('open failures:')
{
  const { service: bad } = makeService(createFakeAgent({ version: '2.4.0' }))
  const old = await bad.open({ ...BASE, chatId: 'chat-old' })
  ok(old.ok === false && old.reason === 'handshake-failed', 'old CLI version fails handshake')
  ok(/2\.4\.0/.test(old.message), 'failure message names the old version')

  const broken = createAgentChatService({
    spawnImpl: () => {
      throw new Error('ENOENT spawn C:/missing/kimi.exe')
    },
    broadcastImpl: () => undefined
  })
  const spawnFail = await broken.open({ ...BASE, chatId: 'chat-spawn' })
  ok(spawnFail.ok === false && spawnFail.reason === 'spawn-failed', 'spawn throw maps to spawn-failed')

  const { service: invalid } = makeService(createFakeAgent())
  const badOpts = await invalid.open({ chatId: 'bad id!', agentId: 'kimi', commandPath: 'x' })
  ok(badOpts.ok === false && badOpts.reason === 'invalid-options', 'malformed open options -> invalid-options')
}

// ---- 10. prompt validation -------------------------------------------------
console.log('prompt validation:')
{
  const agent = createFakeAgent()
  const { service } = makeService(agent)
  await service.open(BASE)
  const empty = await service.prompt('chat-1', '   ')
  ok(empty.ok === false && empty.reason === 'invalid-options', 'blank prompt refused')
  const notString = await service.prompt('chat-1', 42)
  ok(notString.ok === false && notString.reason === 'invalid-options', 'non-string prompt refused')
  const ctrl = await service.prompt('chat-1', 'a\u0007b')
  ok(ctrl.ok === false && ctrl.reason === 'invalid-options', 'control characters refused')
  const notOpen = await service.prompt('chat-unknown', 'hi')
  ok(notOpen.ok === false && notOpen.reason === 'not-open', 'prompt on unknown chat is not-open')
  await service.close('chat-1')
  const afterClose = await service.prompt('chat-1', 'hi')
  ok(afterClose.ok === false && afterClose.reason === 'not-open', 'prompt after close is not-open')
}

// ---- 11. concurrent limit --------------------------------------------------
console.log('concurrent limit:')
{
  const agent = createFakeAgent()
  const { service } = makeService(agent)
  for (let i = 0; i < 8; i += 1) {
    const opened = await service.open({ ...BASE, chatId: `chat-limit-${i}` })
    ok(opened.ok === true, `chat-limit-${i} opens within the limit`)
  }
  const ninth = await service.open({ ...BASE, chatId: 'chat-limit-8' })
  ok(ninth.ok === false && ninth.reason === 'limit', 'the 9th live chat is refused with limit')
  await service.closeAll()
  ok(service.liveCount() === 0, 'closeAll drops every live chat')
}

// ---- 12. crash -> fatal error + closed ------------------------------------
console.log('child exit:')
{
  const agent = createFakeAgent()
  const { service, events } = makeService(agent)
  await service.open({ ...BASE, chatId: 'chat-crash' })
  events.length = 0
  // Simulate an unexpected exit by invoking the handle's kill path is wrong
  // (that is intentional); instead emit an exit through a second fake.
  const crashing = createFakeAgent()
  const s2 = makeService(crashing)
  await s2.service.open({ ...BASE, chatId: 'chat-crash2' })
  s2.events.length = 0
  crashing.emitExit(1, null)
  await sleep(20)
  ok(s2.events.some((e) => e.event.type === 'error' && e.event.fatal === true), 'unexpected exit emits fatal error')
  ok(s2.events.some((e) => e.event.type === 'status' && e.event.status === 'closed'), 'unexpected exit emits status closed')
  ok(s2.service.liveCount() === 0, 'crashed chat is no longer live')
  await service.close('chat-crash')
}

// ---- 13. capabilities version parsing -------------------------------------
console.log('capabilities:')
{
  const makeSpawn = (versionOutput) => {
    return () => {
      const stdout = new PassThrough()
      const handle = {
        stdin: new PassThrough(),
        stdout,
        stderr: new PassThrough(),
        on: (event, fn) => {
          if (event === 'close') setImmediate(() => fn(0, null))
          return handle
        },
        kill: () => true
      }
      setImmediate(() => stdout.write(`${versionOutput}\n`))
      return handle
    }
  }
  const detectInstalled = async () => [
    { id: 'kimi', state: 'installed', commandPath: 'C:/fake/kimi.exe' }
  ]
  const supported = createAgentChatService({
    spawnImpl: makeSpawn('kimi 2.10.1'),
    detectImpl: detectInstalled,
    broadcastImpl: () => undefined
  })
  const caps = await supported.capabilities()
  ok(caps.length === 1 && caps[0].id === 'kimi', 'capabilities covers the registered native chat agents')
  ok(caps[0].state === 'supported' && caps[0].version === '2.10.1', '2.10.1 -> supported')

  const outdated = createAgentChatService({
    spawnImpl: makeSpawn('kimi 2.4.0'),
    detectImpl: detectInstalled,
    broadcastImpl: () => undefined
  })
  const caps2 = await outdated.capabilities()
  ok(caps2[0].state === 'needs-update' && caps2[0].version === '2.4.0', '2.4.0 -> needs-update')

  const missing = createAgentChatService({
    spawnImpl: makeSpawn('2.10.1'),
    detectImpl: async () => [{ id: 'kimi', state: 'not-installed' }],
    broadcastImpl: () => undefined
  })
  ok((await missing.capabilities())[0].state === 'unsupported', 'not installed -> unsupported')

  const unknown = createAgentChatService({
    spawnImpl: makeSpawn('not a version'),
    detectImpl: detectInstalled,
    broadcastImpl: () => undefined
  })
  const caps3 = await unknown.capabilities()
  ok(caps3[0].state === 'unknown', 'unparseable version -> unknown')
}

if (failed > 0) {
  console.error(`\n[agent-chat-service] ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log(`\n[agent-chat-service] ALL CHECKS PASSED (${passed} assertions)`)
