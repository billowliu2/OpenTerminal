# 原生 Chat 与跨重启续聊调研（参考 Orac）

> 日期：2026-12-17（2026-12-18 更新实施状态）
> 状态：**P1「Kimi 原生 Chat 最小闭环」已实施并在 dev 环境用真实 Kimi CLI 2.10.1 验收**（启动聊天、流式、工具调用、权限卡、关闭清理、`session/load` 重启恢复）；其余智能体的 native Chat、TUI 自动续聊（P2）与 daemon（P4）仍是方案。实施计划与验收矩阵见 `docs/PLAN-2026-12-17-native-chat-kimi.md`
> 参考项目：`D:/Orac`；目标项目：`D:/Coding/OpenTerminal`
> 硬约束：现有工作区记忆必须保留；布局、工作区模式、每面板 cwd、`lastLocalCwd` 与启动恢复时机不得回归。
> 本文区分已核实的源码事实、建议设计和仍需真实 CLI 验证的能力，不把方案写成已支持功能。

## 0. 直接结论

1. **当前 OpenTerminal 重启后不是原来的终端对话。** 目前恢复的是 dockview 布局、`terminal|ssh|usage` 模式、每面板 cwd 和 `lastLocalCwd`；每个本地面板都会创建新的 shell。旧 PTY 进程、终端 scrollback、智能体会话上下文均不会自动恢复。
2. **Orac 的「启动聊天」是独立的结构化/native-chat 会话路线，不是 CLI TUI 的另一种皮肤。** 入口走 `beginStructuredAgentSessionProvisionalLaunch`，与「启动终端」是两条不同路径。迁移需要主进程会话服务、协议适配、流式事件、工具权限、历史加载和独立聊天面板。
3. **「恢复对话」至少有四种不同语义，不能混用文案：**
   - CLI TUI resume：新进程通过旧 session id/transcript 重新加载对话；
   - native Chat `session/load`：结构化客户端重新加载 provider 会话并投影成消息；
   - daemon attach：原 PTY/CLI 进程仍活着，界面重新连接；
   - scrollback 回放：只恢复屏幕字节，不恢复智能体会话状态。
4. **建议小步迁移，不复制 Orac 整套系统。** 先做一家智能体的 native Chat 最小垂直切片，同时把 TUI resume 作为独立小步能力；两者共用会话身份和快照字段，但不互相冒充。daemon 是后续独立工程。
5. **自动 resume 的最大缺口不是 argv，而是可靠身份与退出状态。** 没有采集到明确 session id 时不得伪造 id，也不得用 `--continue` 静默代替“恢复上一次那个会话”。无法判断 CLI 是否已被用户退出时，默认不自动复活。

## 1. 当前 OpenTerminal 的真实恢复边界

### 1.1 已保存

- `src/main/sessionState.ts`：`<userData>/session.json`，`version: 1`，布局上限与面板数量上限保持不变。
- `src/shared/ipc.ts` 的 `SessionPanelState`：目前只有 `panelId/title/kind/cwd/connectionId/hostLabel`。
- `src/renderer/src/workspace/Workspace.tsx`：保存两个 dockview 布局、mode、每面板 cwd、`lastLocalCwd`；boot 完成前不写快照。
- 启动器仅在 `localStorage: ot.newTerminal.lastSelection` 记住模型和 effort，不保存 prompt，也不保存 provider session id。

### 1.2 未保存

- `src/main/pty.ts` 的 `startup` 只用于本次创建进程，没有进入 `session.json`。
- 主进程 `replayBuffers` 只是内存中的有界回放缓冲，进程退出即消失。
- 没有 agent hook、provider session id 采集、CLI transcript 监听或 native Chat 消息存储。
- 当前 PTY 由 Electron 主进程持有，应用退出或更新安装会结束这些进程。
- SSH 恢复与本地恢复是不同路径；本文的自动 CLI resume 仅讨论本地面板。

因此当前语义是：**布局在、cwd 在，新 shell；原进程、scrollback 和智能体对话不在。**

## 2. Orac 的「启动聊天」实际是什么

### 2.1 已核实的入口与协议事实

- `D:/Orac/src/renderer/src/lib/agent-session/launch/new-tab/launch-agent-in-new-tab-structured-route.ts` 调用 `beginStructuredAgentSessionProvisionalLaunch`，走 structured native-chat 路由； unsupported 时可以回退终端。
- `D:/Orac/package.json` 有 `generate:acp-protocol` 与 `verify:acp-protocol`，协议代码是其会话体系的一部分；没有可直接搬入 OpenTerminal 的单一“聊天 SDK”依赖。
- `D:/Orac/src/shared/native-chat/native-chat-types.ts` 的 native chat 以 provider session id 关联会话投影；`sessionId = null` 表示 provider 尚未报告身份。
- `D:/Orac/src/shared/agent-session/lifecycle/agent-session-record.ts` 另保存 provider、launch directory/args、options、permission mode、conversation name 等持久身份。
- Orac 的聊天能力、历史恢复、权限和终端 daemon 是多个子系统协作，不能只复制一个 React 组件或 launch 函数。

### 2.2 支持目录、Kimi 协议与最小迁移证据

主代理已直接核对以下源码：

- `src/shared/agent-launch/permissions/agent-chat-permission-support.ts` 的 `NATIVE_CHAT_AGENTS` 当前有 **25 家**，不是早期截图里的 8 家：Claude、Codex、Grok、OpenCode、OpenCode2、OMP、Copilot、Cursor、Kimi、Kiro、Pi、Antigravity、Hermes、Goose、Auggie、Kilo、MiMo Code、Gemini、Droid、Qwen Code、Cline、Devin、CodeBuddy、DSH、Qoder CN。
- 其中 22 家使用 ACP；Claude、Codex、Pi 分别使用专属 SDK/app-server/RPC。MiniMax Code 没有 structured/native-chat 注册，当前只能走终端。
- `src/main/kimi/kimi-acp-launch-spec.ts`：Kimi 命令为 **`kimi acp`**，最低版本 2.5.0，设置 `KIMI_CODE_NO_AUTO_UPDATE=1`，账号目录为 `KIMI_CODE_HOME`（默认 `~/.kimi-code`）。本机此前实测 Kimi 2.10.1，满足该目录的版本下限，但实现仍要做真实握手和版本探测。
- 同一文件明确写着 **Chat 与 terminal 共享 Kimi session store 和 `session_<uuid>` id**。这使「终端中打开已有 Kimi 对话 / Chat 中加载同一对话」有真实数据基础，仍须分别验证 ACP load 与 CLI `--session`。
- `src/main/acp/transport/acp-json-rpc-peer.ts`：传输为 NDJSON JSON-RPC，包含增量分帧、请求 id、写队列、超时、容量限制、输入结束与迟到回复处理。
- ACP 会话调用包括 `initialize`、`session/new|load|resume|prompt|cancel`，流式消息通过 `session/update`；工具权限通过 `session/request_permission`，Kimi 还需要 `elicitation.form` 能力。
- `src/main/acp/acp-dialects/kimi-dialect.ts`：Kimi 方言处理空 thought、Bash 输出/退出码、`turn.agent_busy`、审批文案与 skill 名称。最小实现可以只保留这些已确认的 Kimi 规则，不迁移其它厂商方言。
- Orac 的协议类型由 schema 生成并在运行时用 zod 校验；OpenTerminal 当前没有 ACP SDK 或 zod。首个 Kimi 切片可以只实现所需方法的 TypeScript 契约 + 手写运行时类型守卫 + 有界 NDJSON，不新增 UI/协议依赖；若选择完整 schema 生成，再单独评审依赖与生成物。
- `NativeChatStructuredSession.tsx` 绑定 Orac 的 bots、多主机、journal、附件、MCP 等大量体系，不能直接作为单组件复制。OpenTerminal 应自己实现轻量消息列表、composer、权限卡和停止按钮。

### 2.3 与终端内 CLI 聊天的区别

| 维度 | 终端内 CLI TUI（当前启动器可做） | 原生 Chat（待迁移） |
|---|---|---|
| UI | xterm 渲染 CLI 自己画的字符界面 | OpenTerminal React 面板渲染消息、输入框、工具状态 |
| 数据 | PTY 字节流 | 结构化 prompt、session update、permission request、usage 等事件 |
| 会话身份 | 需从 CLI hook/transcript 另行采集 | 协议返回 provider session id，可作为恢复锚点 |
| 历史 | CLI 自行 resume/load | 客户端调用 `session/load` 或只读 transcript 投影 |
| 权限 | CLI 自己在 TUI 中询问 | OpenTerminal 必须实现权限请求、选择、超时与取消 |
| 失败回退 | shell 仍可使用 | 可关闭 Chat 或明确转为终端，不能伪造成功消息 |
| 迁移成本 | 已完成 | 新的主进程服务 + IPC + 面板 + 持久化 + 测试 |

## 3. 推荐的 OpenTerminal 目标架构

### 3.1 主进程：唯一协议与凭据边界

建议新增 `src/main/agentChat/`，按职责拆分：

- `service.ts`：会话生命周期、单飞、取消、代次号、超时、关闭与事件广播。
- `process.ts`：CLI 子进程 spawn、stdio 分帧、异常退出、诊断元数据；不记录 prompt 和密钥。
- `protocol.ts`：结构化请求/响应/通知的类型守卫、请求 id 匹配、协议错误处理。
- `providers/`：每家 agent 的能力探测、启动 argv、会话创建/加载、模型与 effort 映射。
- `history.ts`：只保存公开会话引用和必要的缓存索引；provider transcript 仍是历史内容的事实源。
- `permissions.ts`：工具权限请求的 TTL、一次性响应、取消与进程退出后的清理。

渲染层 CSP 当前没有 `connect-src`，继续保持：网络与子进程访问都在主进程。API key 留在各 CLI 配置/系统 keychain 中，公开 IPC 形状只返回 `hasKey/configured` 等状态，不回显秘密。

### 3.2 共享契约与受控 IPC

建议新增零运行时依赖的 `src/shared/agentChat.ts`：

- `AgentChatPublicSession`：公开 session id、agentId、title、cwd、状态、created/updated 时间；没有 env、apiKey、完整命令行。
- `AgentChatEvent`：消息增量、工具调用状态、权限请求、usage、错误、结束；带 `sessionId + generation + sequence`，迟到事件不能污染新会话。
- `AgentChatCapability`：`chat/new/load/cancel/permission` 等能力，不由“CLI 已安装”推导为“支持 Chat”。
- 输入校验：prompt 长度、附件授权 id、cwd、model/effort 白名单；非法事件 fail-closed。

接线文件：`src/shared/ipc.ts`、`src/shared/api.ts`、`src/preload/index.ts`、`src/main/ipc.ts`。事件订阅必须返回注销函数，渲染进程销毁与锁屏逻辑保持现有边界。

### 3.3 渲染层：独立 dockview 面板

建议新增 `AgentChatPanel` 与 `agentChatStore`，注册独立 dockview component，而不是把 Chat 状态塞进 `TerminalView`：

- 消息列表、流式输出、停止/重试、输入框、模型与 cwd 摘要、权限确认条。
- 每个 pane 继续使用 `PanelErrorBoundary`，单面板失败不影响其它终端。
- 聊天面板不注册到终端广播存储，不参与终端自动编号，不把 prompt 传给现有 PTY broadcast。
- 启动器增加「启动聊天」按钮；只有结构化能力真实可用时启用，否则显示原因并保留「启动终端」。
- 主题只消费 `var(--ot-*, 兜底)`；消息代码块优先复用现有主题语义，不引入新的 UI 框架。

`SessionPanelState.kind` 建议显式扩展为 `chat`，同时审计所有 `kind/sessionKind === 'local'` 与 `!== 'ssh'` 分支。不能用 chat 冒充 local，否则会被广播、自动标题、cwd 统计和 PTY 清理误处理。

### 3.4 历史与快照

- `session.json` 只存会话引用：`agentId/providerSessionId/cwd/launchOptions`，不存整段消息、prompt 草稿或秘密。
- 旧快照没有 chat 字段，行为完全不变；非法 chat 元数据只丢弃该字段，不丢整个布局。
- 重启后优先调用 provider 的 `session/load`；不支持 load 时显示“可新建对话/在终端中恢复”，不伪造历史。
- 若需要离线消息缓存，应另立容量、保留期、清除按钮和敏感内容策略；不能把消息正文悄悄写进现有诊断日志。

## 4. 分期迁移建议

### P0：协议与快照地基

- 建立公开契约、能力三态（可用/不可用/未知）、主进程单会话冒烟服务、事件代次与序列号。
- 快照增加可选 chat/launch 元数据并保留 v1 向后兼容；先保证无 id 时行为与今天一致。
- 用假 transport 做离线协议测试，真实 CLI 只作为独立验收，不用假数据宣称 provider 已支持。

### P1：一家智能体的 native Chat 最小闭环

首个切片选择 Kimi：Orac 已给出 `kimi acp`、最低版本、账号目录、权限与会话共享契约，本机版本满足其下限。实施时仍必须完成真实 initialize/能力协商；握手失败就回退终端并显示原因，不能模拟协议或伪造消息。

最小闭环：

1. 从现有非模态启动器选择 agent/model/effort/prompt。
2. 主进程启动结构化客户端，完成 initialize 与 `session/new`。
3. 发送 prompt，按顺序渲染流式回复；支持停止、失败与进程退出。
4. 工具权限必须可见、可拒绝、可超时；未响应时不能默认允许。
5. 保存 provider session id；重启后真实验证 `session/load`，恢复同一会话。
6. 不支持 Chat 的 agent 明确回退「启动终端」，不显示空对话冒充成功。

首批不同时做 `@` 文件、`/` 技能、MCP 管理、多模型市场、富文本编辑、全部 46 家适配。

### P2：CLI TUI 自动续聊

- 复用 `PtyStartup.agentId/model/effort`，为 `SessionPanelState` 增加可选 `launch`。
- 先接入能可靠获得 session id 的 agent；每家独立验证 argv、cwd 和退出语义。
- 恢复失败保留面板布局与 cwd，显示失败原因并回退空 shell。
- native Chat 与 TUI resume 可以指向同一 provider session id，但 UI 与进程生命周期仍分别管理。

### P3：能力扩展

- 按真实协议能力增加 Claude/Codex/OpenCode/Gemini 等 native Chat；每家单独验收 `new/load/cancel/permission`。
- 增加会话列表、重命名、删除、显式“在终端中打开/在 Chat 中打开”。
- 只有在有真实需求时再增加本地消息投影缓存与全文搜索。

### P4：daemon attach/handover（独立立项）

daemon 持有 PTY，Electron 重启后 attach，才能提供“原进程未中断”。Windows 还涉及独立运行时目录、进程/job 生命周期、本机端点 ACL/token、协议版本、history 与升级 handover。它不能由 session id resume 替代；daemon 不可用时仍应回退 P2 resume，最后回退空 shell。

## 5. TUI resume 能力矩阵

以下 argv 已对照 Orac 恢复表与本机 help；**默认自动恢复仍需 session id 采集和真实恢复验收**。

| Agent | 新进程恢复形式 | 建议默认状态 |
|---|---|---|
| Kimi | `kimi --session <id>`，cwd 敏感 | 有明确 id 才自动恢复 |
| Claude | `claude --resume <id>` | 有明确 id 才自动恢复 |
| Codex | `codex resume <id>` | 有明确 id 才自动恢复 |
| OpenCode | `opencode --session <id>` | 有明确 id 才自动恢复 |
| Pi | `pi --session <transcriptPath>` | 必须有 transcript 路径 |
| Gemini | `gemini --resume <id>` | 有明确 id 才自动恢复 |
| MiniMax Code | 本机 help 有 `--session`/`--continue`，Orac 无 resume 分支 | 真实恢复验证前标未验证，不默认自动 |
| Command Code | Orac 不自动恢复；本机参数存在不等于身份链可靠 | 默认 unsupported，可研究用户显式实验恢复 |
| OpenClaw | gateway session key 不等于恢复最近 TUI 对话 | 默认 unsupported |
| 其余启动器目录 agent | 尚未逐家核实 | 不从“CLI 已安装”推导为支持 Chat/resume，逐家探测与验证 |

`--continue`、`resume --last`、`--resume latest` 只是“最近会话”语义。没有锚定 id 时自动使用它们，可能恢复错误目录下的另一会话，或把用户刚结束的会话重新拉起，因此只能作为用户显式操作。

## 6. TUI 续聊的数据与状态机

建议的可选字段（设计稿，尚未实施）：

```ts
interface SessionPanelLaunchMeta {
  agentId: LaunchAgentId
  model?: string
  effort?: string
  providerSessionId?: string
  transcriptPath?: string
  launchCwd: string
  resumeMode: 'session-id' | 'transcript-path' | 'unsupported'
  state: 'active' | 'exited-by-user' | 'ended'
}
```

规则：

- `session.json` 保持 v1，新增字段可选；`src/main/sessionState.ts` 的 `isPanel/sanitize` 必须同步放行并校验长度、字符与 id 形式。
- 不保存 apiKey、env、prompt、工具响应或任意 shell command；resume argv 只能由固定表 + 已校验 id/transcript 生成。
- 只有 `state=active` 且身份完整、agent 支持、cwd 匹配时才自动 resume。
- 用户 `/exit` 后 shell 仍活着，当前 `PTY_EXIT` 只代表外层 shell，不能区分 CLI 是否退出。需要 hook/子进程状态或保守策略；判断不了就不自动恢复。
- 同一面板再次启动另一个 agent 时清理旧 id，避免重启打开上一个会话。
- 应用正常退出/崩溃时的未落盘输出、运行中的工具调用仍可能丢失；文案应写“恢复对话上下文”，不能写“终端从未中断”。

## 7. 工作区记忆的兼容清单

1. 旧版无 launch/chat 字段的快照继续恢复原布局与 cwd。
2. `bootDoneRef` 的写入闸门不变；恢复 Chat 的异步 hydrate 不得提前覆盖快照。
3. dockview `fromJSON` 失败仍走现有快照、回灌与旧会话清理流程。
4. panel id 重写后通过现有 renames 找元数据，不能按数组位置猜测。
5. Chat/launch 的异步事件带 panel/session identity；旧面板迟到的 session id 不得写入新面板。
6. 关闭 Chat 面板只结束对应客户端，不调用 `killPty`；关闭终端仍走现有 PTY 清理。
7. usage/ssh/terminal 模式恢复保持不变；Chat 是 terminal 工作区内的新面板，不新增第四种工作区模式。
8. 不修改 `lastLocalCwd` 的语义；Chat cwd 可以参与本地目录记忆，但不能把远端 SSH cwd 混入。

## 8. 安全与隐私边界

- **凭据**：复用 CLI 自己的登录与配置；公开 IPC 永不返回 apiKey、Cookie、token、env。
- **工具权限**：默认不自动允许；权限请求一次性、带 TTL、可拒绝；进程退出后迟到响应无效。
- **文件访问**：附件和本地文件工具接入现有路径授权思想，不由渲染层任意构造路径让主进程读取。
- **shell 执行**：native Chat 的工具执行与 PTY startup 分开校验；不得把 prompt 当 shell 命令拼接。
- **日志**：诊断只记录 agent、状态码、会话短 id、代次和耗时，不记录消息正文与工具参数。
- **事件**：所有广播都校验目标窗口；会话事件带 generation/sequence，防止旧进程迟到更新。
- **历史**：session id、cwd 也属于用户数据；损坏输入严格 sanitize，正文缓存若以后增加必须可清除并有保留上限。
- **锁屏**：锁定后 Chat 内容与权限确认同样被现有不透明遮罩覆盖，后台事件不得绕过锁屏弹出交互。

## 9. 验收矩阵

| 场景 | 必须观察到的结果 |
|---|---|
| 旧快照升级 | 布局、mode、cwd、`lastLocalCwd` 与空 shell 行为不变 |
| 启动 native Chat | 真实 initialize/new/prompt/update 完成，消息顺序正确，无额外回车 |
| 连续新建/取消 | 无重复进程；取消后迟到事件不进入新会话 |
| 权限允许/拒绝/超时 | 三种结果都传回同一请求；超时和拒绝不执行工具 |
| CLI 崩溃/协议畸形 | 面板显示错误并可重试，其它 pane 不受影响，不伪造 assistant 消息 |
| Chat 重启恢复 | 用同一 provider id load，历史来自真实 provider/transcript |
| 不支持 load | 明确提示，可新建或转终端，不显示假历史 |
| TUI 指定 id resume | Kimi/Claude/Codex/OpenCode/Pi/Gemini 在实施验收时分别回到指定对话，不是最近另一对话 |
| 无 id/cwd 不匹配 | 不自动 resume；保留布局/cwd 并提示 |
| 用户已退出 CLI | 重启不自动复活已结束会话 |
| OpenClaw/Command Code | 默认不自动恢复，不生成伪 id |
| 秘密与日志检查 | 快照、公开 IPC、日志和仓库 diff 中均无 apiKey/prompt 泄漏 |
| daemon 不可用 | 若未来接 daemon，attach 失败后走 resume，再失败走空 shell |

建议离线测试至少覆盖：协议分帧与乱序、代次/序列、能力协商、权限状态机、快照 sanitize、resume argv、cwd 约束、迟到事件、错误脱敏。真实 GUI/CLI 验收不能用这些单元测试替代。

## 10. 本轮范围

2026-12-17 已落地：启动器非模态交互、Windows 无补回车启动及重复点击保护。

2026-12-18 已落地（分支 `Dev_20261216`，未提交）：Kimi 原生 Chat 最小闭环——`src/shared/agentChat.ts` 契约、`src/main/agentChat/` ACP 服务（幂等 open、事件回放带 `firstSeq`、权限/提问 TTL、能力探测）、渲染层 `AgentChatPanel`（与终端同标签栏）、启动器「启动终端 / 启动聊天」双按钮与聊天状态、`providerSessionId` 持久化与重启 `session/load` 恢复、Orac 风格标签栏。离线测试 68 → 71 个（`agent-chat-acp` / `agent-chat-service` / `agent-chat-view`）。

仍未实施：其它智能体的 native Chat、session id 自动采集、TUI 自动续聊、daemon。

验收记录（真实 CLI）：
- 启动器空白态只有「启动终端 Ctrl+↵」；Kimi 行探测为「支持聊天」后出现「启动聊天 ↵」、模型 `provider/model` 副文本、思考强度条、提示词框。
- 带提示词启动聊天 → 标签「Kimi 聊天」、模型/思考/模式选择器、用户气泡 → 助手回复、上下文用量。
- Default 模式下 `echo` 工具调用完成并回到回复；Write 触发 `session/request_permission`（`approve_once / approve_always / reject`）。
- 关闭标签页 → `kimi acp` 子进程终止；重启 dev → 面板随布局恢复、自动 `session/load`、历史（用户 + 助手）回放。
- 验收中发现并修复：回放 0 起 seq 与实时 1 起 seq 交错丢事件（恢复后助手回复消失）、回合中状态不发 `streaming`、工具标题被无 title 的更新帧覆盖成内部 id、Reject 按钮被画成主按钮、启动器左栏名称被聊天状态文字挤成省略号。

## 11. 证据索引

### OpenTerminal

- `src/main/sessionState.ts`：快照 sanitize 与 v1 白名单。
- `src/shared/ipc.ts`：`PtyStartup`、`PtyCreateOptions`、`SessionPanelState`。
- `src/renderer/src/workspace/Workspace.tsx`：创建、恢复、快照、boot 与面板生命周期。
- `src/main/pty.ts`：本次 startup、内存 replay 与 PTY 生命周期。
- `src/renderer/src/workspace/TerminalPanel.tsx`：现有终端面板和 PanelErrorBoundary。
- `src/renderer/index.html`：渲染层 CSP 无 connect-src。
- `docs/RESEARCH-2026-12-16-new-terminal-launcher.md`：本轮启动器实现和 daemon 前期调研。

### Orac

- `src/renderer/src/lib/agent-session/launch/new-tab/launch-agent-in-new-tab-structured-route.ts`：原生 Chat 入口。
- `src/shared/agent-launch/permissions/agent-chat-permission-support.ts`：25 家 native Chat 注册与权限模式。
- `src/main/kimi/kimi-acp-launch-spec.ts`：Kimi ACP 启动、版本、账号目录和共享会话 id。
- `src/main/acp/transport/acp-json-rpc-peer.ts`：NDJSON JSON-RPC 传输与容量/生命周期。
- `src/main/acp/acp-dialects/kimi-dialect.ts`：Kimi 空 thought、Bash、busy、审批与 form 方言。
- `src/renderer/src/components/native-chat/NativeChatStructuredSession.tsx`：完整 React Chat 页面及其不可单件复制的依赖边界。
- `src/shared/native-chat/native-chat-types.ts`：native Chat 会话投影与 provider session id。
- `src/shared/agent-session/lifecycle/agent-session-record.ts`：结构化会话持久身份。
- `src/shared/workspace-session/workspace-session-sleeping-agents.ts`：TUI sleeping agent 记录。
- `src/shared/agent-launch/startup/agent-resume-argv.ts`：逐家 resume argv。
- `src/shared/agent-launch/startup/tui-agent-resume-startup.ts`：恢复启动计划。
- `src/renderer/src/lib/agent-session/resume/sleeping-agent-session-launch.ts`：重启恢复执行。
- `src/main/daemon/history/restoration/terminal-history-cold-restore-info.ts`：scrollback 冷恢复。
- `src/main/daemon/launch/daemon-live-handover.ts`：daemon 升级接管。
