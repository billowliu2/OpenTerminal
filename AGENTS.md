# OpenTerminal 开发备忘

Electron + electron-vite + React 终端工具（本地终端 / SSH / SFTP）。本文只留硬规则与踩坑结论；完整背景见 `docs/`（ROADMAP / STATE / PLAN-*），历史细节看 git log。

## 常用命令

- 开发：`npm run dev`（主进程改动不热重建，需重启）。dev 实例用独立 `%APPDATA%\OpenTerminal-dev` + 独立单实例锁，可与正式版并存，测试数据不进真实配置
- 类型检查：`npm run typecheck`；渲染层单独：`npx tsc --noEmit -p tsconfig.web.json`
- 测试：`npm test`（pretest 先 typecheck → `tests/build-bundles.cjs` 重建 → **73** 个离线测试，测试链共 **74** 步，第 1 步 bundle 重建不计入测试数；清单见 `package.json` 的 `test` 脚本）。渲染层纯函数测试用 Node 22.18+ 原生类型剥离直连 `.ts` 源文件，Node 20/22.17 以下报 `ERR_UNKNOWN_FILE_EXTENSION`；真实服务器测试需 `JD_*` 凭据，不在列
- 依赖分类：**只有 `src/main/`/`src/preload/` 实际 import 的包才能进 `dependencies`**；纯渲染层依赖一律 devDependencies（Vite 全量打包进 out/renderer，`externalizeDepsPlugin` 不作用渲染层）
- 打包：`npm run dist`（predist = verify-deps → npm test → build；build 后跑 `tests/worker-artifact.mjs` 防 `?nodeWorker` 产物静默丢失；末尾 `npm install --package-lock-only` 对齐 lockfile 根版本，**发布提交必须带 package-lock.json**）。CI（`.github/workflows/ci.yml`，windows-latest + Node 22）只验证不打包不发布
- 国内镜像：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ npm run dist`
- **改依赖版本后必须真实 `npm install`/`npm ci`**：lockfile 对齐 ≠ 树里换了包（`scripts/verify-deps.cjs` 会拦；v1.0.21 的 @xterm 回归正是此坑）。换机/重装后第一次打包前先 `npm ci`
- EPERM rename `win-unpacked.tmp` = 安全软件扫描持锁：`NODE_OPTIONS="--require $(pwd -W)/scripts/rename-retry-shim.cjs" npm run dist`；根治是把仓库目录加进安全软件信任区
- 下载量统计：`node scripts/download-stats.cjs`

## 仓库与远程

- `origin` = Gitea（主仓库 + 更新通道）；`github` = GitHub 镜像 + 备用更新源（具体 URL 看 `git remote -v`）
- ⚠️ Gitea upload-pack 故障，`git fetch origin` 报 `bad pack header`；查远端用 API 或 `git ls-remote`，推送正常
- 2026-09 远端旧历史（M3–M8，至 v0.8.0）被 force-push 覆盖，旧提交由 tag v0.6.0/v0.7.0/v0.8.0 保留

## 凭据

`.env`（已 gitignore）：`GIT_TOKEN`（Gitea）、`GH_TOKEN`（GitHub）；git 推送经 credential helper 用该令牌。
- 打包版 safeStorage 不可用时拒绝保存密钥（抛错），`plain:` 兜底仅限非打包版。加载时**打包版 + keychain 可用**会把遗留 `plain:` 字段重加密回写（`connectionsStore.ts` 的 `migratePlainSecrets`，在 `load()` 里，读不因写失败而失败）；keychain 不可用只 `appLog` 告警一次、记录保持可读。

## 发布新版本

1. `package.json` 版本 +1，写 `RELEASE_NOTES.md`（可选 .zh-TW/.en/.ja 译文，缺译回退简体；`RELEASE_NOTES*.md` 已 gitignore，不随仓库提交）
2. `node scripts/sync-changelog.cjs` 并入 `CHANGELOG*.md` —— **必须在 dist 之前**（更新日志以 `?raw` 打进安装包，release.cjs 也校验）
3. `npm run dist` 构建
4. `node scripts/release.cjs <版本号>`（默认 Gitea + GitHub 一起发；同版本可重复跑，已传资产跳过）
   - 更新通道上传顺序：exe.blockmap → exe → release-notes.md → **latest.yml 最后**；新版全部传完才清上一版，中途失败不会打空通道
   - `--channel-only` 只补通道；`--skip-github` 跳 GitHub；`--skip-gitea-release` 只跳 release、通道照常；`--skip-gitea` 两者都跳（国内用户收不到，慎用）。**`--channel-only --skip-gitea` 组合直接 exit 1**
   - 防降级 `assertNoDowngrade()` **fail-closed**：通道版本更高 / 网络错误 / 解析失败一律中止发布，只有通道真空（404）才放行；pruneChannel 前那次探测是 best-effort（失败只跳过清理并打日志）
   - GitHub 走 `HTTPS_PROXY=http://127.0.0.1:7890`（脚本只对 GitHub 请求用它；**7897 已不通**，见下条）；Gitea 通道直连不需要代理
   - 代理端口会变：先 `netstat -ano | grep LISTENING | grep -E "789[0-9]"` 确认实际监听端口再跑。2026-11 实测 7897 超时、7890 可用；`git push` 要走代理还必须用 URL 级键覆盖全局那条死代理 `http.https://github.com.proxy=socks5://127.0.0.1:12348`：`git -c http.https://github.com.proxy=http://127.0.0.1:7890 push github ...`（通用 `-c http.proxy` 压不过它）
5. 验证：`curl https://git.codingplan.site/api/packages/admin/generic/openterminal-update/stable/latest.yml` 应返回新版本号
6. `git tag v<版本号>` 并推两个远程。**tag 必须先推再跑 release.cjs**：否则 Gitea/GitHub 会在默认分支 HEAD 自动建错位 tag，事后要 `git push -f` 修正（v1.0.22 踩过）

## 诊断日志

- 落盘 `<userData>/logs/app-YYYY-MM-DD.log`（本地日期），保留 7 天（今天 + 前 7 天；启动清扫一次 + 每 24h unref 定时器再扫，长开机跨午夜也会清），只动 `app-*.log` 命名匹配的文件；会话录制日志是用户文件，永远不走这里
- 开关 `settings.system.diagnosticLog`（默认开）；关闭 = 什么都不记，但保留期清扫照常（只删不写）
- `appLog()` 走异步串行队列、失败静默、单行 2000 字符 —— **日志永远不能搞挂应用本身**
- 会话退出日志：`session termination ... reason=renderer-request|renderer-gone|app-quit` = 用户关面板 / 渲染进程销毁清理 / 应用退出清理（**只对还活着的会话写**：`killSession` 的清理照跑，但终止记录移到 `if (!session) return` 之后，已死/未注册的 id 不再写假记录）；`session exit kind=local|ssh ... code=... signal=...` = 主进程收到真实退出事件（缺失退出码记 `unknown`，界面显示「未知」，不伪造为 0）。**负退出码同样记 `unknown`**：本地 `-1`（ConPTY 连接失败）与 NTSTATUS 负码（如 `kill()` 的 `-1073741510`）都过 `normalizeExitCode` 的负数排除；`signal` 走独立 `formatSignal`（数字原样 / `^SIG[A-Z0-9]+$` 原样 / 其余 `unknown`），别拿它走 `normalizeExitCode`。id 只留前 8 位，诊断回调抛错不得影响清理与广播
- 排障口径：`[main] event loop stalled` = 主进程阻塞；`renderer long task` = 渲染层真实长任务；`scheduler delay/unclassified` 只证明计时器迟到，**不是**卡死证据；再对照 `PERF fit` / `PERF write` / `PERF renderer` 判断 reflow、xterm 积压还是 WebGL 生命周期。所有字段是元数据，绝不含终端内容
- PERF 时间线只观测不改变执行行为；日志落盘时间是恢复时刻，行内 `window`/`est` 才是故障区间；`PERF fit` 超 `FIT_SLOW_LOG_MS=200` 才记且每 pane 30s 限频（带 suppressed=N），fit/write/webgl 共享每分钟 5 行预算，严重看门狗报告 urgent 不受预算吞掉

## 更新机制

- 检查顺序：**GitHub 优先**（前置 20s 连通探测 `probeGithub`，失败直接兜底不给挂起机会）→ Gitea 通道（强制直连）。electron-updater 用独立 session（partition `electron-updater`），代理模式在 `useFeed` 按源切换
- 每次 checkForUpdates 包 **30s 整体超时**；changelog / releases API fetch 带 `AbortSignal.timeout(15s)`
- 三种来源（启动 5s / 周期定时 / 手动）共用一条路径；周期 `settings.system.updateCheckIntervalHours` 白名单 `{0,4,12,24}` 默认 4，0 = 从不；**所有 timer 必须 `.unref()`**；已有在途检查返回同一 promise（`checkInFlight`）
- 调度器由 `index.ts` 注入（`settingsStore.setUpdateScheduleApplier`）避免 import 环；applier 幂等，**interval 未变不重建定时器**；启动检查 `startupArmed` 每进程只武装一次
- `autoUpdater.autoDownload` 恒 false，单一事实源在 settings（`autoDownloadUpdate` 默认开；配置缺字段也默认开，显式 false 保留用户关闭选择）；下载失败落 error 不重试；**绝不自动退出安装**，`autoInstallOnAppQuit` 只覆盖用户自己退出
- 差量下载已禁用（`disableDifferentialDownload`）：GitHub 资产多段 Range 返回 501、通道被 prune 只剩最新 blockmap、NSIS LZMA 固相漂移 —— 注定失败且流量近乎翻倍
- `actedRelease` 单槽去重（announced/fetchHandled/downloaded/downloadedAnnounced）；`downloaded` 与 `fetchHandled` 必须分开判「已完成」；手动检查无条件清空记录；`update-not-available`/`error` **不清空**；下载失败回滚该次 `fetchHandled`；`update-available` 时该版本已 `downloaded` 必须先 `setState` 等价 downloaded 状态再早退（裸 return 会让「关于」页永远转圈）
- **下载停顿检测**：超过 `budgets.stall`（120s）无 `download-progress` 即判停滞 → 用自建的 `CancellationToken` **真取消** `downloadUpdate(token)`（只清应用层 `downloadInFlight` 没用：electron-updater 内部还有自己的 `downloadPromise`，重试会拿回同一个卡死的 promise）；取消后回滚该版本 `fetchHandled` + 落 `error` 态（electron-updater 对 `CancellationError` **不派发** `error` 事件，文案必须自己写）+ 下一轮周期才重试。`builder-util-runtime`（`CancellationToken`/`CancellationError`）是 electron-updater 的同版本传递依赖，现已提为**显式 `dependencies`**（主进程真实 import）
- **下载世代号**：`download-progress`/`update-downloaded` 是全局监听、不带归属，旧下载的迟到事件会污染新下载。`downloadGeneration` 每次下载自增，`activeGeneration`/`claimingVersion` 标当前尝试；进度只给「当前在途」着色，`update-downloaded` 另加版本匹配。**`downloadGenerationRelease(gen)` 必须带世代号、只在 `gen === downloadGeneration` 时清理** —— 旧 attempt 的 `finally` 可能晚于新 attempt 订阅，无条件清理会误伤新一代（新下载进度被丢弃 + 旧事件重新漏进来）
- 通知走托盘气泡：非 win32 / 无 tray / **有可见窗口**都不弹；自动下载时不弹「发现新版本」，手动下载完成也不弹
- 只走 NSIS exe（1.0.22 起无 MSI）；更新日志从通道 `release-notes.md` 读（直连 session），回退 releases API
- **渠道方针（2026-11-26 起）：GitHub 为主，Gitea 通道为国内兜底**。检查侧已是 GitHub 优先（见上）；发布侧 `scripts/release.cjs` 也改成 **先发 GitHub release、再发 Gitea release + 通道** —— 主通道先落地，中途挂掉时主通道是完整的。**GitHub 失败不许连累 Gitea**：错误先捕获，Gitea 照发，最后再抛（退出码非零 = 需要重跑；重跑安全，已传资产会跳过）。降级护栏 `assertNoDowngrade()` 两侧都查：GitHub 的 `releases/latest` 与 Gitea 通道 `latest.yml`，各只在本轮真要写它时才查，仍然 fail-closed（读不到就中止，只有真空 404 放行）

## 主题机制

- 终端主题派生 UI 配色：`theme/chrome.ts` 的 `applyChromeTheme` 写 `--chrome-*` 并派生 `--ot-*` 语义变量 + `color-scheme`
- `theme/semantic.ts` 是**零 import 纯模块**（测试经 Node 原生类型剥离直连，加 import 前先想清楚）；深色分支锁 SEMANTIC 锚点原值，浅色分支 `darkenToRatio` 按 WCAG 派生（正文 ≥4.5:1，语义基色 ≥3:1）
- **单一命名体系**：`semanticVars()` 的键**就是**最终 CSS 自定义属性名（如 `'--ot-text-muted'`）；加变量时 `OtVarName` 联合与 `semanticVars()` 两个分支三处一起改。键名拼错在读取处是 TS 编译错；`tests/ot-var-names.mjs` 锁「CSS 引用名 = JS 写入名 = global.css 声明名」
- CSS 一律 `var(--ot-*, 锚点兜底)`，**禁止裸颜色字面量**（`tests/css-theme-vars.mjs` fail-closed 扫描）；**canvas 绘制吃不到 var()**，图表类用 `useResolvedTheme()` + `semanticVars()` 取实色
- 浅色主题：内置 ANSI 调色板 16 色 + fg 全部 ≥4.5:1（`tests/theme-contrast.mjs` 守门；改色用 `darkenToRatio` 统一算法，不许手挑）；`minimumContrastRatio` = 用户设置 `terminal.minimumContrastRatio`（默认 **4.5**，1 = 关闭），背景图场景保底 4.5（xterm 把透明背景当黑）；计算在 `shared/contrastFloor.ts`（纯模块，`tests/contrast-floor.mjs` 守门），构造 + 热更两处都要用（正确拼写是 `minimumContrastRatio`）；浅色关 `drawBoldTextInBrightColors`；antd 浅色用 `defaultAlgorithm`（没有 lightAlgorithm）
- **为什么要这个下限**：有些全屏程序（如 Doubao CLI）会自绘**浅色背景**（消息卡片）却沿用终端的默认字色 —— 它按「宿主终端的调色板」选卡片色，而 ConPTY 的伪控制台默认是 Windows 传统色（白 = #f0f0f0），node-pty 又够不到伪控制台的调色板（Windows Terminal 是自己配的，所以那边显示深卡片+白字、正常）。深色主题下默认字色接近白 → **白字白底，完全看不见**。xterm 的对比度下限只调整「对比度低于下限」的单元格，所以主题自身的颜色不受影响，被程序画坏的单元格会被自动加深/提亮（实测 Doubao 卡片从 1.05:1 回到 10:1）
- 背景图三铁律：① `.terminal-view.has-bg-image .terminal-view-dock` 底衬强制 `#0d1117`，不能用 `--chrome-bg`（浅色下会把图洗白）；② MCR 提到 4.5（xterm 把透明背景当黑色亮度，会自动提亮深色前景）；③ 压暗层 `settings.terminal.backgroundImageDim`（0–90，默认 0）纯黑 scrim 靠 DOM 序压图（z-index 同层、位于图后 xterm 前），dim=0 不渲染零成本
- **背景图防呆**：`has-bg-image` 只在图片**真正加载成功**时才挂（`useBackgroundImageReady` 用 `Image()` 预载 `otimg://` URL）。文件被删 / 读取被拒时按「没配背景图」处理——底衬、透明 xterm 表面、4.5 MCR 全走无图分支，否则只剩一层黑底、看起来像主题失效。设置项**不清空**，文件恢复后自动回来。因此主题 / 对比度两个 effect 的依赖是 `themeOpts, bgActive` / `contrastOpts, bgActive`（`tests/terminal-theme-deps.mjs` 守这个契约），`bgActive` 只在路径变化或加载落定后翻转，不会在拖 opacity 滑杆时烧图集
- 标签强调色：`settings.tabAccentColor`（默认 `#3fb950`）经 `--tab-accent` 生效；`--tab-accent-fg` 明暗自适应
- antd 的 `colorPrimary` 由应用固定为 `semantic.ts` 的 `PRIMARY_COLOR`；画在主色填充上的标签色用 `onPrimaryLabel()` 对**填充色**推导，不要用对 chrome 背景推导的 `--tab-accent-fg`（后者在主色蓝上实测 1.5–1.9:1）

## 终端字体

- 引号包裹在消费点做：`fontStack.ts` 的 `quoteFontStack`（幂等）只在传给 xterm（构造 + 热更）与预览 inline style 时调用，settings 存用户原文；CJK 回退槽位 `settings.terminal.cjkFontFamily` 在 `appendCjk` 里**先拼栈再 quote**（一次切分）；枚举端 `font-list` 的 `disableQuoting: true` 不动
- `@xterm/addon-unicode11@0.10.0-beta.301` **精确锁定**（peer 恰好接受 6.1.0-beta.304）；**升 xterm 必须同步重配 addon 版本**。加载后 `unicode.activeVersion = '11'`，addon 随 term.dispose 连带清理
- `@xterm/addon-webgl@0.20.0-beta.300` **精确锁定**（peer 恰好是 `^6.1.0-beta.304`，与核心配对；**不升核心也能只换这个包**）。**不要降回 0.19.x**：0.19 的图集（texture atlas）失效用「消费一次」的 `_requestClearModel`，多 pane 共享图集时只有第一个绘制的 renderer 重建顶点模型，兄弟 pane 会长期采样陈旧纹理坐标 → 跑到图集页数上限（中文字形种类多，开久了必现）后整屏中文缺笔/串字；同时该标志**永不复位**，此后每帧整屏重建模型，直接吃掉主线程（实测 7 pane `long task ~6.4s`）。beta.300 起改为单调 `pageLayoutVersion` + 同宽合并校验 + 凑不齐 4 张同宽页时 `_evictAllPages()` 整体重建 + `clearTexture()` 补 bump。四个修复缺一不可；用「两台同配置终端共享图集，A 灌新字形逼出合并、B 只保持静态内容后对比画布 `readPixels` 哈希」的探针可复现：0.19.0 下 B 的哈希会变（画面花了，缓冲区文本仍是好的），beta.300 下哈希不变
- 上游仍未修（[xtermjs#6291](https://github.com/xtermjs/xterm.js/issues/6291)）：`BaseRenderLayer` 取图集用硬编码 `2048`、`WebglRenderer` 用 `MAX_TEXTURE_SIZE`，`configEquals` 比这个字段 → **每次 `options.theme` 赋值都会新建并丢弃一张 TextureAtlas**。`TerminalView` 的主题 effect 只在主题/背景图真变时才赋值，别改成每帧/每次 render 都写 `term.options.theme`
- `rescaleOverlappingGlyphs: true` 仅 WebGL 渲染器有效（把超宽字形压回格内）
- 字体下拉等宽徽标：离屏 canvas `measureText` 逐字符采样，误判只会漏徽标不会错标

## 终端尺寸同步

- `scheduleFit`：fit 后 **100ms 去抖**再发 PTY，跳过相同尺寸（防全屏 TUI 中间尺寸反复重绘）；fit 本身 **150ms 节流**（`fitThrottle.ts`，拖动窗口防主线程占满）；**首次 fit 绝不等待**（PTY 以占位尺寸启动，shell 可能已在画），重绑时重置
- PTY 输出经 `WriteBatcher` 批量进 xterm（~16ms 窗口合并，顺序不变）。两个接线点别漏：`markDead` 先 `flushNow()` 再置 dead 标志（PTY_EXIT 在数据之后、flush 定时器之前到达）；effect cleanup 里 `batcher.dispose()`。高亮流的 carry 也要一起释放（`flushPendingOutput`），否则会话最后一行输出会随会话一起消失

## 终端滚动条（xterm 6.1 自绘）

- xterm 6.1 的 `.xterm-viewport` 是**死层**（全 bundle 对它零 scrollTop/scrollHeight 读写），滚动条画在**兄弟节点** `.xterm-scrollable-element > .xterm-scrollbar > .xterm-slider`。xterm.css 里残留的 `overflow-y: scroll` 会让 Chromium 画一条满高、拖不动的原生滑块压在真条下面（白吃右侧宽度：`clientWidth` 比 `offsetWidth` 小），必须 `overflow: hidden`
- **`xterm-invisible` 有两种语义，别混**：`_hide(true)` → `xterm-invisible xterm-fade` = 「能滚但当前隐藏」；`_hide(false)` → 裸 `xterm-invisible` = 「不能滚」（备用屏 / 内容不满屏）。强制显形只能命中 `.xterm-vertical.xterm-invisible.xterm-fade`；命中裸 `invisible` 会在 alt screen 里点亮满高幽灵条并吞掉右边缘 10px 的点击与焦点
- 横向条恒为 HIDDEN 但 xterm 照建，且滑块样式是全局 `.xterm-scrollbar > .xterm-slider` 规则 → 会画满宽色带，必须 `display: none`
- 宽度 `SCROLLBAR_WIDTH=8`（`scrollbar.width`）。**它不影响列数**：FitAddon 读的是 6.1 已删除的顶层 `options.overviewRuler?.width`，`|| 14` 恒命中，右侧 gutter 永远留 14px
- 备用屏（vim/tmux/kimi Fullscreen 等）`scrollHeight == height`，滚轮与滑块同时失效是**设计使然**（备用屏无 scrollback），不是 bug；鼠标上报模式（`?1000h`）会让 xterm 主动交掉滚轮（`handleMouseWheel=false`），此时只有拖滑块有效
- **Windows ConPTY 会吞掉子进程的鼠标上报开启序列**：mes 里 `\x1b[?1000h?1002h?1003h?1006h` 只有在子进程**已进入 raw（VT）输入模式之后**写入才会被转发，之前写入的连同 `?7l` 一起丢弃（`?1049h`/`?1004h` 例外）。kimi-code 的 pi-tui 恰好是「先进备用屏再 setRawMode」，所以它的 Fullscreen 在 OpenTerminal 里拿不到鼠标上报，xterm 只能把滚轮降级成 `ESC[A/B`。换 node-pty 后端（自带 conpty.dll / 退回 winpty）**无效**，三种都丢
- 兜底在 `src/renderer/src/terminal/wheelFallback.ts`（纯模块，`tests/wheel-fallback.mjs` 守门）：备用屏 + `modes.mouseTrackingMode === 'none'` 时把滚轮翻成 `ESC[5~`/`ESC[6~`（PageUp/PageDown），`TerminalView` 用 capture 阶段 `passive:false` 监听并 `preventDefault`。**鼠标上报真开着的应用（vim/tmux）必须原样放行**，否则会抢掉它们自己的滚轮处理；普通屏（有 scrollback）绝不介入
- **Pi Agent（`@earendil-works/pi-coding-agent`，全局 `pi` 命令）默认 `tuiMode: "fullscreen"`**，走的是同一条病：它在 `beforeTerminalStart()` 里把 `?1049h` 与 `?1000h?1002h?1003h?1006h` **一次写完**，而 `terminal.start()`（进 raw）在这之后 —— ConPTY 实测只放行 `?1049h`/`?1004h`/`?2026h`，`?1000h/?1002h/?1003h/?1006h` 与 `?7l` 全丢。xterm 于是只剩备用屏没有 scrollback，滚轮降级成 `ESC[A/B`（Pi 当成输入框上/下箭头），表现为**完全滚不动**。Pi 认 `ESC[5~`/`ESC[6~`（`tui.altScreen.pageUp/pageDown`），兜底翻页对它有效。验证手法：node-pty 起 `pi` 抓宿主字节看哪些序列活下来 + 往 stdin 写 `ESC[5~` 看是否重绘

## 性能与安全边界

- `TerminalView` 用 **5 组 `useShallow` 字段级订阅**（fontOpts/themeOpts/bgOpts/highlightOpts/toolbar + rendererMode），**不要回到整对象订阅**（主进程任何设置写入都会让所有 pane 重写 options + refit）；`useResolvedTheme` 同理 shallow + memo
- `TerminalView` 已无 imperative handle；要「外部聚焦/清屏」需重新引入
- `FilePanel` 虚拟化：行高/字号单一数据源在 `FilePanel.tsx`（`BASE_ROW_HEIGHT=26` × scale 0.8–1.8，`localStorage: openterminal.sftpFontScale`，写成 CSS 变量 `--sftp-row-h`/`--sftp-fs`/`--sftp-fs-meta`/`--sftp-scale`），`sftp.css` 只消费变量、不得写死行高字号；`box-sizing: border-box` 是有意的；**antd Dropdown 会把 `ant-dropdown-trigger` 类克隆到子元素本身，禁止写 `.xxx .ant-dropdown-trigger` 后代选择器**（特异性会顶掉 `display: grid`）；行与滚动容器各挂一个 contextMenu Dropdown，容器的 `onContextMenuCapture` 记录「是否点在行内」、`onOpenChange` 据此拒绝打开，防两个菜单叠加
- 每个 dockview pane 内有 `PanelErrorBoundary`，pane 崩溃只卸载自己
- **本地路径准入**（`localPathGrants.ts`）：SFTP/ZMODEM 的本地路径必须来自系统对话框授权（进程级内存注册表 + realpath/stat 双重校验）；新增「渲染层构造本地路径传主进程」的调用点必须过这道门，别绕
- 背景图路径只能来自**背景图专用授权槽**（`grantPickedBackgroundImage` / `readBackgroundSource` / `serveBackgroundImage` + 启动时对已存值重新授权 + `saveSettings` 用同一槽拒绝未授权路径），`otimg://` 只服务该槽内文件。**两个槽刻意不互通**：上传/ZMODEM 授权（`grantPickedFiles`）不算背景授权，背景授权也不会让文件变成上传读源 —— `pickBackgroundImage`（图片对话框）只写背景槽，别图省事复用 `pickFiles`
- `keyPath`（SSH 私钥）：realpath → stat → 普通文件且 ≤1MB 才读；`src/shared/reservedAccelerators.ts` 是设置录制器与主进程 `applyGlobalShortcut` **共用**的保留键表，加新全局快捷键两边自动一致
- SFTP 操作有 per-op 超时（`bounded()`：元数据 30s / 传输块 60s / open 10s），超时驱逐半死通道并重试一次；`setSftpTimeouts`/`setUpdateTimeouts` 是测试缝，生产无调用者，别接设置项；`hasSftpGeneration`/`getZmodemSendState` 同为**只读**测试缝（前者断言世代条目已释放，后者读引擎字节计数 —— 进度广播有 150ms 节流，park 期间从事件流读不到）
- **SFTP 单飞 + 世代号**（`sftp.ts`）：`sftpOpening` 必须在 await **之前**同步登记，`finally` 用**身份比较**删除（迟到的 open 不能删掉新条目）；`sftpGenerations` 记世代，世代不符或超时后迟到的通道走 `discardOrphanWrapper`（**先挂 `'error'` 监听再 `end()`** —— ssh2 的 `doFatalSFTPError` 会 `sftp.emit('error')`，无人接就是未捕获异常）；`withSftp` 只驱逐**自己**失败的 wrapper；`evictSftp` **不**清 `sftpOpening`（open 在飞时清掉，迟到回调会把半死通道复活）；世代条目由 `maybeReleaseGeneration` 两层释放（`evictSftp` 末尾 `queueMicrotask` + `sftpOf.finally` 重试），条件是「`clientProvider` 已空 + `sftpOpening` 无条目」，两者缺一不可
- zmodem 发送侧背压字段：`pendingBytes`（被拒的块，drain 后才折进 `bytes`）、`lastWriteAccepted`（任一次写被拒即 false）、`waitingDrain`（`sendOneFile` 正 park 在 `'drain'`）；`accept()` 只在写入被接受或 drain 恢复后调用。teardown 时 `send_offer` 的等待必须可取消（`engine.cancelSend` + `Promise.race`），否则 abort 后迟到 ZRPOS 永不到达、`runSend` 永久 pending
- `src/main/sftp.ts` 的 3 处超时计时器**刻意不 `unref()`**：离线测试进程依赖它们吊住事件循环，补上 `unref()` 会让 `tests/sftp-timeout.mjs` 以退出码 **13（EXIT=13）** 报 `Detected unsettled top-level await` 失败；`src/main/ssh.ts` 两处与 `src/main/updater.ts` 的定时器则照常 `unref()`，别把 SFTP 的例外"顺手补齐"
- **PTY_EXIT 一次性广播不重放**：晚绑定的窗格靠 `sessionState()` + `sessionExits`（FIFO 上限 512）补偿；SSH 飞行中连接登记 `pendingOpens`，`killPtysByOwner`/`killAllPtys` 靠它中止握手
- zmodem 接收路径背压靠 `pauseSource`/`resumeSource` 钩子（fs WriteStream 缓冲无上限）；`touchActivity` 只在写入被接受或 drain 恢复时计数，否则 stall 看门狗会把「堆在缓冲里」当进展；删除路径 ENOENT 一律视为已删成功（重跑必须容忍「目标已消失」）
- `webPreferences` 显式写死 `contextIsolation: true / nodeIntegration: false / webSecurity: true`
- 标签自动标题是**存储的显示文本**：`shared/terminalTitle.ts` 用全部 4 语言 pattern 反解（任何语言生成的都认出），渲染用当前语言；SSH 面板标题是用户起的连接名，永不动

## 锁屏

- 只用主窗口内不透明遮罩（`.lock-screen`，z-index 4000），**不建第二个窗口**；锁定时 `.app-root` 设 inert 并**保持挂载**（卸载会杀会话）；antd portal 挂 body 不在 `#root` 内，锁定时 body 下 `#root` 以外子节点也要 inert，且用 `MutationObserver` 盯新挂 portal 补 inert（observer 只在锁定时存在，解锁恢复）
- 密码 verifier 在 `<userData>/lock.json`（`lockStore.ts`）：scrypt(N=16384,r=8,p=1) + 每次写入重新生成盐 + `timingSafeEqual`，不存明文；格式不对当「未配置」，`version` 不认识每进程 warn 一次
- 锁状态由主进程独占（`lockController.ts`），salt/hash/密码永不出主进程；`lock-state.json` 每次变化立即写（强杀/崩溃重启仍锁）；恢复的 cooldownUntil 夹紧 now+30s 防时间回拨；冷却阶梯 1s→2s→5s→10s→30s；`setPassword`/`clearPassword`/`unlock` 走串行队列
- 闲置锁屏：`powerMonitor.getSystemIdleTime()` 15s 轮询，读不到当「不闲置」；`autoLockMinutes` 白名单 `{0,1,5,15,30,60}`，0 = 从不
- 清除密码会一并关 `settings.lock.enabled`/`lockAtStartup`（设置页文案承诺，别留着静默重新武装）
- 锁定期间：`before-input-event` 吞 F5/Ctrl+R、Ctrl+±0、Ctrl+Shift+I/J/C（判定抽在纯模块 `lockShortcuts.ts`，无 Electron 依赖可测）；**应用菜单整块置 null**（菜单项点击不走 before-input-event；启动恢复锁定由 index.ts 直接补一次）；渲染层 `dataset.locked` 守卫**只许 return 跳过自身逻辑，绝不 preventDefault**（窗口级 preventDefault 会把密码框输入杀掉，v1.0.17 回归）
- **Ctrl+L = 立即锁屏**：仅锁定真生效时才 preventDefault，未设密码保留给 shell 清屏；长按 auto-repeat 跳过；已锁定不再拦截；窗口藏托盘后无效（刻意取舍：全局注册会抢所有应用的键）；Ctrl+L 是保留键，录制器与主进程 `applyGlobalShortcut` **两侧都拒绝注册**
- 启动初值用 `null` + `.lock-screen-boot` 纯色层（防给无密码用户闪一帧锁屏）；`getLockState()` 失败落到「locked 且未配置」（主进程对无 verifier 的解锁直接放行）
- 测试：`node tests/lock-store.mjs` / `lock-controller.mjs` / `lock-shortcuts.mjs`

## 布局模板（工作区）

- 应用外来模板时 `fromJSON` 中途失败，dockview **先清空再抛错**——旧会话在抛错前已被 `onDidRemovePanel` 杀掉。失败路径：先 `toJSON()` 快照 → 只回灌**这次真的被 fromJSON 触碰的** dockview（回灌会清空，别灌没碰过的）→ `rebindRestoredPanels` → kill 没有面板引用的旧会话 → `message.error`；`JSON.parse` 失败同样要提示
- 会话计数不靠累加器：`releaseSession` 直接扫 `api.panels`（累加器与「updateParameters 原地换会话」「整块布局替换」脱节）
- 旧版（M6.1 前单 dockview）模板只喂 terminal dockview：rebind 与收尾 kill 按 `sshTouched`/`live` 门控，否则会把活 SSH 面板降级成终端再杀会话
- 主机密钥队列只渲染队头；TTL `DEFAULT_TIMEOUTS.prompt`（120s）超时后主进程不再广播，渲染层同 TTL 定时清扫（`HOST_KEY_PROMPT_TTL_MS`，两处必须同步改）；`respondHostKey` 等 IPC 调用**不得写进 setState updater**（React 可能重放）
- **tab 关闭二次确认**（`settings.terminal.confirmTabClose`/`confirmSshTabClose`，默认关）：dockview 8.2.0 没有可否决的关闭前钩子，杀会话在 `onDidRemovePanel` 之后无法回滚——`TerminalTab` 与 `AgentChatTab` 所有用户关闭入口（× 按钮、右键菜单、Delete/Backspace）必须走共享 `requestCloseTargets`（`tabCloseConfirmStore.ts`，纯判定在零 import 的 `tabCloseRules.ts`），确认弹窗唯一宿主是 `Workspace` 里的 `TabCloseConfirmModal`；纯聊天标签自身永不触发确认（按 `chatId` 识别，不看 `sessionKind`），但聊天标签的「关闭其他/右侧」含需确认终端目标时必须弹确认。键盘路径靠 `.dv-tab` 外壳上的原生捕获监听，仅在需要确认时 `preventDefault`（无需确认时放行 dockview 原生处理以保留相邻标签焦点迁移）；程序性路径（会话已死自动关、模板应用）直接 `api.close()` 不走

## 套餐工作区数据面（P1a）/ 账号管理页（P1b）/ 套餐计划页（P2）

- 契约 `src/shared/usage.ts`：`UsageAccount` 只有 `hasKey`，任何公开形状都不得带 apiKey/密文；sanitize 纯函数是 IPC 与缓存文件的唯一入口
- 账号密文在 `src/main/usage/accountsStore.ts`（safeStorage、`plain:` 迁移、损坏文件 `.bak`），密钥只经 `getSecret` 进主进程刷新链路
- 21 家适配器在 `src/main/usage/providers/`（按 registry 顺序）；文案 key 为 `usage.providers.<id>.tagline`，zh-TW/ja 必须真译，缺译会显示成 key
- **CLI 配置入口**：`OpenTerminal.exe usage add --provider <id> --api-key <key> [--label name] [--base-url url] [--user-id id] [--currency CNY|USD]` 直接写入账号存储，不打开 GUI；`usage list` / `usage remove --id <id>` / `usage providers` 查看与删除。实现在 `src/main/usage/cli.ts`，由 `src/main/index.ts` 在单实例锁之前拦截
- 自建网关两家（`newapi` / `sub2api`）都是 `skipPreflight`：`buildRequest` 只返回占位地址，真实请求在 `parseResponse` 内经 `ctx.fetch` 发；账号必须填 `baseUrl`（`normalizeBase` 去尾 `/` 再剥一层 `/v1`）。凭据不同——NewAPI 要网页后台 Access Token + `New-Api-User` 头（账号 `userId`），Sub2API 复用推理 key
- NewAPI 的 `/api/status`（`quota_per_unit` + `custom_currency_symbol`）模块级缓存 5 分钟且**只缓存成功**，失败回退 500000 / `$`；币种归一 `¥`/`￥`→CNY、`$`→USD、`¤`→credits（配额）、未知符号原样当 unit（别谎报 USD）。账号可选 `currency: 'CNY' | 'USD'` 覆盖站点符号（`supportsCurrencyOverride` 控制表单显示，保存/测试连接都携带）；钱包 `quota`/`used_quota` 都除 qpu，0/0 = 无限（`unit:'unlimited'`）；订阅行在前钱包行在后，`next_reset_time` 秒/毫秒都收
- Sub2API `GET {base}/v1/usage`：`isValid:false` → keyInvalid，缺 `mode` → notGateway；行序 quota → rate_limits（5h/1d/7d）→ 仅 `mode==='unrestricted'` 才出订阅日/周/月窗口 → 全空才用 `balance`/`remaining` 兜底 → 仍空 noUsage；`reset_at` 走 `Date.parse`
- 账号可选字段 `baseUrl`（≤200）/`userId`（≤60）/`currency`（仅 CNY/USD）：`sanitizeUsageAccountInput` 空串/非字符串**不产键**，`accountsStore` 落盘与 `toPublic` 都带、更新时省略即删除，`refresh.ts` 经 `ParseContext` 交给适配器；渲染层表单只在对应 provider capability 为真时提交这些字段
- provider 请求只在主进程 `refresh.ts` 发（渲染层 CSP 无 connect-src）：15s 超时、`Promise.allSettled` 并发、结果键 `accountKey(providerId,index)`；定时器必须 `.unref()`
- `refreshAll` 才落 `usage-cache.json` 并广播 `usage:changed`；`refreshAccount`/`testAccount` 不落盘、不缓存、不广播
- 账号页（P1b）：`usage/usageStore.ts` 是唯一 IPC/广播入口（模块级单订阅、hydrate 幂等），`AccountsView.tsx` + `AccountDrawer.tsx` 只读 store；分组/结果摘要/相对时间在零 import 的 `accountsViewModel.ts`（`tests/usage-accounts-view.mjs` 守门）。apiKey 只存在于抽屉 state 与 IPC 载荷，不写 store、不回显、不打印
- 套餐页（P2）：零 import 的 `plansViewModel.ts`（`tests/usage-plans.mjs` 守门）从 providers/accounts/results 生成卡片。只纳入 **enabled && hasKey** 账号，但序号按同 provider 的**全部账号**编号（与 `groupAccounts`/`accountKey` 一致）——禁用或无密钥账号不会让其它卡换 key。percent/balance/expiry 提取对齐源 `buildPlanCards`：`unit === UNLIMITED_KEY` 才是无限窗口；`attention` 的默认值仍是 pct≥**90**，P4 起 `PlansView` 传 `settings.alerts.thresholds.highUsagePct`，套餐卡与告警共用同一阈值；缺失 result → `unconfigured`，loading/error/idle 不伪造窗口/余额/到期
- `UsageSettings.planOrder: string[]` 持久化在 `usage-settings.json`（**不进**全局 AppSettings）；`sanitizePlanOrder` 过滤非字符串/空白、去重、单 key ≤128、上限 500，`setSettings` 的部分更新不会重置其它字段。排序三函数 `applyPlanOrder`（已存优先、未知 key 稳定排末尾）/`mergeVisibleOrder`（筛选后只回填可见槽位，隐藏项不动；未知/重复 visible key 忽略，短列表不丢槽）/`moveKey`（越界/同位/非整数返回副本）
- 套餐 UI：`PlansView.tsx` + `PlanCard.tsx`；`UsageWorkspace` 的 `USAGE_TABS` 首项是 `plans`（套餐计划），默认 tab 也是 `plans`（账号管理为第二项）。provider/account 筛选；HTML5 原生拖拽 + 每卡前/后移按钮（键盘可达），排序保存失败走 `message.error` 且不假装成功；倒计时统一 30s tick，靠 IntersectionObserver（工作区用 display:none 隐藏时）与 `visibilitychange` 暂停，不按卡建定时器

## 告警中心（P4）

- 纯算法在 `src/shared/usage/alerts.ts` + `alertText.ts`（**零运行时 import**，`now` 显式注入，translator 注入）；`tests/usage-alerts.mjs` 直连。三规则照搬源：窗口即将重置（info，`0 < resetInMin <= resetSoonMin` 且 pct<100）、高用量（pct ≥ 阈值，≥100 升 danger）、低余额（`remaining <=` 币种下限）；`resetsAt <= now` 的 stale 窗口不派生前两类
- 合并语义：存活行保留 `firstSeenAt`/`read` 并把 `lastSeenAt` 打成本轮；条件消失的行标 `resolved`、按 `lastSeenAt` 保留 **48h**；`loading`/`error` 账号的行原样保留（瞬断不是「已恢复」的证据）；resolved 不计未读、不弹窗、不推送、不托盘
- **告警 id 用公开 `accountKey`**（`accountKey:kind:metricId`，恢复行再加 `:resetsAt`），与快照的稳定 id 不同。账号增删/换 provider 必须先 `computeAccountKeyRenames(before, after)` 再 `remapAlertItems`/`remapResults`/`remapPlanOrder`：**先丢弃被删 key 的行，再迁移 survivor**，否则新占用该序号的账号会继承别人的已读与首见时间。快照不改（已用稳定 id）
- 生存在主进程：`src/main/usage/alertEngine.ts` 独占 `<userData>/usage-alerts.json`，只有 `refreshAll` 完成后派生；master off 不派生、清恢复 timer，但保留历史与已读并照常广播（渲染层仍要能读到历史）。`getAlertState` 永不返回 `newAlerts`，重启/水合不重放弹窗
- `UsageSettings.alerts`（enabled/desktopPopup/trayBalloon/pushEnabled/thresholds）随 `usage-settings.json` 持久化；**部分更新走 `mergeUsageSettings` 三级深合并**（`alerts` → `thresholds` → `lowBalance`），切通道开关不得重置阈值与币种下限。阈值 clamp 5–720 / 50–100 / 0–1e6，币种只认 CNY/USD/HKD/TWD（key 归一大小写）
- 恢复 timer：一条 high-usage 的 `resetsAt` 一个一次性 `setTimeout`，`reset+1s` 才播；延迟超 `2^31-1` 半程唤醒重挂；**必须 `unref()`**；同 reset 点已有 restored id 不重复；master off / dispose 全清；回调异常被吞
- `onAlertsChanged(event, settings)` 是托盘与 P4b 推送的唯一接点（收到完整 alerts，不是只有新告警）。托盘走 `tray.notifyUsageAlert`（复用 `notifyUpdate` 的 win32 + 无可见窗口守卫），只在 `enabled && trayBalloon && newAlerts.length>0` 时播报
- 渲染层 `usageStore` 双模块级订阅（`onUsageChanged` / `onUsageAlertsChanged`）；`UsageWorkspace` 是通知宿主（antd notification，水合/历史不弹、master off 不弹、每事件只消费一次），导航右侧是未读铃铛与总开关。`AlertsView.tsx` 负责列表/筛选/已读/阈值与三通道开关 + P4b 渠道配置区；视图纯函数在零 import 的 `alertsViewModel.ts`
- **通知宿主的排序约束**：drain 在 alert 事件的 microtask 里读 `settings.alerts.enabled`，所以 `refresh.ts` 的 `setSettings` 必须**先 `emit()`（唯一一次 USAGE_CHANGED）再 `alertEngine.applySettings`**（后者会同步 derive 并广播 alerts）；反序时「重开 master」的告警会被旧 `enabled=false` 吞掉。`tests/usage-alert-engine.mjs` 第 7 节锁真实通道顺序与「只播一次」
- 阈值编辑只能 blur/Enter 提交、Escape 放弃、空值不写（按 keystroke 写会让 clamp 改写输入，`100` 永远打不进去）；**Enter 只用 InputNumber ref 触发 `blur()`，提交只走 `onBlur`**（Enter 也会触发 blur，两处都 commit 会提交两次；antd 6 把 `onKeyDown` 挂在根 div 上，`event.currentTarget` 不是 input，不能直接 `.blur()`）

## 告警推送（P4b）

- 契约 `src/shared/usage/push.ts`（**零 import**）：9 渠道 id + `PUSH_CHANNEL_META`；公开形状 `PushChannelPublic` 只有 `enabled/configured/host/target/has`，**绝不带 URL/secret/token/key/topic**；写草稿空串保留旧值、`clearSecrets` 显式清除；日志 ≤30、冷却 4h、退避 30min。四语言键集由 `tests/usage-webhook-channels.mjs` 比对（含 catalogue 的 name/hint/field/placeholder key）
- `webhookChannels.ts` 是唯一 payload/签名/成功判定表：飞书 `HmacSHA256(key=ts+"\n"+secret,"")`、钉钉毫秒时间戳 + URL 编码 HMAC、Slack 强制 `https://hooks.slack.com/` 且纯文本 `ok`、ntfy 必须有 JSON receipt、weixin 无 ack 报 `weixin-noack`。`webhookSend.ts` POST 15s 超时、`redirect:'error'`、传输错误最多重试 1 次、平台确定性错误不重试、iLink prepare-failed 先 `recover` 再重试；**错误文案必须过 `redactPushError`**（凭据值 + URL + 单行 300 字符）才能返回或落日志
- `pushStore.ts` 独占 `<userData>/usage-push.json`：`cred_enc` 用 safeStorage 密文、非打包版无 keychain `plain:` 兜底、打包版无 keychain **拒绝保存**、打包版 keychain 可用时把遗留 `plain:` 重加密、坏文件留 `.bak`；冷却表 500 / 退避表 20 / 日志 30。公开形状只能经 `publicPushChannel` 生成，`listLogs` 不含凭据
- `weixinIlink.ts` 只保留 auth headers + `ilinkGetUpdates`（cursor 语义，不迁 QR 登录、无 `qrcode` 依赖）；`weixinSession.ts` 工厂移植 warm/recover/后台长轮询与 `<userData>/weixin-ilink-cursor.json`（token 只存不可逆哈希键），**所有内部 sleep/timer 都 `unref()`**
- 引擎 `push.ts`：仅 `alerts.enabled && alerts.pushEnabled` 时工作，过滤 `read`/`resolved`；每渠道 `${channel}:${alertId}` 冷却 4h、失败退避 30min、成功清退避；**批次 Promise 链串行**（防两次 offer 都读到空冷却表而双发）；渠道独立失败；手动 `testChannel` 绕过两表且不写冷却；每小时 `.unref()` 定时器用 `getAlerts/getAlertSettings` 复推当前未读集（`refreshMinutes=0` 也能在冷却后恢复）
- IPC：`USAGE_PUSH_SETTINGS_GET/SET`、`USAGE_PUSH_TEST`、`USAGE_PUSH_LOGS_GET/CLEAR`。`main/ipc.ts` 的 `onAlertsChanged` **先触发推送再走托盘气泡**；`USAGE_ALERTS_SETTINGS_SET` 由关到开、或 `USAGE_PUSH_SETTINGS_SET` 保存渠道后，若 `enabled && pushEnabled` 立即用 `getAlertState().alerts` offer 一次
- 渲染层 `PushChannelsSection.tsx`：9 渠道独立草稿表单、显式保存、测试、清除凭据；已配置字段占位「已保存，留空保留」；微信只填现有 botToken/userId（无扫码）。样式全走 `var(--ot-*, 兜底)`。测试：`tests/usage-webhook-channels.mjs`（9 渠道 payload/签名/成功失败/截断/ack + 四语言键集）、`tests/usage-push.mjs`（真实临时文件 + 本地 HTTP 夹具：密文/plain:/拒写/迁移/公开形状无秘密、冷却/退避/串行/重启/手动旁路/小时 timer、wecom+telegram+ntfy 成功失败、错误脱敏、iLink 恢复），把测试数带到 57 / 步骤 58（P5 的 `tests/usage-agent-paths.mjs` / `tests/usage-agent-config.mjs` 把测试数带到 59 / 步骤 60）

## 趋势分析（P3）

- 快照契约 `src/shared/usage/snapshots.ts` 与趋势算法 `src/shared/usage/trends.ts` 都是**零运行时 import** 的纯模块（测试用 Node 原生类型剥离直连）。snapshots 负责：5min 节流、90 天保留、每账号 1000 条上限、文件输入清洗、本地日历日序列、跨空白/重置的消耗语义、多币种余额与 pct 平均；trends 全量移植 `RANGE_DAYS`/`sliceRange`/`densifySeries`/`selectTrendSource`/`filterByModels`/`bucketize`/`computeTotals`/`buildCumulative`/`buildModelRows`/`groupModelDaily`/`modelSlots`/`modelColor`，不得改成简化版
- **稳定身份**：`<userData>/usage-snapshots.json` 以不可变 `UsageAccount.id` 为 key（**不是** providerId-index）。`createUsageService.getSnapshots(publicKeys, days)` 把渲染层当前的 `accountKey(providerId,index)` 映射回 id 再返回；未知/已删除 key 忽略，days clamp 1–90（null = 90），key 去重。删除账号时同时删除其历史；**不要再引入 provider-index 历史 remap**（源项目的 rename 方案只是 key 不稳定时的补丁）
- 只有 `refreshAll` 完成且账号结果 `status='ok' && Array.isArray(metrics)` 才记录快照（时间 `result.fetchedAt ?? now()`）；错误 / unconfigured / `refreshAccount` / `testAccount` / 启动读 cache 都不记录。快照写失败只影响快照文件，绝不影响 cache、广播与刷新结果
- 快照不进入 `UsageState` / `USAGE_CHANGED`；渲染层按需经 `usage:getSnapshots` 拉取。`UsageSettings.displayMode: 'all'|'no-cache'`（默认 all）随 `usage-settings.json` 持久化，非法值回退 all，部分更新不得重置 refreshMinutes/displayCurrency/planOrder
- 消耗语义对齐源：与上一次有 `used` 的观察比较，下降/重置贡献 0（单账号时该日为 null），首次观察没有基线，跨空白天与更早观察比较；多账号求和，无观察为 null。余额**按币种分行、绝不跨币种相加**，同币种只对当天有数据的账号求和（available-data 合计）；pct 对当天有值账号取平均；缺失点断线，不补 0
- 页面顺序固定 `scan → archive → snapshots`；`hasModelDetail` 只为 scan 为真，模型筛选/按模型视图只在有模型行时出现。快照模式显示账号筛选，scan 模式不显示（避免误读成本地 Agent 过滤）。快照累计必须标「首次启用以来 / 最多 90 天」，不能冒充 all-time；calls/cache hit/speed/credits 无数据时显示不可用或隐藏，不能把 0 当测量值
- 图表是纯 SVG + CSS（不引入 motion/图表库）：`usage/charts/` 的 StackedBarLineChart / MultiSeriesChart / ModelCompareChart / ChartLegend / ChartTooltip，`chartMath.ts` + `useChartKeyboard.ts`。`MultiSeriesChart` 的 `values` 是 `(number|null)[]`，null 必须断线；键盘 Left/Right/Home/End/Escape 读数，aria-live 只在键盘操作时播报；tooltip 边缘吸附不溢出卡片；定时器/rAF/observer/listener 必须清理，跨午夜 today 低频且仅在可见时运行
- 模型调色板只能返回 `var(--ot-chart-N, 深色锚点)`；主题变量 `--ot-chart-1…8` 与 `--ot-stack-cache/input/output` 在 `theme/semantic.ts` 的 OtVarName/SEMANTIC/两个分支三处同步，`global.css` :root 补深色兜底，浅色用 `ensureContrast(...,3)` 派生。`tests/usage-snapshots.mjs` / `tests/usage-trends.mjs` 守门。P4 的 `tests/usage-alerts.mjs` / `tests/usage-alert-engine.mjs` 把测试数带到 55 / 步骤 56；P4b 的 `tests/usage-webhook-channels.mjs` / `tests/usage-push.mjs` 带到 57 / 58

## 关键词高亮

- 预设 `DEFAULT_HIGHLIGHT_RULES`（22 条）在 `shared/settings.ts`，引擎 `highlightEngine.ts`；规则按 priority 升序，**先匹配先得 span**，重叠跳过
- 词边界是全部难点（改关键词跑 `node tests/.hl-rules.cjs`）：状态符号（✓✔✅✗❌⚠）不进 `\b` 组（`\b✓` 永不成立，写第二分支 + `\uFE0F?`）；状态类 priority 在 `shellkw` 之前（`done`/`if` 归属）；delop/createop 只列操作动词，shell 关键字仍归 shellkw；词干自带词尾（`DELET(?:E|ED|ES|ING|ION)`），不成词词干强制词尾；裸 3 位数 / MAC / 短哈希不能单独成规则（须上下文锚点）；lookbehind/lookahead **只圈关键词本身**（圈多了 bands 会读错数字，如 `HTTP/1.1 404` 只该着色 `404`）
- bands 数值分级：匹配里**第一个数字**定色，最后一个 `min <= 值` 胜出；`percent` priority 22 必须早于 `numbers`(25)
- 锚定：规则作用于转义序列之间的 text run，默认无 m flag，裸 `^` 锚 run 起点非行首；行首锚定用 `(?<=^|\s)` 或 `lineAnchor: true`（编译成 gm/gim）
- **SGR 回放四护栏**（全踩过坑，别拆）：① reset 判定必须解析参数（`ESC[0;32m` = 复位+设色，只认两种规范写法会让累积器逐行膨胀直至恢复永久失效）；② 回放闸门按序列条数 `MAX_REPLAY_SEQUENCES=3`，不是字节数（同义写法长度差 4 倍；`MAX_RESTORE_LEN=256` 只是累积器内存上限），闸门有边界用例（3 放行 / 4 丢弃），改 `MAX_REPLAY_SEQUENCES` 必须让 `tests/hl-rules.mjs` 变红；③ 恢复串只插在可见间隙（`MIN_GAP_FOR_RESTORE=3` 个可见字符）——每 span 都恢复会让密集真彩 TUI 膨胀 4.3x、渲染线程卡 18s，现在 3.05x；④ 改以上任何参数必须重跑 `tests/hl-rules.mjs` 的 `[restore cost budget]` 段（断言 < 3.2x）
- `ESCAPE_RE` 的 CSI 参数类必须含私有前缀与中间字节（`[0-9;:?<>=]*[ -/]*[@-~]`），且 final 字节类是 `[@-~]`（ECMA-48 的 CSI final 在 0x40–0x7E，**不限于字母**，`~ @ { | } [ \ ] ^ _` 都能结尾）：漏了 `<>=` 会让 `ESC[>4;1m`（modifyOtherKeys）/`ESC[<0;1;2M`（SGR 鼠标）这类序列所在行之后的关键词全部失高亮；漏了 final 到 `@`/`~` 会让 `ESC[1~`/`ESC[200~`/`ESC[2@`（键上报 / 粘贴 / 插入）同一行之后的关键词失高亮（vim/tmux 正好发这些）
- 超长行降级：run 有 >4KB 行时按 `\n` 逐行，超长行原样透传不上色（该 run 放弃跨行匹配）；不变式：**任何 >4KB 的行不进用户正则**。性能护栏：`MAX_CHUNK` 512KB 整块跳过 / `MAX_LINE_LEN` 4KB / `MAX_PER_RULE` 300；实测全预设 4–9ms/块，最贵的是 http/percent/danger
- **ReDoS 三层别混**：① `isReDoSProne` 只是编辑器即时提示（有漏判误判，不当执行依据，文案只能说「通过当前探针」）；② 执行闸门在 `compileRules`/`compileLinkRules`——内置预设按 pattern+flags 精确命中白名单放行，自定义规则须 `RuleValidation.state='passed'` 且 **pattern/flags/probeVersion/runtime 四项全匹配**，pending/quarantined/失配一律跳过，编辑器预览与链接 provider 同一闸门无旁路；对缺失/过期/畸形/导入的证明一律 fail-closed，但四项全匹配的 `passed` 证明被当作校验器自己的记录无条件信任——settings.json 的所有者本就在信任边界内、可以伪造证明，闸门防的是误写、异构构建和导入，不防文件所有者；③ 动态校验 `redosValidator` + `redosProbeWorker`（`?nodeWorker` 产物）：24 条固定探针 ≤4KB、500ms 硬超时由主控计时并 terminate → quarantined，Worker 崩溃重试一次回 pending，不可用也回 pending；并发上限 2、同 key 去重、空闲回收；默认纯预设安装不启动 Worker。runtime 指纹由 `ruleRuntime` 安装、renderer 经 `AppInfo.runtimeKey` 对齐；validation 是规则内部元数据——导入的裁决不作数，导出剥离
- 模式三档 `highlightMode` all/basic/off（读取一律过 `highlightModeOf` 兜底）：basic 只跑 `basic: true` 的规则（预设 5 条：danger/secret/okstate/warnstate/badstate，用户可给自建规则打标；`basic` 集合必须是 safety+status 子集，有测试守）；off = **清空规则集**而不是绕过 `HighlightStream`（stream 会 hold 尾部文本，绕过丢字节）
- 开关键名：`highlightStats` / `highlightThemeColors` / `highlightPerHost`（均默认关）与 `highlightGroupByCategory`（只影响设置页分组展示，热路径不涉及）；分类集合 `safety|status|file|net|text|metric` 单表在 `PRESET_CATEGORIES`
- 按主机绑定：`HighlightProfile` 存 `AppSettings.highlightProfiles`（清洗在 `shared/highlightProfiles.ts`），`ruleIds` 空 = 全部规则；绑定存在 **connections.json**（`SshConnection.highlightProfileId`），`TerminalView` 只在 mount 查一次，改绑定要重开会话。**新增连接字段必须同时改三处**：`PUBLIC_KEYS`、`toPublic()`、`saveConnection()` 新记录字面量，漏一处该字段在某条路径静默丢失
- 跟随主题 `highlightColors.ts`：按**色相分桶**映射到当前主题 ANSI 调色板（不用最近色，防语义漂移），亮度决定普通/bright 色，饱和度 <0.15 中性色保持原样，**背景色不映射**；编译期一次完成，编辑器预览走同一函数
- **规则色是给终端画布选的**：程序自己给文字上过色时（`SgrState` 追踪到显式前景色：`30-37`/`90-97`/`38;5;n`/`38;2;r;g;b`/`38:2::r:g:b`），高亮**不再改色** —— 否则一句程序自己配色的话里会混进两套颜色（截图里 TUI 的灰句子里冒出绿色的 "created"）。设置项 `settings.terminal.highlightRespectAppColor`（默认开）。**只认显式前景色**：粗体/下划线/背景色不算（否则程序开一次粗体就再没高亮）；`39`（默认前景）把文字交还给高亮；`48` 的扩展参数要跳过，否则背景的分量值会被当成前景色码
- **告警规则永远照画**：带 `notify` 的规则（出厂只有 `secret`）即使在程序配色段里也必须上色 —— `MatchListener` 只对**画出来的** span 触发，跳过它等于「密钥滚过去了但没人收到告警」。`CompiledRule.alwaysPaint` 就是这条（= `rule.notify === true`）；引擎在该段只扫 `alwaysPaint` 的规则，其余规则整段让位
- **前景色追踪零分配**：`SgrState.trackForeground` 逐字符扫参数串，**不要用 `split(';')`** —— per-cell 重绘的 TUI 每秒几千条 SGR，每次 split 留下的数组和字符串全成垃圾（实测占整个高亮 pass 的 16%）。改写后 5.5%。`readSgrParam` 读不出纯十进制就返回 NaN（畸形参数不动前景色）
- **设置页预览要自己修对比度**：规则色是给终端画布选的，设置面板是另一个底色（antd `colorBgElevated` = `mix(bg,fg,0.1)`），浅色主题下 21 条出厂色全部只有 1.4–3.2:1 → 示例文字看不清；终端靠 xterm `minimumContrastRatio` 兜底，设置页没有这层。`theme/semantic.ts` 的 `ensureContrast`（浅底压暗 `darkenToRatio`／深底提亮 `lightenToRatio`，目标 4.5:1）在画之前修色，规则表「预览」列与编辑器实时预览都过它。守门 `tests/highlight-preview-contrast.mjs`（19 主题 × 出厂规则色 + band 色全 ≥4.5:1）
- 统计按 pane 实例聚合（`crypto.randomUUID()` 的 pane id，**不是 sessionId**）；sink 只在开关开时挂（默认路径不插桩），**每秒发一次快照**不是每块；卸载与关开关都注销，重绑定不注销；编辑器预览输入截断 2000 字符
- 导入/导出：`shared/highlightIO.ts` 管 JSON 信封（kind/version，外来 JSON 拒绝）；渲染层用剪贴板 + FileReader + Blob 下载，**不新增 IPC**；预览走 `previewSpans` 且带上当前其它规则（span 被抢走能看出来）
- `caseInsensitive: true` 编译成 `gi`；`okstate` 带 `(?<!not\s)` 把 `not ok` 让给 badstate
- 升级旧安装：`settingsStore.refreshBuiltinRules` 只升级**仍是出厂 pattern** 的内置规则（保留用户颜色/优先级/启停），且仅当规则集恰好等于旧预设集才追加新增；改预设 pattern 同步更新 `LEGACY_BUILTIN_PATTERNS`/`LEGACY_BUILTIN_IDS`（当前已含 `url: 'https?://[^\\s]+'`）

## 可点击链接规则

- 内置链接 `urlLinks.ts` 的 `findUrls`（4 条写死正则）**不动**；用户自定义规则叠加其上
- 引擎在 `shared/linkRules.ts`（可被 `tests/link-rules.mjs` 直连；它 import 共享 `ruleValidation.ts`/`redosProbes.ts`，说明符必须带 `.ts` + 局部 `@ts-expect-error TS5097`，**别复制闸门/常量造成分表**）：`sanitizeLinkRules`（id/pattern/template 必填、非法正则丢弃、模板空串丢弃、enabled 缺省 true、note 截断 60、上限 100 条）、`formatLinkTemplate`（`$0` 整段 / `$1`–`$9` 分组 / `$$` 字面，只吃一位数字，未参与分组展开为空串）、`compileLinkRules`/`findRuleLinks`/`mergeLinkSpans`
- **安全闸门**：① ReDoS 执行闸门——用户链接规则没有内置白名单，pending/quarantined 不编译；② `isSafeLinkTarget`——生成 span 时就把非 http/https 目标丢掉；主进程 `openExternal` 协议白名单是第三道
- 接线在 `TerminalView` link provider：`mergeLinkSpans(findRuleLinks(...), findUrls(...))`，**用户规则优先**，重叠的内置链接让位；hover 提示显示展开后的真实目标；热更走 `linkRulesRef`（只换 ref 指向，绝不重建终端）；`EMPTY_LINK_RULES` 是共享稳定空数组（选择器返回新建 `[]` 会让 zustand 每次拿到新身份）
- 性能护栏：`LINK_TEXT_MAX` 4KB 以上逻辑行整行跳过；每规则每行上限 200；能匹配空串的 pattern 强制 `lastIndex` 前进
- 设置字段 `AppSettings.linkRules?: LinkRule[]`（默认 `[]`）；接线三处照 highlightProfiles：settingsStore `deepMerge` + sanitize 调用 + `defaultSettings()`，渲染层 `setLinkRules` + persist 白名单
- UI 在 `HighlightTab.tsx` 底部 `ClickableLinkRules`；导入导出与 profile 联动**尚未做**，属后续可加

## 智能体配置台（P5）

- 契约 `src/shared/usage/agentConfig.ts`（**零 import**，`tests/usage-agent-paths.mjs` 直连）：`AgentId`/六张枚举表/`orderEfforts`（off→on→强度档位，未知档位保持相对顺序排最后）/`maskKey`/`parseProviderInput`（`apiKey: ''` = 清除、`undefined` = 保留，绝不由掩码合成）/`filterProviders`/`parseAgentConfigPayload`（带 `candidates`）
- 路径探测 `src/main/usage/agentConfigPaths.ts`：`KIMI_CODE_HOME` / `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR` / `OPENCODE_CONFIG_DIR` 优先，默认目录兜底；mcode 同时探 `~/.minimax`、`~/.minimax-code`、`~/.mavis`（文件存在者胜）；opencode 只在 `opencode.json` 缺失时才探 `.jsonc`；可选 `{ env, homeDir, platform, pathEnv }` 供纯测试注入，生产不传
- 读写 `agentConfigIo.ts`：sha256 CAS + 写前 `.bak-agentconfig-<YYYYMMDD-HHMMSS>`（字节一致）+ 同路径串行队列 + 临时文件原子 rename；漂移一律拒绝（报 `conflict`），不采用「最后写入者胜」
- 三家写入器：`kimiConfig.ts`（`smol-toml`，整份文档读写、未知字段天然保留、重命名同步 `default_model`）、`mcodeConfig.ts`（`yaml` 必须 `{ singleQuote: true }`；`provider.*` 只读、`custom_provider.*` 可编辑、`deriveProviderKey` 避让保留键与撞名、指针写成 `custom_provider:<key>/<id>`）、`opencodeConfig.ts`（JSONC 注释扫描器尊重字符串；v1 `provider/options/npm` 与 v2 `providers/settings/package` 按文件已有形状写；limit 半填时补 `output=16384` 或整个删除；`variants` 映射/数组双形态保留既有 body）。`smol-toml` / `yaml` 必须是主进程真实 import，`verify-deps` 依赖分类会查
- 探测：`agentModelList.ts`（GET，12s，Bearer/`x-api-key` 双风格、`/models` 与 `/v1/models` 候选、404 只换路径不换风格）与 `agentModelTest.ts`（POST 最小请求，20s，chat/completions、responses、messages；失败优先回报第一个非 404 状态，避免错密钥被后面的 404 掩盖）。两者都接受 `fetchImpl` 注入，生产默认 `net.fetch`，错误必须过 `sanitizeScanError`
- 服务 `agentConfigService.ts`：六个操作共用「定位→快照→解析→变换→序列化→CAS 写」；`AgentConfigServiceOptions { location?, fetchImpl? }` 是测试缝，生产不传；输入校验拒绝配置键非法字符、非 http(s) URL、非正整数字段，opencode 额外拒绝斜杠/空白 id
- IPC：`AGENT_CONFIG_READ/REVEAL/SAVE/REMOVE/LIST_MODELS/TEST_MODEL`；`main/ipc.ts` 全部过 `toAgentId` / `parseProviderInput` / 字符串校验，listModels 的 override 只保留真实字符串字段。渲染层不盲信载荷，读回一律过 `parseAgentConfigPayload`
- UI：`usage/AgentsView.tsx`（三 agent 切换、刷新、路径与 globals 摘要、搜索统计、未安装态列候选目录、解析错误态、CLI 缺失提示、备份提示、`data-slot="local-usage"` P6 插槽）、`AgentProviderCard.tsx`（折叠、标签、掩码 Key + 单 provider 揭示、逐模型测试）、`AgentProviderDrawer.tsx`（新建/编辑、Key 留空保留/显式清除、mcode 启用开关、拉取模型勾选、未保存关闭确认）、`AgentModelEditor.tsx`（id/wire model/显示名/限额/模态/能力/档位/default+off）。样式全在 `usage.css` 的 `.usage-agents-*`，颜色只走 `var(--ot-*, 兜底)`
- 词典 `usage.agents.*` 四语言键集必须完全一致（`tests/usage-agent-config.mjs` 守门，含「无空串」检查）

## 本机 Agent 用量（P6：tokscale + 33 家客户端）

- 契约 `src/shared/usage/localUsage.ts`（**零 import**，`tests/usage-local-usage.mjs` 直连）：33 家 `AGENT_CLIENTS`（按注册表顺序 = 展示顺序）+ `TOKSCALE_CLIENTS`（交给 CLI 的 24 家）、`AGENT_LABELS`、`displayProviderName`、`mergeGraphPayloads`（按日归并 + 重算 summary/years）、`hasClientEntries`、`parseTokscaleGraph`（今日/本月/累计、每客户端行 + 模型交叉、`dailySeries`、`modelDaily` 矩阵、credits 独立列）、`toLocalTrendData`（直接喂 `TrendsView` 的 `localTrend`）。**今日/本月/累计锚定真实本地日期**，不是「最后一行」
- 主进程 `src/main/usage/localUsage.ts`：静态 `import tokscalePkg from 'tokscale/package.json'` 是 `verify-deps.cjs` 依赖分类门禁的锚点（**别删**，否则 tokscale 被判为未引用的 dependencies）；`resolveTokscaleBin()` 按平台/架构解析 `@tokscale/cli-<platform>-<arch>`（win32 arm64 试 `-msvc` 再试通用名），把 `app.asar` 换成 `app.asar.unpacked`；缺失返回 null → UI 显示「扫描组件缺失」，**绝不伪造 0**。`spawnTokscaleRunner` 240s 超时且 timer `.unref()`；非 0 退出码但 stdout 是完整 JSON 时容错接受
- 扫描参数 `graph --client <24家> --since 2020-01-01 --no-spinner --offline`：`--offline` 是本项目加的（只读本地数据 + 已有定价缓存，本地面板不该因为扫描联网）
- 弹性：全量失败 → 逐客户端降级（每客户端失败后重试一次，`retryDelayMs` 可注入）→ `mergeGraphPayloads` 合并健康部分，`skippedClients`/`skippedDetails`（原因过 `sanitizeScanError`，路径与 `sk-` 密钥被掩）→ 全部失败但本地补齐有数据时仍返回那部分
- **成功路径也必须合并本地补齐**（`withLocalAgents`）：CodeBuddy CN IDE / Cindy 的存储 tokscale 永远不碰，只在降级路径合并会让它们在全量扫描成功时彻底消失（P6 实现中真踩过，测试锁住）
- 重复计数守卫：默认 `!hasClientEntries(base, client)` 才合并；只有来源互不重叠的才 `mergeAlways`（`codebuddy` CLI vs CN IDE、`cindy` 的 `pi-agent-home`）。`dsh`/`mcode`/`antigravity`/`qoder`/`qoder-global` 走默认规则
- 本地补齐读取器在 `src/main/usage/local/`：`payload.ts`（共用 graph 折行）、`mcode.ts`、`qoder.ts`（credits 独立列、transcript 流式重复行只留最终报告）、`codebuddy.ts`（CN IDE，`mergeAlways`）、`dsh.ts`（zstd 多帧逐帧解 + 插件存储按事件合并）、`cindy.ts`（两个构建、entry-id 跨构建去重、按 size/mtime 缓存解析结果）、`antigravity.ts`（protobuf 手工解析、`#3 == #9 + #10` 校验、按会话库 mtime 归档）。全部纯 Node fs/zlib，无原生依赖
- **Trae CN 未移植**：它要扫运行中 IDE 的内存找 SQLCipher 密钥并编译 C# 助手，属大块不可离线验证的原生逻辑；`trae` 只保留 tokscale 的国际化 cloud sync 那一半
- 缓存 `<userData>/usage-local-usage.json`（`readJson`/`writeJson`）：首屏先画上次结果；扫描失败但有缓存时返回缓存 + `error`（UI 标「数据可能过期」），无缓存才返回纯错误
- 服务工厂 `createLocalUsageService(deps)`：`runner`/`resolveBinary`/`cachePath`/`localCollectors`/`retryDelayMs`/`homeDir`/`appDataDir`/`now` 全是测试缝，生产不传；`scan()` 共享 inflight promise，`getCached()` 只读缓存
- IPC：`USAGE_LOCAL_GET`/`USAGE_LOCAL_SCAN`；渲染层 `usageStore` 的 `localUsage/localScanning/localError/localHydrated/localBinaryAvailable` + `hydrateLocalUsage`（只读缓存、在途扫描优先）/`scanLocalUsage`（模块级 inflight）
- UI：`usage/LocalUsageCard.tsx` 挂在 `AgentsView` 的 `data-slot="local-usage"`（首屏读缓存，无数据且组件可用才自动扫一次）；`UsageWorkspace` 用 `useMemo` 从同一份 `localUsage` 派生 `localTrend` 传给 `TrendsView`（无数据时用 `EMPTY_LOCAL_TREND` 稳定身份），趋势页的模型筛选/按模型视图/credits 系列因此自动启用
- 打包：`electron-builder.yml` 的 `asarUnpack` 必须含 `"**/node_modules/@tokscale/**"`（spawn 不能执行 asar 内的二进制）
- 词典 `usage.local.*` 四语言键集完全一致（`tests/usage-local-usage.mjs` 守门）

## 官方订阅额度卡（P7a：共享层 + 主进程）

- 契约 `src/shared/usage/subscriptionCards.ts`（**零 import**，`tests/usage-subscription-cards.mjs` 直连）：25 张 `SUBSCRIPTION_CARDS`（`group: plan|console|local`），后 4 张 `experimental`（`opendesign`/`alibaba`/`qwen`/`alitoken`，靠手动粘贴凭据）；`DEFAULT_ENABLED_SUBSCRIPTIONS` = 21 张非实验卡 —— **升级默认集只在这里定义一次**。`ANTIGRAVITY_FLAVOURS` 的 key 就是卡 key 与快照槽位，三味同名表同时被注册表、摘要器、探针读
- **设置里的 `enabled` 三态**：`undefined`（首跑/旧文件）= 回填默认集；`[]` = 用户关掉了全部卡（**不许回填**）；数组 = 用户集合。落盘文件用 `enabled: null` 表示「从未记录过」，`updateSettings` 只在补丁**是数组**时替换列表（畸形 IPC 载荷不能读成「清空」）
- 顺序：`applySubscriptionOrder`（已存优先、未知/重复丢弃、其余按注册表序补齐）/`mergeSubscriptionOrder`（只改写可见卡原本占的槽位，隐藏卡位置不动；短列表不丢槽；新出现的可见卡落在最后一个可见槽之后）
- 摘要器 `src/shared/usage/subscriptionSummarizers.ts`（**零 import**）：14 族 `summarize*Quota` + 统一 `summarizeSubscriptionCard(cardKey, outcome)`。**窗口只带结构化 `labelKey`（+`labelValue`/`labelText`），绝不捆绑语言** —— 一个解析器同时喂卡片与告警。`labelText` 只用于厂商自带名（Claude 的 scoped limit、Cursor 的 plan 名）。Antigravity 的 `remainingFraction` 是**剩余**，摘要器打 `remaining: true`，只有告警侧反转成已用；缺字段 = 已耗尽（0%），不是「没数据」
- 告警归一化 `src/shared/usage/subscriptionAlerts.ts`：`SNAPSHOT_MAX_AGE_MS`=24h（超过不算读数）、Antigravity 三卡合并成**一条** `AlertSource`（取最新且 `enabled` 的槽位 —— 禁用的卡不许说话，它的槽位可能是另一个账号）、未启用卡不产告警、**Qoder 跳过**（只有 credits 没有重置点，告警永远无法恢复）。标签走固定英文表，行内 `windowLabel` 是派生时快照的显示文本（与 provider 告警同一契约）
- 持久化 `src/main/usage/subscriptions/store.ts`：`usage-subscriptions.json`（`safeStorage` 密文 / 非打包 `plain:` 兜底 / 打包无 keychain **拒写** / 打包+keychain 迁移遗留 `plain:` / 损坏留 `.bak` / 公开形状只有 `credentials: {card: true}`，**任何公开形状都不得带凭据值**）；`usage-quota-cache.json`（只落成功、**失败绝不覆盖最后一次好读数**、30 天过期、上限 32、300ms 合并写且 timer `.unref()`、旧版 `antigravity` 槽位迁移到 `antigravity-ide`、键必须是 `^[a-z0-9-]{1,40}$`）
- 探针 `src/main/usage/subscriptions/probes/`：一切环境都是注入的 `ProbeDeps`（`fetchImpl`/`homeDir`/`env`/`platform`/`appDataDir`/`localAppDataDir`/`execFileImpl`/`now`），**生产不传靠 `ipc.ts` 注入，测试必须全注入**，任何探针都不得直读真实用户目录。响应一律在探针里**收窄**到摘要器读的字段再返回（`body` 会原样落盘），所以账号标识/凭据 handle 不进磁盘
- 服务 `src/main/usage/subscriptions/service.ts`：`QUOTA_CONCURRENCY=2` 信号量（多卡同时探针会开出多个子进程/锁库）、成功缓存 2min / 失败 45s、`force` 递增 generation —— **旧代次的迟到结果既不写缓存也不落快照**；每卡 `try/catch` + 15s `withTimeout`（timer `unref()`），抛错是 `probe-failed`、超时才是 `timeout`；只有成功落快照并触发 `onSnapshotUpdated`
- 告警联动：`refresh.ts` 的 `UsageServiceDeps.getExtraAlertSources(now)` 每轮现读并填 `AlertEngineInput.extraSources`（抛错吞掉退回空数组）；`UsageService.rederiveAlerts()` 在 `settings.alerts.enabled=false` 时直接返回（历史保持原样）。`main/ipc.ts` **必须先建订阅服务**（告警源依赖它的快照），`onSnapshotUpdated` 通过可空 `subscriptionRederive` 在 `usageService` 建好后回填，避免 TDZ
- IPC：`USAGE_SUBSCRIPTIONS_GET` / `SET_SETTINGS` / `PROBE(cardKey, force?)` / `SET_CREDENTIAL(cardKey, rawText)` / `CLEAR_CREDENTIAL`；`SET_SETTINGS` 与成功的 `PROBE` 都触发 `rederiveAlerts()`。浏览器 stub（`renderer/src/main.tsx`）的探针返回 `unsupported-platform`、保存凭据返回 `no-keystore`，**不伪造读数**
- 安全：控制台卡的粘贴请求只在 `aliyun.com`/`alibabacloud.com`/`qwencloud.com` 且 **https** 上回放，头部只保留 `KEPT_HEADERS` 白名单，`redirect: 'error'` + 20s 超时；**存储的请求每次使用都重新校验**（文件在磁盘上可能被手改）。OpenDesign 拒绝 `sk-amr` 推理 key（读不到额度）
- 本节点的刻意裁剪：不迁移第三方登录 `BrowserWindow`、OpenDesign 设备码登录、Qoder 的 PowerShell DPAPI 解包（`probeQoder` 恒 `unsupported-platform`，但 `probeQoderWithToken` 已导出，接线是一条语句）、Antigravity 的 OAuth client 从 bundle 挖密钥（token 过期 → `reauth`）。Antigravity App/CLI 槽位回退读 IDE 的 `state.vscdb`
- 测试：`tests/usage-subscription-cards.mjs`（共享层直连）、`tests/usage-subscription-probes.mjs`（esbuild bundle 驱动真实主进程，bundle 入口是 `tests/usage-subscriptions-entry.mjs` —— 给测试用的再导出层，生产模块的导出面不为测试变宽）。测试 60→62、步骤 61→63

## 官方订阅额度卡渲染层（P7b）

- 纯视图模型 `src/renderer/src/usage/subscriptionsViewModel.ts`（只 import 零依赖的 `subscriptionCards.ts`，`tests/usage-subscriptions-view.mjs` 直连）：`visibleSubscriptionCards`（启用集 ∩ `applySubscriptionOrder`）、`reorderSubscriptionCard`/`moveSubscriptionCard`（**返回全表**：只有可见槽位被改写，隐藏卡原地不动）、`subscriptionWindowLabel`/`subscriptionBalanceLabel`/`subscriptionReasonLabel`（`labelText` 优先 → 已知 key → `other`；`hoursLabel`/`daysLabel` 带 `{n}`；`http-<status>` 折叠成 `reason.http` + `{status}`；**未知 reason 降级成 `reason.unknown` + `{reason}`**，绝不静默吞掉；`subscriptionDetailLabel` 只翻**已知 slug** 的诊断，自由文本原样显示）、`subscriptionCardStatus`（`probing` 优先 → 无读数/不可用 `unavailable` → 耗尽 `danger`（已用 ≥100 或剩余 ≤0 或 `reached`）→ `warning`（已用 ≥80 或剩余 ≤20）→ `ok`；`>24h` 标 `stale`）
- **labelKey 是三处对齐的**：`SUBSCRIPTION_WINDOW_LABEL_KEYS` / `SUBSCRIPTION_BALANCE_LABEL_KEYS` / `SUBSCRIPTION_REASON_KEYS` 三个字面量表 ↔ 四语言 `usage.subscriptions.*` ↔ **直接从 `subscriptionSummarizers.ts` 源码正则抽出的 `labelKey: '…'`**。测试三方比对，新增厂商窗口若没加翻译会在 `node tests/usage-subscriptions-view.mjs` 变红，而不是在界面渲染裸 key
- 状态 `src/renderer/src/usage/subscriptionsStore.ts`（独立 zustand store，**不并入 `useUsageStore`**）：`hydrate` 先画快照；`probeCard`/`probeEnabled` 维护每卡 `probing`、**失败只写 `failures`（不覆盖 snapshot 的好读数）**、成功才替换快照；`saveCredential` 成功即删该卡快照并 `hydrate` 后强制探测；`clearCredential` 同时删快照与失败记录
- UI：`SubscriptionCard.tsx`（25 卡统一形态：徽章/品牌/plan Tag/状态 Tag/单卡刷新/上移下移；窗口按 `remaining` 决定「剩余 X%」还是「已用 X%」；余额支持 `unlimited`/`reached`；附加行覆盖 banked resets+到期日、订阅到期、Windsurf 缓存提示、`installed === false`、快照超龄、失败原因与 diagnostic `detail`；未配置凭据的手动卡给「立即配置」）；`SubscriptionManageDrawer.tsx`（plan/console/local 分组、`已启用 N / 25`、搜索、每卡 Switch、4 张手动卡内嵌 Cookie/cURL 粘贴区 + Popconfirm 清除）
- **`PlansView` 是双区块**：`!hydrated` 只挡整个滚动区；账号区块空态降级成区块内紧凑引导，**订阅区块无条件存在**（0 个 API-Key 账号也有「管理订阅」入口）。两个网格各自持有 drag/busy ref，互不干扰；顶部「刷新」`Promise.all` 同时刷账号并强制探测订阅卡；页面首次可见+已水合做一次**非强制**探测（`autoProbedRef` 只触发一次）
- 凭据安全：粘贴文本只存在于抽屉组件 state 与 IPC 载荷，公开 settings 只有 `credentials: {card: true}`，**不回显、不日志、不写 store**
- 文案：`usage.subscriptions.*` 四语言 176 键 + `usage.plans.accountsSection`，键集一致且无空串由测试守门

## 新建终端启动器（P0）与更新前保护（P3a）

- 目录 `src/shared/agentLaunch.ts` 固定 **46 家独立 CLI**（Orac 47 个 TUI 中排除专有 wrapper `claude-agent-teams`）；模型/力度只取静态种子或 P5 配置，未知能力不伪造。`tests/agent-launch.mjs` 锁目录、参数映射、提示词校验与 PowerShell/cmd/POSIX 转义
- `agentLaunchDetect.ts` 同时探测 PATH/PATHEXT 与已知安装目录，返回完整 46 项三态；`installed` 必须有非空绝对 `commandPath`，异常是 `unknown`；45s 缓存按上下文分键，新代次才可写缓存，迟到的旧探测不能覆盖 force 结果
- `PtyCreateOptions.startup` 只接受结构化 `{ executable, args, agentId?, model?, effort? }`；主进程先校验/转义再 spawn shell。**Windows 默认 PowerShell/cmd + 未显式传 shellArgs 时经 shell argv 直接执行**（PowerShell `-NoExit -Command`、cmd `/K`），不模拟键入；shell integration hook 与 startup 合并为同一命令，PowerShell hook 各语句必须换行分隔。显式 shellArgs 与 POSIX 保留写入路径，写失败 kill + 清会话/replay + 抛错；诊断只含 agent/model/effort，**不记 prompt**。CLI 退出后 shell 保留。cmd 走原始命令行避免 node-pty 把内层引号转成 cmd 不认识的 `\"`，特殊引号形状回退写入路径
- `newTerminalLauncherStore` + 单例 `NewTerminalLauncher` 统一空态/IconRail/标签栏/分屏入口；placement 经 `terminalPlacement.ts` 落位，失效引用回 default。**入口锚定非模态面板**：store 只存序列化 rect，无 Modal/遮罩/焦点陷阱，Esc/外部点击关闭，resize 重新夹紧，重开先画上次检测结果再走45s缓存；启动在途的重复 request 不得重置 launching/输入或重新探测。底部是 Orac 形态的双按钮：「启动终端 Ctrl+↵」+「启动聊天 ↵」（仅原生聊天可用的智能体出现）；键盘映射 `launcherKeyAction`：空白终端 Enter/Ctrl+Enter 都是空白终端，选中智能体时 Ctrl+Enter = 启动终端、Enter = 启动聊天（不支持聊天则启动终端）；Shift+点击仍直达空白终端；按钮原生 Enter 不得被容器全局启动拦截。已安装行的子文本显示聊天状态（支持聊天 / 更新 CLI 以使用聊天 / 此主机不支持聊天 / 检测中），**不要再在行右侧塞第二块文字**（会把名称挤成省略号）
- **工作区记忆不可回归**：boot 兜底直接空白终端，不弹启动器；`session.json` schema、`bootDoneRef`、恢复/rebind、每面板 cwd 与 `lastLocalCwd` 不改；启动器只把 model/effort 写 `ot.newTerminal.lastSelection`，不落 prompt（启动器提示词输入框已移除，不带首发提示词启动）；智能体标题不参与自动编号去重。启动器底部「工作目录」行（`cwd` state，每次打开重置为空 = 继承默认目录并在 placeholder 显示 `defaultCwd`）通过 `pickDirectory` 原生框选目录，作为 `onLaunch` 第 4 参透传到 `addTerminal`/`addAgentChat`（覆盖 PTY 与 ACP `session/new` 的 cwd），主进程 `existingDir` 对无效目录兜底回退主目录
- P5 的 kimi/opencode/mcode 配置只读复用，启动时不得为选模型/力度改写 CLI 配置；mcode 无 model/effort argv，Kimi 无 effort
- 更新前保护：主进程 `UPDATE_INSTALL` 通过 `countLiveSessions()` 返回本地 + SSH 活会话数；有会话且 `confirmed !== true` 时不得 `markQuitting/quitAndInstall`，渲染层确认后再次调用。dev 返回数量但不安装。跨更新存活需另立 P3b daemon，本轮未做
- 调研与验收记录：`docs/RESEARCH-2026-12-16-new-terminal-launcher.md`；新增测试 `agent-launch.mjs` / `agent-launch-detect.mjs` / `agent-startup.mjs` / `new-terminal-launcher-view.mjs` / `launcher-quick-actions.mjs` / `workspace-launcher.mjs`
- 顶部快捷图标栏（Orac `TabBarCreateRow` 形态）：纯模块 `launcherQuickActions.ts`（**零运行时 import**）按平台返回快捷项——`win32` = 默认终端(PowerShell，无 shell 覆盖) / CMD(`shell: 'cmd.exe'`) / 空白终端 / SSH / 智能体设置，其他平台不显示 CMD；不伪造 Git Bash / WSL（无检测接口）。`NewTerminalLauncher` 新增可选 `onQuickShell(shell | undefined)`，`Workspace.handleLauncherQuickShell` 用启动器 placement 调 `addTerminal(placement, undefined, shell)`，`createSession(cwd, startup, shell)` 只在有值时把 `shell` 传给 `createPty`；`AgentLaunchSelection` 增加可选 `shell`（`buildLaunchArgs` 不读取），`addTerminal` 也接受显式 shell 参数。SSH 入口关闭启动器并切 `ssh` 模式，无连接时 `message.info(workspace.hint.sshFromList)`；齿轮复用 `openAgentSettings`。行是 `role="toolbar"` 的 28×28 圆角 7px 按钮，roving tabindex + ←/→/Home/End 循环，Enter/Space 走原生 button 点击（容器 `onButton` 守卫放行），Tooltip 带 `←/→` 键提示与 `aria-label`；样式只用 `var(--ot-*, 白名单兜底)`，图标为 antd 线性图标（无裸颜色字面量）。测试 `launcher-quick-actions.mjs` 锁平台列表、索引循环、四语言 `workspace.launcher.quick*` 键集与组件结构

## 原生聊天（Kimi ACP）与 Orac 风格标签栏

- 契约 `src/shared/agentChat.ts`（**零运行时 import**）：`NATIVE_CHAT_AGENTS` 目前只有 `kimi`（`kimi acp`，最低 2.5.0，`KIMI_CODE_NO_AUTO_UPDATE=1`，thinking `off/low/high/max`）；`AgentChatOpenOptions`/`AgentChatEvent`/`AgentChatEventEnvelope`；`parseAgentChatOpenOptions` 是进主进程的唯一入口。文件头注释是 **Kimi 2.10.1 线级实测事实**（`session/load` 先回放历史再响应且响应无 sessionId；`set_config_option` 的 model 只认 `provider/model`；权限选项 kind `allow_once/allow_always/reject_once`），改协议前先重跑探针
- 主进程 `src/main/agentChat/`：`acpPeer.ts`（NDJSON JSON-RPC，4MB 行上限、pending 100、计时器 `unref()`、退出拒绝全部 pending，不依赖 child_process）、`kimiProvider.ts`（spawn 用探测到的绝对 `commandPath`，`windowsHide`，stderr 8KB 脱敏诊断）、`kimiTranslate.ts`（通知/权限/提问翻译；工具标题按 toolCallId 记住最后一个真实 title，运行中帧不暴露流式参数 JSON）、`service.ts`（按 `chatId` 幂等 open、事件回放带 `firstSeq`、`status: streaming` 在 `turn_start` 前、权限/提问 TTL 10 分钟、并发上限 8、日志只记元数据）、`capabilities.ts`（`--version` 探测 5s/缓存 10 分钟 → supported/needs-update/unknown）、`index.ts`（9 个 IPC，参数全部按不可信校验；`before-quit` → `closeAllAgentChats()`）。service **不得在 import 时触碰 electron**，广播经 `broadcastImpl` 注入
- 渲染层（2026-12-18 起对齐 Orac `native-chat`）：`agentChatViewModel.ts`（**零运行时 import**：reducer + `parseChatMarkdown`/`parseInlineMarkdown` 零依赖 Markdown AST + `toolCategoryOf`/`summarizeToolRun` 工具摘要；`applyAgentChatReplay` 必须按 `firstSeq + index` 编号——回放 0 起编号会与实时 1 起 seq 互相丢弃，恢复后助手回复消失就是这个坑）、`agentChatStore.ts`（模块级单订阅 `onAgentChatEvent`）、`AgentChatPanel.tsx` + `workspace/chat/`（`ChatTranscript` / `ChatMarkdown` / `ChatPromptDock` / `ChatComposer` / `chatIcons`）+ `agentChat.css`
  - **布局无 Header**：消息列、底部 Dock、悬浮输入卡统一 `max-width: 736px` 居中；空态为 48px 圆形浅底气泡 + 标题/副标题；不渲染原始 HTML，链接仅放行 http/https/mailto
  - **底部 Dock**：权限卡/提问卡固定在输入卡上方同一列宽（不塞消息流尾部）；`permission_resolved.outcome` 为 `'selected' | 'rejected' | 'cancelled' | 'timeout'`——**ACP 选中 `reject_once` 时协议 outcome 仍是 `selected`，必须靠 `service.ts` 查选项 `kind.startsWith('reject')` 翻成 `'rejected'`**，否则拒绝会误报「已批准」；Dock 卡片出现/消失时若贴底需触发 `scrollToBottom`
  - **悬浮输入卡**：`rounded-xl` 卡片内左侧权限模式 Popover、右侧「模型 · 思考强度」搜索 Popover + 16px 上下文用量 SVG 圆环 + 32px 圆形发送/停止键（busy 且无草稿时为停止，Esc 停止）；Enter 发送 / Shift+Enter 换行 / IME 合成不发送；卡片下方 11px cwd 脚注
  - **主题变量**：`--ot-chat-*` 13 个变量在 `semantic.ts` 三处同步 + `global.css` `:root` 兜底（Orac 混合比例：深色 user 7%/composer 4%，浅色 user 4%/composer 0%）
- 恢复：面板收到 `session` 事件后用 `api.updateParameters` 把 `providerSessionId/cwd` 写进 params → 布局 JSON 持久化；重启后面板带着 `resume` 再调 `agentChatOpen` 走 `session/load`。`SessionPanelState.kind` 增加 `'chat'`（快照只记 kind 与 cwd，不存消息/prompt）；chat 面板不注册 PTY 广播、不参与终端自动编号去重；`onDidRemovePanel` 对 chat 面板调 `agentChatClose`（关闭标签页即终止 `kimi acp` 子进程）
- 启动器侧：`LaunchModel.chatId`（Kimi 为 `provider/alias`，`chatModelIdFor`）、`AgentLaunchSelection.chatModelId/thinking`（`buildLaunchArgs` 不读取）；启动器界面不提供提示词输入框（进入会话后直接输入），`buildLaunchArgs` 底层的 prompt argv 能力保留但启动器不调用
- 标签栏（Orac 风格，`workspace.css` + `TerminalTab.tsx`）：34px 条、26px 无描边圆角标签、激活项浅色底亮字、非激活隐藏 ×（hover/焦点显示）、本地面板 `CodeOutlined`、带 `params.agentId` 的面板显示 `LaunchAgentMark`、SSH 保留云图标与主机徽标但去掉绿色左边框；只用现有 `--chrome-*`/`--ot-*` 变量
- 测试：`tests/agent-chat-acp.mjs`（分帧/超时/超限/退出/agent→client 请求）、`tests/agent-chat-service.mjs`（open/prompt/权限/提问/setConfig/幂等/resume/并发/崩溃/capabilities）、`tests/agent-chat-view.mjs`（reducer、回放与实时交错收敛、`renderSegments`、四语言 `workspace.chat.*` 键集、源码结构锁）。真实 CLI 验收必须手动：dev 启动器 → Kimi → 启动聊天 → 流式 → 权限卡 → 关闭 → 重启恢复
- 方案与验收：`docs/PLAN-2026-12-17-native-chat-kimi.md`、`docs/RESEARCH-2026-12-17-native-chat-and-resume.md`
