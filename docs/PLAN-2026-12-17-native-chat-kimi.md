# 原生聊天（Kimi ACP）+ 启动器「启动聊天」实施计划

> 日期：2026-12-17　分支：`Dev_20261216`　状态：**已实施并通过整体验收（2026-12-18），本轮不提交、不发布**
> 参考：`docs/RESEARCH-2026-12-17-native-chat-and-resume.md`（调研）、`D:/Orac`（界面参考）
> 硬约束：工作区记忆（布局 / mode / 每面板 cwd / `lastLocalCwd` / `bootDoneRef`）不可回归；不新增 npm 依赖；不泄露密钥与提示词；**不要 git commit**。
> 实施记录见文末「11. 实施与验收记录」。

## 0. 目标与验收

启动器长成 Orac 的样子，并且「启动聊天」真的能跑：

1. 启动器底部是两个按钮：**「启动终端」（次按钮，右侧 `Ctrl+↵`）** 与 **「启动聊天」（主按钮，右侧 `↵`）**。聊天按钮只在所选智能体支持原生聊天（当前仅 Kimi）时出现；空白终端与不支持的智能体只有「启动终端」。
2. 左侧智能体行右侧显示聊天状态：支持 → 「支持聊天」；CLI 过旧 → 「更新 CLI 以使用聊天」；未注册 → 「此主机不支持聊天」；未安装 → 不显示。
3. 右侧：模型搜索列表（Kimi 行右侧显示 `provider/model` 副文本，与 Orac 截图一致）、思考强度（Kimi：默认 / 关闭 / Low / High / Max，仅聊天使用）、提示词框（Kimi 也显示）。
4. 键盘：选中智能体且支持聊天时 `Enter` = 启动聊天、`Ctrl+Enter` = 启动终端；不支持的智能体两者都是启动终端；空白终端两者都是新建空白终端（现行为）。Shift+Enter 在提示词框换行。
5. 「启动聊天」在 terminal 工作区按 placement 新开一个 dockview 标签页，标题「Kimi 聊天」（英文 `Kimi Chat`）。面板：顶部状态条（智能体标记、模型 / 思考强度 / 权限模式选择器、状态点）、消息列表（用户 / 助手 / 思考 / 工具调用）、权限确认卡、提问表单卡、底部输入框（Enter 发送 / Shift+Enter 换行、发送 / 停止按钮）、上下文用量。空态与 Orac 一致：气泡图标 + 「开始与 Kimi 聊天」+ 「让 Kimi 检查代码、解释输出或进行修改」。
6. 真实链路：`initialize → session/new → (可选 set_config_option model/thinking) → session/prompt → 流式 → stopReason`；停止 = `session/cancel`；权限 = `session/request_permission`（允许/拒绝/超时三种结果都回传同一请求）；提问 = `elicitation/create`；CLI 崩溃/协议错误 → 面板显示错误 + 可重试，其它面板不受影响。
7. 重启恢复：聊天面板随布局恢复，用持久化的 `providerSessionId` 走 `session/load`，历史回放可见；id 未知 → 明确错误态 + 「新建对话」，不伪造历史。
8. 关闭聊天标签页 → 终止对应子进程；应用退出 → 全部终止。
9. 旧快照（无 chat 面板）恢复行为与今天完全一致；现有 68 个离线测试继续通过。

## 1. 已核实的事实（不要再去猜）

- Kimi CLI 2.10.1 位于 `C:\Users\Bill\.kimi-code\bin\kimi.exe`（探测层 `detectAgentLaunch` 已能返回绝对路径；是 `.exe`，`child_process.spawn` 不需要 shell）。
- 协议线级（三次探针实测）：见 `src/shared/agentChat.ts` 顶部注释。要点：`protocolVersion: 1`；客户端能力声明 `fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} }`；`session/load` 响应无 `sessionId`，历史以 `session/update` 通知在响应**之前**回放；`session/set_config_option` 的 model 只接受 `provider/model`；`session/set_mode` 返回 `{}`；`usage_update` 字段 `{ used, size }`；`session_info_update.title` 可忽略。
- `tool_call` / `tool_call_update` 形状：`{ sessionUpdate: 'tool_call'|'tool_call_update', toolCallId, title?, kind?, status: 'pending'|'in_progress'|'completed'|'failed', content?: [{type:'content', content:{type:'text', text}}], rawOutput?, rawInput? }`。
- `session/request_permission` params：`{ sessionId, toolCall: <同上 tool_call 形状>, options: [{ optionId, name, kind }] }`，响应 `{ outcome: { outcome: 'selected', optionId } | { outcome: 'cancelled' } }`。
- `elicitation/create` params：`{ mode: 'form', message, requestedSchema: { properties: { [key]: { type: 'string'|'boolean'|'number'|'integer'|'array', title?, enum? | oneOf?: [{const,title}] } }, required?: string[] } }`，响应 `{ action: 'accept', content: Record<string, unknown> } | { action: 'cancel' }`。
- `fs/read_text_file` / `fs/write_text_file` 等未声明能力的 agent→client 请求：一律回 `-32601 Method not found`。
- 共享契约已由主代理写好：`src/shared/agentChat.ts`、`src/shared/ipc.ts`（`Ipc.AGENT_CHAT_*`、`SessionPanelState.kind: 'chat'`）、`src/shared/api.ts`（`window.api.agentChat*`）。**子代理不得改动契约的字段名/语义**；发现契约缺陷在报告里列出，不要自行改。
- 渲染层 CSP 无 `connect-src`：所有子进程/网络都在主进程。
- 主进程 IPC 必须走 `ipcMain.handle`（`installSenderGuard` 已 monkeypatch，自动受信守卫）。
- CSS 只能 `var(--ot-*, 兜底)`，禁止裸颜色（`tests/css-theme-vars.mjs` 守门）；不要新增 `--ot-*` 变量。
- i18n：四语言字典在 `src/shared/i18n/dicts/{zh-CN,zh-TW,en,ja}/*.ts`，`tests/new-terminal-launcher-view.mjs` 锁 `workspace.launcher.*` 四语言键集一致且无空串。
- 现有源码结构锁：`tests/workspace-launcher.mjs`（Workspace/launcher 源码正则）、`tests/new-terminal-launcher-view.mjs`（launcher 组件源码 + 字典）。行为有意变更处允许改断言，但必须保留「工作区记忆不可回归」相关断言。

## 2. 架构与数据流

```
NewTerminalLauncher ──onLaunch(placement, launch, 'chat')──▶ Workspace.addAgentChat
   │ 选 agent/model/thinking/prompt                                  │ chatId = crypto.randomUUID()
   │                                                                 ▼
   │                                                   window.api.agentChatOpen({ chatId, agentId, commandPath, cwd, model, modelChatId, thinking, prompt })
   │                                                                 │
   ▼                                                                 ▼
（terminal 路径不变）                        main/agentChat/service.ts ── spawn kimi acp ── AcpPeer(NDJSON JSON-RPC)
                                                                    │ initialize → session/new | session/load
                                                                    │ 可选 set_config_option(model/thinking)
                                                                    │ 可选首条 prompt
                                                                    ▼
                                            broadcast(Ipc.AGENT_CHAT_EVENT, { chatId, generation, seq, event })
                                                                    │
                                                                    ▼
                                       renderer/agentChatStore（模块级单订阅，按 chatId+generation+seq 去重）
                                                                    │
                                                                    ▼
                                                 AgentChatPanel（dockview component 'agentChat'）
```

- `agentChatOpen` **按 `chatId` 幂等**：已活着 → 直接返回事件回放；未活着 → 新建或 `resume`。重启恢复时面板带着旧 `chatId` + `providerSessionId` 再调一次即恢复。
- 事件回放：主进程每个 chat 保留有界事件数组（`AGENT_CHAT_REPLAY_LIMIT`），`open` 返回 `{ events }`；渲染层先应用回放，再应用实时事件，`seq ≤ lastSeq` 的一律丢弃。
- `providerSessionId` 到达后，面板调用 dockview 的 `updateParameters` 把它写进 params → 布局 JSON / `session.json` 自然持久化。**快照只记 `kind: 'chat'` 与 `cwd`**，不存消息、不存 prompt。
- 聊天面板不注册 PTY 广播、不参与自动编号去重、不进本地终端侧栏列表；`onDidRemovePanel` 对 chat 面板调 `agentChatClose`。

## 3. 工作线 A：主进程 ACP 服务 + IPC + 测试

文件（只允许改这些）：
- 新增 `src/main/agentChat/acpPeer.ts`、`kimiProvider.ts`、`service.ts`、`capabilities.ts`、`index.ts`
- 改 `src/preload/index.ts`（暴露 9 个方法）、`src/renderer/src/main.tsx`（浏览器 stub）、`src/main/ipc.ts`（调用 `registerAgentChatIpc()`）、`src/main/index.ts`（`before-quit` → `closeAllAgentChats()`）、`src/main/sessionState.ts`（`isPanel` 放行 `kind === 'chat'`）
- 改 `tests/build-bundles.cjs`（新增 bundle 入口）、`package.json`（`test` 脚本追加三条：`node tests/agent-chat-acp.mjs && node tests/agent-chat-service.mjs && node tests/agent-chat-view.mjs`，**放在 `tests/workspace-launcher.mjs` 之后**；`agent-chat-view.mjs` 由工作线 B 提供，A 只负责把它写进脚本）
- 新增 `tests/agent-chat-acp.mjs`、`tests/agent-chat-service.mjs`

### A1 `acpPeer.ts`
- `createAcpPeer({ stdin: Writable, stdout: Readable, kill: () => void, now?, log? })`，不依赖 `child_process`，方便用 `PassThrough` 测试。
- 分帧：按 `\n` 切分，兼容半包/多帧合包；单行上限 4MB，超限 → `kill()` 并让所有 pending 以 `Error('acp line too large')` 失败；非法 JSON 行只记日志（不含内容）忽略。
- `request(method, params, timeoutMs = 60_000)`：自增 id，超时拒绝并移除；pending 上限 100。
- `notify(method, params)`。
- `onNotification(cb)`、`onRequest(handler)`：agent→client 请求交给 handler，返回值作为 result；handler 抛错 → 回 `{ code: -32603, message }`；未注册 handler 的方法 → `-32601`。
- stdout `end` / `error` / `kill` → 状态 `closed`，拒绝全部 pending；所有计时器 `unref()`。

### A2 `kimiProvider.ts`
- `createKimiProvider({ options: AgentChatOpenOptions, spec, spawnImpl?, env?, log? })`：
  - `spawnImpl(commandPath, [...spec.args], { cwd, env: { ...process.env, ...spec.env }, windowsHide: true, stdio: ['pipe','pipe','pipe'] })`；生产 `spawnImpl = child_process.spawn`，测试注入。
  - stderr 只累计到 8KB 用于错误诊断（经 `sanitizeText`：去掉 `sk-`/token 形态，单行 ≤300 字符）。
  - `handshake()`：`initialize`（`AGENT_CHAT_HANDSHAKE_TIMEOUT_MS`）→ 校验 `protocolVersion === 1`；版本探测：`agentInfo.version` 与 `spec.minVersion` 比较，过低 → 抛 `needs-update`。
  - `openSession()`：有 `resume` → `session/load`（错误码 -32602 → `resume-unknown`），否则 `session/new`；返回 `{ providerSessionId, config }`（load 时 providerSessionId 用传入值）。`config` 由 `configOptions` + `modes` 翻译：`models: options(value,name)`、`currentModel`、`thinking`、`currentThinking`、`modes`、`currentMode`。
  - `applyLaunchOptions({ model, modelChatId, thinking })`：`matchChatModel` 命中且 ≠ 当前 → `session/set_config_option { configId: 'model', value }`；未命中但有 model → 返回 `notice`（由 service 发事件）而不是失败；thinking ∈ `spec.thinkingOptions` 且 ≠ 当前 → `set_config_option thinking`。
  - `prompt(text)`、`cancel()`（notification `session/cancel`）、`setConfig(kind, value)`（model/thinking 走 `set_config_option`，mode 走 `session/set_mode`；写后回读 `configOptions`/`current_mode_update`）。
  - 通知翻译（纯函数 `translateKimiUpdate(params)` → `AgentChatEvent[]`，放在零依赖模块里便于测试）：
    - `user_message_chunk` → `user_message`（同一次回放内多块合并由渲染层 reducer 做；主进程原样转发）
    - `agent_thought_chunk`：`content.type === 'text'` 且 `text === ''` → 忽略；否则 `thought_delta`
    - `agent_message_chunk` → `message_delta`
    - `tool_call` / `tool_call_update` → `tool_call`（`title = update.title ?? update.kind ?? toolCallId`；`text` = 所有 `content[].content.text` 拼接，截断 4KB；`status` 缺省 `pending`）
    - `usage_update` → `usage { used, size }`
    - `config_option_update` / `current_mode_update` → 不单独发（写操作回读时统一发 `config`）
    - `available_commands_update`、`session_info_update`、未知类型 → 忽略
  - agent→client 请求：
    - `session/request_permission` → 交给 service 的 permissionStore；超时/关闭 → 回 `{ outcome: { outcome: 'cancelled' } }`
    - `elicitation/create` → service 的 questionStore；字段类型：`string|number|integer|boolean` 直接映射；`enum` / `oneOf` / `array(items.enum)` → `enum`；其余不支持的字段类型 → 整个请求回 `{ action: 'cancel' }` 并发 `notice`
    - 其它方法 → `-32601`
- 任何 prompt / 工具输出 / stderr 原文都不得进 `appLog`。

### A3 `service.ts`
- `createAgentChatService({ spawnImpl?, env?, now?, log?, broadcastImpl? })`；生产单例 `agentChatService`。
- 记录：`{ chatId, generation, seq, status, providerSessionId, cwd, config, events: AgentChatEvent[] (有界), provider, pendingTurn?: { reject, resolve }, permission, question }`。
- `capabilities()`：对 `NATIVE_CHAT_AGENTS` 每个 id 调 `detectAgentLaunch(false)` 取 `commandPath`；未安装 → `unsupported`… 不对：未安装 → `state: 'unknown'`? 决策：**未安装 → `unsupported`**（UI 对未安装行不显示聊天文字，所以无副作用）；已安装 → 版本探测 `spawn(commandPath, ['--version'])` 5s 超时、缓存 10 分钟；≥ minVersion → `supported`，否则 `needs-update`；探测失败 → `unknown`。返回数组只含注册的 agent。
- `open(rawOptions)`：`parseAgentChatOpenOptions` 失败 → `{ ok:false, reason:'invalid-options' }`；`chatId` 已活着 → 返回回放；并发 ≥ `AGENT_CHAT_MAX_CONCURRENT` → `limit`；spawn 抛错 → `spawn-failed`；握手超时 → `handshake-timeout`；其它握手错误 → `handshake-failed`（message 过 `sanitizeText`）；会话建立 → 发 `status: ready` + `session` 事件，应用 model/thinking（notice 事件），若有 `prompt` 则 `prompt()`；返回 `{ ok, chatId, generation, events }`。open 期间到达的回放事件已进 `events`。
- `prompt(chatId, raw)`：校验 → `validateAgentChatPrompt`；有在途 turn → `{ ok:false, reason:'busy' }`；发 `turn_start` + `user_message`，再调 provider.prompt；结束 → `turn_end`；超 `AGENT_CHAT_PROMPT_TIMEOUT_MS` → cancel + `error(fatal:false)`；`-32600 + turn.agent_busy` → `notice`「上一轮尚未结束」。返回 `{ ok: true }` 不等 turn 结束。
- `cancel`、`respondPermission(chatId, requestId, optionId|null)`、`respondQuestion(chatId, requestId, answers|null)`、`setConfig(chatId, kind, value)`、`close(chatId)`、`closeAll()`。
- 广播：`broadcastImpl(Ipc.AGENT_CHAT_EVENT, envelope)`，默认用 `src/main/broadcast.ts` 的 `broadcast`。**注意**：`broadcast.ts` import 了 `electron`，测试 bundle 需要 alias/stub——参照 `tests/build-bundles.cjs` 里 updater 的做法，或让 service 通过注入的 `broadcastImpl` 工作、生产在 `index.ts` 里注入。
- 日志：`appLog('agentChat', ...)` 只记 `agent/chatId(前8位)/generation/status/耗时/退出码`。

### A4 IPC（`index.ts` 的 `registerAgentChatIpc`）
- 9 个 handler，参数一律按不可信处理：chatId 过 `isAgentChatChatId`；requestId 字符串 ≤64；optionId 字符串 ≤128；`kind` 白名单；value 字符串 ≤256；answers 必须是 plain object（深度 ≤2、键 ≤32、值只允许 string/number/boolean/null）。
- `src/main/index.ts` 的 `before-quit` 里追加 `closeAllAgentChats()`。

### A5 测试
- `tests/agent-chat-acp.mjs`：分帧（半包/合包/空行/非法 JSON）、请求-响应、超时、退出拒绝全部 pending、超限行 kill、agent→client 请求（正常 / handler 抛错 → -32603 / 无 handler → -32601）。
- `tests/agent-chat-service.mjs`：用 `PassThrough` 造假 agent 脚本（按收到的 method 顺序回放）：open(new) → 事件序（status starting/ready、session、config）；prompt 流式（thought/message/tool_call/usage/turn_end）；权限请求 → respond selected → 回传正确 outcome；超时 → cancelled；提问 → accept/cancel；cancel；setConfig 成功/被拒；open 幂等返回回放；close 终止；resume → load，未知 id → `resume-unknown`；并发上限；prompt 校验；capabilities 版本解析（注入 spawnImpl 回 `2.10.1` / `2.4.0`）。
- 两个测试都走 esbuild bundle（`tests/build-bundles.cjs` 加入口 `{ entry: 'src/main/agentChat/acpPeer.ts', out: 'tests/.agent-chat-acp.cjs' }`、`{ entry: 'src/main/agentChat/service.ts', out: 'tests/.agent-chat-service.cjs' }`），service 模块不得在 import 时触碰 electron。

## 4. 工作线 B：聊天面板 + Workspace 接线

文件（只允许改这些）：
- 新增 `src/renderer/src/workspace/agentChatViewModel.ts`（零 import，Node 直连）、`agentChatStore.ts`、`AgentChatPanel.tsx`、`AgentChatTab.tsx`、`agentChat.css`
- 改 `src/renderer/src/workspace/Workspace.tsx`
- 新增 `tests/agent-chat-view.mjs`（reducer + 字典 `workspace.chat.*` 四语言键集一致/无空串 + 源码结构锁）
- **不要改** `package.json`（A 负责挂测试脚本）、i18n 字典（C 负责加键）、`NewTerminalLauncher.tsx`（C 负责）

### B1 `agentChatViewModel.ts`（纯函数）
- `interface AgentChatMessage { id: string; role: 'user' | 'assistant'; text: string; thought: string; tools: AgentChatToolCall[]; streaming: boolean; error?: string }`
- `interface AgentChatViewState { status; detail?; config?; messages: AgentChatMessage[]; permission?; question?; usage?; error?; busy: boolean; stopReason?; notices: string[]; lastSeq: number; generation?: number }`
- `initialAgentChatView()`、`reduceAgentChatEvent(state, envelope) -> AgentChatViewState`（新对象，不原地改）：
  - `generation` 与 state 不同 → 先重置再应用；`seq ≤ lastSeq` → 原样返回
  - `turn_start` → 新建 assistant 消息（streaming）；`user_message` → user 消息（若回放里紧跟 `turn_start` 之前到达也正确：user 消息独立）；`thought_delta` / `message_delta` → 追加到最后一条 assistant 消息（没有则新建）；`tool_call` → 按 `toolCallId` upsert 到最后一条 assistant 消息的 tools；`turn_end` → 最后一条 assistant `streaming=false`，`busy=false`；`status: streaming` → `busy=true`；`permission`/`question` → 设置当前卡；`*_resolved` → 清除匹配卡；`error` → `error`，`fatal` 时 `status='error'`、`busy=false`；`notice` → `notices` 追加（上限 5）；`session`/`config` → 存 config；`usage` → 存 usage。
- `applyAgentChatReplay(state, events[])`：按序以 `seq = index` 归约。
- `chatTabTitle(agentLabel, lang)` 留给 i18n：标题 = `t('workspace.chat.tabTitle', { agent })`。
- `renderSegments(text)`：把消息文本切成 `[{ kind: 'text' | 'code', value, lang? }]`（围栏 ``` 代码块），供面板无依赖渲染。

### B2 `agentChatStore.ts`（zustand）
- 模块级单例订阅 `window.api.onAgentChatEvent`（有 `window.api?.onAgentChatEvent` 时才挂；热更新/测试环境下安全）。
- `ensureChat(chatId)`、`open(params)` → 调 `window.api.agentChatOpen`，成功后 `applyAgentChatReplay`；`prompt/cancel/respondPermission/respondQuestion/setConfig/close`；`drop(chatId)`（面板卸载且非恢复态时调用）。
- 事件路由只认存在的 chatId；未知 chatId 的事件直接丢弃（面板总会先 `open`）。

### B3 `AgentChatPanel.tsx`
- dockview component `'agentChat'`，props `IDockviewPanelProps<AgentChatParams>`；`AgentChatParams { chatId; agentId: 'kimi'; providerSessionId?; cwd?; model?; modelChatId?; thinking? }`（类型定义在 Workspace.tsx 并导出，或放 `agentChatViewModel.ts`——选后者，避免循环 import）。
- 挂载即 `open({ chatId, agentId, commandPath, cwd, model, modelChatId, thinking, resume: providerSessionId ? { providerSessionId } : undefined })`；`commandPath` 来自 `window.api.detectAgentLaunch(false)` 里该 agent 的绝对路径（找不到 → 错误态「未检测到 CLI」）。open 失败 → 错误态 + 「重试」；`resume-unknown` → 「会话已不存在」+「新建对话」（清掉 params 里的 providerSessionId 再 open）。
- 收到 `session` 事件且 `providerSessionId` 与 params 不同 → `api.updateParameters({ ...params, providerSessionId, cwd })`。
- 顶部条：`LaunchAgentMark`（`../usage/logos`）+ 标签 + 三个 `Select`（model / thinking / mode，来自 `config`；变更 → `agentChatSetConfig`，失败 → `message.error`）；状态点：starting/ready/streaming/error/closed。
- 消息列表：自动滚到底（用户上滚时暂停，出现「回到底部」按钮可省略）；assistant 文本走 `renderSegments`，代码块 `<pre>`；thought 默认折叠（「思考」切换）；tools 行「▶ title  状态」，点击展开 `text`（已截断 4KB）。
- 权限卡：title + detail + 每个 option 一个按钮（按 agent 给的 `name`，`kind` 为 `allow`/`allow_always` 显示为主按钮，`reject` 为 danger）；10 分钟倒计时文字；`permission_resolved` 后显示结果一行。
- 提问卡：message + 每字段（string → Input；number → InputNumber；boolean → Switch；enum → Select）+「提交 / 取消」。
- 底部 composer：`Input.TextArea autoSize 1–6`，Enter 发送 / Shift+Enter 换行 / IME 合成中不发送；发送或停止按钮；禁用条件：status 非 ready/streaming 时不可发送、busy 时显示停止。
- 空态：`MessageOutlined` 大图标 + `workspace.chat.emptyTitle {agent}` + `workspace.chat.emptyDesc`（居中）。
- 底部右侧小字 `workspace.chat.usage {used} / {size}`（有 usage 时）。
- 外层包 `PanelErrorBoundary`（同 TerminalPanel 写法，`tFor(language, ...)`）。
- 语言订阅：同 `TerminalPanel` 用 `useSettingsStore` + `tFor`。

### B4 `AgentChatTab.tsx`
- 复制 `TerminalTab` 的外壳/右键菜单/关闭确认逻辑但**不要**改 `TerminalTab.tsx`；差异：无 SSH 图标与广播徽标；左侧用 `LaunchAgentMark size=14`；`needsConfirmFor` 对 chat 恒 `false`（会话可恢复，无需确认）；tooltip = 标题。

### B5 `Workspace.tsx`
- `const AGENT_CHAT_COMPONENT = 'agentChat'`、`AGENT_CHAT_TAB_COMPONENT = 'agentChatTab'`，注册进 `DOCKVIEW_COMPONENTS` / `DOCKVIEW_TAB_COMPONENTS`（仅 terminal dockview 使用；ssh dockview 不会创建 chat 面板）。
- `addAgentChat(placement, launch: AgentLaunchSelection & { chatModelId?, thinking? })`：`setMode('terminal')`；`chatId = crypto.randomUUID()`；`cwd = 活动面板 cwd ?? lastLocalCwdRef.current ?? undefined`；`commandPath` 来自 `window.api.detectAgentLaunch(false)` 找 `launch.agentId`（找不到 → throw「未检测到 CLI」）；`window.api.agentChatOpen({ chatId, agentId: 'kimi', commandPath, cwd, model: launch.model, modelChatId, thinking, prompt: launch.prompt })`；失败 → throw（启动器显示 message）；成功 → `addPanel({ id: panelId(), component: AGENT_CHAT_COMPONENT, tabComponent: AGENT_CHAT_TAB_COMPONENT, title: t('workspace.chat.tabTitle', { agent: spec.label }), params: { chatId, agentId, cwd, model, modelChatId, thinking }, position })`。
- `handleLauncherLaunch = useCallback(async (placement, launch, mode) => mode === 'chat' && launch ? addAgentChat(placement, launch) : addTerminal(placement, launch), [...])`，渲染处改为 `<NewTerminalLauncher onLaunch={handleLauncherLaunch} />`。
- `buildSnapshot.collect`：`params.chatId ? 'chat' : params?.sessionKind === 'ssh' ? 'ssh' : 'local'`；chat 的 `cwd` 取 `params.cwd`。
- `onDidRemovePanel`：`const chatId = (panel.params as AgentChatParams|undefined)?.chatId; if (chatId) void window.api.agentChatClose(chatId)`；chat 面板不参与 `lastLocalCwdRef` 更新（保留现规则：非 ssh 就更新——chat 面板没有 `getSessionCwd`，返回 undefined，天然不更新；不要额外加逻辑）。
- `retitleAutoPanels` 与 `restoreFromSnapshot` 的 dedupe 过滤：排除 `contentComponent === AGENT_CHAT_COMPONENT` 的面板（标题「Kimi 聊天」不参与终端自动编号）。
- `rebindSessionPanels` 已按 `contentComponent !== TERMINAL_COMPONENT` 跳过，无需改；**不要**把 chat 面板当 local 处理。
- `addTerminal` 的 params 增加可选 `agentId`（有 `launch` 时）：`params: { sessionId, sessionKind: 'local', ...(launch ? { agentId: launch.agentId } : {}) }`，`TerminalParams` 加 `agentId?: LaunchAgentId`（标签页据此显示智能体图标，见工作线 D）。`tests/workspace-launcher.mjs` 第 244 行的正则相应放行这个可选字段，但「不带 startup/prompt」的意图必须保留。
- `sessionIdOf(panel)` 对 chat 面板返回 undefined（params 无 sessionId）——确认所有遍历都安全。
- 更新 `tests/workspace-launcher.mjs` 第 184 行断言为新的 `onLaunch={handleLauncherLaunch}`（exactly one），其余工作区记忆断言必须保持通过。

### B6 i18n 键（由 C 添加到四语言；B 只引用）
`workspace.chat.tabTitle`（`{agent}`）、`emptyTitle`（`{agent}`）、`emptyDesc`、`composerPlaceholder`（`{agent}`）、`send`、`stop`、`starting`、`ready`、`streaming`、`closed`、`retry`、`newConversation`、`sessionMissing`、`cliMissing`、`openFailed`、`model`、`thinking`、`thinkingDefault`、`mode`、`permissionTitle`、`permissionDetail`、`permissionTimeout`、`permissionResolved`（`{outcome}`）、`questionSubmit`、`questionCancel`、`tools`、`thought`、`usage`（`{used}`/`{size}`）、`contextLabel`、`copyFailed`（可选）。

### B7 `tests/agent-chat-view.mjs`
- reducer：回放顺序（session → user → thought → message → usage → turn_end）、乱序 seq 丢弃、generation 切换重置、tool_call upsert、permission/resolved、error fatal、`renderSegments` 代码块切分。
- 字典：四语言 `workspace.chat.*` 键集一致、无空串、B 引用的键全部存在（正则扫 `AgentChatPanel.tsx`/`AgentChatTab.tsx` 里的 `t(F|)For(..., 'workspace.chat.xxx'`）。
- 源码锁：Workspace 注册了 `'agentChat'` 组件、`onDidRemovePanel` 里调 `agentChatClose`、`buildSnapshot` 产出 `kind: 'chat'`、`NewTerminalLauncher onLaunch={handleLauncherLaunch}` 恰一处。

## 5. 工作线 C：启动器 + i18n + 测试

文件（只允许改这些）：
- 改 `src/renderer/src/workspace/NewTerminalLauncher.tsx`、`newTerminalLauncherView.ts`、`newTerminalLauncher.css`
- 改 `src/shared/agentLaunch.ts`：仅给 `LaunchModel` 增加可选 `chatId?: string`（ACP `provider/model` id）
- 改四语言 `src/shared/i18n/dicts/*/workspace.ts`（launcher 新键 + 第 B6 节全部 `workspace.chat.*` 键，zh-TW/ja 必须真译）
- 改 `tests/new-terminal-launcher-view.mjs`、`tests/workspace-launcher.mjs`（仅启动器源码相关断言）
- **不要改** Workspace.tsx / package.json / 共享契约

### C1 视图模型（`newTerminalLauncherView.ts`）
- `configModelsKimi`：每个模型加 `chatId: chatModelIdFor(provider.name || provider.id, alias)`（从 `@shared/agentChat` 以 `import ... from '../../../shared/agentChat.ts'` + `@ts-expect-error TS5097` 引入，保持零 React 依赖可被 Node 直连）。
- `chatStateFor(row, capability?: AgentChatCapability): 'supported' | 'needs-update' | 'unsupported' | 'hidden'`：未安装 → `hidden`；有 capability 按其 state；无 capability 但 `supportsNativeChat(row.spec.id)` → `unknown`（按 supported 处理按钮，但文字显示「检测中」→ 用 `workspace.launcher.chatDetecting`）。
- `promptRuleFor(spec, chatSupported): 'argv' | 'chat' | 'none'`：`argv` → 现有单行规则；`chat`（非 argv 但支持聊天）→ 多行允许（复用 `validateAgentChatPrompt`，长度上限跟共享常量）；`none` → 不显示提示词框。
- `promptCheckForSpec(spec, prompt, chatSupported = false)`：签名向后兼容（现有测试调用两参）。
- `buildAgentLaunchSelection(input)`：`promptRule === 'chat'` 时把多行 prompt 放进 selection.prompt（argv 规则不变）；新增可选输出 `chatModelId`、`thinking`（后者仅在 `NATIVE_CHAT_AGENTS[id].thinkingOptions` 内）。
- `launcherKeyAction(selected, chatSupported, ctrl): 'blank' | 'terminal' | 'chat'`：空白 → blank；否则 ctrl → terminal；否则 chatSupported ? chat : terminal。
- `AgentLaunchSelection`（`src/shared/agentLaunch.ts`）增加可选 `chatModelId?: string`、`thinking?: string`；`buildLaunchArgs` **不得**读取这两个字段。

### C2 组件（`NewTerminalLauncher.tsx`）
- props：`onLaunch: (placement: NewTerminalPlacement, launch?: AgentLaunchSelection, mode: 'terminal' | 'chat') => Promise<void>`。
- 打开时（detect 成功后）调 `window.api.agentChatCapabilities()`（无该方法 → 跳过），结果存 state；45s 内不重复请求可省略。
- 行右侧：`chatStateFor` 非hidden → `<span className="nt-launcher-chat-state is-{state}">`，文案 `workspace.launcher.chatSupported / chatNeedsUpdate / chatUnsupported / chatDetecting`；行尾加 `RightOutlined` 小箭头（Orac 样式）。
- 右侧面板：模型行副文本显示 `model.chatId ?? model.id`（Kimi）；`showThinking = chatSupported && NATIVE_CHAT_AGENTS[selected].thinkingOptions.length > 0` → 强度条「默认 关闭 Low High Max」（复用 `nt-launcher-chip`；值存到现有 `effort` state，`effort === undefined` = 默认；标签 `workspace.launcher.effortDefault` / `effortOff`）；提示词框按 `promptRuleFor` 显示，chat 规则的 placeholder `workspace.launcher.promptChatPlaceholder`、hint `workspace.launcher.promptChatHint`（「提示词将随聊天发送；启动终端时不会附带」）。
- 底部：`<footer className="nt-launcher-footer">` 左侧提示文字只对空白显示（`blankShortcut`），右侧两个按钮：
  - `<Button className="nt-launcher-btn-terminal" icon={<CodeOutlined/>} disabled={...}>` 「启动终端」+ `<kbd>Ctrl ↵</kbd>`
  - 支持 chat 时 `<Button type="primary" className="nt-launcher-btn-chat" icon={<MessageOutlined/>}>` 「启动聊天」+ `<kbd>↵</kbd>`
  - 两按钮都不得因容器 Enter 处理而被二次触发（现有 `onButton` 守卫保留）。
- 键盘：`handleContainerKeyDown` 用 `launcherKeyAction`；Shift+Enter 在 TEXTAREA 内放行（换行）；IME 合成中忽略。
- 启动聊天：`launchAgent('chat')` → 复用 remembered（model/thinking）；`onLaunch(placement, selection, 'chat')`。
- 启动终端且 `promptRule === 'chat'` 且 prompt 非空 → 启动后 `message.info(t('workspace.launcher.promptIgnoredForTerminal'))`，selection 不带 prompt。
- 保留现有：非模态、Esc/外部点击关闭、`launchingRef` 重入保护、open 重置 effect 的结构（`tests/workspace-launcher.mjs` 以源码切片锁定 `useEffect(() => {\n    if (!open) {\n      wasOpenRef.current = false` … `}, [open, requestId, detect])`）、`role="dialog"` 与 aria-label。

### C3 CSS（`newTerminalLauncher.css`）
- 新增 `.nt-launcher-chat-state`（muted；`is-supported` 用 `var(--ot-ok, ...)` 类已有语义色、`is-needs-update` 警告色、`is-unsupported` muted）、`.nt-launcher-agent-chevron`、`.nt-launcher-btn-terminal kbd / .nt-launcher-btn-chat kbd`、`.nt-launcher-footer` 两按钮布局（chat 主按钮在右、终端在左，与 Orac 截图一致）。所有颜色 `var(--ot-*, 兜底)`，兜底值从 `global.css` 现有同名变量抄，不得发明新变量。

### C4 i18n（四语言 `workspace.ts`）
launcher 新键：`launchTerminal`（启动终端）、`launchChat`（启动聊天）、`chatSupported`（支持聊天）、`chatNeedsUpdate`（更新 CLI 以使用聊天）、`chatUnsupported`（此主机不支持聊天）、`chatDetecting`（检测聊天支持…）、`thinking`（思考强度）、`promptChatPlaceholder`（添加提示词（可选））、`promptChatHint`（提示词将随聊天发送；启动终端时不会附带）、`promptIgnoredForTerminal`（该智能体不支持启动参数提示词，已忽略提示词启动终端）。现有 `launch` 键保留（空白终端的按钮文案改为「启动终端」直接复用 `launchTerminal`，`launch` 可保留不用但四语言都要有）。再加第 B6 节全部 `workspace.chat.*` 键。英文用 `Launch terminal` / `Launch chat` / `Chat supported` / `Update the CLI to use chat` / `Chat not supported on this host` / `Checking chat support…` / `Thinking` / `Add a prompt (optional)` / `Sent with chat; ignored by Launch terminal` / `This agent takes no startup prompt; the terminal launched without it`；`chat.tabTitle` = `{agent} Chat`。

### C5 测试
- `tests/new-terminal-launcher-view.mjs`：新增断言——`chatStateFor` 四态；`promptRuleFor`；多行 prompt 在 chat 规则下通过、argv 规则下仍拒绝；`launcherKeyAction` 六种组合；`buildAgentLaunchSelection` 输出 `chatModelId/thinking`、非法 thinking 被丢弃；Kimi 配置模型的 `chatId` 形如 `provider/alias`；四语言 `workspace.launcher.*` + `workspace.chat.*` 键集一致无空串；组件源码含两个按钮类名且 `onLaunch(` 带 mode 参数。
- `tests/workspace-launcher.mjs`：只允许改启动器源码切片相关断言（如新增按钮/键盘映射），不得削弱第 184 行（由 B 改为 `handleLauncherLaunch`——**C 不要碰这一行**，如发现被 B 改动是预期）与工作区记忆断言。

## 6. 验证命令（全部在仓库根目录、Git Bash）

```bash
npm run typecheck                                   # 主进程 + 共享层
npx tsc --noEmit -p tsconfig.web.json               # 渲染层
node tests/agent-chat-acp.mjs && node tests/agent-chat-service.mjs && node tests/agent-chat-view.mjs
node tests/new-terminal-launcher-view.mjs && node tests/workspace-launcher.mjs && node tests/ipc-guard.mjs && node tests/css-theme-vars.mjs && node tests/ot-var-names.mjs
npm test                                            # 全量（pretest = typecheck + build-bundles）
npm run build                                       # 与 npm test 串行，不要并行
```
真实 CLI 验收（主代理做）：dev 环境启动器选 Kimi → 启动聊天（带提示词）→ 流式回复 → 停止 → 权限卡 → 关闭标签页 → 重启 dev → 聊天面板恢复并回放历史。

## 7. 边界与错误处理（显式决策）

- 非 ASCII / 中文提示词：允许，按 UTF-8 原样发送；长度按码点计。
- `kimi acp` 不存在 / 版本 < 2.5.0：`open` 返回 `handshake-failed` / `needs-update`，面板显示原因 + 重试；启动器对该行显示「更新 CLI 以使用聊天」并禁用聊天按钮。
- 权限请求超时（10 分钟）或面板关闭：回 `cancelled`，面板清卡。
- CLI 进程异常退出：`error(fatal)` + `status: closed`；面板显示「已退出」+ 重试（重试 = 重新 open 新会话；有 providerSessionId 时先尝试 resume）。
- 同一 `chatId` 重复 `open`：返回回放，不重复 spawn。
- 旧布局模板里含 chat 面板：按 params 恢复（会 resume 旧对话），不特殊处理；模板应用失败路径不变。
- 锁屏：聊天内容被现有遮罩覆盖，权限卡不弹任何 portal，无需额外处理。
- 日志/快照/IPC 公开形状：不得出现 prompt、工具输出、env、apiKey。

## 8. 工作线 D：标签栏按 Orac 样式重做（纯视觉，不改行为）

文件（只允许改这些）：
- `src/renderer/src/workspace/workspace.css`（仅标签栏相关规则：`.dockview-theme-abyss` 的 `--dv-*tab*` 变量、`.dv-tabs-and-actions-container`、`.dv-tab*`、`.workspace-terminal-tab*`、`.workspace-tabbar-add`、`.workspace-tabbar-btn2`、`.ssh-host-badge` 在标签内的尺寸）
- `src/renderer/src/workspace/TerminalTab.tsx`（只改图标渲染与 props 类型：params 增加 `agentId?: string`）
- **不要改** Workspace.tsx / NewTerminalLauncher.tsx / 任何聊天文件 / i18n / 测试文件

目标（对照 Orac 截图）：
- 标签条高 34px（`--dv-tabs-and-actions-container-height`），内边距 `4px 6px 0`，背景保持 `--chrome-bg-deep`。
- 标签：**无边框、无描边**（删掉 inset box-shadow 与绿色描边/绿字），`border-radius: 7px`，高 26px，`padding: 0 8px`，右间距 2px，图标 14px + 标题 12px，间距 6px；非激活透明底、`--chrome-tab-fg`；hover 用 `--chrome-tab-bg-hover`；**激活**：`background: color-mix(in srgb, var(--chrome-tab-fg-hover) 12%, transparent)`，标题 `--chrome-tab-fg-hover`（亮），无描边。
- 关闭 ×：非激活且未 hover 时 `opacity: 0`（保留可聚焦/可点击区域），激活或 hover 显示；去掉小描边药丸样式，hover 时 `color-mix(fg 10%)` 背景。
- 标签图标：`TerminalTab` 对本地面板渲染 `CodeOutlined`（12px，muted），SSH 保持 `CloudServerOutlined`，`params.agentId` 是合法 `LaunchAgentId` 时渲染 `LaunchAgentMark size={14}`（从 `../usage/logos` 引入；用 `isLaunchAgentId` 校验）。去掉 SSH 标签的绿色左边框强调（保留云图标与主机徽标）。
- 行尾「+」与右侧动作按钮（`.workspace-tabbar-add` / `.workspace-tabbar-btn2`）：26×26 ghost 按钮、圆角 6、muted → hover 提亮，激活态用现有 `is-active` 但改为浅底无描边。
- 深浅主题都只能用现有 `--chrome-*` / `--ot-*` 变量（兜底值从 `global.css` 抄），不得新增变量、不得出现裸颜色（`tests/css-theme-vars.mjs` 守门）。
- 行为不变：右键菜单、关闭确认、Delete/Backspace 捕获、广播徽标、拖拽全部保留（`TerminalTab.tsx` 只动图标相关几行）。
- 验证：`npx tsc --noEmit -p tsconfig.web.json && node tests/css-theme-vars.mjs && node tests/ot-var-names.mjs && node tests/workspace-launcher.mjs`；视觉由主代理在 dev 窗口截图验收。

## 9. 不做（本轮范围外）
`@` 选文件、`/` 技能、Kimi 之外的原生聊天、CLI TUI 自动续聊（P2）、daemon、Markdown 库、消息本地缓存、会话列表/重命名/删除、托盘通知。

## 10. 分工与顺序

| 线 | 范围 | 模型 |
|---|---|---|
| A | 主进程 `src/main/agentChat/*`、preload、浏览器 stub、IPC 注册、`before-quit`、`sessionState` 放行、bundle 入口、`package.json` 测试脚本、两份测试 | CodingPlan.site/deepseek-v4.1-flash |
| B | 渲染层聊天面板全家 + Workspace 接线（含终端 params 的 `agentId`）+ `tests/agent-chat-view.mjs` + `workspace-launcher.mjs` 第 184/244 行断言 | 同上 |
| C | 启动器组件/视图模型/CSS、`LaunchModel.chatId`、四语言字典（launcher + chat 键）、启动器两份测试 | 同上 |
| D | 标签栏 CSS 重做 + `TerminalTab.tsx` 图标 | 同上 |

四线并行、文件集互斥；契约以 `src/shared/agentChat.ts` 为准。主代理最后统一跑全量测试、真实 CLI 验收、补 `AGENTS.md` 与调研文档状态，并启动 dev 供用户查看；**不提交代码**。

## 11. 实施与验收记录（2026-12-18）

- 四路子代理（A 主进程 / B 聊天面板 / C 启动器+i18n / D 标签栏）并行实施完成；主代理核对改动范围与契约一致，`npm run typecheck`、`tsc -p tsconfig.web.json`、`npm test`（71 个离线测试）、`npm run build`（worker 产物 9/9）全部通过。
- 真实 GUI 验收（桌面锁屏，通过 electron-vite `--remoteDebuggingPort` + CDP 驱动 dev 渲染层，截图经 WGC 被动抓取）：启动器双按钮 / 模型副文本 / 思考强度 / 提示词框；带提示词「启动聊天」→「Kimi 聊天」标签页 → 用户气泡 → 助手回复 → 上下文用量；Default 模式下 `echo` 工具调用完成；关闭标签页 → `kimi acp` 子进程终止；重启 dev → 面板随布局恢复并 `session/load`。
- 验收发现并经一轮修复（子代理）+ 主代理复核的缺陷：
  1. 回放事件按 `index`（0 起）编号与实时 `seq`（1 起）交错互丢 → 恢复后助手回复消失；修复为契约新增 `firstSeq`，渲染层按 `firstSeq + index` 归约（含环形缓冲裁剪前移）。
  2. 回合进行中不发 `status: streaming`；修复在 `turn_start` 前发送。
  3. 后续无 title 的 `tool_call_update` 把标题覆盖成 toolCallId，运行中帧暴露参数 JSON 碎片；修复为按 toolCallId 记忆真实 title、运行中帧只给 `rawInput` 摘要、渲染层 upsert 兜底。
  4. 权限卡只识别 `kind === 'reject'`，Kimi 实际发 `reject_once` → Reject 被画成主按钮；修复为 `reject*` 危险按钮、`allow*` 主按钮。
  5. 启动器左栏同时放「已安装」与右侧聊天状态导致名称截断；修复为聊天状态并入子文本行、删除右侧独立文字。
- 第二轮小修（子代理）：① 回放出来的历史助手消息不再带「生成中」光标（`applyAgentChatReplay` 末尾统一收尾 streaming/busy）；② 权限卡详情去掉 Kimi 的英文前缀 `Requesting approval to `。
- 第三轮小修（子代理）：多轮会话恢复时后续轮次全部并进第一轮气泡——`withAssistant` 改为只在列表末尾是 assistant 时就地追加，否则新建；用真实 `session/load` 顺序（无 `turn_start`）锁 6 条消息各归各轮。
- 顺手处理：`tests/.agent-chat-*.cjs` 按惯例加入 `.gitignore`；`tests/agent-startup.mjs` 在 `killAllPtys()` 后等待 800ms 再退出（ConPTY 收敛是异步的，立即 `process.exit` 偶发卡死，与本轮改动无关）。
- 未做（与第 9 节一致）：`@` 选文件、其它智能体 native Chat、TUI 自动续聊、daemon、Markdown 渲染库、消息本地缓存。
