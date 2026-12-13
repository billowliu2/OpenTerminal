# 全局 review 交接文档（commit `c83ca0d`，2026-12-03）

> 范围：提交 `c83ca0d`（基线 `9bd7f11`，40 文件 +1125/-104）。
> 方式：5 个只读审查子代理按改动簇并行（安全/设置、SFTP、zmodem+pty、会话退出码、渲染层+文档一致性）+ **主代理逐条独立复核**（读代码 / 跑探针），不采信子代理结论。
> 状态：**仅审查，未改任何代码**。除本交接文档与修复计划 `2026-12-03-review-c83ca0d-fixes.md`（均未跟踪）外工作区干净，HEAD 仍是 `c83ca0d`。下面每条都标了「已核实 / 未验证」。
> 结论：**无 Critical**；**5 条 Important**（建议合并/发布前处理）；**15 条 Minor**。原 I5 经复核不成立，已降级为 M15。
> 复核与修复计划：`2026-12-03-review-c83ca0d-fixes.md`（本文档已按复核勘误修订）。

## Context

`c83ca0d` 是一次批量修复，五个改动簇：

| 簇 | 内容 |
|---|---|
| 安全 | 打包版 safeStorage 不可用时抛错不再写 `plain:`；`otimg://` 只服务「已授权 + 与配置同一真实文件」；启动时重新授权已存背景图；`saveSettings` 拒绝未授权路径；加载时夹紧 `backgroundImageOpacity/Dim`、`highlightMode` 走 `highlightModeOf` |
| SFTP | 子系统通道单飞（`sftpOpening`）+ 世代号（迟到的通道 `end()` 不入缓存）；`withSftp` 只驱逐自己失败的那个 wrapper |
| ZMODEM | 上传侧接 ssh 通道背压：`writeStream` 返回是否被接受、pty 注入 `onDrain`、park 时不记账不 `touchActivity`、teardown 释放等待并销毁源流 |
| 会话退出 | 退出码可为 `null`（界面显示本地化「未知」）；新增 `session exit` / `session termination` 诊断日志（id 只留前 8 位） |
| 渲染层 | `FilePanel` 缩放持久化移出 updater；`urlLinks` 重叠取最长；标签右键菜单打开时重读分组 |

提交前验证：`npm test`（typecheck + 45 个离线测试，46 步）→ **exit 0**。

## 主代理复核证据

- `npm test` exit 0（提交前，复核时重跑仍 exit 0）；`git status --porcelain` 除两份 plans 文档外为空、HEAD `c83ca0d`（子代理未污染仓库）
- 逐条读过：`sftp.ts:140-314`、`zmodem.ts:150-300 / 398-545 / 700-730`、`pty.ts:478-578`、`ssh.ts` exitCode 相关、`connectionsStore.ts:95-135`、`settingsStore.ts:418-435 / 824-853`、`localPathGrants.ts`、`index.ts` otimg handler、`urlLinks.ts`、`FilePanel.tsx`、`ThemeSettingsTab.tsx`、`sftp.ts:795-815`、`node_modules/@lydell/node-pty-win32-x64/lib/windowsPtyAgent.js`
- 跑过探针：`findUrls('www.a.http://ba.com')` → `[{start:6,end:19,url:'http://ba.com'}]`；`findUrls('http://localhost:5000')` → 单条完整 URL
- **未复跑**：子代理的变异实验（SFTP 单飞/世代号移除后 6~7 条断言转红；zmodem 打补丁 bundle 验证场景 6 漏检）。这些结论我只复核了代码逻辑与断言本身。

---

## Important（5 条，均已核实）

### I1. SSH 仍在伪造退出码 0 —— 本次「缺失不再伪造 0」只对本地 PTY 成立

- 位置：`src/main/ssh.ts:44`（`exitCode: number`）、`:255`（初值 `0`）、`:219`（**会话建立后 client 出错**置 1；握手失败走 `fail()` reject）；`src/main/pty.ts:485-488`（只在拿到数字时覆盖）、`:517` / `:526`（两处调用 `teardownSshStream(handle.exitCode)`；`:495` 是定义）、`:525`（`if (handle.exitCode === 0) handle.exitCode = 1`）
- 现象：传输层断掉 / 远端被信号杀掉（ssh2 `exit-signal` 给 `code = null`，纯断连不发 `exit`）→ 面板显示「进程已退出 (代码 0)」，日志写 `session exit kind=ssh … code=0 signal=unknown`
- 附带：`signal=` 字段对 SSH 永远 `unknown`（`teardownSshStream` 没传 signal）
- 建议：`SshSessionHandle.exitCode` 改 `number | null`（初值 `null`），只在拿到数字时记录；`pty.ts:525` 的错误路径**保持 null**（传输层断连不该伪造 1）；`sessionExitLog` 的 signal 直接取 `'exit'` 事件第 2 个实参（ssh2 `exit-signal` 分支 `channel.emit('exit', null, 'SIGxxx', dump, desc)`，`ssh2/lib/client.js:673-678`），同时 `sessionExitLog` 对字符串 signal 不能再走 `normalizeExitCode`（否则 `SIGTERM` 被压成 `unknown`）
- 验收：`tests/ssh-session-e2e.mjs` 增加「服务端挂断 → `PTY_EXIT.exitCode === null` 且 `sessionState().exitCode === null`」断言
- 性质：**不是本 commit 的回归**（旧行为相同），是修复未覆盖

### I2. Windows 上 -1 / NTSTATUS 负码没有映射为「未知」

- 位置：`node_modules/@lydell/node-pty-win32-x64/lib/windowsPtyAgent.js:142`（`_completePtyConnection` 的 catch：`code ? parseInt(code,10) : -1`）、`:159`（`_failPtyConnection`：`_exitCode = -1`）—— 这两行是 **ConPTY 连接失败**路径，由 `windowsTerminal.js:57-60` 以 `emit('exit', -1)` 派发，不是「进程无退出码」
- 探针实测（node-pty 直接 spawn `cmd.exe`）：自然退出 → `exitCode=3`（真实码）；`kill()` → **`-1073741510`**（NTSTATUS 0xC000013A）。两者都是数字，`normalizeExitCode` 原样放行
- 另有一条 `undefined` 路径：`windowsTerminal.js:108` 在 out socket close 时 `emit('exit', _this._agent.exitCode)`，而 `_exitCode` 在 agent 构造时**未初始化**（`resize()` 用 `!== undefined` 判已退出可证）→ 若 native 退出回调未到就 close，会传 `undefined` → 「未知」。代码上存在，**未复现**
- 结论：`tests/session-exit.mjs:17` 已把 `[-1073741510, -1073741510]` 钉成合法数值，所以用户关面板 / kill 会话时 UI 与 `session exit` 日志会原样显示 `-1073741510`
- 建议：**用户已选定方案 A** —— `-1` 与负码都映射为 `null`（`normalizeExitCode` 排除 `value < 0`），见修复计划 T1
- 未验证：POSIX node-pty 的 `undefined` 路径（本机只装了 win32 包）

### I3. zmodem 场景 6 没测到它的核心主张（进度不虚报）

- 位置：`tests/zmodem-e2e.mjs:672-680`
- 原因：`bytesAtWait` 在 park **之后**才采样，所以「拒绝时立刻记账」的错实现照样全绿（子代理用打补丁 bundle 实证；主代理读逻辑确认）
- 「park 期间不再写 `writeStream`」这一半是真覆盖的（移除 park 会红）
- 建议：断言 park 时进度**不含**被拒的那一块（注意 `=== 0` 在当前 harness 下不成立——它先放行 4 帧，见「复核新增发现」第 3 条；且 `writeStream` 线速字节含 ZMODEM 帧头/CRC，与进度 payload 不可比）

### I4. urlLinks 行为变了但无测试，且新加注释是错的

- 位置：**`tests/terminal-links.mjs:22-24`**（本次提交新加的注释）；`src/renderer/src/terminal/urlLinks.ts:58-63` 的注释是对的。该测试本次**只改注释**，没加用例
- 注释声称「内置正则只产生嵌套重叠」—— 错。实测 `www.a.http://ba.com` 产生交错重叠（`www`→`[0,10)` vs `https?://`→`[6,19)`）：旧排序返回假的 `www.a.http`，新排序返回真 URL `http://ba.com`
- 建议：往「overlapping matches collapse to the longest one」表加 `['www.a.http://ba.com', [[6, 19, 'http://ba.com']]]`，并把注释改成事实（内置正则**会**产生交错重叠）

### I6. SFTP open 超时会遗留活通道

- 位置：`src/main/sftp.ts:212-230`
- 现象：10s 预算 reject 之后，迟到的 `client.sftp` 回调 resolve 一个已 settled 的 promise → wrapper 永不 `end()` → 活通道被孤立，正是「第二个通道让严格 sshd 掉整条连接」那个坑
- 性质：**既有缺陷**，但单飞 + 重试一次让「孤儿 + 重试」成为常规结果
- 建议：把 wrapper 捕获到 promise 之外，回调落地时若 promise 已 settled 就 `end()`

---

## Minor（15 条，均已核实）

| # | 位置 | 问题 | 建议 |
|---|---|---|---|
| M1 | `sftp.ts:253` | `evictSftp` 删掉在飞的 `sftpOpening` → 理论上可两个并发 open。生产只在 teardown 的 `closeSftp` 触发（注意：三处 `closeSftp`——`pty.ts:503` / `:566` / `:616`——都**先于** `sessions.delete`，`clientProvider` 此时仍返回活 client，并非已空），属隐患 | 不删该条目，靠世代号丢弃迟到通道 |
| M2 | `sftp.ts:254` | `sftpGenerations` 只 set 不 delete → 每个 SSH 会话 id 留一条，进程内单调增长 | 会话消失且无在飞 open 时清理 |
| M3 | `zmodem.ts:433` | `settle()` 只把 `releaseDrain` 置 null 不调用 → 读流出错且正 park 时 `once('drain')` 不解除（下次 drain 自清，危害有界） | `settle` 里先 `releaseSendDrain(engine)` |
| M4 | `zmodem.ts:714-719` | `engine.cancelSend` 漏了 `on_detect` 复位块（其余 5 个新字段都复位了） | 补 `engine.cancelSend = null` |
| M5 | `pty.ts:561-571` | `killSession` 在会话存在性检查**之前**打终止日志 → 对已死/已中止 id 写假记录；退出时同一会话可能先 `app-quit` 再 `renderer-request` | 日志移到 `if (!session) return` 之后 |
| M6 | `connectionsStore.ts:114-120` | 旧安装的 `plain:` 密钥从不迁移（解密优先认 `plain:`，无重加密、无告警），新守卫只挡新写入 | 打包版 keychain 可用时加载即重加密；不可用时 `appLog` 告警一次 |
| M7 | `sftp.ts:805` + `ThemeSettingsTab.tsx:52-55` | 背景图与上传共用同一授权集（`pickFiles` 是唯一授权来源）→ 本会话为上传选过的文件可被设为 `backgroundImage` 并经 `otimg://` 读出。非提权（上传路径本来就能读），但扩大了 otimg 原语 | 背景图用独立授权槽 |
| M8 | `settingsStore.ts:394-398 / 423-429` | `clampNumber` 的**非数字**兜底是死代码（类型过滤已保证是数字）；但 NaN 兜底**不是**死代码——`typeof NaN === 'number'` 能过类型过滤（`:423-429`），NaN 由 `clampNumber` 的 `Number.isFinite` 分支兜住（`:395-398`，调用点 `:467-477`），`tests/settings-store.mjs:475/478` 的 NaN 用例走的是这条路 | 只删非数字分支 |
| M9 | `docs/STATE.md:66,80` | 仍写 43 个测试（README/AGENTS/CI 已同步 45） | 同步 |
| M10 | `AGENTS.md` | 未记录 **SFTP 单飞/世代号**；zmodem 侧只缺**新字段名**（`pendingBytes`/`lastWriteAccepted`/`waitingDrain`）—— 核心规则「`touchActivity` 只在写入被接受或 drain 恢复时计数」已在 `AGENTS.md:115` | 补进「性能与安全边界」，不重复写已有规则 |
| M11 | `tests/sftp-timeout.mjs:627` | 「failed wrapper was evicted」靠用例自己的 `closeSftp` 蒙对（该用例整体仍有效：另两条断言会因旧的无条件驱逐而红） | 改成断言「陈旧失败 wrapper 不被触碰」并改标题 |
| M12 | `tests/zmodem-e2e.mjs:86-93`、场景 7 | `fs.createReadStream` 记录器没还原；场景 7 的 100ms 看门狗预算要覆盖整个握手（高负载可能 flaky，**未验证**） | 还原记录器；预算放宽到 1000ms |
| M13 | `tests/connections-store.mjs:289`、`tests/local-path-grants.mjs:110` | 前者硬编码中文「密钥链」；后者小写路径断言仅 Windows 成立（项目只发 Windows，今天可用） | 断言稳定标记 / 标注 Windows-only |
| M14 | `index.ts:100`、`FilePanel.tsx:270-277`、`settingsStore.ts:835-847` | otimg handler 无 try/catch（畸形百分号转义会 reject 而非 403，既有问题）；`toggleBit` 仍在 updater 里 `setOctal`（幂等无害）；`saveSettings` 拒绝未授权背景图是静默的 | 分别补 try/catch、移出 updater、加一行 `appLog` |
| M15 | `src/main/zmodem.ts:556` / `:572` | 原 I5「fd 泄漏 + `runSend` 永久 pending」**不成立**：`finalize(ok=false)` 必调 `session.abort()`，zmodem.js 的 `abort()` 把 `_sender` 换成抛 `already_aborted` 的函数（`zsession.js:426-429`），下一文件的 `send_offer` 同步抛错被 `runSend` 的 catch 吃掉，而 `createReadStream` 在 `send_offer` 之后（`zmodem.ts:426`）→ 无 fd 泄漏。唯一真实残留：对端发 OVER_AND_OUT（`zsession.js:552-560` → `finalize(ok=true)`，**不 abort**）时 `runSend` 继续走下一文件 / `session.close()`，可能往活流写垃圾帧并留下永不 settle 的 promise | `runSend` 循环顶与 `session.close()` 前加 `engine.active` 守卫；**不要**加在 `sendToPeer`（那是 `finalize` 发中止序列的通道） |

---

## 已确认成立（不必再查）

- 被攻陷的渲染层**无法**把 `otimg://` 变成任意文件读：双侧 `readSource` + fold 比较，且返回的是配置侧解析路径；`saveSettings` 是唯一渲染层写入口，`mutateSettings` 的调用方（`lockController`/`tray`/`redosValidator`）都不碰 `terminal`
- 打包版 `encrypt()` 抛错发生在任何落盘之前（文件不存在 / 字节不变），错误经 `ipcMain.handle` reject 到 `ConnectionEditDialog` 的 `errorMsg`，无未处理 rejection；`decrypt()` 仍认 `plain:`，旧记录可读
- `t('main.connections.encryptUnavailable')` 在主进程可解析（`index.ts:127` 先设语言），四语言 key 齐全
- `healClampedFontSettings` 的整文件回写不误伤其它用户设置；`highlightModeOf` 与渲染层读取用同一归一化
- SFTP 单飞在 await 之前同步登记；`finally` 用身份比较删除，不会误删新尝试；世代号命中时 `end()` 迟到通道
- zmodem：`chain` 串行化使 `xfer.end()` 不会与 park 中的 chunk 并发；`lastWriteAccepted` 不会被异步写污染（zmodem.js 的 `xfer.send()` 同步走完所有帧）；拒绝判定与 `onDrain` 注册在同一同步块内，不会漏 drain；`finalize` 顺序（`active=false` → `cancelTimers` → `releaseSource` → `releaseSendDrain` → `releaseSendStream` → `cancelSend`）正确，`done` 只发一次；park 期间不 `touchActivity`，看门狗仍会触发
- `TerminalTab` 的 tick 在 antd 渲染菜单前生效（`@rc-component/trigger` 在 `flushSync` 内开菜单，antd 的 `onInnerOpenChange` 先调用户 `onOpenChange` 再 `setOpen`）；dockview 8.2.0 跨组拖动是移动 tab DOM、组件不重挂载，`api.group` 会更新
- `urlLinks` 新比较器是「长度降序、起点升序」的合法全序；末尾 `kept.sort` 保持消费者期望的起点升序
- 测试链 46 步 / 45 测试，与 README（中/英）、AGENTS.md、CI 注释一致

## 复核新增发现

1. **本地会话被 kill 的退出码 = `-1073741510`**（0xC000013A），会原样进 UI（`TerminalView.tsx:1999`）与 `session exit` 日志；`tests/ssh-session-e2e.mjs:169` 用 `/code=-?\d+/` 断言的正是这条 kill 路径（`:162` 的 `killPtysByOwner`）。
2. **I6 的孤儿 wrapper 没有 `'error'` 监听**（`sftp.ts:242-245` 的监听在 `await` 成功后才挂），而 ssh2 致命协议错误会 `sftp.emit('error')`（`node_modules/ssh2/lib/protocol/SFTP.js:2712-2721`），SFTP.js 内无自带 `on('error')` → 无监听器的 `'error'` 会变成主进程未捕获异常（触发条件**未证**）。修 I6 时应先挂 `error` 监听再 `end()`。
3. **I3 建议里的 `bytesAtWait === 0` 不可用**：harness `startBackpressuredUpload(…, 4)` 先放行 4 帧（`tests/zmodem-e2e.mjs:629-639`），park 时进度必然 > 0。

## 未验证项（交接时注意）

1. POSIX node-pty 的 `undefined` 退出码路径（本机只装 win32 包）
2. `windowsTerminal.js:108` 的 `undefined` 路径（`_exitCode` 未初始化）代码上存在、未复现
3. `tests/zmodem-e2e.mjs` 场景 7 在高负载下的实际 flaky 概率
4. 子代理的变异实验结论未由主代理复跑（见「主代理复核证据」）

## 建议执行顺序

1. I1 + I2（退出码语义：先让 `null` 有真实生产者，再谈 UI）—— 同一处改动，一起做
2. M15（zmodem 调用方 active 守卫）—— 注意**不加在 `sendToPeer**，`finalize` 靠它发中止序列
3. I3 + I4（补两条真正守得住的测试）
4. I6 + M1/M2（SFTP 通道生命周期）—— 同文件
5. M3/M4/M5（各一行级）
6. M9/M10（文档同步）
7. 其余 Minor 按需

验收命令：`npm run typecheck` → `npm test`（46 步全绿）→ 需要时 `node tests/zmodem-e2e.mjs` / `node tests/sftp-timeout.mjs` / `node tests/ssh-session-e2e.mjs` 单跑。

## 交接注意事项（别踩）

- `src/main/sftp.ts` 的 3 处超时计时器**刻意不 `unref()`**（`tests/sftp-timeout.mjs` 靠它们吊住事件循环，补 `unref()` 会以 EXIT=13 失败）—— 改 I6/M1/M2 时别顺手补齐
- `highlightMode` 读取一律过 `highlightModeOf`；`off` = 清空规则集而不是绕过 `HighlightStream`
- 背景图三铁律（`.terminal-view.has-bg-image .terminal-view-dock` 底衬 `#0d1117`、MCR 提到 4.5、压暗层 DOM 序）不要动
- `serveBackgroundImage` 必须继续返回**配置侧**解析路径，不能返回调用方拼写
- 改 `MAX_REPLAY_SEQUENCES` 等高亮护栏、`tests/hl-rules.mjs` 的 `[restore cost budget]` 段与本次无关，别碰
