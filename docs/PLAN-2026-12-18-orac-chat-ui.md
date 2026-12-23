# Orac 聊天面板与启动器快捷栏迁移计划（2026-12-18）

> 状态：已实施并通过主代理独立验收（2026-12-18，未提交 git）
> 验收记录：`npm run typecheck`、`npx tsc --noEmit -p tsconfig.web.json`、`npm test`（72 个离线测试 / 73 步）、`npm run build`（worker 9/9）全部退出码 0；CDP 驱动真实 dev 窗口验证：聊天空态、736px 居中列、模式/模型 Popover、Markdown 富文本与代码块复制/换行、工具组摘要与展开、Default 模式 Write 审批卡（修复了 Reject 误报「已批准」为 `'rejected'` 回执「已拒绝」）、启动器快捷图标栏 CMD 直开（子进程实测为 `cmd.exe`）。
> 前置：`docs/PLAN-2026-12-17-native-chat-kimi.md` 已落地 ACP 协议层、启动器双按钮、Orac 风格标签栏（未提交）。
> 约束：不新增 npm 依赖；不提交代码（完成后启动 dev 供查看）；不破坏工作区记忆（layout / mode / cwd / lastLocalCwd / bootDoneRef）；CSS 禁止裸颜色字面量（`tests/css-theme-vars.mjs`）。

## 1. 调研结论：Orac 的 Chat 是“官方协议 + 自研 UI”

对照 `D:/Orac` 源码（v1.4.214）与本机运行中的 Orca 窗口（被动截图，未抢焦点）：

1. **协议层与 OpenTerminal 现有实现一致**：Orac 的 Kimi 结构化聊天同样走 `kimi acp`（`src/main/kimi/kimi-acp-launch-spec.ts`：`args: ['acp']`，`session/new` / `session/load` / `session/prompt` / `session/set_config_option`）。OpenTerminal 不需要推翻主进程 ACP 层。
2. **视觉差异全部来自渲染层**：Orac 的聊天是它自己实现的 `src/renderer/src/components/native-chat/` 组件体系（React + Tailwind + shadcn + `react-markdown`），并非内嵌 Kimi 官方网页或终端。
3. **Orac 布局特征**（`NativeChatResolvedView.tsx` / `NativeChatStructuredSession.tsx` / `NativeChatComposerField.tsx`）：
   - **无顶部 Header**：聊天面板内没有标题栏和三个下拉框；标签页本身已表明「Kimi 聊天」。
   - **居中限宽阅读列**：消息流、审批卡、输入框统一 `max-width: 46rem`（736px）居中（`NATIVE_CHAT_TRANSCRIPT_COLUMN_CLASS`）。
   - **空态**：48px 圆形浅底 + 24px 线性气泡图标 + `text-sm font-medium` 标题「开始与 Kimi 聊天」+ `text-xs` 弱色副标题「让 Kimi 检查代码、解释输出或进行修改」。
   - **消息行**：
     - 用户消息：右对齐气泡 `max-w-[80%] rounded-xl border px-3.5 py-2.5`（前景色 4%（浅）/ 7%（深）混合底，6%–7% 边框）。
     - 助手消息：无边框、全宽 Markdown 正文（`text-sm leading-relaxed`），底部悬停显示「复制 / 时间戳」控件。
     - 思考过程：大脑图标 + 「思考过程 / Thought」+ 右侧 Chevron 的安静折叠行，展开为弱色 Markdown。
     - 工具调用（`NativeChatToolRun`）：默认折叠为一行摘要（分类图标 + 「运行了 N 条命令 / 读取了 N 个文件」等 + 完成勾 / 运行中脉冲 / 失败计数），展开后为逐条工具行（图标 + 动词 + 目标文件/命令 + 可展开的输出代码块）。
   - **完整 Markdown**（`native-chat-markdown.css` / `NativeChatCodeBlock.tsx`）：标题、加粗（600）、斜体、删除线、行内代码胶囊、链接、有序/无序列表、引用块、表格、分割线；代码块带顶栏（语言名 + 自动换行切换 + 复制按钮）。
   - **底部 Dock（审批与提问卡）**：权限确认卡和提问卡固定在输入框**上方**同一限宽列内（`approvalCardFrameClasses` quiet 模式），而不是塞在消息流底部需要滚动才能看到；盾牌图标 + 标题 + 等宽命令详情（默认折叠 3 行 + 「详情」展开）+ 紧凑主/次按钮。
   - **悬浮卡片输入框**（`NativeChatComposerField`）：`rounded-xl border p-1.5 shadow-xs`，无通栏顶部分隔线；多行自动增高文本框；底部工具条：
     - 左侧：权限模式幽灵按钮（盾牌图标 + 当前模式）。
     - 右侧：「模型名 · 思考强度 ⌄」幽灵按钮（点击弹出搜索模型 + 思考强度选择）、上下文用量 SVG 圆环（悬停显示 used/size 与百分比）、圆形 `↑` 发送按钮（生成中且无草稿时变为 `■` 停止，Esc 也可停止）。
     - 卡片下方：极小的当前工作目录（cwd）脚注。
4. **启动器顶部图标栏**（用户截图红框）：Orac `TabBarCreateRow.tsx` + `TabBarStaticCreateMenu.tsx` 把 Windows Shell（PowerShell 蓝标 / CMD 黑标 / Git Bash / WSL）、新建浏览器、Markdown、手机模拟器、自定义齿轮放在 `+` 菜单顶部一行，支持 ←/→ 键盘选择与 Tooltip。OpenTerminal 没有浏览器/Markdown 编辑器/模拟器面板，只迁移有真实能力支撑的图标：默认 Shell、CMD（Windows）、空白终端、SSH 连接入口、智能体设置齿轮。

## 2. 验收标准（可判定）

1. 聊天面板不再渲染 `.workspace-chat-header`；消息列、底部 Dock、输入框卡片均居中且最大宽度 736px（宽屏下两侧留白，窄屏自适应）。
2. 空态显示圆形浅底气泡图标 + 四语言「开始与 {agent} 聊天」/「让 {agent} 检查代码、解释输出或进行修改」。
3. 助手回复中的 `# 标题`、`**加粗**`、`` `行内代码` ``、列表、引用、表格、链接、` ```lang ` 代码块全部渲染为富文本，不显示裸 Markdown 符号；代码块右上角可复制、可切换换行；链接点击经安全校验（仅 http/https/mailto，走 `window.open` / 现有外链安全路径）。
4. 工具调用默认折叠为一行摘要，点击展开成员列表，再点单条可查看输出；思考过程独立折叠；已完成的助手回复悬停出现「复制」按钮且复制成功有反馈。
5. 触发权限请求时，审批卡出现在输入框上方固定 Dock 中（不随消息流滚走），选项可点击并正确回传 `agentChatRespondPermission`；提问卡同理走 `agentChatRespondQuestion`。
6. 输入框卡片内可直接切换权限模式（`mode`）、模型（`model`，支持搜索）、思考强度（`thinking`）；上下文圆环按 `used/size` 绘制；Enter 发送、Shift+Enter 换行、生成中 Esc 或点击 `■` 停止。
7. 启动器顶部出现快捷图标栏：默认终端、CMD（仅 Windows）、空白终端、SSH 入口、智能体设置；点击 Shell 图标直接以对应 shell 在目标 placement 打开终端；←/→ 可移动焦点，Enter 触发。
8. 明/暗主题下文字对比度达标；`npm run typecheck`、`npx tsc --noEmit -p tsconfig.web.json`、`npm test`、`npm run build` 全部退出码 0；CDP 驱动真实 GUI 截图核对空态、对话态、工具展开、审批卡、启动器图标栏。

## 3. 涉及文件清单

### 子代理 A：聊天面板整体迁移
- 修改：`src/renderer/src/workspace/AgentChatPanel.tsx`（拆分为容器 + 子组件，移除 header）
- 新增：`src/renderer/src/workspace/chat/ChatMarkdown.tsx`（纯 React 渲染 `chatMarkdown.ts` 的 AST）
- 新增：`src/renderer/src/workspace/chat/ChatTranscript.tsx`（消息列、用户气泡、思考折叠、工具运行组、悬停复制、空态）
- 新增：`src/renderer/src/workspace/chat/ChatComposer.tsx`（悬浮输入卡、模式/模型 Popover、上下文圆环、圆形发送/停止、cwd 脚注）
- 新增：`src/renderer/src/workspace/chat/ChatPromptDock.tsx`（权限审批卡 + 提问卡 + 处理回执）
- 修改：`src/renderer/src/workspace/agentChatViewModel.ts`（保持**零运行时 import**：新增 `parseChatMarkdown`、`parseInlineMarkdown`、`summarizeToolRun`、`toolCategoryOf` 等纯函数；保留现有 reducer 与 `renderSegments` 兼容）
- 修改：`src/renderer/src/workspace/agentChat.css`（全面重写为 Orac 布局；只消费 `--ot-*` / `--chrome-*`）
- 修改：`src/renderer/src/theme/semantic.ts`（`OtVarName` + 深色分支 + 浅色分支三处同步新增 `--ot-chat-*`）
- 修改：`src/renderer/src/global.css`（`:root` 补充对应深色兜底值）
- 修改：`src/shared/i18n/dicts/{zh-CN,zh-TW,en,ja}/workspace.ts`（新增 `workspace.chat.*` 键，四语言键集一致、无空串）
- 修改：`tests/agent-chat-view.mjs`（结构扫描扩展到 `AgentChat*.tsx` / `chat/*.tsx`；新增 Markdown 与工具摘要测试）
- 可选新增：`tests/agent-chat-markdown.mjs`（若拆分则同步注册 `package.json` test 脚本与 `AGENTS.md` 计数）

### 子代理 B：启动器顶部快捷图标栏
- 修改：`src/shared/agentLaunch.ts`（`AgentLaunchSelection` 增加可选 `shell?: string`，或定义 `QuickShellId`）
- 修改：`src/renderer/src/workspace/Workspace.tsx`（`createSession` / `addTerminal` / `handleLauncherLaunch` 透传 `shell`；处理打开 SSH 侧栏回调）
- 修改：`src/renderer/src/workspace/NewTerminalLauncher.tsx`（顶部快捷图标行 + ←/→ 键盘导航 + Tooltip）
- 新增：`src/renderer/src/workspace/launcherQuickActions.ts`（纯函数：按平台返回可用快捷项，零运行时 import）
- 修改：`src/renderer/src/workspace/newTerminalLauncher.css`（图标行样式）
- 修改：`src/shared/i18n/dicts/{zh-CN,zh-TW,en,ja}/workspace.ts`（`workspace.launcher.quick*` 键）
- 修改：`tests/new-terminal-launcher-view.mjs` / `tests/workspace-launcher.mjs`（快捷项纯函数与结构断言）

## 4. 边界与错误处理（显式决策）

- **Markdown 安全**：不渲染原始 HTML（按纯文本转义显示）；链接协议白名单 `http:` / `https:` / `mailto:`，其余按纯文本显示；未闭合的 ` ``` ` 围栏在流式期间按到末尾的代码块渲染，不崩溃。
- **零依赖 Markdown 范围**：ATX 标题（h1–h6）、段落、围栏代码块、行内代码、粗体/斜体/粗斜体/删除线、http(s)/mailto 链接、无序/有序列表（支持一层嵌套与段落续行）、引用块、GFM 表格、分割线。不实现数学公式、脚注、HTML 内嵌。
- **工具摘要**：按 `title` / `rawInput` 归类为 `command`（Bash/Shell/Running:）、`read`（Read/Glob/Grep/Search）、`edit`（Write/Edit/Patch）、`other`；运行中优先显示最新进行中调用标题，全部完成显示汇总 + Check，含失败显示失败数（danger 色）。
- **模型/模式切换失败**：保留现有 `message.error` 提示，不乐观篡改配置；生成中（busy）禁用模型/模式切换或仅对支持热切的项开放（Kimi `set_config_option` 在回合外调用）。
- **CMD 启动**：Windows 下 `shell: 'cmd.exe'` 直接传给 `createPty`；非 Windows 不显示 CMD 图标。不伪造 Git Bash/WSL 检测（无检测接口则不显示对应图标）。
- **工作区记忆**：不改 `buildSnapshot` 的 chat 序列化、`bootDoneRef`、`lastLocalCwdRef`、`rebindRestoredPanels` 逻辑；新增面板 cwd 继承仍走 `getSessionCwd(active) ?? lastLocalCwdRef.current`。

## 5. 验证命令（本机已跑通）

```bash
npm run typecheck
npx tsc --noEmit -p tsconfig.web.json
node tests/agent-chat-view.mjs
node tests/css-theme-vars.mjs
node tests/ot-var-names.mjs
node tests/new-terminal-launcher-view.mjs
npm test
npm run build
```

真实 GUI：启动 `npm run dev -- --remoteDebuggingPort 9333`，通过 CDP `Runtime.evaluate` 驱动启动器 → Kimi → 启动聊天，验证空态、发送 Markdown 回复、工具折叠/展开、权限卡、模型切换、Esc 停止，并截图核对。

## 6. 明确不做（范围边界）

- 不引入 `react-markdown` / `shiki` / `tailwind` / `radix` / `tiptap` 等新依赖。
- 不做 Orac 的 `@` 文件选择、图片粘贴上传、斜杠命令补全、语音输入、子代理树、云端 Bot、手机模拟器、内嵌浏览器、Markdown 文件编辑器。
- 不改动 ACP 主进程协议层（`src/main/agentChat/` 已验收）。
- 不提交 git、不打 tag、不发布。
