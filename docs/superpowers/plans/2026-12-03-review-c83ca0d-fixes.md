# c83ca0d 审查复核后的修复计划（2026-12-03）

> 依据：`docs/superpowers/plans/2026-12-03-review-c83ca0d-handoff.md`（交接文档）+ 主代理对它的独立复核（读码 / `npm test` exit 0 / urlLinks 探针 / node-pty 退出码探针）。
> 状态：**待用户批准后执行**。本计划只排期与定验收，不改代码；执行时按 task-execute 流程派子代理实现、主代理逐轮核实。
> 复核结论：交接文档 6 条 Important 中 **4 条成立**（I1 / I3 / I4 / I6）；**I2 结论方向对但证据与遗漏需修正**；**I5 的失效模式不成立（降级 Minor）**。14 条 Minor 中 12 条成立，**M8 需修正、M10 需拆分**。另有 3 条文档未提到的问题。
> 提交策略：**全程不提交 git**（用户指令，2026-12-03 明确「不要提交 git」）。所有改动留在工作区，由用户自行 review 后决定。

## Context

`c83ca0d` 是一次批量修复（安全收紧 / SFTP 单飞 / zmodem 发送背压 / 退出码可为空 / 渲染层），交接文档给出 6 Important + 14 Minor。主代理复核后必须先修记录再动手，否则执行者会照着已被推翻的结论干活。

### 复核修正一览（T0 的输入）

| 项 | 交接文档原文 | 复核结论 |
|---|---|---|
| I5 | zmodem 多文件上传 teardown 后「fd 泄漏 + `runSend` 永久 pending」 | **不成立，降级 Minor**。`finalize(ok=false)` 必调 `session.abort()`（`src/main/zmodem.ts:277-286`），而 zmodem.js 的 `abort()` 把 `_sender` 换成抛 `already_aborted` 的函数（`zsession.js:426-429`）→ 下一文件的 `send_offer` **同步抛错** → 被 `runSend` 的 catch 吃掉（`zmodem.ts:573-575`）；`createReadStream` 在 `send_offer` **之后**（`zmodem.ts:426`）→ 既无 fd 泄漏也无 pending。唯一真实残留是**对端发 OVER_AND_OUT**（`zsession.js:552-560` → `finalize(ok=true)`，**不 abort**）时 `runSend` 继续走下一个文件 / `session.close()` |
| I2 | 「本地 PTY 无退出码时 node-pty 给 -1」（引 `windowsPtyAgent.js:142` / `:159`） | 证据指错：这两行是 **ConPTY 连接失败**路径（`_completePtyConnection` 的 catch / `_failPtyConnection`），由 `windowsTerminal.js:57-60` 以 `emit('exit', -1)` 派发。探针实测：自然退出 → `3`；`kill()` → **`-1073741510`**（0xC000013A）。`windowsTerminal.js:108` 的 `undefined` 路径（`_exitCode` 构造时未初始化）代码上存在、**未复现** |
| I4 | 错误注释在 `urlLinks.ts:64-70` | 错注释在 **`tests/terminal-links.mjs:22-24`**（本次提交新加）；`urlLinks.ts:58-63` 的注释是对的 |
| M8 | 「测试的 NaN 用例其实走类型过滤」 | 反了：`typeof NaN === 'number'` 能通过类型过滤（`settingsStore.ts:423-429`），NaN 由 `clampNumber` 的 `Number.isFinite` 兜底（调用点 `:467-477`）。死掉的只是「非数字」那一半 |
| M10 | 「未记录两条新硬规则」 | `AGENTS.md:115` 已有 zmodem 背压核心规则（非本次加）；真正缺的只有 SFTP 单飞/世代号 + zmodem 新字段名 |
| I1 | `ssh.ts:219`「握手失败置 1」/ `pty.ts:497` | `:219` 是**会话建立后 client 出错**置 1（握手失败走 `fail()` reject）；`teardownSshStream(handle.exitCode)` 的调用在 `pty.ts:517` / `:526` |
| 状态 | 「工作区干净 / `git status --porcelain` 空」 | 文档自身未跟踪，现为 `?? docs/superpowers/plans/2026-12-03-review-c83ca0d-handoff.md` |

### 文档未提到、但要一起处理的三条

1. **本地会话被 kill 的退出码 = `-1073741510`**（0xC000013A），会原样进 UI（`TerminalView.tsx:1999`）与新 `session exit` 日志；`tests/session-exit.mjs:17` 已把它钉成合法数值 → 退出码语义决策必须覆盖它。
2. **I6 的孤儿 wrapper 没有 `'error'` 监听**（`sftp.ts:242-245` 的监听在 `await` 成功后才挂），而 ssh2 致命协议错误会 `sftp.emit('error')`（`node_modules/ssh2/lib/protocol/SFTP.js:2712-2721`），SFTP.js 内无任何自带 `on('error')` → 无监听器的 `'error'` 会变成主进程未捕获异常（**触发条件未证**）。
3. **I3 建议里的 `bytesAtWait === 0` 不可用**：harness 先放行 4 帧（`tests/zmodem-e2e.mjs:629-639`），park 时进度必然 > 0。

## 决策（已定，无需再问）

| 决策 | 选择 | 依据 |
|---|---|---|
| I5 是否仍改 | **改**，但只加 `engine.active` 守卫，且**不加在 `sendToPeer`** | 见「决策依据」①：`sendToPeer` 是 `finalize` → `session.abort()` 发送中止序列的通道，加守卫会把中止序列吞掉 |
| I6 修法 | wrapper 捕获到 promise 之外；回调落地时若 promise 已 settled → **先挂 `'error'` 监听（`appLog` 一行，不静默）再 `end()`** | 孤儿通道既不能入缓存，也不能无监听 |
| M1 | `evictSftp` **不删**在飞的 `sftpOpening`，靠世代号（`sftp.ts:233-240`）丢弃迟到通道 | 生产只有 teardown 的 `closeSftp` 会在 open 在飞时触发 |
| M2 | 清理点放在 **`sftpOf` 的 `finally`**（`sftp.ts:203-207`）：当自己的 `sftpOpening` 条目被删掉、且 `clientProvider?.(sessionId)` 已空、且 `sftpCache` 无该会话时 `sftpGenerations.delete(sessionId)`；`closeSftp` 本身不删世代号 | `closeSftp` 在 `pty.ts:503` / `:566` / `:616` 都**先于** `sessions.delete`（`clientProvider` 就是 `sessions.get`，`pty.ts:219-223`），同步检查永远不成立；而在飞 open 结束时（`finally`）会话已删、且**世代号比较已经在 `openSftp` 里做完**，此刻删除不会放过迟到通道 |
| I3 的断言 | park 时进度 **等于已被接受的 payload 字节数**（`accept(buf.length)` 的累计，**不是** `writeStream` 的线速字节——后者含 ZMODEM 帧头/CRC） | harness `limit=4`，`=== 0` 不成立；单位必须对齐 |
| 测试数口径 | 45 个测试 / 46 步（首步 bundle 重建） | 复核实跑确认 |

## 已确认的决策（用户 2026-12-03 选定）

| 决策 | 选择 | 依据 |
|---|---|---|
| 本地会话「无真实退出码」如何显示 | **A.** 把 `-1`（连接失败）与 NTSTATUS 负码（如 `-1073741510`）映射为 `null` → UI 显示「未知」 | 用户选定。实施要求：`normalizeExitCode` 增加负码判定（`value < 0` → null），`tests/session-exit.mjs:17` 的 `[-1073741510, -1073741510]` 改为 `[-1073741510, null]` 并加 `[-1, null]`；`tests/ssh-session-e2e.mjs:169` 的 `/code=-?\d+/` 改为断言 `code=unknown`（kill 路径）；接受「用户关面板后仍残留的面板显示未知」这一行为变化 |
| 执行范围 | **全部 T0–T7** | 用户选定 |
| 提交策略 | **不提交 git**（不 commit / push / tag / add） | 用户指令 |

## 决策依据（已核实，供复核）

**① 为什么 `sendToPeer` 不能加 `engine.active` 守卫**

`finalize` 的顺序是 `engine.active = false`（`zmodem.ts:247`）→ … → `if (!ok && engine.session) engine.session.abort()`（`:277-286`）。zmodem.js 的 `abort()` 第一件事就是 `this._sender(ABORT_SEQUENCE.concat([BS×5]))`（`zsession.js:422-424`），而 `_sender` 正是 `wireSession` 装上去的 `sendToPeer`（`zmodem.ts:379-393`）。在 `sendToPeer` 顶部加 `if (!engine.active) return` 会把**中止序列一起吞掉** —— 而 `finalize` 自己的注释（`:278-280`）说明「没有 abort，远端 rz/sz 会继续发帧并漏进终端与会话日志」。守卫必须放在**调用方**（`runSend` / `sendOneFile`），不能放在 `sendToPeer`。

**② 为什么守卫要覆盖 `session.close()`**

`runSend` 在循环之后会 `await session.close()`（`zmodem.ts:572`）。abort 路径下 `close()` 会因 `_sender` 抛错而同步失败（无害）；但对端 OVER_AND_OUT 的 `finalize(ok=true)` 路径**不 abort**，`_sender` 仍是 `sendToPeer` → `close()` 可能发出 ZFIN（垃圾帧）并返回一个永不 settle 的 promise。所以循环顶与 `session.close()` 之前都要判 `engine.active`。

**③ 为什么 `lastWriteAccepted` 不需要额外处理**

chunk 路径在 `xfer.send()` 之前已判 `!engine.active`（`zmodem.ts:494`），且每块先置 `lastWriteAccepted = true`（`:496`）再读（`:503`）；offer 路径（`send_offer` 的 ZFILE 头）没有 `lastWriteAccepted` 的消费者。守卫加在调用方后，两条路径都不会产生「虚报进度」或「新的 drain 等待」。

## 任务

### T0 —— 先修记录（交接文档勘误）

**文件**：`docs/superpowers/plans/2026-12-03-review-c83ca0d-handoff.md`（只改这一个文件）

**做法**
1. 按「复核修正一览」改 7 处：I5（降级到 Minor + 重写失效模式）、I2（证据改成连接失败路径 + 补 `kill` 探针结果 + `undefined` 路径标「未复现」）、I4（位置改 `tests/terminal-links.mjs:22-24`）、M8、M10、I1 两处行号/措辞、状态描述。
2. 补 3 条新发现（kill 退出码、I6 无 `'error'` 监听、I3 的 `=== 0` 不可用）。
3. Important 由 6 条变 5 条（I5 移入 Minor，Minor 由 14 变 15）。
4. M8 的第二句改正：`clampNumber` 的 NaN 兜底**不是**死代码（`typeof NaN === 'number'` 能过类型过滤，`settingsStore.ts:423-429`），NaN 由 `Number.isFinite` 分支兜住（`:395-398`，调用点 `:467-477`）；真正死掉的只是「非数字」那一半，`tests/settings-store.mjs:475/478` 的 NaN 用例走的是前者。

**验收标准**：文档内不再出现「fd 泄漏」「内置正则只产生嵌套重叠（指 urlLinks.ts）」「NaN 走类型过滤」「工作区干净」这四处错误表述；每条 Important 的行号与 `c83ca0d` 一致。

**验证**：`git status --porcelain`（仅该文件未跟踪/改动）+ 人工通读。

---

### T1 —— 退出码语义（I1 + I2 + kill 码）

**文件**：`src/main/ssh.ts`、`src/main/pty.ts`、`src/shared/sessionExit.ts`（`signal` 格式化必改）、`tests/session-exit.mjs`、`tests/ssh-session-e2e.mjs`

**做法**
1. `SshSessionHandle.exitCode` 改 `number | null`，初值 `null`（`ssh.ts:44` / `:255`）；`pty.ts:485-488` 的 `typeof code === 'number'` 判定保持不变（ssh2 的 `exit-signal` 给 `code = null`，`ssh2/lib/client.js:673-679`）。
2. `pty.ts:525` 的错误路径：建议 `null` **保持 null**（传输层断连不该伪造 1），只在拿到数字时记录；`teardownSshStream(exitCode: number)` 的签名（`:495`）随之放宽。
3. `signal`：`pty.ts:485-488` 的 `'exit'` handler 目前只接 `code`。ssh2 的 `exit-signal` 分支是 `channel.emit('exit', code=null, signal='SIGxxx', dump, desc)`（`ssh2/lib/client.js:673-678`）—— **直接给 handler 加第 2 个形参 `signal` 即可**（本地 PTY 的 `onExit` 本来就给 `{ exitCode, signal }`）。同时 **`sessionExitLog` 对 `signal` 也走 `normalizeExitCode`**（`sessionExit.ts:8`），字符串 `SIGTERM` 会被压成 `unknown` → 格式化函数要改成「数字原样、字符串按 `^SIG[A-Z0-9]+$` 白名单原样、其余 `unknown`」，并给 `tests/session-exit.mjs` 加 `signal=SIGTERM` 的断言。
4. 本地侧映射（决策 A）：`src/shared/sessionExit.ts` 的 `normalizeExitCode` 在 `typeof value === 'number' && Number.isFinite(value)` 之后再排除 `value < 0`（Windows 的 `-1` = ConPTY 连接失败，`-1073741510` = kill 产生的 NTSTATUS，都不是 shell 的真实退出码）。这个函数同时服务本地与 SSH 两路的日志、广播与 `sessionExits`，一处改完全局生效。
5. 测试：
   - `tests/ssh-session-e2e.mjs` 的「transport death」节（`:207-233`，已有 `serverSideClient.end()`）追加断言：`PTY_EXIT` payload 的 `exitCode === null`、诊断日志 `code=unknown`；
   - `tests/session-exit.mjs:17` 的 `[-1073741510, -1073741510]` 钉值随决策调整；
   - `tests/ssh-session-e2e.mjs:169` 的 `/code=-?\d+/` 走的是 **kill 路径**（`killPtysByOwner`，`:162`），当前拿到 `-1073741510`；选 A/B 时这条要改为 `code=unknown`，选 C 时保持。它是「待用户确认的决策」的直接验收点。

**验收标准**：SSH 传输层断连 / 远端被信号杀 → 面板显示本地化「未知」、日志 `code=unknown` 且 `signal=` 能取到 `SIGxxx`；本地 kill / 连接失败按决策显示；`npm test` 46 步全绿。

**验证**
```bash
npm run typecheck
node tests/session-exit.mjs
node tests/ssh-session-e2e.mjs
npm test
```

**风险与规避**
- `sessionState()` 用 `sessionExits.get(id) ?? null`（`pty.ts:147`），`0` 不会被误判成 null ✓。
- `rememberSessionExit` / `sessionExits`（`pty.ts:127-136`，FIFO 上限 512）类型已是 `number | null` ✓。
- 改 `exitCode` 类型要同时检查 `ssh.ts` 注释（`:40-44`）与 `teardownSshStream` 的调用点（`:517` / `:526`）。

---

### T2 —— zmodem 发送侧 teardown 收口（I5 降级后）

**文件**：`src/main/zmodem.ts`、`tests/zmodem-e2e.mjs`（断言见 T4）

**做法**
1. `runSend` 循环顶（`:556`）加 `if (!engine.active) return`。
2. `runSend` 在 `await session.close()`（`:572`）之前再加一次 `if (!engine.active) return`（理由见「决策依据」②）。
3. `sendOneFile` 开头（`:402`，`session.send_offer` 之前）加同样的守卫，防御直接调用。
4. **不要**给 `sendToPeer`（`:379-392`）加 `active` 守卫（理由见「决策依据」①）。

**验收标准**：对端 OVER_AND_OUT 之后不再往活流写 ZFILE / ZFIN；`runSend` 不再留下永不 settle 的 promise；`finalize` 的中止序列仍能到达对端（现有 7 个场景全绿即证明）。

**验证**
```bash
node tests/zmodem-e2e.mjs
npm run typecheck
```

**风险与规避**
- 守卫必须用 `return`（不是 `throw`）：`runSend` 的 catch 会再调一次 `finalize`（`emitDone` 有 `doneEmitted` 守卫，无害但多余）。
- 循环内的 `emitProgressThrottled` 已有 `!engine.active` 早退（`:197`），不需要额外处理。

---

### T3 —— SFTP 通道生命周期（I6 + M1/M2）

**文件**：`src/main/sftp.ts`（含新增 `hasSftpGeneration` 测试缝）、`tests/sftp-timeout.mjs`

**做法**
1. **I6**：把 wrapper 捕获到 `new Promise` 之外（`sftp.ts:212-230`）；`client.sftp` 回调落地时若 promise 已 settled → 先 `sftp.on('error', (err) => appLog(...))` 再 `sftp.end?.()`（try/catch 包住）。这样孤儿通道既被关闭，也不会因无监听 `'error'` 变成未捕获异常。
2. **M1**：`evictSftp`（`:250-260`）去掉 `sftpOpening.delete(sessionId)`（`:253`），只保留世代号自增；迟到通道由 `openSftp` 的 `:233-240` 丢弃。
3. **M2**：抽一个内部函数 `maybeReleaseGeneration(sessionId)`：当 `clientProvider?.(sessionId) === undefined`（会话已删）且 `!sftpOpening.has(sessionId)`（无在飞 open）时 `sftpGenerations.delete(sessionId)`。在**两个点**调用它：
   - **`sftpOf` 的 `finally`**（`sftp.ts:203-207`，删掉自己的 `sftpOpening` 条目之后）—— 覆盖「open 在飞时会话结束」：此刻 `openSftp:233-240` 的世代比较已经做完（迟到通道要么已 `end()` 并抛 `SessionGoneError`，要么世代一致已入缓存），删世代号不会放过任何迟到通道；
   - **`evictSftp` 末尾**（`:250-260`）—— 覆盖「无在飞 open、会话结束」的常规路径。此时 `sftpOpening` 为空，但三处 `closeSftp` 都在 `sessions.delete` **之前**（`pty.ts:503` / `:566` / `:616`，`clientProvider` 就是 `sessions.get`，`pty.ts:219-223`），`clientProvider` 仍返回活 client → **这一支在 `closeSftp` 的同步栈里不会触发，而常规关闭之后再没有 `sftpOf.finally` 兜底** → 世代号漏清。
   - **因此 `evictSftp` 末尾还要补一次延后检查**：`queueMicrotask(() => maybeReleaseGeneration(sessionId))`。微任务在 `sessions.delete` 之后跑（三处 `closeSftp` 与 `sessions.delete` 在同一同步函数内），此时 `clientProvider` 已空；若此刻 `sftpOpening` 仍非空（open 在飞），微任务跳过，由 `sftpOf.finally` 在 open 落地时重试。两层缺一不可：微任务覆盖「常规关闭」、`finally` 覆盖「open 在飞时关闭」。
   - **不要**把 `closeSftp` 本身改成异步/延后（teardown 依赖它同步 `end()` 掉缓存的通道）；延后的只是世代号清理这一步。
   - 两个条件缺一不可：去掉 `clientProvider` 条件 → 迟到通道的世代比较退化成 `0 === 0`；去掉 `sftpOpening` 条件 → 在飞 open 自己的世代被提前清掉。
   **可观测性前提**：`sftpGenerations` 是 `sftp.ts:160` 的模块私有 Map，外部**观测不到**——「新 open 不被旧世代误伤」不管条目删没删都会过（`generationOf` 用 `?? 0` 兜底，新 open 自己的闭包与比较读的是同一个值）。所以必须加专用测试缝：
   ```ts
   /** Test seam: whether a session still holds a generation entry. No production caller. */
   export function hasSftpGeneration(sessionId: string): boolean {
     return sftpGenerations.has(sessionId)
   }
   ```
   与 `setSftpTimeouts` 同类（AGENTS.md「测试缝，生产无调用者，别接设置项」）。
   测试：`tests/sftp-timeout.mjs` 加三条 —— ① **常规关闭**（无在飞 open）：正常 open+cache（此时 `hasSftpGeneration(id) === false`——世代号只在 `evictSftp:254` 自增，正常 open 不碰它）→ `closeSftp(id)` → **立即断言 `hasSftpGeneration(id) === true`**（`evictSftp` 已自增；微任务还没跑）→ 让 provider 返回 undefined（模拟会话已删，与 `pty.ts` 的 `sessions.delete` 顺序一致）→ `await new Promise(r => queueMicrotask(r))` → **`hasSftpGeneration(id) === false`**。注意：真实链路里 `closeSftp` 与 `sessions.delete` 在同一同步函数内，微任务必然在 delete 之后跑；测试里要**先 `closeSftp` 再换 provider**，不能反过来（反过来微任务会直接清掉，测不到「provider 仍活时跳过」这一半）。② 「open 在飞 → `closeSftp` → 迟到回调」：`closeSftp` 后立即 `hasSftpGeneration(id) === true`（微任务因 `sftpOpening` 非空而跳过）→ 迟到 wrapper 被 `end()`、不入缓存 → open 落地后 `hasSftpGeneration(id) === false`（`sftpOf.finally` 重试清掉）。③ 「open 在飞 → `closeSftp` → 立刻发起新 open」：新 open 成功入缓存（证明在飞 open 自己的世代没被微任务提前清掉）、两条 promise 都 settle。

**验收标准**：open 超时后迟到的通道被 `end()` 且不会因无监听 `'error'` 崩主进程；**`hasSftpGeneration(id)` 在常规关闭的微任务后为 `false`、在在飞 open 落地后为 `false`**；`withSftp` 仍只驱逐自己失败的那个 wrapper（`:294`）；`tests/sftp-timeout.mjs` 全绿。

**验证**
```bash
node tests/sftp-timeout.mjs
npm run typecheck
npm test
```

**风险与规避**
- **红线**：`src/main/sftp.ts` 的 3 处超时计时器**刻意不 `unref()`**（`tests/sftp-timeout.mjs` 靠它们吊住事件循环，补 `unref()` 会以 EXIT=13 失败）—— 不要顺手补齐。
- M1 改完要确认 `sftpOf` 的 `finally` 身份比较（`:203-207`）仍能清掉自己的条目。
- M2 的清理点：`closeSftp` 同步删会放过迟到通道；只在 `sftpOf.finally` 删会漏「常规关闭」；两层（`evictSftp` 末尾微任务 + `sftpOf.finally` 重试），两个条件（会话已删 + 无在飞 open）缺一不可。
- M2 要补三个用例（见做法 3）：常规关闭后世代号被清；迟到 wrapper 仍被丢弃且世代号最终被清；新 open 不被旧世代号误伤。

---

### T4 —— 让测试真正守得住（I3 + I4 + M11/M12/M13）

**文件**：`tests/zmodem-e2e.mjs`、`tests/terminal-links.mjs`、`tests/sftp-timeout.mjs`、`tests/connections-store.mjs`、`tests/local-path-grants.mjs`

**做法**
1. **I3**（`zmodem-e2e.mjs:669-680`）：现有 `bytesAtWait` 在 park **之后**采样，所以「拒绝时立刻记账」的错实现照样全绿。两种可行断言（二选一，推荐前者）：
   - **单位对齐**：harness 的 `writeStream` 桩按 ZMODEM 帧解析出 **payload 字节**（去掉帧头/CRC），只在 `accepted` 分支累计，断言「park 时进度 == 已接受 payload 字节」；`writeStream` 的线速字节含协议开销，**不能**直接当进度比。
   - **让第一块就被拒**：`startBackpressuredUpload(sessionId, srcFile, limit)` 的 `limit` 调到让**首个 payload 帧**落在他被拒的那一次（握手帧数由 zmodem.js 决定，实施时先打印 `calls` 确认），断言 park 时 `bytes === 0`。
   两者都要通过「把 `accept()` 挪到 park 之前」的变异实验才算守住。
2. **I4**：`terminal-links.mjs` 的「overlapping matches collapse to the longest one」表加 `['www.a.http://ba.com', [[6, 19, 'http://ba.com']]]`；把 `:22-24` 的注释改成事实（内置正则**会**产生交错重叠，`www`→`[0,10)` vs `https?://`→`[6,19)`）。
3. **M11**（`sftp-timeout.mjs:627`）：`the failed wrapper was evicted` 现在靠用例自己的 `closeSftp`（`:618`）蒙对，改成断言「陈旧失败 wrapper 不被触碰」，标题同步。
4. **M12**：还原 `fs.createReadStream` 记录器（`:86-93` 目前全局替换未还原）；场景 7 的看门狗预算 100ms → 1000ms（`:713-714`，它要覆盖整个握手才到 park）。
5. **M13**：`connections-store.mjs:289` 的硬编码中文「密钥链」改成稳定标记；`local-path-grants.mjs:110-113` 的小写路径断言标注 Windows-only。

**验收标准**
- 变异实验（主代理亲自做，做完改回）：把 `accept()` 挪到 park 之前（拒绝时立刻记账）→ I3 的新断言必须红。
- `terminal-links.mjs` 全绿且注释与事实一致；`sftp-timeout.mjs` 在「旧的无条件驱逐」下仍会红（`sftp.ts:294` 改回 `evictSftp(sessionId)` 即红）。

**验证**
```bash
node tests/zmodem-e2e.mjs
node tests/terminal-links.mjs
node tests/sftp-timeout.mjs
node tests/connections-store.mjs
node tests/local-path-grants.mjs
```

**风险与规避**：子代理**不得**并行跑 `npm test`（首步重建共享 esbuild bundle，会竞态）；只跑定向测试，全量由主代理串行跑。

---

### T5 —— 日志与一行级杂项（M3/M4/M5/M14 + 安全相关 M6/M7）

**文件**：`src/main/zmodem.ts`、`src/main/pty.ts`、`src/main/index.ts`、`src/main/settingsStore.ts`、`src/main/connectionsStore.ts`、`src/main/localPathGrants.ts`、`src/main/sftp.ts`（新增 `pickBackgroundImage`）、`src/main/ipc.ts`（新 `ipcMain.handle`）、`src/shared/ipc.ts`（新通道名）、`src/preload/index.ts`（新暴露）、`src/shared/api.ts`（新方法签名）、`src/renderer/src/main.tsx`（兜底 stub）、`src/renderer/src/sftp/FilePanel.tsx`、`src/renderer/src/settings/ThemeSettingsTab.tsx`、`tests/connections-store.mjs`、`tests/local-path-grants.mjs`

**做法**
- **M3**：`settle()`（`zmodem.ts:429-438`）里先 `releaseSendDrain(engine)` 再把 `engine.releaseDrain` 置 null（现在只置 null，读流出错且正 park 时那个 `once('drain')` 不解除）。
- **M4**：`on_detect` 复位块（`:709-729`）补 `engine.cancelSend = null`（其余 5 个新字段都复位了）。
- **M5**：`killSession`（`pty.ts:561-572`）的终止日志移到 `if (!session) return` 之后，避免对已死/已中止 id 写假记录。
- **M14**：`index.ts:99-107` 把 `new URL` + `decodeURIComponent` 包进 try/catch → 解析失败返回 403（`net.fetch` 的失败保持原行为）；`FilePanel.tsx:270-277` 的 `setOctal` 移出 `setBits` updater；`settingsStore.ts:839-847` 拒绝未授权背景图时加一行 `appLog`（现在是静默丢弃）。
- **M6**（安全相关，既有问题非回归）：旧安装的 `plain:` 密钥从不迁移（`connectionsStore.ts:112-125` 的 `decrypt` 优先认 `plain:`，无重加密、无告警），新守卫只挡新写入。做法：加载时若 `app.isPackaged && safeStorage.isEncryptionAvailable()` 且某条记录仍是 `plain:` 前缀 → 用 `encrypt()` 重加密后回写该记录，并 `appLog` 一行（迁移条数）；keychain 不可用时 `appLog` 告警一次（**不要**在此抛错，读取仍要能进行）。验收：`tests/connections-store.mjs` 加「`plain:` 记录在 keychain 可用时被迁移为密文、不可用时保持可读」两条。
- **M7**（安全相关，非提权但扩大 otimg 原语）：背景图与上传共用同一授权集——`pickFiles` 是唯一授权来源。链路：`src/main/sftp.ts:803` `pickFiles()`（`dialog.showOpenDialog` + `grantPickedFiles`）→ `src/main/ipc.ts:239` `ipcMain.handle(Ipc.DIALOG_PICK_FILES)` → `src/shared/ipc.ts:91` 通道名 → `src/preload/index.ts:74` `ipcRenderer.invoke` → `src/shared/api.ts:79` 类型契约 → `src/renderer/src/main.tsx:160` renderer 兜底 stub → 消费者（`ThemeSettingsTab.tsx:53` / `FilePanel.tsx:659` / `ZmodemOffers.tsx:46`）。本会话为上传选过的图片可被设为 `backgroundImage` 并经 `otimg://` 读出。**本轮做独立授权槽**（M7 原始建议）：主进程新增 `grantedBackgroundImages` 集合 + `grantPickedBackgroundImage(path)`，`serveBackgroundImage` 改查该集合；新增 `pickBackgroundImage` IPC，**沿上面链路 6 处每一处都要加**：`sftp.ts` 新函数（dialog 限图片扩展名）→ `ipc.ts` 新 `ipcMain.handle` → `shared/ipc.ts` 新通道 `DIALOG_PICK_BACKGROUND_IMAGE: 'dialog:pickBackgroundImage'` → `preload/index.ts` 新暴露 → `shared/api.ts` 新方法签名 `pickBackgroundImage(): Promise<string>` → `main.tsx:160` 兜底 stub；`ThemeSettingsTab.tsx:52-55` 改调 `window.api.pickBackgroundImage()`；`index.ts:93-94` 启动重新授权改调 `grantPickedBackgroundImage`。验收：`tests/local-path-grants.mjs` 加「仅为上传授权的文件不能被 `serveBackgroundImage` 服务」与「经 `grantPickedBackgroundImage` 授权的可以」两条；`npm run typecheck` 三端一起过。

**验收标准**：已死/已中止 id 不再写终止日志；`done` / progress 语义不变；`plain:` 记录在打包版 keychain 可用时被迁移为密文、不可用时仍可读；仅为上传授权的文件不能经 `otimg://` 读出；`npm test` 全绿。

**验证**
```bash
npm run typecheck
node tests/connections-store.mjs
node tests/local-path-grants.mjs
npm test
```

**风险与规避**：M5 移日志后，`killAllPtys`（`pty.ts:614`）自己打的 `app-quit` 记录不受影响；注意 `killSession` 里 `closeSftp` / `detachZmodem` 仍在存在性检查之前（幂等，刻意保留）。

---

### T6 —— 文档同步（M9/M10）

**文件**：`docs/STATE.md`、`AGENTS.md`

**做法**
- `docs/STATE.md:66` 与 `:80` 的「43 个」→ 45（46 步，首步 bundle 重建）。
- `AGENTS.md`「性能与安全边界」补 SFTP 单飞/世代号：`sftpOpening` 在 await 之前同步登记、`finally` 身份比较删除、`sftpGenerations` 丢弃迟到通道并 `end()`、`withSftp` 只驱逐自己失败的 wrapper。
- zmodem 只补**新字段名**（`pendingBytes` / `lastWriteAccepted` / `waitingDrain`）；核心规则「`touchActivity` 只在写入被接受或 drain 恢复时计数」已在 `AGENTS.md:115`，不要重复写。

**验收标准**：`grep -rn "43 个" docs/STATE.md` 无残留；AGENTS.md 与代码事实一致。

---

### T7 —— 全量验收（主代理亲自跑）

```bash
npm run typecheck      # exit 0
npm test               # 46 步全绿
```

**额外变异验证（证明守门真的有效，做完改回）**
- 把 `accept()` 挪到 park 之前 → T4 的 I3 新断言必须红。
- 把 `sftp.ts:294` 改回无条件 `evictSftp(sessionId)` → `tests/sftp-timeout.mjs` 必须红。
- 把 `runSend` 的 `engine.active` 守卫删掉 + 让对端发 OVER_AND_OUT → 若 T4 未补对应断言，本条记为**未覆盖**（不谎报）。

## 范围边界（明确不做）

- 不改 `src/main/sftp.ts` 3 处计时器的 `unref()` 状态（红线）。
- 不动背景图三铁律；`serveBackgroundImage` 必须继续返回**配置侧**解析路径（`localPathGrants.ts:129-134`）。
- 不碰 `MAX_REPLAY_SEQUENCES` 等高亮护栏与 `tests/hl-rules.mjs` 的 `[restore cost budget]` 段。
- `highlightMode` 读取一律过 `highlightModeOf`；`off` = 清空规则集而不是绕过 `HighlightStream`。
- 不做 `npm run dist` / 打包 / 发版。
- **不提交 git**（不 commit、不 push、不 tag；`git add` 也不做）。
- 不修与本轮无关的历史问题。

## 未验证项（执行时仍需注意）

1. POSIX node-pty 的 `undefined` 退出码路径（本机只有 win32 包）。
2. `windowsTerminal.js:108` 的 `undefined` 路径（`_exitCode` 未初始化）代码上存在、**未复现**。
3. I6 的「无监听 `'error'` → 未捕获异常」触发条件**未证**（需要对端在该孤儿通道上产生致命协议错误）。
4. 场景 7 的 100ms 看门狗 flaky 概率（放宽到 1000ms 后需实跑确认）。
5. 子代理的变异实验结论未由主代理复跑（SFTP 单飞/世代号移除后 6~7 条断言转红、zmodem 打补丁 bundle 的场景 6 漏检）。

## 风险登记

| 风险 | 影响 | 缓解 |
|---|---|---|
| T1 的退出码映射改 UI 行为 | 用户关面板后残留面板显示「未知」而非 `-1073741510` | 用户已选 A；同步改 `session-exit.mjs:17` 与 `ssh-session-e2e.mjs:169` |
| T2 守卫放错位置 | 吞掉 `finalize` 的中止序列 → 远端继续发帧漏进终端 | 守卫只加在 `runSend` / `sendOneFile`，**不加** `sendToPeer`（决策依据①） |
| T3 给孤儿 wrapper 挂 `'error'` 监听可能吞掉真实错误 | 掩盖通道故障 | 监听里 `appLog` 一行，不静默 |
| T3 的 M2 清理时机 | 同步删会放过迟到通道；只在 `finally` 删会漏「常规关闭」（之后再无 `sftpOf`）；只微任务删会漏「open 在飞」 | `maybeReleaseGeneration` 两层：`evictSftp` 末尾 `queueMicrotask` + `sftpOf.finally` 重试；三条用例守住 |
| T3 的 M2 可观测性 | `sftpGenerations` 模块私有，行为断言（新 open 成功）无法区分「已清」与「未清」 | 加 `hasSftpGeneration()` 测试缝直接断言条目消失；没有它 M2 的验收不闭合 |
| T5 的 M7 跨三端契约 | 新 IPC 要同时改主进程/preload/renderer 三处 + `shared/api.ts` 契约，漏一处 `window.api.pickBackgroundImage` 就是 `undefined` | 按 6 处链路清单逐一核对；`npm run typecheck` 三端一起过 |
| T4 的 I3 断言单位不一致 | `writeStream` 线速字节含 ZMODEM 帧头/CRC，与进度（payload）不可比 | 桩按帧解析 payload 后再比，或让首个 payload 帧就被拒并断言 `bytes === 0` |
| T1 的 `signal` 格式化 | `sessionExitLog` 对字符串 `SIGTERM` 走 `normalizeExitCode` → 永远 `unknown` | `'exit'` handler 直接接第 2 个形参（ssh2 已传）；改格式化函数（数字/`^SIG[A-Z0-9]+$` 白名单原样）+ 加 `signal=SIGTERM` 断言 |
| 子代理并行跑 `npm test` | bundle 竞态假失败 | 只跑定向测试，全量主代理串行 |

## 交付物

1. T0 的交接文档勘误（只改文档）。
2. T1–T6 的代码 / 测试 / 文档改动。
3. T7 全量验收 + 变异实验证据（主代理亲自跑）。
4. 最终报告：做了什么、验证证据（主代理自己跑出来的）、遗留项、未验证项、`git status --porcelain` 原样（证明未提交）。

---

## 执行结果（2026-12-04，主代理亲自实现，子代理两次派发均因配额失败）

**范围**：T0–T7 全部执行；**未提交 git**（无 commit / push / tag / `git add`）。

**与计划的三处偏差（都是计划漏掉或预判不足的地方）**

1. **I3 断言改为读引擎字节计数**：计划设想「按 payload 比较进度事件」，实测不成立 —— `emitProgressThrottled` 有 150ms 节流，park 期间不发事件，把 `accept()` 提前记账的变异在事件流里**读不到**（只有最终进度断言会红，那是另一条）。改为新增只读测试缝 `getZmodemSendState()`（与 `hasSftpGeneration` 同类，生产无调用者）读 `bytes`/`pendingBytes`/`waitingDrain`，并把「对端在拒绝那一刻已解码的 payload」作为上界（payload 对 payload，单位可比）。诚实实现实测 `bytes=0 pending=65536 peer=8192`；变异后精确红在 `parked progress 65536 exceeds the 8192 payload bytes the peer had at refusal`。
2. **M7 额外改了 `saveSettings` 守卫**：计划只列了 6 处链路，但 `settingsStore.ts` 的背景图守卫原本查 `grantedPaths.readSource`（上传槽）。若只加 `pickBackgroundImage` 而不切守卫，新选的图会被守卫恢复成旧值 —— 选择器等于失效。守卫已切到 `readBackgroundSource`，且**没有**为了过守卫去调 `grantPickedFiles`（那会让背景授权反向获得上传读取权限）。
3. **T1 顺带修 `tests/ssh-loopback.mjs:202`**：新会话初值改 `null` 后该断言（`exit code 0`）会红，改为 `=== null`。

**变异实验（全部由主代理实跑，做完已恢复，`MUTATION` 标记残留 0）**

| 变异 | 注入点 | 结果 |
|---|---|---|
| I3 | `zmodem.ts` 把 `accept(buf.length)` 提到 `waitingDrain = true` 之前 | 红：`parked progress 65536 exceeds the 8192 payload bytes…`（I3 断言本身，不是最终进度） |
| A | `sftp.ts` `withSftp` 改回无条件 `evictSftp(sessionId)` | 红 2 条：`the retry did not open a third channel` / `the healthy wrapper was never ended` |
| B | `localPathGrants.ts` `readBackgroundSource` 改查上传槽 | 红 9 条（grants 5 + settings 4），含 `a file granted only for upload is NOT served as a background image` 与 `a file granted only for upload is not accepted as a background image` |
| C | `zmodem.ts` 删掉 T2 的三处 `engine.active` 守卫 | **仍全绿 → 未覆盖**（见下） |
| I4 | `urlLinks.ts` 排序改回 `a.start - b.start \|\| b.end - a.end` | 红 2 条新用例（T4 已做） |

**已知覆盖缺口 / 未验证项（不谎报）**

- **变异 C 未覆盖**：`sendOneFile` 入口、`runSend` 循环顶、`session.close()` 前的三处 `engine.active` 守卫没有任何断言守着。要覆盖需要一个「对端在多文件发送中途发 OVER_AND_OUT → `finalize(ok=true)` 不 abort」的场景 —— 现有 8 个场景都不触发这条路径。守卫本身按复核结论保留（真实残留是垃圾帧 + 永不 settle）。
- I6「孤儿 wrapper 无 `'error'` 监听 → 未捕获异常」的触发条件仍未证（需要对端在该通道上产生致命协议错误）；已加监听 + `appLog`。
- POSIX node-pty 的 `undefined` 退出码路径未验（本机只有 win32 包）；`windowsTerminal.js:108` 的 `undefined` 路径代码上存在、未复现。
- 场景 7 看门狗预算放宽到 1000ms 后实跑稳定（多次全绿）。

**验收（主代理实跑）**：`npm run typecheck` exit 0；`npm test` exit 0（46 步 / 45 测试）；定向测试 `session-exit` / `ssh-session-e2e` / `ssh-loopback`（50 断言）/ `sftp-timeout`（95 断言）/ `zmodem-e2e`（8 场景）/ `terminal-links` / `connections-store` / `local-path-grants` / `settings-store` 全部 exit 0。
