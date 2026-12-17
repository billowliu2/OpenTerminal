# 新建终端启动器调研（参考 Orac AgentLaunchPicker）

> 状态：**P0 + P3a + 非模态/无回车修订已实现，并通过自动化与 dev GUI 验收（2026-12-17）；打包版与完整重启矩阵待补，见 §14/§15**
> 日期：2026-12-16（第三轮补充完整）；2026-12-17（完整智能体目录与实施修正）
> 参考对象：`D:/Orac`（截图来源；以 Orac 源码为准）
> 已确认决策：**只做「启动终端」，不做「启动聊天」；尽量不引入新依赖；现有工作区/会话记忆必须完整保留。**
> 本轮新增：实测本机 CLI 参数、Windows 下 node-pty 启动行为、Orac「更新不中断会话」的 terminal daemon 机制、默认决策表、代码级实现细节、测试矩阵、工作量与风险登记表。
> **2026-12-17 修订**：智能体不再按本机已装的 8 家裁剪；以 Orac 当前 47 个 TUI 条目为准，纳入 46 个独立 CLI，只有 Orac 专有的 `claude-agent-teams` 排除。启动写入失败统一为 kill + 清理 + 抛错；记住上次选择纳入本轮；P3a 按 OpenTerminal 的真实更新链实现为手动安装前二次确认。
> **自检补充见 §10**：列出第一版方案遗漏的启动器架构、面板落位、CLI 解析、配置型 CLI、逃生入口等 30 项及处理结论。
> 建议审核顺序：§0 摘要 → §9 默认决策 → §5 设计（5.2/5.5/5.8/5.9）→ §10.2 测试 → §6 更新专题 → §11/§12 估算与风险。

---

## 0. 结论摘要（先看这里）

1. **Orac 启动 CLI 的真实方式**：先创建 shell 终端，等 shell 就绪后再把 `launchCommand` 写入 PTY；不是直接 spawn CLI。CLI 退出后 shell 仍在，面板生命周期与普通终端一致。
2. **本机实测与后续修订**：两条启动路都技术可行。初版采用 shell + 立即写入；针对用户反馈的额外回车与启动流畅性，现改为 **Windows 默认 PowerShell/cmd 通过 shell argv 直接执行结构化 startup**，不再模拟输入；显式自定义 shellArgs 与 POSIX 仍保留写入路径。CLI 退出后 shell 均保留，详见 §15。
3. **CLI 参数已逐家核实**（本机安装版本）：Kimi 只有 `-m/--model`、无 effort；Claude 有 `--model` + `--effort low|medium|high|xhigh|max`；Codex 有 `-m/--model`、effort 走 `-c model_reasoning_effort=...`；OpenCode 是 `-m provider/model`；Pi 是 `--model provider/id` + `--thinking`；Command Code 有 `-m/--effort`；mcode（MiniMax Code）**没有** model/effort 命令行参数。
4. **模型来源**：Orac 对 Claude/Codex 用 CLI 探测 + 静态种子；OpenCode/Pi 依赖 provider 列表；Kimi 在 Orac 的新标签选择器里没有模型目录（只有 CLI 默认/配置）。OpenTerminal 可复用 P5 的 kimi/mcode/opencode 配置读取作为模型来源。
5. **「更新不影响对话框」**：Orac 靠独立 terminal daemon + Rust PTY host 持有 PTY，Electron 升级/重启后重新 attach；Windows 把运行时复制到 `%LOCALAPPDATA%` 躲过安装目录覆盖；升级时 live handover 迁移活会话；进程内未托管会话则暂缓自动安装。OpenTerminal 当前 PTY 全在 Electron 主进程，更新必杀会话，这是独立的大工程（建议单列 P3）。
6. **工作区记忆**：`session.json` 只存布局 + 每面板 cwd + 模式 + `lastLocalCwd`，不存活进程。启动器改造必须继续走 `createSession(cwd)` → `addPanel`，boot 兜底不弹启动器，启动器状态不进快照。
7. **启动器架构（自检补充）**：`createTabActions` 是模块级函数、渲染在 dockview 的独立 slot 里，拿不到 Workspace 的 `addTerminal`；必须用一个模块级 zustand store + 单例启动器承接请求，并把落位（`referenceGroup` / `referencePanel + direction`）作为参数传回 `addTerminal`。初版的居中 Modal 已按后续反馈改为**入口锚定的非模态面板**：store 只保存序列化 rect，没有遮罩或焦点陷阱，Esc/外部点击关闭，详见 §15。
8. **面板标题（自检补充）**：智能体启动的面板标题应设为智能体名（P0 不带模型），不能用 `nextTerminalTitle` 的自动编号；`retitleAutoTitles` 只改写自动编号标题，非自动标题会保留（`src/shared/terminalTitle.ts:128-139`）。
9. **CLI 解析（自检补充）**：打包版 GUI 进程的 PATH 可能与终端不同；检测要覆盖 P5 已知目录（kimi `~/.kimi-code/bin`、npm `%APPDATA%\npm`、mcode `~/.minimax-code`），解析到绝对路径时按 shell 用 `& '...'`（PowerShell）/ `'...'`（bash）/ `"..."`（cmd）调用，不能假设命令名一定在 PATH。
10. **配置型 CLI（自检补充）**：mcode 没有 model/effort 命令行参数、Kimi 没有 effort 参数；启动器不能假装能设置它们，更不能为了「选模型」偷偷改写用户配置文件。应显示「使用配置文件默认值」并提供 P5 配置页入口。

---

## 1. 需求与参考界面

用户希望「新建终端」时参考 Orac 的界面：点击新建后先弹出启动选择器，选定智能体（CLI）、模型、推理力度和可选首条提示词，再创建终端。

截图（Orac）元素拆解：

| 区域 | 内容 | 本次取舍 |
|---|---|---|
| 左栏 | 智能体列表：图标 + 名称 + 可用状态 | 保留；状态简化为「已安装 / 未安装」 |
| 右侧顶部 | 模型搜索框 | 保留 |
| 右侧列表 | 模型列表（勾选当前项） | 保留 |
| 右侧中部 | 推理力度：默认 / 关闭 / Low / Medium / High / XHigh / Max | 按模型声明渲染；无档位则隐藏 |
| 右侧下部 | 首条提示词输入（`@` 文件、`/` 技能） | P0 只做纯文本；`@`/`/` 不做 |
| 底部按钮 | 启动终端（次）+ 启动聊天（主） | **只保留「启动终端」** |
| 底部入口 | 「代理设置…」= Orac 的智能体启动默认配置 | 对应 OpenTerminal P5 智能体配置页；P0 可省略 |

---

## 2. Orac 参考实现（已核实）

### 2.1 文件索引

- 选择器组件：`D:/Orac/src/renderer/src/components/agent/`
  - `AgentLaunchPicker.tsx`、`AgentLaunchPickerMenu.tsx`、`AgentLaunchPickerDropdown.tsx`、`AgentLaunchPickerMenuRow.tsx`
  - `AgentPickerAgentRail.tsx`（左栏）、`agent-picker-search-rows.tsx`（搜索）、`AgentLaunchEffortColumn.tsx`（力度）
  - `AgentLaunchPromptComposer.tsx`（提示词）、`AgentLaunchSetupFooter.tsx`（按钮与快捷键）
  - `launch-menu/new-tab-agent-menu-model.ts`、`launch-menu/use-tab-agent-menu-launch.ts`
  - `launch-menu/OpenAgentSettingsMenuItem.tsx`：打开「设置 › 智能体」页（截图底部入口）
- 纯逻辑：`D:/Orac/src/shared/agent-launch/`
  - `catalog/tui-agent.ts`（约 44 个 CLI）、`catalog/tui-agent-config.ts`（`detectCmd`/`launchCmd`/`promptInjectionMode`/`argvPromptSeparator`）
  - `picker/agent-launch-picker.ts`（`AgentPickerEntry`/`AgentPickerDraft`/`AgentPickerSurface`）
  - `startup/tui-agent-launch-command.ts`（`resolveAgentLaunchCommand`）
  - `startup/tui-agent-startup.ts`（启动计划：命令 + followup 提示词）
- 模型与参数目录：`D:/Orac/src/shared/agent-session/options/`
  - `catalog-providers/agent-session-option-catalog-claude-codex.ts`（Claude/Codex 模型与 effort → argv）
  - `catalog-providers/agent-session-option-catalog-opencode.ts`、`...-pi.ts`
  - `model-catalog/claude-model-list-probe.ts`（Claude `list_models` 探测）
  - `model-catalog/agent-model-catalog-ownership.ts`（各 agent 的目录所有权/过期策略）
- 启动命令写入终端：`D:/Orac/src/main/daemon/terminal-host/terminal-host-session-publish.ts`、`src/shared/shell/launch/startup-command-submission.ts`
- 会话持久化：`src/renderer/src/app-shell/storage/use-app-session-persistence.ts`

### 2.2 交互与状态模型

- `AgentPickerEntry`：`agent`、`label`、`surfaces`（`chat`/`terminal`）、`defaultSurface`、模型目录 `catalog`、`terminal`/`structured` 专属选项、`rows`（宿主状态）。
- `AgentPickerDraft`：`{ agent, surface, choices, prompt? }`；`choices` 含 `model`、`options.effort`。
- 按钮顺序 `agentPickerButtonOrder()`：非默认界面在前、默认界面在后（主按钮填充色在右）。截图里「启动终端」在左（outline）、「启动聊天」在右（填充），与源码一致。
- 空白终端是一个 `AgentPickerChoice`（`onSelectBlankTerminal`），与智能体并列；搜索时空白终端也参与匹配。
- 截图底部「代理设置…」实际是 `OpenAgentSettingsMenuItem` → 打开 Settings › Agents（智能体默认模型/参数/权限），**不是网络代理**。
- 聊天可用性状态（「此主机不支持聊天」「无法检查聊天可用性」）与 chat surface 绑定；本次只做终端，可全部省略。

### 2.3 启动命令如何真正进入终端（关键核实）

Orac 的启动链路：

1. 渲染层 `launchAgentInNewTabWithOutcome` 生成启动计划（`AgentStartupPlan`：`launchCommand`、`expectedProcess`、`followupPrompt`、`env`、`startupCommandDelivery`）。
2. 主进程 `terminal-create.ts` 把 `command` 放进 spawn options，`commandDelivery: 'provider'`。
3. **先 spawn shell**（Windows 默认 PowerShell，POSIX 默认用户 shell），不是直接 spawn CLI。
4. shell 就绪后，`terminal-host-session-publish.ts` 调 `buildStartupCommandSubmission()`：
   - 单行命令：`command + '\r'`；
   - 多行命令： bracketed paste（`ESC[200~ ... ESC[201~`）+ `\r`，避免 interior newline 提前执行；
   - 含 C0/DEL 控制字节的命令拒绝走 typed 路径；
   - `TYPED_STARTUP_LINE_PROMPT_BUDGET_BYTES = 512`（单行长度上限）。
5. 部分场景命令通过 shell args 交付（`startupCommandDeliveredInShellArgs`），否则一律 typed；Windows 有 ConPTY startup input reader 与 shell-ready barrier（bash/zsh wrapper、OSC 133 标记）来决定何时写。
6. CLI 退出后 shell 仍在，终端面板继续可用。

Orac 跨平台文档明确写着：`--shell` 决定终端是什么 shell；`--command` 是「typed into whatever shell the host spawned」。这解释了为什么 Orac 需要那么多 shell-ready 检测——它是在往一个已启动的 shell 里打字，而不是直接执行 CLI。

### 2.4 模型/力度目录来源（已核实）

- **Claude**：静态种子目录（`CLAUDE_SESSION_OPTION_CATALOG`，`fable`/`opus`/`sonnet`/`haiku` 等）+ CLI 探测 `list_models`（`claude -p --input-format stream-json --output-format stream-json --verbose`，stdin 发 `control_request/list_models`），探测结果合并/覆盖种子；每个模型带 `effortLevels`。
- **Codex**：静态种子（`gpt-5.6-sol` 等）+ 账户/配置模型列表；effort 选项 `low/medium/high/xhigh/max/ultra/persistent`，按模型 ceiling 裁剪。
- **OpenCode**：目录 `models: []`，模型来自 provider 列表；只有 `modelApply`（`-m/--model provider/model`），无 effort 目录（variant 在模型配置里）。
- **Pi**：目录 `models: []`，模型 id 必须是精确 `provider/id`；effort 走 `--thinking <level>`（`off/minimal/low/medium/high/xhigh/max`）。
- **Kimi**：`CATALOGS` 里没有 kimi 条目；`usesModelSpecificAcpEfforts` 包含 kimi（ACP 会话里按模型给 effort），但新标签终端选择器没有 Kimi 模型目录，只能用 CLI 默认模型/配置。
- **Command Code / Grok / Copilot / OpenClaw / mcode**：Orac 有各自配置或目录；本次先按需取最小集。

### 2.5 本机 CLI 参数实测（2026-12-16，安装版本）

| CLI | 版本 | 模型参数 | 力度参数 | 交互提示词 | 备注 |
|---|---|---|---|---|---|
| Kimi Code (`kimi`) | 2.10.1 | `-m, --model <model>` | 无 | 无位置参数；`-p/--prompt` 是**非交互**模式，不能用于交互启动 | effort 只能配置文件；Orac 用 `stdin-after-start` 打字 |
| Claude Code (`claude`) | 2.1.346 | `--model <model\|alias>` | `--effort low\|medium\|high\|xhigh\|max` | 位置参数（Orac 用 `--` 分隔） | 别名 `opus`/`sonnet`/`fable` 可用 |
| Codex (`codex`) | 0.177.4 | `-m, --model <MODEL>` | 无 `--reasoning-effort`；用 `-c model_reasoning_effort=<level>` | 位置参数（Orac 用 `--`） | 也有 `-c model=...` |
| OpenCode (`opencode`) | 1.18.5 | `-m, --model provider/model` | 无（variant 在模型配置） | `--prompt <prompt>` | `opencode models [provider]` 可列模型 |
| Pi (`pi`) | 1.6.1 | `--model provider/id[:thinking]` | `--thinking off\|minimal\|low\|medium\|high\|xhigh\|max` | `--` 后位置参数 | `--list-models` 可列模型 |
| Command Code (`command-code`) | 1.69.0 | `-m, --model <model>` | `--effort <level>` | 位置参数（`cmd "message"`） | `--list-models` 可列模型；`-t/--trust` 跳过首次信任 |
| MiniMax Code (`mcode`) | 本机已安装 | **无** | **无** | 位置参数 | 模型/力度只能配置文件（P5 的 mcodeConfig） |
| OpenClaw (`openclaw`) | 本机已安装 | 未核实 | 未核实 | 未核实 | Orac 用 `stdin-after-start` |

> 版本会变：实现时建议「静态种子 + 运行时 `--help`/列表探测」或至少把参数表做成可配置数据，不要把某版本 help 当永久契约。

---

## 3. OpenTerminal 现状（已核实）

### 3.1 新建终端的全部入口

| 入口 | 位置 | 当前行为 |
|---|---|---|
| 空态「新建终端」按钮 | `src/renderer/src/workspace/Workspace.tsx:1336-1349` → `handleNewTerminal`（`:879`） | `addTerminal()` |
| IconRail「＋」 | `Workspace.tsx:1573`（`onNewTerminal={handleRailNewTerminal}` 在 `:1306`）→ `:885` | terminal 模式 `addTerminal()`；ssh 模式提示 |
| 布局菜单「水平/垂直分屏」 | `Workspace.tsx:1286-1294` → `handleSplit`（`:894`） | terminal 模式 `addTerminal(direction)`；ssh 模式复制 SSH 面板 |
| 每组标签栏右侧「＋」 | `Workspace.tsx:264-300` 的 `createTabActions` → `handleAdd`（`:277-296`） | **直接** `window.api.createPty()` + `setSessionCwd` + `addPanel`（无 cwd 继承） |
| 启动兜底 | `Workspace.tsx:659` | 无恢复数据时 `addTerminal()` |

### 3.2 PTY 创建、写入与实测

- `src/main/pty.ts:246` `createPty(opts, owner)`：
  - `shell = opts.shell ?? defaultShell()`（win32 默认 `powershell.exe`）
  - `cwd = existingDir(opts.cwd) ?? homedir()`（`:252`）
  - shell integration（可选）追加 adapter args（`:283-288`）
  - `spawn(shell, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd, env })`（`:290`）
- `PtyCreateOptions`（`src/shared/ipc.ts:254-261`）：只有 `cwd/shell/shellArgs/env`，**没有启动命令字段**。
- 渲染层可 `window.api.writePty(id, data)`（`src/preload/index.ts:38`）；`createPty` 在 `src/shared/api.ts:72`、`src/preload/index.ts:34`、`src/main/ipc.ts:337`。
- **实测 1（直接 spawn CLI shim）**：用项目内 `@lydell/node-pty` 直接 spawn `claude.cmd --version` / `codex.cmd --version` / `opencode.cmd --version` / `pi.cmd --version` / `kimi.exe --version`，全部正常输出并退出码 0。Windows 下 `.cmd` shim 可直接作为 PTY 进程启动。
- **实测 2（shell + 立即写入）**：spawn `powershell.exe -NoLogo` 后立即 `write('echo OT_STARTUP_TEST\r')`，命令正常回显并执行；延迟 300ms/1000ms 也正常。ConPTY 会缓冲早期输入。
- 结论：两种启动方式都可行；差别在「CLI 退出后面板是否保留 shell」。

### 3.3 P5 可复用能力

- `src/shared/usage/agentConfig.ts`：`AgentId = 'kimi' | 'mcode' | 'opencode'`（`:13`）、`AGENT_IDS`（`:16`）、`AgentModel`（含 `supportEfforts`）、`AgentConfigPayload.cliAvailable`（`:192`）。
- `src/main/usage/agentConfigPaths.ts`：`AgentLocation { configPath, dataDir, candidates, cliPaths }`（`:22-33`）、`findOnPath`（`:159`）、kimi/opencode/mcode 路径探测（约 `:197`、`:214`、`:225`）；可注入 `env/homeDir/platform/pathEnv` 做纯测试。
- `src/main/usage/agentConfigService.ts`：读写配置、`listModels`、`testModel`；IPC `AGENT_CONFIG_*`（`src/main/ipc.ts:504-560`）。
- UI：`src/renderer/src/usage/AgentsView.tsx`（套餐工作区 `agents` 标签页）。
- 命名注意：OpenTerminal 的 `mcode` = MiniMax Code；Orac 另有 `mimo-code`（CLI `mimo`，小米 MiMo Code），不要混用。

### 3.4 差距

- 无智能体/模型/力度选择界面；新建终端立即产生空白 shell。
- 标签栏「＋」与其它入口不一致：不继承 cwd，且直接 `createPty()`。
- 没有原生聊天会话层（只做「启动终端」是合理范围）。

---

## 4. 硬约束：工作区 / 会话记忆必须保留

> 用户特别强调：**现有工作区记忆功能不能丢失**。以下是当前记忆链路，改造不得破坏。

### 4.1 现有机制

- 主进程：`src/main/sessionState.ts` 写 `<userData>/session.json`（`snapshotPath` `:20`）；`sanitize()` 只接受 `version: 1`、`mode`（`terminal|ssh|usage`）、可选 `layouts.terminal/layouts.ssh`、`panels`（`panelId/title/kind/cwd?/connectionId?/hostLabel?`，上限 64）、`lastLocalCwd?`；`panels` 为空且无布局且 `mode !== 'usage'` 时返回 `null`；保存重写 `savedAt`。
- 渲染层（`Workspace.tsx:383` 起）：
  - `buildSnapshot`（`:393-419`）：两个 dockview `toJSON()`、`mode`、`panels`（含 `getSessionCwd(sessionId)`）、`lastLocalCwd`。
  - `scheduleSave`（`:421-433`）：`bootDoneRef` 未置位前绝不写；500ms 防抖后 `window.api.saveSessionState`。
  - 触发：`onDidLayoutChange` / `onDidAddPanel`（`:553-568`）、`onSessionCwdChange` 与 `workspaceModeStore` 订阅（`:616-628`）。
  - 启动恢复（`:633-668`）：等 `terminalReady && settingsHydrated`；`restoreSession !== false` 时 `getSessionState` → `restoreFromSnapshot`（`:1051`）；无快照/失败则 `addTerminal()`；`finally { bootDoneRef.current = true; scheduleSave() }`。
  - `restoreFromSnapshot` 恢复 `lastLocalCwdRef`（`:1089`）与每个面板 cwd。
  - 设置项 `restoreSession`：`src/shared/settings.ts:311`，默认 `true`（`:654`）。
- cwd 记忆：`src/renderer/src/workspace/sessionCwdStore.ts`；`createSession` 立即 `setSessionCwd(result.id, result.cwd)`。
- 布局模板（`src/main/layouts.ts`）与 `session.json` 是两套，互不影响。

### 4.2 改造必须遵守的清单

1. 所有新建终端（空白/智能体）**仍走 `createSession(cwd)` → `addPanel`**，保持 `setSessionCwd`、`panelId()`、`nextTerminalTitle` 行为，自动接入现有 `onDidAddPanel → scheduleSave`。
2. cwd 继承保持：`getSessionCwd(activePanel) ?? lastLocalCwdRef.current`；顺手统一标签栏「＋」路径。
3. boot 兜底（`:659`）**不弹启动器**，直接创建普通终端。
4. 启动器 UI 状态（搜索词、上次选择）不进 `session.json`；最多 localStorage / settings。
5. 若以后在快照记录启动元数据，只能加**可选字段**并同步 `isPanel`/`sanitize`，旧 v1 快照必须可读；P0 不加。
6. 不改 `restoreSession` 默认值、语义、读取时机；不调整 `bootDoneRef` 时序。
7. 智能体启动后 CLI 退出、面板保留、cwd 记忆不受影响；面板关闭仍走 `killSession`。

---

## 5. 建议设计（初版调研；实际行为以 §15 的后续修订为准）

### 5.1 原则

- **零新依赖**：antd（`Popover`/`Modal`/`Input`/`Button`/`Tooltip`）、`@ant-design/icons`、手写 CSS；不引入 cmdk/radix/lucide。
- **纯逻辑共享层**：`src/shared/agentLaunch.ts` 零运行时 import，`tests/agent-launch.mjs` 用 Node 原生类型剥离直连。
- **只做终端**：不出现「启动聊天」，不做聊天可用性状态。
- **所有入口统一**：新建按钮、IconRail＋、标签栏＋、分屏菜单都先打开同一个启动器；「空白终端」行为与当前 `addTerminal` 完全一致。

### 5.2 启动方式（初版方案，已由 §15 修订）

**方案 B（推荐，Orac 同款）**：创建普通 shell PTY，然后把启动命令写入终端。

- 实现：给 `PtyCreateOptions` 增加可选 **结构化** `startup?: { executable: string; args: string[] }`；`createPty` 在 `spawn` 后立即用共享纯函数 `buildStartupCommand(startup, shell, platform)` 生成命令并 `pty.write(command + '\r')`。渲染层只传「可执行文件 + 参数数组」，**不传原始 shell 字符串**，避免提示词/模型名被当成 shell 语法注入。
- 依据：本机实测 PowerShell 立即写入可用；ConPTY 会缓冲早期输入；CLI 退出后 shell 保留，符合「终端」语义；与 Orac 的 typed command 一致。
- **补充实测（自检）**：不只是裸 PowerShell——
  - PowerShell + shell integration adapter 参数（`-NoLogo -NoExit -Command <prompt wrapper>`）后立即 `echo` 正常；
  - `cmd.exe /K "prompt ..."` 后立即 `echo` 正常；
  - Git Bash `bash.exe --login -i` 后立即 `echo` 正常；
  - PowerShell 里立即写 `claude --version` 正常输出 `2.1.346 (Claude Code)`。
  结论：默认 Windows shell、cmd、Git Bash 三种常见环境下「spawn 后立即写入」都可行；仍需在打包版验证。
- **写入位置**：建议在主进程 `createPty` 内 `spawn` 后直接 `pty.write`，而不是渲染层 `writePty`：避免 IPC 时序与面板订阅竞争，也让 `startup` 成为会话创建的一部分（未来 daemon 化时只需换 provider）。
- **首屏不丢输出（已核实）**：`TerminalView` 先拉 `getSessionReplay` 再消费 live data（`src/renderer/src/terminal/TerminalView.tsx:1548-1587`），所以启动命令在面板挂载前产生的输出会进 replay 缓冲，不会丢。
- **CLI 路径解析**：打包版 GUI 进程的 PATH 可能与用户终端不同（尤其 `~/.kimi-code/bin` 这类非 PATH 安装）。检测应同时查 PATH 与 P5 已知目录；若拿到绝对路径，启动命令按 shell 加调用符：
  - PowerShell：`& 'C:\path\cli.cmd' --model x`
  - cmd：`"C:\path\cli.cmd" --model x`
  - bash：`'C:/path/cli' --model x`
  或把检测到的目录前置到该 PTY 的 `env.PATH` 后仍用命令名（副作用是改变该 shell 的 PATH，需取舍）。
- 风险：重 profile PowerShell、非默认 shell、多行提示词的转义与时机需逐一验证；命令含控制字符、超长行要拒绝或降级；shell integration 与启动命令同时存在时不能互相污染（startup 走 PTY 写入，不改 shell args）。
- 备选 A（不推荐）：`createPty({ shell: cliPath, shellArgs })` 直接 spawn CLI。实测可行，但 CLI 退出即面板结束，且与 Orac 行为不一致；仅当用户明确要「CLI 即终端」时采用。

### 5.3 共享层 `src/shared/agentLaunch.ts`（建议契约）

```ts
export const LAUNCH_AGENT_IDS = [
  'claude', 'openclaude', 'codex', 'antigravity', 'grok', 'copilot',
  'opencode2', 'opencode', 'mimo-code', 'minimax-code', 'ante', 'trae',
  'muse', 'dsh', 'reasonix', 'qoder', 'qoder-cn', 'zcode', 'pi', 'omp',
  'prime-agent', 'gemini', 'aider', 'goose', 'amp', 'kilo', 'kiro',
  'crush', 'aug', 'autohand', 'cline', 'codebuff', 'freebuff',
  'command-code', 'continue', 'cursor', 'droid', 'kimi', 'mistral-vibe',
  'qwen-code', 'rovo', 'hermes', 'devin', 'openclaw', 'codebuddy', 'jcode'
] as const // 恰好 46 家；完整命令表见 §5.8
export type LaunchAgentId = (typeof LAUNCH_AGENT_IDS)[number]

export interface LaunchModel {
  id: string          // CLI 接受的 model 值
  label: string
  efforts: string[]   // 该模型支持的力度；空 = 隐藏力度行
}

/** 参数写法：flag 直接跟值；config 用 `-c key=value`（Codex 的 model/effort）。 */
export type LaunchArg =
  | { kind: 'flag'; flag: string }
  | { kind: 'config'; flag: string; key: string }
  | { kind: 'none' }

export interface LaunchAgentSpec {
  id: LaunchAgentId
  label: string
  commands: string[]             // PATH/安装目录探测候选
  models: LaunchModel[]          // P0 接 P5 配置/静态种子；P1 接 CLI 探测
  modelSource: 'static' | 'p5-config' | 'probe' | 'none'
  defaultModel?: string
  defaultArgs?: string[]         // 例如 command-code 的 --trust
  modelArg: LaunchArg
  effortArg: LaunchArg
  promptMode: 'argv' | 'after-start' | 'none'
  argvPromptSeparator?: string   // 例如 '--'
  promptFlag?: string            // 例如 opencode 的 '--prompt'
}

/** 结构化启动参数；渲染层永远不拼 shell 字符串。 */
export interface LaunchStartup {
  executable: string
  args: string[]
}

export function buildLaunchArgs(spec, { model, effort, prompt, platform }): string[]
export function buildStartupCommand(startup: LaunchStartup, shell, platform): string
export function filterLaunchModels(models, query): LaunchModel[]
```

- `buildStartupCommand` 负责 shell 引号/转义：Windows PowerShell、cmd、POSIX bash/zsh 分别处理；多行提示词转成 bracketed paste 或拒绝。
- `promptMode` 分档：
  - `argv`：Claude / Codex / OpenCode / Pi / Command Code / mcode（位置参数或 `--prompt`）。
  - `after-start`：Kimi / OpenClaw（Orac 用 `stdin-after-start`；P0 可先隐藏提示词输入框，P1 再做就绪检测后写入）。
  - `none`：不支持。
- 参数映射（按本机 help 核实）：
  - Kimi：`modelArg: { kind: 'flag', flag: '-m' }`，`effortArg: { kind: 'none' }`；模型来自 P5 kimi 配置或静态别名。
  - Claude：`--model`、`--effort`（`low|medium|high|xhigh|max`）。
  - Codex：`modelArg: { kind: 'config', flag: '-c', key: 'model' }` 或 `-m`；`effortArg: { kind: 'config', flag: '-c', key: 'model_reasoning_effort' }`（本机 help 无 `--reasoning-effort`）。
  - OpenCode：`-m provider/model`，`effortArg: none`（variant 在模型配置里）。
  - Pi：`--model provider/id`，`--thinking <level>`。
  - Command Code：`-m`、`--effort`。
  - mcode：`modelArg: none`、`effortArg: none`——模型/力度只能配置文件，UI 显示「使用配置文件默认值」并给 P5 入口，**不得**为选模型改写配置。
- 提示词单行/长度/控制字符：P0 只接受单行、≤8KB、无 C0/DEL；多行与 ESC 一律拒绝并提示。

### 5.4 检测与 IPC

- 复用 `agentConfigPaths.ts` 的 `findOnPath` 思路，新增主进程 `agentLaunchDetect`（或扩展 P5 IPC）：对每个 spec 的 `commands` 做 PATH/常见目录探测，返回 `{ id, state, commandPath?, variant }`。
- **检测状态三态（自检补充）**：`installed` / `not-installed` / `unknown`。探测失败、超时、权限错误必须是 `unknown`，**不能显示成「未安装」**——否则会让用户误以为要重装。UI 对 `unknown` 显示「无法检测」+ 重试。
- **打包版 PATH（自检补充）**：GUI 进程的 PATH 可能与用户终端不同；npm 全局目录（`%APPDATA%\npm`）通常在用户 PATH，但 kimi 的 `~/.kimi-code/bin`、mcode 的 `~/.minimax-code` 未必。检测必须覆盖 P5 已知目录；若只找到绝对路径，启动命令按 §5.2 的 shell 调用符写。
- 缓存：探测结果按进程缓存（如 30–60s TTL），避免每次打开启动器都扫 PATH；CLI 安装/升级后由用户手动刷新或重启应用。
- 纯函数可注入 `env/homeDir/platform/pathEnv` 测试；kimi/mcode/opencode 直接复用 P5 探测结果（`cliAvailable`/`cliPaths`）。
- 新增 IPC 同步：`src/shared/ipc.ts` 枚举、`src/main/ipc.ts` handler（走统一 sender 校验）、`src/preload/index.ts`、`src/shared/api.ts`、渲染层 stub `src/renderer/src/main.tsx`；`tests/.ipc-channels.cjs` 是构建产物，注意重建。

### 5.5 界面组件与交互（初版方案，非模态修订见 §15）

**架构（关键）**：`createTabActions` 是 `Workspace.tsx` 的模块级函数，渲染在 dockview 的独立 header slot 里，**拿不到 `Workspace` 的 `addTerminal`**。因此不能用「把 launcher 作为子组件传进去」的方式。方案：

- 新增 `src/renderer/src/workspace/newTerminalLauncherStore.ts`（zustand，模块级单例）：
  ```ts
  type NewTerminalPlacement =
    | { kind: 'group'; groupId: string }                     // 标签栏「＋」：当前组内
    | { kind: 'split'; referencePanelId: string; direction: 'right' | 'below' }
    | { kind: 'default' }                                    // IconRail「＋」/空态按钮
  state: { open: boolean; placement: NewTerminalPlacement }
  actions: { request(placement), close() }
  ```
- `Workspace.tsx` 订阅 store，渲染**单例** `<NewTerminalLauncher />`（antd `Modal` 居中，P0 不做锚定 Popover，避免 dockview slot 的定位/多实例问题；后续可换成锚定下拉）。
- 所有入口只调 `request(placement)`：
  - 标签栏「＋」：`{ kind: 'group', groupId: group.id }`
  - IconRail「＋」/空态按钮：`{ kind: 'default' }`
  - 布局菜单「水平/垂直分屏」：`{ kind: 'split', referencePanelId: activePanel.id, direction }`
- `addTerminal(placement, launch?)` 扩展为支持 `position`：
  - `group` → `{ referenceGroup: groupId, direction: 'within' }`
  - `split` → `{ referencePanel: referencePanelId, direction }`
  - `default` → 不传 position
- SSH 模式保持现状：标签栏「＋」只提示；SSH 分屏复制面板路径不走启动器。

**面板标题**：空白终端仍用 `nextTerminalTitle`；智能体启动用 `spec.label`（P0 不带 model），不能用自动编号。`retitleAutoTitles` 只改写自动编号标题（`src/shared/terminalTitle.ts:128-139`），非自动标题会保留。

**逃生入口（自检补充）**：高级用户可能不想每次点两下。P0 提供 `Shift+点击` 任一「＋」直接创建空白终端（不弹启动器）；启动器内 `Ctrl+Enter` 也直接建空白终端。P0 不再加设置项，P1 再评估是否加「新建终端时显示启动器」开关（见 §9）。

**其它交互**：
- 左栏：空白终端 + 智能体（图标 + 名称 + 检测状态）；`not-installed` 禁用并提示；`unknown` 可重试。
- 右侧：模型搜索、模型列表（勾选当前）、力度行（仅有档位时）、可选提示词输入框。
- 底部：主按钮「启动终端」（Enter 触发）；「智能体设置…」跳 P5 `AgentsView`（P0 可省略）。
- 状态：选中 agent、搜索词、模型、力度、提示词都是本地 state；上次选择用 localStorage（`ot.newTerminal.lastSelection`），不写 `session.json`。
- 键盘：Escape 关闭、Enter 启动、Shift+Enter 换行（提示词框）、方向键在列表移动；关闭后焦点回触发按钮。
- 关闭/取消不创建 PTY；锁屏（`.app-root` inert）或工作区切到 ssh 时自动关闭启动器。
- 错误：检测失败不阻塞空白终端；启动命令构造/写入失败时主进程 kill + 清理并抛错，渲染层 `message.error`，不留假面板或无提示空 shell。

### 5.6 提示词策略（P0）

- 只对 `promptMode: 'argv'` 的 CLI 显示提示词输入框；`after-start`/`none` 隐藏。
- `argv` 模式：把提示词作为最后一个位置参数，必要时加 `--` 分隔；**P0 只接受单行**、≤8KB、无 C0/DEL/ESC；多行或特殊字符拒绝并提示「该智能体不支持多行预填提示词」。
- 输入框：Enter 启动、Shift+Enter 换行；但 P0 不支持多行，Shift+Enter 可直接提示。
- 提示词必须经 `buildStartupCommand` 做 shell 转义，不能把原始文本直接拼进命令行；日志只记 agent/model/effort，**不记提示词内容**。
- Kimi/OpenClaw 的提示词注入放到 P1：需要「等待 CLI 输入框就绪」的检测，Orac 在这块有大量平台坑，不能照搬。

### 5.7 模型来源（分期）

- **P0**：
  - kimi / mcode / opencode：直接读 **P5 配置**（`agentConfigRead('kimi'|'mcode'|'opencode')`），模型与 `supportEfforts` 来自用户配置；读不到/为空时回退静态种子。
  - claude / codex：**静态种子**（Claude 别名 `fable/opus/sonnet/haiku`；Codex 常用模型，按账号可用性核对）。
  - pi / command-code / openclaw：**使用默认模型**（无 model 来源时显示「使用默认模型」）。
  - 优先级：**用户上次选择 > P5 配置的默认模型 > 静态种子默认值**；「默认」= 不传 model 参数。
- **P1**：
  - Claude：可选 CLI `list_models` 探测（参考 Orac `claude-model-list-probe.ts`，但会真的启动一次 CLI，需评估成本/副作用）。
  - OpenCode：`opencode models [provider]`；Command Code：`--list-models`；Pi：`--list-models`（需实测输出格式与耗时）。
  - 探测失败/超时回退静态种子/P5 配置，不阻塞启动器。
- **配置型 CLI（自检补充）**：mcode 没有 model/effort 参数、Kimi 没有 effort 参数。UI 对这类项显示「使用配置文件默认值」+「去配置」入口；**不得**在启动时改写用户配置文件来实现「选模型/力度」。

### 5.8 智能体目录（2026-12-17 修订：完整 46 家）

> 以 Orac 当前的 `TuiAgent` / `TUI_AGENT_DISPLAY_NAMES` / `TUI_AGENT_CONFIG` 三表交叉核对：源码共有 **47** 个 TUI 条目。`claude-agent-teams` 必须调用 Orac 自己的 `orca claude-teams` wrapper，且声明 Windows/WSL 不支持，所以 OpenTerminal 不伪造这个入口；其余 **46 个独立 CLI 全部纳入本轮**。截图里的较短列表只是当前主机的可用子集，不是目录上限。
>
> 图标复用项目已有 `@lobehub/icons` 与 `src/renderer/src/assets/usage/`，按品牌单独 import，未知品牌使用字母徽标，不新增依赖。模型/力度只开放有 Orac 目录、P5 配置或本机实测依据的项；其余一律「使用 CLI 默认模型」，不编造模型参数。

完整目录（顺序沿用 Orac 的自动选择顺序，UI 再按已安装优先稳定排序）：

| id | 显示名 | 检测命令（别名） | 启动命令与固定参数 |
|---|---|---|---|
| `claude` | Claude | `claude` | `claude` |
| `openclaude` | OpenClaude | `openclaude` | `openclaude` |
| `codex` | Codex | `codex` | `codex` |
| `antigravity` | Antigravity | `agy` | `agy` |
| `grok` | Grok | `grok` | `grok` |
| `copilot` | GitHub Copilot | `copilot` | `copilot` |
| `opencode2` | OpenCode 2 | `opencode2` | `opencode2 --standalone` |
| `opencode` | OpenCode | `opencode` | `opencode` |
| `mimo-code` | MiMo Code | `mimo` | `mimo` |
| `minimax-code` | MiniMax Code | `mcode` | `mcode` |
| `ante` | Ante | `ante` | `ante` |
| `trae` | Trae | `traecli` | `traecli` |
| `muse` | Muse | `muse` | `muse --trust-workspace` |
| `dsh` | DeepSeek Harness | `dsh-tui`（`dst`），另需 `dsh` | `dsh-tui .` |
| `reasonix` | Reasonix | `reasonix` | `reasonix` |
| `qoder` | Qoder CLI | `qodercli`（`qoder`） | 检测到的实际命令 |
| `qoder-cn` | Qoder CLI China | `qoderclicn`（`qodercn`） | 检测到的实际命令 |
| `zcode` | ZCode | `zcode` | `zcode` |
| `pi` | Pi | `pi` | `pi` |
| `omp` | OMP | `omp` | `omp` |
| `prime-agent` | Prime Agent | `prime-agent` | `prime-agent` |
| `gemini` | Gemini | `gemini` | `gemini` |
| `aider` | Aider | `aider` | `aider` |
| `goose` | Goose | `goose` | `goose` |
| `amp` | Amp | `amp` | `amp` |
| `kilo` | Kilocode | `kilo` | `kilo` |
| `kiro` | Kiro | `kiro-cli` | `kiro-cli chat --tui` |
| `crush` | Charm | `crush` | `crush` |
| `aug` | Auggie | `auggie` | `auggie` |
| `autohand` | Autohand Code | `autohand` | `autohand` |
| `cline` | Cline | `cline` | `cline` |
| `codebuff` | Codebuff | `codebuff` | `codebuff` |
| `freebuff` | Freebuff | `freebuff` | `freebuff` |
| `command-code` | Command Code | `command-code` | `command-code --trust` |
| `continue` | Continue | `cn` | `cn` |
| `cursor` | Cursor | `cursor-agent` | `cursor-agent` |
| `droid` | Droid | `droid` | `droid` |
| `kimi` | Kimi | `kimi`（`kimi-code`） | 检测到的实际命令 |
| `mistral-vibe` | Mistral Vibe | `vibe`（`mistral-vibe`） | 检测到的实际命令 |
| `qwen-code` | Qwen Code | `qwen` | `qwen` |
| `rovo` | Rovo Dev | `acli` | `acli rovodev run` |
| `hermes` | Hermes | `hermes` | `hermes --tui` |
| `devin` | Devin | `devin` | `devin` |
| `openclaw` | OpenClaw | `openclaw` | `openclaw` |
| `codebuddy` | CodeBuddy | `codebuddy`（`cbc`） | 检测到的实际命令 |
| `jcode` | Jcode | `jcode` | `jcode` |

参数与提示词契约：
- 已核实的模型/力度目录：Claude、Codex、Gemini、Cursor、Grok、CodeBuddy 使用 Orac 的静态种子和 argv 映射；kimi/opencode/minimax-code 读 P5 配置；其余 P0 使用 CLI 默认模型。Antigravity/Copilot/Muse/OMP 等只有动态模型目录的项，P0 不显示假模型，P1 再接各自列表命令。
- Kimi 使用 `-m`、无 effort；MiniMax Code 无 model/effort argv，配置只读展示；OpenCode `-m provider/model`、无 effort；Pi `--model provider/id` + `--thinking`；Command Code `-m` + `--effort`。
- argv 提示词只按 Orac `promptInjectionMode` 为 `argv` / `flag-prompt` 的项开放；`flag-prompt-interactive` / `flag-interactive` / `stdin-after-start` / `hermes-query` 本轮不盲写，隐藏提示词。`--` 分隔符与保留子命令必须沿用 Orac 配置，避免首条提示词被当成 CLI 参数或子命令。
- Windows 检测要覆盖命令扩展名（`.exe/.cmd/.bat`，以及无扩展 shim）；返回实际解析到的绝对路径。`dsh` 的必需命令缺一不可。文件缺失 = `not-installed`，读取/权限等异常 = `unknown`，不把异常伪装成未安装。
- 单测必须断言恰好 46 个唯一 id，并逐项锁检测命令、别名、固定参数与特殊映射；以后改 Orac 目录时同步此表和 `tests/agent-launch.mjs`。

### 5.9 实现细节（P0 代码级）

**共享层 `src/shared/agentLaunch.ts`**
- 零运行时 import；导出 `LAUNCH_AGENTS`（按上表）、`buildLaunchArgs`、`buildStartupCommand`、`filterLaunchModels`、`validateLaunchPrompt`。
- `buildLaunchArgs` 只返回参数数组（如 `['--model','opus','--effort','high','--','修复 bug']`），不负责 shell 引号。
- `buildStartupCommand` 负责：
  - 解析 `executable` 是命令名还是绝对路径；
  - PowerShell：绝对路径用 `& '...'`，参数单引号并转义内部单引号；
  - cmd：双引号，拒绝含 `"`/`%`/`!` 等无法安全转义的参数；
  - bash：单引号，内部单引号用 `'\''`；
  - `createPty` 在写入时统一追加 `\r`；builder 只返回一行命令，不带换行。
- `validateLaunchPrompt`：单行、≤8KB、无 C0/DEL/ESC；返回 `{ ok: true, value } | { ok: false, reason }`。

**IPC 与主进程**
- `src/shared/ipc.ts`：
  ```ts
  AGENT_LAUNCH_DETECT: 'agentLaunch:detect'
  export interface AgentLaunchDetection {
    id: LaunchAgentId
    state: 'installed' | 'not-installed' | 'unknown'
    commandPath?: string
    error?: string
  }
  ```
- `src/shared/api.ts`：`detectAgentLaunch(): Promise<AgentLaunchDetection[]>`。
- `src/preload/index.ts`：`detectAgentLaunch: () => ipcRenderer.invoke(Ipc.AGENT_LAUNCH_DETECT)`。
- `src/main/agentLaunchDetect.ts`（新）：按 `LAUNCH_AGENTS` 的 `commands` 探测；复用 `agentConfigPaths` 的 `findOnPath` 思路；返回三态；30–60s 缓存。
- `src/main/ipc.ts`：注册 handler（走现有 sender 校验）。
- `src/main/pty.ts`：`PtyCreateOptions.startup?: LaunchStartup`；`spawn` 后调用 `buildStartupCommand` 写入；写入失败要 `pty.kill()`、清理 `sessions`/`replayBuffers` 并抛错，不能留下假会话。
- `src/renderer/src/main.tsx`：浏览器 stub 返回 46 项 `unknown`，不伪造安装状态。

**Workspace 集成**
```ts
type NewTerminalPlacement =
  | { kind: 'group'; groupId: string }
  | { kind: 'split'; referencePanelId: string; direction: 'right' | 'below' }
  | { kind: 'default' }

type AgentLaunch = { agentId: LaunchAgentId; model?: string; effort?: string; prompt?: string }

async function addTerminal(placement: NewTerminalPlacement = { kind: 'default' }, launch?: AgentLaunch)
```
- `launch` 存在时：`window.api.createPty({ cwd, startup: { executable, args } })`；标题用 `spec.label`；`params` 仍只放 `{ sessionId, sessionKind: 'local' }`（P0 不加启动元数据）。
- `launch` 不存在：完全沿用现有 `createSession(cwd)` + `nextTerminalTitle`。
- `position` 按 `placement` 生成（见 §5.5）。
- 启动器 store：
  ```ts
  // newTerminalLauncherStore.ts
  type State = { open: boolean; placement: NewTerminalPlacement }
  export const useNewTerminalLauncherStore = create<State & { request(p): void; close(): void }>(...)
  ```
- 入口接线：
  - `createTabActions` 的 `handleAdd`：`useNewTerminalLauncherStore.getState().request({ kind:'group', groupId: group.id })`
  - `handleNewTerminal` / `handleRailNewTerminal`：`request({ kind:'default' })`
  - `handleSplit`：`request({ kind:'split', referencePanelId, direction })`；无活动面板时退回 `default`
  - SSH 模式保持原逻辑。

**启动器组件**
```tsx
<Modal open={open} onCancel={close} footer={null} width={720} destroyOnClose>
  <div className="nt-launcher">
    <aside className="nt-launcher-rail">
      <BlankTerminalRow />
      {agents.map(a => <AgentRow ... />)}
      <AgentSettingsLink />
    </aside>
    <section className="nt-launcher-pane">
      <Input.Search ... />
      <ModelList />
      <EffortRow />
      <PromptInput />
      <footer className="nt-launcher-footer">
        <Button onClick={launchBlank}>空白终端</Button>
        <Button type="primary" onClick={launchAgent}>启动终端</Button>
      </footer>
    </section>
  </div>
</Modal>
```
- 组件内状态：`selectedAgent`、`query`、`model`、`effort`、`prompt`、`detecting`、`error`。
- 打开时：读上次选择（localStorage）→ 选「空白终端」或上次 agent；触发一次 detection（有缓存则立即显示）。
- 关闭：`close()`；不创建任何 PTY。
- 启动：构造 `AgentLaunch` → `addTerminal(placement, launch)` → `close()`。
- 错误：`message.error`；检测 unknown 行显示「无法检测」+ 重试。
- 锁屏/切 ssh：`useEffect` 监听 `document.querySelector('.app-root[inert]')`? 更简单：`useSettingsStore`/lock store 订阅，或 `MutationObserver`。P0 可在 `Workspace` 里根据 `mode` 关闭；锁屏用现有 `dataset.locked` 或 lock store。
- 焦点：打开时聚焦搜索框；关闭回触发按钮（触发按钮在 dockview slot，可用 `document.activeElement` 记录；若拿不到则不强求）。

**i18n key（四语言）**
`workspace.launcher.title` / `blank` / `searchModels` / `noModels` / `useDefaultModel` / `effort` / `effortDefault` / `effortOff` / `promptPlaceholder` / `launch` / `launchBlank` / `notInstalled` / `unknown` / `retry` / `settings` / `configDefault` / `configHint` / `promptUnsupported` / `detectFailed`。

**CSS**
- 类名前缀 `nt-launcher-*`；颜色只用 `var(--ot-*, 兜底)`；明暗主题都要过；禁止裸颜色字面量。
- 双栏：左栏固定 ~200px，右侧自适应；高度 ~420px；模型列表内部滚动；小屏（<640px）改单栏。

### 5.10 交互状态机与数据流（补充完整）

**状态机**

| 状态 | 进入条件 | 行为 | 离开 |
|---|---|---|---|
| `closed` | 初始 / 关闭 | 不渲染 Modal，不创建 PTY | 任一入口 `request(placement)` → `open` |
| `open/detecting` | Modal 打开 | 异步 `detectAgentLaunch`；默认选「空白终端」 | 检测完成 → `ready`；关闭 → `closed` |
| `ready` | 检测完成 | 左栏显示三态；右侧显示当前 agent 的模型/力度/提示词 | 选 agent → 重新加载模型；启动 → `launching` |
| `launching` | 点击「启动终端」 | 禁用按钮，构造 `AgentLaunch`，`addTerminal(placement, launch)` | 成功 → `closed`；失败 → `ready` + error |
| `error` | 检测失败/写入失败 | 显示错误 + 重试/关闭 | 重试 → `open/detecting` |

**数据流（P0）**

1. 用户点「＋」→ `useNewTerminalLauncherStore.getState().request(placement)`。
2. `Workspace` 订阅 store，打开单例 `NewTerminalLauncher`。
3. Modal 打开：并行 `detectAgentLaunch()` + `agentConfigRead(agent)`（P5，仅 kimi/mcode/opencode）。
4. 用户选 agent/model/effort/prompt → `buildLaunchArgs()` 生成参数数组。
5. `addTerminal(placement, { agentId, model, effort, prompt })` → `window.api.createPty({ cwd, startup: { executable, args } })`。
6. 主进程 `createPty` spawn shell → `buildStartupCommand(startup, shell, platform)` → `pty.write(command + '
')`。
7. `setSessionCwd(result.id, result.cwd)` → `addPanel`（position 按 placement）→ `onDidAddPanel` 触发 `scheduleSave`，工作区记忆照常写入。
8. `TerminalView` 挂载后先拉 replay，再消费 live data，首屏不丢。
9. 启动器关闭；焦点回触发按钮（拿不到就忽略）。

**错误路径**
- 检测 unknown：行禁用 + 重试；不影响空白终端。
- CLI 在检测后、启动前被卸载：`createPty` 仍会创建 shell，命令失败由 shell 显示；P0 接受，P1 可在启动前再探测一次。
- `pty.write` 抛错：kill 会话、清 replay、抛错给 IPC；渲染层 `message.error`，不留下假面板。
- 用户取消/关闭：不创建任何 PTY。

---

## 6. 专题：「更新不影响对话框」（Orac terminal daemon）

> 用户补充：**Orca 更新不影响对话框的功能也是我非常想要的**。这里的「对话框」按「正在运行的终端/智能体会话」理解；如果指别的，请纠正。

### 6.1 Orac 的机制（已核实）

Orac 的 PTY 不在 Electron 主进程里，而在独立的 **terminal daemon**（`orca-terminal-host` / daemon）里：

1. **独立进程持有 PTY**：`src/main/daemon/daemon-entry.ts:93` 注释明确「Detached orca-terminal-host lives alongside daemon endpoints in its own scope so PTYs survive upgrades」。Electron 主进程/渲染层只是客户端，重启/升级不影响 daemon 里的会话。
2. **Windows 躲过安装目录覆盖**：daemon 运行时从安装目录复制到 `%LOCALAPPDATA%` 下的副本（`src/main/daemon/executable-host/windows/daemon-host-relocation.ts`，注释「Copy the Electron runtime outside NSIS's install-directory kill zone」；`docs/agents-md-refs/cross-platform-support.md:13`）。NSIS 更新替换安装目录时，daemon 仍从副本运行。
3. **macOS / Linux**：macOS 用签名的 launchd helper 副本（`macos-daemon-bundle.ts`、`macos-daemon-launchd.ts`），避免更新切断 TCC 权限；Linux 用 AppImage generation lease / daemon scope。
4. **升级后的 live handover**：新版本启动时连接旧 daemon；协议兼容则直接复用（会话继续）；需要替换 daemon 时，`daemon-live-handover.ts` 把活着的 Rust PTY 会话从旧 daemon 导出/导入到新 daemon，再重绑 canonical endpoint；无法证明安全时**保留旧 daemon**（degraded mode），不杀会话。
5. **会话持久化与回放**：渲染层在 unload 前 `stageBeforeUnloadSync` 保存布局与 provider session id（`use-app-session-persistence.ts:113`）；daemon 侧有 `terminal-history` 存储（`history-manager.ts`），重启后重新 attach 并回放滚动缓冲。
6. **更新护栏**：
   - `automatic-install-blocking-work.ts`：若存在进程内终端、纯 SSH 终端或 native chat，`hasAutomaticInstallBlockingWork()` 为 true，**自动安装暂缓**（`updater-automatic-install-hold.test.ts`：先 held，会话结束后下一次检查才安装）。
   - `updater-daemon-protocol-hold.ts`：目标版本 daemon 协议低于当前时拒绝更新，避免会话无法迁移。

### 6.2 OpenTerminal 现状

- PTY 全部在 Electron 主进程：`src/main/pty.ts` 的 `sessions` Map 持有 `node-pty` 句柄。
- 退出/更新必杀会话：`src/main/index.ts:339-342` `before-quit → killAllPtys()`；渲染层 `Workspace.tsx:680-688` `beforeunload` 对每个面板 `killSession`；更新安装 `src/main/updater.ts:638` `autoUpdater.quitAndInstall(false, true)` 会重启应用，所有会话终止。
- `session.json` 只恢复布局 + cwd + 模式，不恢复活进程；重启后面板是**新 shell**，不是原会话。
- 因此当前「更新」必然中断正在运行的终端/智能体；这与 Orac 的 daemon 架构是代际差距。

### 6.3 可行性分期（建议单独立项 P3）

| 阶段 | 目标 | 改动量 | 说明 |
|---|---|---|---|
| P3a（小） | 更新前保护 | 小 | 有活会话时暂缓自动安装 + 手动安装二次确认「会中断 N 个会话」；复用现有 `sessions`/面板计数。不能无损，但避免静默杀会话。 |
| P3b（中） | 会话跨应用重启存活 | 大 | 独立 daemon 进程持有 PTY（Node child_process + node-pty），本地 socket/token 认证，Electron 重启后重新 attach；daemon 运行时复制到 `%LOCALAPPDATA%` 躲过安装；协议版本护栏，协议不兼容时保留旧 daemon 直到会话结束。无需 live handover，但更新后新功能可能跑在旧 daemon 上。 |
| P3c（大） | 升级时 live handover | 很大 | Orac 同款：Rust PTY host + daemon 间会话导出/导入 + 端点重绑 + Windows relocation + macOS launchd + 历史回放。需要新原生依赖/大量平台工作，不建议与启动器捆绑。 |

关键难点（P3b）：
- `node-pty` 句柄绑定在 daemon 进程，无法跨进程转移；所以「升级 daemon 版本」只能等旧 daemon 空闲后替换，或接受旧 daemon 继续服务。
- **依赖约束**：P3b 可以不引入新 npm 依赖（node-pty 已在 `dependencies`，`electron-builder.yml:13` 已 `asarUnpack`），但 daemon 需要一个能跑 node-pty 的运行时：打包版可 spawn `process.execPath` + `ELECTRON_RUN_AS_NODE=1` + 独立 JS 入口（需确认原生模块从 `app.asar.unpacked` 加载）；这是打包/启动链改动，不是纯渲染层工作。P3c 的 Rust PTY host 则**违背**「尽量不引入新依赖」，需要单独决策。
- Windows 需要处理 job object / 子进程树清理：Electron 主进程退出时可能连带杀掉 daemon 子进程，必须 breakaway 或用独立宿主；Orac 在这块有专门处理。
- 安全体：本地 socket/命名管道必须有 token + ACL，不能让任意本地进程接管终端；dev 实例（`OpenTerminal-dev`）与正式版要用不同 socket/目录，避免互相 attach。
- 渲染层语义变化：应用退出/更新不再 kill 会话，只有面板关闭才 kill；`session.json` 需要记录 daemon session id 才能重新 attach（可选字段 + sanitize 兼容）；恢复流程从「新建 shell」变成「attach 或新建」。
- 历史/回放：现有 `getSessionReplay` 只有 64KB ring buffer，不够跨重启回放；daemon 需要自己的 history 存储（Orac 有 `terminal-history`），否则重启后看不到之前的输出。
- 与启动器的关系：启动器创建的智能体会话也应注册到 daemon，才能享受同样的跨重启存活；启动器的 `createSession` 抽象要保持可替换 provider。
- 与「更新不影响」的边界：P3b 只保证「应用重启/升级后旧 daemon 里的会话还在」，不保证「新版本 daemon 无缝接管」；后者是 P3c。

### 6.4 P3 默认决策与协议草案（补充完整）

**默认决策**：本轮完成修订后的 P0 与 P3a；P3b 单独立项；P3c 暂不做（与「尽量不引入新依赖」冲突）。

**P3a 实现草案（按 OpenTerminal 真实更新链修订）**
- `src/main/pty.ts` 导出 `countLiveSessions(): number`（本地 + SSH；只数 `sessions` 中仍存活的会话，pending SSH open 不计为已建立会话）。
- 当前 OpenTerminal **没有下载完成后的自动安装**：`update-downloaded` 只更新状态，`quitAndInstall` 唯一入口是手动 `UPDATE_INSTALL`。因此不新增 `automaticInstallHeld` 状态。
- 手动安装：`UPDATE_INSTALL` 返回 `{ liveSessions: number }`；渲染层若数量 >0，先弹确认「更新会中断 N 个正在运行的会话，继续？」，确认后调用带 `confirmed: true` 的同一 IPC，主进程再次计数校验后才 `markQuitting()` + `quitAndInstall(false, true)`。数量为 0 可直接安装。
- 保留 `autoInstallOnAppQuit` 的既有语义；普通用户退出是否安装更新不在本轮改动。
- i18n：`update.confirmInstallWithSessions` / `update.installAnyway` / `cancel`（复用已有取消文案则不重复加）。测试覆盖 0/N、未确认不安装、确认后安装、dev 不安装。

**P3b 协议草案（若立项）**
- 传输：localhost TCP（127.0.0.1 随机端口）或 Windows named pipe；换行分隔 JSON-RPC；token 文件在 `<userData>/daemon-token`（0600/ACL）。
- 握手：`hello { protocolVersion, appVersion, pid }` → `welcome { protocolVersion, sessions[] }`；协议不兼容时客户端只读展示「需重启终端服务」。
- 方法：
  - `listSessions` → `[{ id, cwd, shell, cols, rows, createdAt, agent?, model?, effort? }]`
  - `create { cwd, shell, cols, rows, env?, startup? }` → `{ id }`
  - `attach { id }` → 流式 `data`/`exit` 事件
  - `write { id, data }`、`resize { id, cols, rows }`、`kill { id }`、`detach { id }`
  - `history { id, bytes }` → 滚动缓冲
- 会话记录落盘：`<userData>/daemon-sessions.json`（原子写）；daemon 启动时恢复记录，PTY 进程已死的标记 dead。
- 生命周期：daemon 空闲（无会话）10 分钟后自动退出；应用启动时若发现旧 daemon 且协议兼容则 attach，否则保留旧 daemon 并提示。
- 打包：daemon 入口 `out/main/daemon-entry.js`，用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 启动；`electron-builder.yml` 确认 node-pty 已 `asarUnpack`（当前已有）。
- Windows：`detached: true` + job object breakaway；否则主进程退出会杀 daemon。
- 渲染层：`restoreFromSnapshot` 先看面板是否带 `daemonSessionId`；有则 `attach`，无则 `create`；`session.json` 增加可选字段并保持 v1 兼容。
- 与启动器：启动器创建的会话也走 daemon `create`，并记录 `agent/model/effort`（不含提示词），重启后能识别「这是智能体会话」。

---

## 7. 本轮改动清单（已实现）

| 文件 | 改动 |
|---|---|
| `src/shared/agentLaunch.ts`（新） | 零 import 纯模块：agent 表、模型种子、力度/argv、shell 引号、搜索过滤 |
| `tests/agent-launch.mjs`（新） | 直连共享模块的离线测试；按现有方式加入 `package.json` 的 `test` 链 |
| `src/shared/i18n/dicts/{zh-CN,zh-TW,en,ja}/workspace.ts` | 新文案（四语言键集一致，无空串） |
| `src/renderer/src/workspace/newTerminalLauncherStore.ts`（新） | 模块级 zustand store：`open/placement/anchor/request/close`，锚点仅序列化 rect |
| `src/renderer/src/workspace/NewTerminalLauncher.tsx`（新） | 单例入口锚定非模态启动器（antd + 现有图标，无新依赖），无遮罩/焦点陷阱 |
| `src/renderer/src/workspace/Workspace.tsx` | 统一新建入口；`addTerminal(placement, launch?)`；boot 兜底不弹启动器；标签栏「＋」走 store；智能体标题 |
| `src/shared/ipc.ts` / `src/shared/api.ts` / `src/preload/index.ts` / `src/main/ipc.ts` | CLI 探测 IPC `AGENT_LAUNCH_DETECT`（invoke，三态返回） |
| `src/main/agentLaunchDetect.ts`（新） | 按 `LAUNCH_AGENTS` 探测 PATH/P5 已知目录；30–60s 缓存；可注入测试上下文 |
| `src/main/pty.ts` / `src/main/shellIntegration.ts` | 结构化 startup；Windows 默认 PowerShell/cmd 经 argv 直启，integration 与 startup 合并；显式 shellArgs/POSIX 保留写入及失败清理 |
| `src/renderer/src/main.tsx` | 浏览器 stub 同步新 API |
| `workspace.css`（或新 css） | 启动器样式，仅 `var(--ot-*, 兜底)` |
| `AGENTS.md` / `CHANGELOG*.md` | 按「改了文档记录的行为就更新文档」的规则补硬规则；发布时四语言 changelog |
| （P3 另立项）`src/main/daemon/**`、`src/main/sessionState.ts`、`electron-builder.yml` | terminal daemon、重连、协议护栏、打包入口；不与 P0 捆绑 |

---

## 8. 分期与验收

### P0（本轮实现）
- [x] 新建终端弹启动器：空白终端 + 完整 46 家独立 CLI（已安装/未安装/无法检测三态，已安装优先且可搜索）
- [x] 右侧模型搜索、模型选择、力度选择、可选提示词；主按钮「启动终端」
- [x] 启动后按所选 agent/model/effort 生成命令并创建终端（继承 cwd），空白终端行为与现在一致
- [x] 所有入口（空态按钮、IconRail＋、标签栏＋、分屏菜单）都能打开启动器，并保留原落位（组内/分屏方向）；boot 兜底仍直接创建空白终端
- [x] 智能体面板标题用智能体名（非自动编号）；`Shift+点击` 任一「＋」可直接建空白终端
- [x] 首屏 replay 不丢启动输出；检测失败不阻塞空白终端
- [x] 四语言文案齐全；`npm run typecheck`、**68 项**离线测试全绿
- [x] 记住每个智能体的上次模型/力度（localStorage），不保存提示词；「智能体设置…」可跳转 P5 AgentsView
- [ ] 手工验证：重启后布局、每面板 cwd、工作区模式、`lastLocalCwd` 与改造前一致
- [ ] 打包版验证：GUI PATH 与终端不同的情况下，kimi/npm/mcode 仍能被检测与启动

### P1（增强，视审核）
- [ ] Claude/OpenCode/Command Code/Pi 的 CLI 模型探测（P0 已接 P5 配置的 kimi/mcode/opencode 不需要）
- [ ] 更多智能体与更完整的 argv 表（逐家验证；完整 46 家目录已在 P0 纳入，此处指模型/参数能力）

### P2（可选）
- [ ] `@` 文件选择 / 面板标题显示模型
- [ ] 快照记录启动元数据（可选字段 + sanitize 兼容旧快照）

### P3（独立项目，默认只做 P3a）
- [x] P3a 更新前保护（手动安装前返回活会话数；N>0 时二次确认，未确认绝不退出）
- [ ] P3b terminal daemon：会话跨应用重启存活 + 协议护栏（单独立项）
- [ ] P3c live handover（Orac 同款，成本最高，暂不做）

---

## 9. 默认决策（补充完整）

> 以下按「最稳、最少依赖、可逐步增强」给默认值；如无异议，P0 按此执行。标注「可改」的只是产品偏好，不影响架构。

| # | 问题 | 默认决策 | 理由 | 可改 |
|---|---|---|---|---|
| 1 | 智能体目录 | **46 家独立 CLI**，与 Orac 当前目录对齐；排除 Orac 专有的 Agent Teams | 用户交叉审核确认不能只取本机 8 家；安装状态与目录支持分离 | 仅随 Orac 目录同步扩充 |
| 2 | 启动方式 | **Windows 默认 shell 经 argv 执行结构化 startup；其它场景保留写入** | 消除输入竞争与额外回车；CLI 退出后 shell 保留；实测 PowerShell/cmd/Kimi 均正常 | 否 |
| 3 | 提示词 P0 范围 | **只对 argv 型 CLI 开放**；Kimi/OpenClaw 的 after-start 延后 | after-start 需要就绪检测，Orac 在这块坑多 | 是 |
| 4 | 模型来源 | kimi/opencode/minimax-code 用 **P5 配置**；Claude/Codex/Gemini/Cursor/Grok/CodeBuddy 用 Orac 静态种子；其余用默认模型；动态探测放 P1 | 完整目录与参数能力分离；不新增依赖；不伪造模型 | 是 |
| 5 | 默认选中 | **空白终端**；每个 agent 记住上次模型/力度（localStorage） | 最安全；不会误启动智能体 | 是 |
| 6 | 标签栏「＋」 | **打开启动器**；`Shift+点击` 直接空白终端；分屏菜单也走启动器并保留方向 | 统一入口；保留逃生口 | 是 |
| 7 | 图标资产 | **复用 `@lobehub/icons` + `assets/usage`** | 已是依赖，无新增；覆盖 Kimi/Claude/Codex/OpenCode/Pi/Minimax/Command Code | 否 |
| 8 | 「更新不影响对话框」 | **本轮 P3a：手动安装前活会话确认；P3b 单独立项；P3c 不做** | 当前只有手动安装入口；真正的跨更新存活需要独立 daemon | 是（P3b 是否提前） |
| 9 | Windows shell 覆盖 | P0 保证默认 PowerShell；cmd/Git Bash 已实测；重 profile 标「实验性」 | 不阻塞主线；后续按反馈补 | 是 |
| 10 | 启动器形态 | **入口锚定非模态面板**（自渲染 + portal，无新依赖） | 无遮罩；保留底层工作区交互；按用户反馈修订 | 是 |
| 11 | 是否加设置项 | **P0 不加**；靠 Shift+点击逃生口；P1 再考虑开关 | 少改 settings schema/sanitize/测试 | 是 |
| 12 | 标题是否带模型 | **只显示智能体名**；模型在面板内可见 | 模型名可能很长；标题稳定 | 是 |
| 13 | mcode/Kimi 配置型 UX | **显示「使用配置文件默认值」+「去配置」；不改写配置** | 改用户配置风险高；P5 已有配置页 | 否 |
| 14 | 检测失败 unknown | **禁用 + 重试**；不允许盲启 | 避免错误命令污染 shell | 是 |
| 15 | 日志/遥测 | **记录 agent/model/effort + 成功/失败，不含提示词** | 排障需要；遵守「日志不含终端内容」 | 否 |

**已确认的执行边界**
1. 智能体目录按 2026-12-17 审核结论纳入 Orac 的 46 个独立 CLI；`claude-agent-teams` 因依赖 Orac 专有 wrapper 排除。
2. 本轮完成修订后的 P0 与 P3a；P3a 按当前更新链实现为「手动安装前活会话二次确认」。P1 的逐家动态模型探测、P3b terminal daemon 仍按文档分期，P3c 不做。

---

## 10. 自检：第一版方案的遗漏清单

> 本节是针对「你先自己看下你的方案看是否有遗漏」的自检记录。状态：✅ 已补进本文；⚠️ 待你确认；➖ 刻意不做。

### 10.1 遗漏项与处理

| # | 遗漏点 | 第一版的问题 | 处理 |
|---|---|---|---|
| 1 | 启动器如何从标签栏「＋」打开 | `createTabActions` 是模块级函数、渲染在 dockview 独立 slot，拿不到 `addTerminal` | ✅ 模块级 `newTerminalLauncherStore` + 单例 Modal；所有入口调 `request(placement)`（§5.5） |
| 2 | 新面板落位 | 原方案只说「打开启动器」，没说选完后放哪 | ✅ `placement` 三态：group（标签栏组内）/ split（分屏方向）/ default（IconRail、空态）（§5.5） |
| 3 | 智能体面板标题 | 原方案没定标题，可能被自动编号覆盖 | ✅ 用智能体名；`retitleAutoTitles` 不改非自动标题（§5.5） |
| 4 | 高级用户逃生口 | 每次新建都多点一下，可能被嫌弃 | ✅ `Shift+点击` 任一「＋」直接建空白终端；启动器内 `Ctrl+Enter` 同（§5.5）；P0 不加设置项，P1 再考虑 |
| 5 | 打包版 GUI 的 PATH | 原方案假设 PATH 里有 CLI；GUI 进程可能没有 | ✅ 检测覆盖 P5 已知目录；绝对路径按 shell 加调用符（§5.2/§5.4）；P0 加打包版验证 |
| 6 | 绝对路径调用 | `C:\x\cli.cmd` 在 PowerShell 不能直接裸写 | ✅ `& '...'` / `'...'` / `"..."` 分 shell（§5.2） |
| 7 | 检测失败状态 | 原方案只有「已安装/未安装」，探测失败会误报未安装 | ✅ 三态 `installed/not-installed/unknown`，unknown 显示「无法检测」+重试（§5.4） |
| 8 | 检测性能 | 每次打开都扫 PATH 可能慢 | ✅ 进程内缓存 30–60s TTL（§5.4） |
| 9 | 配置型 CLI | mcode 无 model/effort 参数、Kimi 无 effort；原方案可能假装能设置 | ✅ 显示「使用配置文件默认值」+ 配置入口；**不改写用户配置**（§5.3/§5.7） |
| 10 | 提示词注入 | 原方案没定单行/长度/控制字符/转义/日志 | ✅ P0 单行 ≤8KB、拒绝 C0/DEL/ESC、shell 转义、日志不含提示词（§5.6） |
| 11 | 首屏输出丢失 | 启动命令在面板挂载前写入，可能丢首屏 | ✅ 已核实 `TerminalView` 先拉 replay 再消费 live（§5.2） |
| 12 | shell integration 与启动命令 | adapter 也用 `-Command`/`/K`，可能与启动命令冲突 | ✅ 启动命令走 PTY 写入不改 shell args；实测 adapter 参数下立即写入正常（§5.2） |
| 13 | cmd/Git Bash | 原方案只测了 PowerShell | ✅ 补测 cmd `/K`、Git Bash `--login -i` 立即写入均正常（§5.2） |
| 14 | SSH 模式 | 启动器只针对本地终端 | ✅ ssh 模式保持原提示/复制面板路径，不弹启动器（§5.5） |
| 15 | 锁屏/切模式 | 启动器可能残留在 inert 外 | ✅ 锁屏或切 ssh 自动关闭（§5.5） |
| 16 | 写入失败 | 只说「启动」，没说失败怎么办 | ✅ 主进程 kill + 清理 + 抛错，渲染层 `message.error`，不留假面板（§5.5/§5.9） |
| 17 | 四语言/文档 | 新文案、新行为需要文档 | ✅ 改动清单加 i18n、AGENTS.md、CHANGELOG（§7） |
| 18 | 测试计划 | 原方案只说「新增离线测试」 | ✅ 见 §10.2 |
| 19 | 设置项副作用 | 若加「显示启动器」开关，需要 settings schema/sanitize/测试 | ✅ P0 不加设置项，靠 Shift+点击逃生口；P1 再评估是否加开关 |
| 20 | P3b 运行时 | 原方案没说 daemon 怎么跑起来 | ✅ `process.execPath` + `ELECTRON_RUN_AS_NODE=1` + 独立入口；node-pty 已 asarUnpack（§6.3） |
| 21 | P3b Windows job object | 主进程退出可能连带杀 daemon | ✅ 需 breakaway/独立宿主（§6.3） |
| 22 | P3b 安全 | 本地 socket 可能被其它进程接管 | ✅ token + ACL；dev/正式版分开（§6.3） |
| 23 | P3b 历史 | 64KB replay 不够跨重启回放 | ✅ daemon history 存储（§6.3） |
| 24 | P3c 依赖冲突 | Rust PTY host 与「尽量不引入新依赖」冲突 | ✅ 明确标注，需单独决策（§6.3） |
| 25 | P3a 活会话计数 | 更新前保护需要知道有几个会话 | ✅ 主进程 `sessions` 计数 + updater 检查；手动安装二次确认（§6.3） |
| 26 | CLI 版本漂移 | 本机 help 不是永久契约 | ✅ 参数表做成数据，P1 可 `--help` 探测；不写死（§2.5） |
| 27 | PATH 劫持 | 从 PATH 启动 CLI 与用户手敲同一风险 | ➖ 不新增风险；检测优先已知目录，日志记录解析到的路径（不含提示词） |
| 28 | 「代理设置…」文案 | 中文里「代理」易误解为网络代理 | ✅ 改叫「智能体设置…」（§1/§5.5） |
| 29 | 无智能体/无模型空态 | 原方案没说列表为空时怎么办 | ✅ 仍显示空白终端；无模型显示「使用默认模型」；未安装给安装提示（§5.5/§5.7） |
| 30 | 多实例 | dev 实例与正式版可能共用检测/缓存 | ✅ localStorage 按 userData 隔离；P3 socket/目录按实例分开（§6.3） |

### 10.2 测试计划（P0）

**纯模块（Node 原生类型剥离，`tests/agent-launch.mjs`）**
- 每家 CLI 的 `buildLaunchArgs`：model/effort/prompt 各种组合；Codex `-c key=value`、Pi `--thinking`、Claude `--effort`。
- `buildStartupCommand`：PowerShell/cmd/bash 三种 shell 的引号与绝对路径调用符；空格、单引号、中文、`&`、`$` 等特殊字符。
- 拒绝路径：多行提示词、C0/DEL/ESC、超长（>8KB）、未知 agent/model/effort。
- `filterLaunchModels`：大小写、中文、空查询、无匹配。
- 模型/力度默认值：`默认` 不传参；未知 effort 不传。

**集成/手工矩阵**
- 入口 × 落位：空态按钮（default）、IconRail＋（default）、标签栏＋（group）、分屏菜单（right/below）；确认新面板出现在预期位置。
- 启动：Kimi（无 effort）、Claude（model+effort+prompt）、Codex（`-c` effort）、OpenCode（provider/model）、Pi（`--thinking`）、Command Code、mcode（配置默认）；确认命令行实际生效。
- 记忆：启动前后面板 cwd、`lastLocalCwd`、布局、模式；重启恢复；boot 兜底不弹启动器。
- 失败：未安装 CLI、检测 unknown、写入失败、CLI 启动后立即退出；确认有提示且不留下假面板。
- 打包版：GUI PATH 与终端不同；kimi/npm/mcode 检测与启动；Shift+点击逃生口。
- 回归：SSH 新建/分屏、布局模板、广播、锁屏、四语言、明暗主题。

### 10.3 执行边界（已拍板）

§9 的默认决策与 2026-12-17 的目录修订共同作为实施基线：

1. **智能体目录**：完整 46 家独立 CLI，见 §5.8；不再以本机已安装数量裁剪。
2. **本轮范围**：修订后的 P0 + P3a。P3a 只做手动安装前的活会话确认，不引入虚构的自动安装状态；P3b 单独立项，P3c 不做。
3. **冲突收尾**：启动写入失败以 §5.9 为准（kill + 清理 + 抛错）；记住上次选择在本轮实现，localStorage 只存 agent/model/effort，不存提示词。

---

## 11. 工作量与实施顺序（粗估）

| 阶段 | 内容 | 粗估 |
|---|---|---|
| P0-1 | `src/shared/agentLaunch.ts` + `tests/agent-launch.mjs`（参数、引号、校验、过滤） | 1 天 |
| P0-2 | `agentLaunchDetect` + IPC + `PtyCreateOptions.startup` + `createPty` 写入/失败清理 | 0.5–1 天 |
| P0-3 | `newTerminalLauncherStore` + `NewTerminalLauncher` + CSS + 四语言 i18n | 1.5–2 天 |
| P0-4 | `Workspace` 集成：placement、标题、Shift+点击、boot 兜底、SSH 不变 | 1 天 |
| P0-5 | 手工矩阵 + 打包版验证 + 修复 | 1–1.5 天 |
| **P0 合计** |  | **约 5–6.5 天** |
| P1 | CLI 模型探测、记住选择、设置入口、after-start 提示词 | 2–3 天 |
| P3a | 更新前保护（活会话计数 + 自动暂缓 + 手动确认） | 0.5–1 天 |
| P3b | terminal daemon（协议、打包、Windows job object、历史、恢复） | 1–2 周+ |
| P3c | live handover / Rust PTY host | 3 周+，独立原生项目 |

**实施顺序（垂直切片，降低返工）**
1. 先做共享纯模块 + 测试，不碰 UI；确保参数/引号/校验全绿。
2. 再做主进程 `startup` 写入 + detection，用一个最小脚本/手动面板验证「创建终端 → 命令执行」。
3. 接 store + Modal，先只做「空白终端 + Claude」一条链路，跑通后再铺开完整 46 家。
4. 最后接所有入口、标题、逃生口、i18n、CSS、手工矩阵。
5. P0 完成后再评估 P1 与 P3a；P3b 单独立项。

---

## 12. 风险登记表

| 风险 | 可能性 | 影响 | 缓解 |
|---|---|---|---|
| shell 引号/转义破坏含空格、中文、`$`、`&` 的模型名或提示词 | 中 | 高 | 结构化 `startup`（参数数组）+ 纯 `buildStartupCommand` + 单测覆盖特殊字符；拒绝不安全字符 |
| CLI 版本漂移导致参数失效 | 中 | 高 | 参数表数据化；P1 用 `--help` 探测；文档记录本机验证版本；不写死 |
| 打包版 GUI PATH 找不到 CLI | 中 | 高 | 覆盖 P5 已知目录；绝对路径用 shell 调用符；P0 打包版验证 |
| 启动器每次多点一下，高级用户反感 | 高 | 中 | `Shift+点击` 直接空白终端；P1 再加设置开关 |
| 工作区/会话记忆回归 | 低 | 高 | 仍走 `createSession/addPanel`；不改 `session.json` 结构；恢复/重启手工回归 |
| 面板标题被自动编号覆盖 | 低 | 低 | 用智能体名；`retitleAutoTitles` 只改自动标题（已核实） |
| 检测误报「未安装」或假阳性 | 中 | 中 | 三态 `installed/not-installed/unknown`；重试；优先已知目录 |
| 提示词被当成 shell 语法注入 | 低 | 高 | 参数数组 + 引号 + 拒绝 C0/DEL/ESC；绝不拼原始字符串 |
| CLI 首次信任/登录弹窗吞输入 | 中 | 中 | 命令在 shell 就绪后写入；CLI 自己处理信任；P1 可加 `--trust` 类默认参数 |
| mcode/Kimi「选不了模型/力度」让用户困惑 | 中 | 低 | 明确文案「使用配置文件默认值」+ 配置入口；不改写配置 |
| 更新/重启杀掉正在运行的会话 | 高 | 高 | P3a 更新前保护；P3b 单独立项 |
| P3b daemon 被其它本地进程接管 | 中 | 高 | token + ACL + 仅本机；dev/正式版隔离 |
| i18n 缺键/空串 | 中 | 低 | 四语言键集检查；沿用现有 i18n 约定 |
| 检测扫描 PATH 拖慢打开 | 低 | 低 | 30–60s 缓存；异步加载，不阻塞空白终端 |
| CSS 裸颜色/主题不兼容 | 低 | 低 | 只用 `var(--ot-*, 兜底)`；跑 `tests/css-theme-vars.mjs` |

---

## 13. 附录：核实证据索引

### Orac

- 启动命令写入：`src/main/daemon/terminal-host/terminal-host-session-publish.ts:195-234`、`src/shared/shell/launch/startup-command-submission.ts`、`src/main/runtime/terminal/launch/terminal-create.ts:138-148`
- 模型目录：`src/shared/agent-session/options/catalog-providers/agent-session-option-catalog-claude-codex.ts`、`...-opencode.ts`、`...-pi.ts`、`model-catalog/claude-model-list-probe.ts`、`model-catalog/agent-model-catalog-ownership.ts`
- 新标签菜单：`src/renderer/src/components/agent/AgentLaunchPicker*.tsx`、`launch-menu/*`
- 会话守护：`src/main/daemon/daemon-entry.ts:93`、`src/main/daemon/executable-host/windows/daemon-host-relocation.ts`、`src/main/daemon/launch/daemon-live-handover.ts`、`src/main/daemon/launch/daemon-replacement-preflight.ts`
- 更新护栏：`src/main/updater/lifecycle/automatic-install-blocking-work.ts`、`updater-automatic-install-hold.test.ts`、`src/main/updater/releases/updater-daemon-protocol-hold.ts`
- 会话持久化：`src/renderer/src/app-shell/storage/use-app-session-persistence.ts:113`、`src/main/daemon/history/storage/history-manager.ts`
- 跨平台说明：`docs/agents-md-refs/cross-platform-support.md:13`

### OpenTerminal

- 新建入口与记忆：`src/renderer/src/workspace/Workspace.tsx`（`:383` / `:439` / `:515` / `:633` / `:770` / `:879` / `:885` / `:894` / `:1051` / `:1286` / `:1336` / `:1573`）
- 快照：`src/main/sessionState.ts`
- PTY：`src/main/pty.ts:246-290`、`src/shared/ipc.ts:254-261`
- 更新杀会话：`src/main/index.ts:339-342`、`src/renderer/src/workspace/Workspace.tsx:680-688`、`src/main/updater.ts:638`
- 智能体配置与探测：`src/shared/usage/agentConfig.ts`、`src/main/usage/agentConfigPaths.ts`、`src/main/usage/agentConfigService.ts`、`src/renderer/src/usage/AgentsView.tsx`
- 实测命令（2026-12-16）：
  - `node -e` + `@lydell/node-pty` 直接 spawn `claude.cmd/codex.cmd/opencode.cmd/pi.cmd/kimi.exe --version` → 全部 exit 0
  - `node -e` + `@lydell/node-pty` spawn `powershell.exe -NoLogo` 后立即/延迟 300ms/1000ms 写 `echo OT_STARTUP_TEST\r` → 全部执行成功
  - `kimi --help` / `claude --help` / `codex --help` / `opencode --help` / `pi --help` / `command-code --help` / `mcode --help` → 参数表见 §2.5

---

## 14. 实施状态与验收记录（2026-12-17）

### 已落地

- 完整 46 家独立 CLI 目录、命令探测、结构化 startup、shell 转义和启动写入；未新增 npm 依赖。
- 单例启动器、已安装优先、搜索、模型/力度、P5 配置读取、上次模型/力度记忆；不保存提示词。
- 空态、IconRail、标签栏和分屏入口统一；Shift+点击与 Ctrl+Enter 直达空白终端；锁屏/切模式关闭。
- `session.json` schema、启动恢复时机和 cwd 链路保持原样；快照不带启动器状态或提示词，恢复后仍是新 shell。
- 更新安装 IPC 返回活会话数，活会话 >0 且未经确认时不调用 `quitAndInstall`。
- 集中修复：按钮 Enter 保留原生 click；检测缓存代次防止旧探测覆盖新结果；installed 缺少/空白 commandPath 时降级 unknown 并禁止启动。

### 验证证据

- `npm run typecheck`：通过。
- `node tests/new-terminal-launcher-view.mjs` / `node tests/agent-launch-detect.mjs`：通过，包含上述三项修复的回归用例。
- `npm test`：**68 项离线测试全部通过**（测试链 69 步，含 bundle 重建）。
- `npm run build`：主进程、preload、渲染层构建成功；worker artifact 9/9 通过。
- `npm run dist:dir`：Windows unpacked 打包成功，生成 `release/win-unpacked/OpenTerminal.exe`（仅构建，未发布安装包）。
- 本机 9 家已安装 CLI（Claude、Codex、OpenCode、MiniMax Code、Pi、Gemini、Command Code、Kimi、OpenClaw）逐一通过新 startup 链路执行 `--version`：版本输出正常，退出后 shell 仍存活。版本冒烟不是 46 家交互界面的全部实测。
- 目录、模型种子与参数映射抽查已对照 Orac 当前源码，CodeBuddy 的 `default-model` 等 id 是稳定别名，不是虚构模型。

### 验收补充与剩余

- 后续 dev GUI 验收已完成启动器真实鼠标/键盘操作、Esc/外部点击关闭、Kimi 面板创建与无补回车启动；证据见 §15。
- 开发实例关闭/重启后的布局、各面板 cwd、工作区模式和 `lastLocalCwd` 由结构回归测试守护，完整真实 GUI 重启矩阵尚未执行。
- unpacked 打包版的 GUI PATH、Kimi/npm/mcode 检测与启动，以及 Shift+点击逃生口仍待复测。

P3b daemon、P3c live handover、逐家动态模型探测、after-start 提示词不在本轮已落地范围内。发布版本、打 tag 和更新通道均未执行。

---

## 15. 后续修订：非模态面板与无回车启动（2026-12-17）

### 实际行为

- 启动器从 antd 居中 Modal 改为 `createPortal(document.body)` 的入口锚定非模态面板。`newTerminalLauncherAnchor.ts` 负责 rect 序列化、下/上方展开、右侧对齐与视口夹紧；store 不保存 DOM 节点或 React event。
- 无遮罩、无 `aria-modal`、无焦点陷阱；外部 pointerdown 不拦截底层点击，Esc 关闭，窗口 resize 重新夹紧。重开保留上次检测行并后台非强制刷新，首开也不等待 detection 才渲染。
- 启动请求在途时再次点击任一“＋”不会重置 `launchingRef`、清空输入或重新检测，避免重复创建会话；启动完成后的关闭与下一次打开仍走原有重置路径。
- Windows 默认 PowerShell/pwsh 使用 `-NoExit -Command <startup>`，cmd 使用 `/K <startup>`，在 shell 自己的 argv 中执行 CLI；不再先写一行命令再等待 shell 读取。未显式传 `shellArgs` 才走该路径，自定义 shellArgs 与 POSIX 保持原写入路径。
- Shell Integration 开启时，prompt/cwd hook 与 startup 合并到同一个 `-Command` 或 `/K`。同时修复了 PowerShell hook 用空格拼接语句造成的 `-Command` 解析错误，现用换行分隔。
- cmd 的 `/K` 使用原始命令行，避免 node-pty 将内层双引号转成 cmd 无法解析的 `\"`；cmd 自身会破坏的引号形状回退到写入路径。结构化校验、拒绝控制字符、日志不含 prompt 的边界保持不变。
- 工作区记忆未改：锚点/open/prompt 不进 `session.json`，布局、mode、每面板 cwd、`lastLocalCwd` 与 boot 时机保持原契约。

### 主代理独立验收

- `node tests/agent-startup.mjs`：56 项断言通过。真实 PowerShell（加载完整 profile）与 cmd 均无额外输入执行 marker 并保留 shell；Shell Integration 两种 shell 合并命令实跑通过；argv 路径没有 `pty.write`。
- `node tests/workspace-launcher.mjs`、`node tests/new-terminal-launcher-view.mjs`、`node tests/css-theme-vars.mjs`：通过；workspace-launcher 另锁定启动在途时的 requestId 重入保护，渲染层类型检查通过。
- `npm test`：68 个离线测试、69 步测试链全部通过。
- `npm run build`：主/preload/renderer 构建成功，worker artifact 9/9 通过。
- 独立 dev 实例经 CDP 真实派发鼠标/键盘事件：面板无遮罩并显示空白终端 + 46 家；Esc 与外部点击关闭；选择 Kimi 并点击「启动终端」后直接进入 Kimi 欢迎界面。新主进程复测无启动命令回显、无补回车。
- 尚未完成：unpacked 打包版 PATH/启动复测，以及完整的真实 GUI 重启恢复矩阵。原生 Chat、CLI 对话续聊和 daemon 活进程恢复不在本轮启动修复内。
