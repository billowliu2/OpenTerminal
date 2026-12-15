# OpenTerminal 状态快照（上下文压缩续接文档）

> 用途：新会话/子代理从此文件恢复全部工作状态，无需对话历史。每次里程碑后更新。

> ⚠️ **本快照已过期（内容截至 v1.0.23，当前已发布 v1.0.31）**：里程碑总表以 [`ROADMAP.md`](ROADMAP.md) 为准，后续计划见 [`PLAN-2026-10-21-backlog.md`](PLAN-2026-10-21-backlog.md)，日常开发规则以根目录 [`AGENTS.md`](../AGENTS.md) 为准。下文实现要点仍具参考价值，但版本号与细节可能与最新代码有出入。

## 当前版本与仓库

- v1.0.23，远程 `git.codingplan.site/admin/OpenTerminal.git`（国内仓）+ `github.com/billowliu2/OpenTerminal.git`（GitHub 镜像仓）；凭据存于 `.env`（已 git 忽略），凭据助手按 host 自动读取
- 开源协议：MIT（LICENSE）
- 更新通道 = `https://git.codingplan.site/api/packages/admin/generic/openterminal-update/stable/`（公网可读，含 latest.yml/exe/blockmap）
- 技术栈：Electron + electron-vite + React 19 + TS strict + antd 6（全局深色）+ zustand + dockview-react 8 + @xterm/xterm 6 + @lydell/node-pty + ssh2 + zmodem.js + electron-updater + electron-builder
- 契约先行约定：所有跨进程接口定义在 `src/shared/`，主/预载/渲染各自实现；新功能先改 shared 再派两端

## 里程碑状态（详见 ROADMAP.md）

| 阶段 | 状态 |
|---|---|
| M1 本地终端+分屏+主题/字体 | ✅ |
| M2 SSH+连接管理器+凭据加密+指纹校验 | ✅（真实服务器验收通过） |
| M2.5 关键词高亮+系统设置(自启/阻止休眠)+UI 深色化 | ✅ |
| M3 Terminal/SSH 分离+服务器监控（Wave 风格） | ✅（真实服务器验收通过） |
| M4 SFTP 文件管理+传输+权限/chmod/chown+监控图表化 | ✅（真实服务器验收通过） |
| M5 命令历史/命令库/补全+会话日志 | ✅ |
| M6 广播输入+ZMODEM+快捷输入面板+快捷键系统 | ✅（v0.6.0，UI 活体验收；ZMODEM 双向 e2e） |
| M7 打包分发（MSI+NSIS+自动更新） | ✅（v0.7.0 已发布 Release） |
| M8 工作区分离+底部文件面板+右键菜单+监控美化+补全修复 | ✅（v0.8.0） |
| M9 体验打磨（托盘+关闭行为+单实例+主题联动标题栏+布局菜单重做+补全修正+图标） | ✅ |
| M10 多语言界面（zh-CN/zh-TW/en/ja）+离线多语言更新日志+按键录制+可配工具条+设置健壮性 | ✅（v1.0.13） |
| M11 终端自定义（背景图/压暗层+对比度护栏）、高亮预设扩到 22 条、传输健壮性修复 | ✅（v1.0.14–1.0.16） |
| M12 锁屏（主窗口遮罩+scrypt 密码+Ctrl+L 立即锁屏+冷却阶梯+落盘状态） | ✅（v1.0.17，v1.0.18 修复锁屏输入回归，v1.0.20 摘除菜单加固） |
| M13 更新源改为 GitHub 优先 + Gitea 通道兜底，高亮引擎性能优化 | ✅（v1.0.19–1.0.20） |
| M14 主题系统全面化：`--ot-*` 语义变量层、浅色主题 ANSI 调色板重做到 WCAG AA、MCR/bold/antd 算法明暗自适应、`css-theme-vars` + `ot-var-names` fail-closed 守门（后者抓住 `--ot-*` 变量名 camelCase/kebab-case 不匹配——9 个多词变量在浅色下静默回落到深色兜底） | ✅（2026-10-16，设计/计划见 `docs/superpowers/`；测试 25→29） |

## 锁屏实现要点（v1.0.17+，已落地）

- **只在主窗口内加不透明遮罩**（`lock/LockScreen.tsx`，z-index 4000），不另开 Electron 窗口。锁定时 `.app-root` 置 `inert` 但**保持挂载**（卸载会杀掉遮罩后的本地/SSH 会话与传输列表）；antd portal 挂在 `document.body` 上不在 `#root` 内，所以还要给 `body` 下非 `#root` 子节点补 `inert`，并用 `MutationObserver` 覆盖锁定之后才挂上的浮层（SSH 发出后闲置锁屏、主机密钥弹窗恰好在此刻弹出的场景）
- **密码永不进渲染层**：`lockStore.ts` 用 scrypt(N=16384,r=8,p=1) + 每次写入重新生成的 16 字节 salt + `timingSafeEqual`，存 `<userData>/lock.json`；锁状态机独占在 `lockController.ts`（`LockSettingsState` 只有 configured/enabled/autoLockMinutes/lockAtStartup/locked/cooldownMs）
- **锁标志落盘** `<userData>/lock-state.json`（locked/failures/cooldownUntil 每次变化立即写）→ 托盘退出/强杀/崩溃重启后仍是锁的；`lockAtStartup` 只是额外一层。磁盘恢复的 `cooldownUntil` 夹到 `now+30s` 防系统时间回拨
- **Ctrl+L = 立即锁屏**：`before-input-event` 捕获，未设密码时不 `preventDefault`（保留给 shell 清屏），已锁定时不拦截，跳过 `isAutoRepeat`。判定函数 `isPanicLockChord` 判 **`input.code === 'KeyL'`**（物理键位，非布局相关的 `key`），Shift/Alt/Meta 任一存在即放行（IME 切输入法的 Ctrl+Shift+L、AltGr 的 Ctrl+Alt）
- **键盘之外还有鼠标路径**：默认菜单 Alt 就能唤出，菜单点击不走 `before-input-event`，所以锁定期间 `lockMenu.ts` 把整个应用菜单置 null。渲染层的 `document.documentElement.dataset.locked` 守卫**只允许 return，绝不能 preventDefault**（keydown 默认动作就是往聚焦输入框插字符，v1.0.17 的回归就死在这里，v1.0.18 修）
- **Ctrl+L 是保留键**：快捷键录制器（`RESERVED_EXACT_ACCELERATORS`）与主进程 `applyGlobalShortcut` 双重拒绝注册它——globalShortcut 在 OS 层拦截会让紧急锁屏静默失效；老版本存下的 `Control+L` 只能靠主进程那道拒绝兜底

## M8 实现要点（v0.8.0，已落地）

- **工作区分离**：两个独立 Dockview 实例（terminal/ssh），切换 = 容器 display:none（状态保留）；workspaceModeStore（zustand+localStorage）；IconRail 双模式入口（选中高亮）；ConnectionSidebar 按模式只显示对应区块（终端：终端+命令；SSH：服务器+最近会话）；旧的「单 Dockview+marker 面板+setVisible 分组」方案已废弃删除
- **SSH 底部文件面板**（SshBottomPanel）：终端在上、文件浏览器在下、4px 可拖分隔条（120px~60%）；右侧栏只留监控（300px）
- **sftp.css 从未被 import 的隐藏 bug**：文件面板样式一直裸奔，FilePanel.tsx 补 `import './sftp.css'` 后才真正生效——教训：新增 css 文件必须确认被入口 import
- **文件右键菜单**：刷新/打开·下载/上传/重命名/新建文件夹/复制路径/文件权限/删除（复用现有 handler；「新建文件」因无 touch API 未做）
- **监控美化**：内存橙条、磁盘三列行、网络上下行进区块头（↓蓝 ↑金）、toFixed(4) 精度、tabular-nums
- **补全修复**：①Enter 也接受补全（Tab||Enter）；②丢字符根因=differenceWrite 只写差量而 lineBuf 与 shell 行缓冲失同步→改为接受时强制重写（\x15 Ctrl+U 清行+写全命令）+diffRewriteRef 让下一次 onData（shell 重画 echo）重置缓冲
- **chmod 无效 bug**：bitsToOctal 把八进制位按十进制拼数（dr-x--x--x → 329 而非 511），新旧相等致 chmod 根本没发→改字符串拼接；chown 只在 uid/gid 真变化时执行
- **弹层被侧栏盖住**：dockview 渲染层 `contain:layout paint; isolation:isolate` 形成独立层叠上下文，面板内 antd 弹层逃不出→图标栏布局菜单/广播 Popover/文件右键菜单三处 `getPopupContainer={() => document.body}`
- **图标栏瘦身**：分屏两项+模板两项收进「布局」主菜单
- **SSH 标签强化**（SshHostBadge）：hostLabel 胶囊+绿 accent；日志工具栏 hover 才显示（录制时常显）；侧栏终端列表 max-height 滚动

## M6/M7 实现要点（已落地）

- **广播输入**：渲染层 zustand（broadcastStore）维护 enabled/targets/sessions；TerminalView 全部写路径（onData/补全/粘贴/Workspace runCommand）走 writeBroadcast 扇出；目标 <2 自动禁用；tab 目标圆点 + 按钮计数徽标
- **ZMODEM**：主进程引擎（src/main/zmodem.ts，仅 SSH 会话；本地 pty 走 ConPTY 只给 UTF-8 字符串，二进制会损坏——不支持，注释已说明）；Sentry 常驻分流非 zmodem 字节；offer→渲染层选文件/目录→respond；传输期抑制 PTY_DATA/replay/日志并丢弃用户键入；offer 120s/传输 90s 看门狗；进度复用 TransferPanel（kind=zmodem-upload/download）；测试 tests/zmodem-e2e.mjs 用第二个 zmodem.js Sentry 模拟远端，双向内容一致性断言
- **快捷键**：Ctrl+=/-/0 字号（main.tsx capture 监听，xterm-helper-textarea 放行——隐藏 textarea 曾被误判为输入框导致终端聚焦时失效，已修）；globalShowHide accelerator（globalShortcuts.ts，设置页系统分区可配，注册失败仅 warn）；Ctrl+PgUp/PgDn 面板循环（Workspace capture 监听）
- **打包**：electron-builder.yml（**NSIS x64 是唯一安装包**——v1.0.22 起不再构建 MSI，electron-updater 本就不支持 MSI 自动更新；asarUnpack @lydell/node-pty + ssh2；npmRebuild false）；updater.ts（仅 packaged 启用，OT_UPDATE_URL/OT_UPDATE_TOKEN env，默认 feed=上述 generic package 地址）

## 套餐工作区 P1a 数据面 / P1b 账号管理页 / P2 套餐计划页（2026-12-13，已落地，未发布）

- 契约 `src/shared/usage.ts`：账号/指标/结果/设置 + sanitize 纯函数；账号公开形状只有 `hasKey`，apiKey 永不过 IPC
- 主进程 `src/main/usage/`：`accountsStore.ts`（safeStorage、`plain:` 迁移、损坏文件 `.bak`）、`providers/`（21 家适配器 + registry，按 provider id 注册；含自建网关 `newapi`/`sub2api`，账号可带 `baseUrl`/`userId`/`currency`，其中 NewAPI 支持 CNY/USD 币种覆盖）、`refresh.ts`（`net.fetch`、15s 超时、`Promise.allSettled` 并发、`usage-cache.json`/`usage-settings.json`、定时器 `.unref()`）
- IPC：`USAGE_PROVIDERS/LIST/SAVE/DELETE/TEST/REFRESH/GET_STATE/SET_SETTINGS` + `USAGE_CHANGED` 广播完整 `UsageState`；渲染层不打包适配器
- 语义边界：`refreshAll` 落缓存并广播；`refreshAccount` / `testAccount` 只读（不落盘、不缓存、不广播）
- 账号页（P1b）：`usage/usageStore.ts` 统一 IPC 与模块级单订阅（hydrate 幂等），`AccountsView.tsx` + `AccountDrawer.tsx` 负责分组列表、增删改、启用开关、刷新间隔与测试连接；`accountsViewModel.ts` 是零 import 纯函数（分组/排序/resultKey/结果摘要/相对时间），由 `tests/usage-accounts-view.mjs` 直连守门。apiKey 只存在抽屉 state 与 IPC 载荷，不写 store、不打印、不回显
- 套餐计划页（P2）：`plansViewModel.ts` 是零 import 纯函数（`tests/usage-plans.mjs` 守门）——只纳入 enabled && hasKey 账号，序号按同 provider 全量账号编号；percent/balance/expiry 提取、`UNLIMITED_KEY`、`attention` 默认 90 与源 `buildPlanCards` 对齐；`applyPlanOrder`/`mergeVisibleOrder`/`moveKey` 处理已存顺序、筛选后可见槽位回填与异常输入。`UsageSettings.planOrder` 随 `usage-settings.json` 持久化，`sanitizePlanOrder` 去重/限长/丢弃非法项
- 套餐 UI：`PlansView.tsx` + `PlanCard.tsx` 提供 provider/account 筛选、窗口百分比与 used/total、重置倒计时、余额明细、到期、高用量标签；HTML5 原生拖拽 + 每卡前/后移按钮，保存失败会提示；倒计时统一低频 tick，并用 IntersectionObserver + visibilitychange 在隐藏时暂停
- 文案：`usage.providers.<id>.tagline` / `usage.provider.*` / `usage.providerErrors.*` / `usage.windows.*` / `usage.metric.*` / `usage.accounts.*` / `usage.drawer.*` / `usage.time.*` / `usage.plans.*`，四语言齐备

## 套餐工作区 P3 趋势分析（2026-12-13，已落地，未发布）

- 契约：`src/shared/usage/snapshots.ts`（零 import：5min 节流 / 90 天 / 每账号 1000 条、文件清洗、本地日历日、消耗跨空白/重置、多币种余额、pct 平均）与 `src/shared/usage/trends.ts`（全量移植源 `trend-analysis.ts` 的 range/densify/source/bucket/totals/model/cumulative 算法；模型色改为 `var(--ot-chart-N, 深色锚点)`）
- 主进程：`src/main/usage/snapshots.ts` 用 `readJson`/`writeJson` 落 `<userData>/usage-snapshots.json`，以不可变 `UsageAccount.id` 为 key；`refreshAll` 成功才记录（错误/unconfigured/单账号刷新/测试/启动读 cache 均不记录），写失败被吞掉不影响刷新。`createUsageService.getSnapshots(publicKeys, days)` 负责当前 `accountKey(providerId,index)` → 稳定 id 映射，未知 key 忽略，days clamp 1–90（null=90）；删除账号同步删历史
- IPC：新增 `USAGE_GET_SNAPSHOTS` / `usageGetSnapshots(accountKeys, days)`（shared/ipc、shared/api、preload、main/ipc、浏览器 stub 全贯通）；快照**不**进入 `UsageState` 或 `USAGE_CHANGED`
- 设置：`UsageSettings.displayMode: 'all'|'no-cache'`（默认 all，非法回退，部分更新不重置其它字段）
- 渲染层：`trendsViewModel.ts` 零 import（账号选项与 Plans 同一全量序号/accountKey，只让 enabled&&hasKey 产生选项；P6 接入缝 `UsageLocalTrendData` + 稳定 `EMPTY_LOCAL_TREND`；快照 fallback 转换）。`TrendsView.tsx` 替换 P0 空态：范围 7/14/30/90/全部、token 显示模式、账号筛选、手动刷新、加载/错误/重试、空态原因分流；快照查询始终取 90 天保留期，范围只切图，累计块标「首次启用以来 / 最多 90 天」；快照模式用日消耗柱图 + 多币种余额折线 + pct 折线，模型/credits 控件只在 P6 传入真实 localTrend 时出现
- 图表：`usage/charts/` 纯 SVG + CSS（StackedBarLineChart / MultiSeriesChart / ModelCompareChart / ChartLegend / ChartTooltip / chartMath / useChartKeyboard），支持 `number|null` 断线、边缘吸附 tooltip、键盘读数与 aria-live；无 motion 依赖
- 主题：`theme/semantic.ts` 新增 `--ot-chart-1…8` 与 `--ot-stack-cache/input/output`（OtVarName + SEMANTIC + 明暗两分支），`global.css` :root 补深色兜底；浅色用 `ensureContrast(...,3)` 派生，`semantic-theme` 断言 19 主题下 ≥3:1
- 测试：`tests/usage-snapshots.mjs`（真实临时文件 record/load/delete、节流/保留/上限/坏输入/稳定 id/多币种）、`tests/usage-trends.mjs`（源算法代表性全量用例 + 30 天快照夹具 + 模型筛选一致性 + chartMath）；`usage-refresh.mjs` / `usage-contract.mjs` / `semantic-theme.mjs` / `css-theme-vars.mjs` 同步；测试 51→53、步骤 52→54
- 四语言文案：`usage.trends.*` 约 100 键，zh-CN/zh-TW/en/ja 键集一致，zh-TW/ja 真译

## 套餐工作区 P4 告警中心（2026-12-14，已落地，未发布）

- 契约与算法：`src/shared/usage/alerts.ts`（**零 import**）——`deriveAlerts`（三规则 + stale 窗口守卫 + loading/error 保留旧行 + 48h resolved 历史 + firstSeenAt/read 存活 + lastSeenAt 每轮重打）、`newAlertsFor`（resolved→live 算新，resolved 永不算新）、`unreadCount`（resolved 不计数）、`markRead/markAllRead/markReadMany/applyMarkRead`、`restoredAlertId(accountKey,metricId,resetsAt)`、`resolveThresholds`（clamp 5–720 / 50–100 / 0–1e6，币种 key 大小写归一且只认 CNY/USD/HKD/TWD）、`sanitizeUsageAlertSettings`（逐字段回退，布尔只认 boolean）、`sanitizeAlertItems`（核心字段校验、legacy 缺 lastSeenAt 回退 firstSeenAt、坏条目丢弃、长度/数量有界）、`computeAccountKeyRenames` + `remapAlertItems/remapResults/remapPlanOrder`（两阶段：先丢被删 key 的行再迁移 survivor，重复 id 确定性去重）。时钟 `now` 全部显式注入
- 文案：`src/shared/usage/alertText.ts`（零 import，translator 注入）`alertTitle/alertDetail/alertLine/formatAlertCountdown` + 金额/币种符号/紧凑数字。渲染层、托盘与 P4b 推送共用同一张表，主进程不留第二份
- 主进程：`src/main/usage/alertEngine.ts` 独占 `<userData>/usage-alerts.json`（`readJson`/`writeJson` 原子写，写失败只影响告警文件）。`derive` 只在 `refreshAll` 完成后调用；master off 不派生、清全部恢复 timer，但保留历史与已读并照常广播；`applySettings` 只在 master/阈值变化时重算（切通道开关不重放告警）。恢复 timer 按 restored id 登记（同 reset 点只播一次）、重挂先清同 id、`reset+1s` 才触发、超过 `2^31-1` 半程唤醒重挂、默认 `unref()`、回调异常被吞；`markRead` 写盘并广播 `newAlerts: []`；`dispose` 清 timer
- 刷新链路：`saveAccount`/`deleteAccount` 先捕获 before accounts → mutation → `computeAccountKeyRenames` → 同步迁移 `results`、告警 store、`settings.planOrder`（改 provider 的账号额外丢弃旧结果，避免串味）；快照仍按稳定 id 删除/保留。`setSettings` 经 `mergeUsageSettings` 三级深合并（通道开关不重置阈值、单币种补丁不重置其它币种）
- IPC：`USAGE_ALERTS_GET_STATE` / `USAGE_ALERTS_READ` / `USAGE_ALERTS_SETTINGS_GET` / `USAGE_ALERTS_SETTINGS_SET` / `USAGE_ALERTS_CHANGED`（`{alerts,newAlerts}`）；`getAlertState` 永不返回 `newAlerts`（重启/水合不重放）。`USAGE_CHANGED` 仍是 `UsageState`
- 托盘：`tray.notifyUsageAlert` 复用 `notifyUpdate` 的 win32 + 有 tray + 无可见窗口守卫；`main/ipc.ts` 的 `onAlertsChanged` 只在 `enabled && trayBalloon && newAlerts.length>0` 时逐条播报（resolved 跳过），并按当前语言用 `alertText` 生成标题/正文
- 渲染层：`usageStore` 双模块级订阅（`onUsageChanged` / `onUsageAlertsChanged`），新增 `alerts/unread/alertsHydrated`、`markAlertsRead`、`setAlertSettings`、`takePendingAlerts` 待弹队列；`UsageWorkspace` 做通知宿主（antd `notification`，水合/历史不弹、master off 不弹、每事件只消费一次）+ 顶部右侧未读 Badge 铃铛与总开关；`AlertsView.tsx` 提供全部/未读筛选、全部已读、live+resolved 列表（未读条、级别/类型图标、相对时间、resolved 淡化）、阈值编辑（Enter/blur 提交、Escape 放弃、空值不写）、三个通道开关 + P4b 渠道配置区。`alertsViewModel` 零 import（筛选/相对时间/草稿解析）由 `tests/usage-alerts.mjs` 守门
- 阈值联动：`PlansView` 的 `buildPlanCards` 传 `settings.alerts.thresholds.highUsagePct`，套餐卡「用量偏高」跟随用户阈值
- 测试：`tests/usage-alerts.mjs`（纯算法 + alertText 四语言 + settings 深合并）、`tests/usage-alert-engine.mjs`（真实临时文件 + 真实 `createUsageService`：派生/单次事件/无重复弹窗/master off/深合并/markRead/恢复 timer 真实触发与 unref/长延迟纯函数边界/dispose/删除账号后 survivor 告警结果排序不错配/坏文件降级）；`usage-refresh.mjs` / `usage-contract.mjs` 同步；测试 53→55、步骤 54→56
- 四语言文案：`usage.alerts.*` 58 键，zh-CN/zh-TW/en/ja 键集一致，zh-TW/ja 真译

## 套餐工作区 P4b 九渠道告警推送（2026-12-14，已落地，未发布）

- 契约：`src/shared/usage/push.ts`（零 import）——9 渠道 id / `PUSH_CHANNEL_META`（名称/提示/字段/占位 key）、公开形状 `PushChannelPublic`（只有 `enabled/configured/host/target/has`，绝不带 URL/secret/token/key/topic）、写草稿 `PushChannelDraft`（空串保留旧值、`clearSecrets` 显式清除）、日志 `PushLogEntry`（≤30 条、`id/ts/channel/ok/isTest/count/error`）、`PushSendResult`；常量 4h 冷却 / 30min 退避 / 每小时复推；`sanitize*` 与 `mergePushCredential` 是 store 与 IPC 的唯一入口
- 适配器：`src/main/usage/webhookChannels.ts` 移植 9 渠道 payload/签名/成功判定——wecom & dingtalk Markdown 3800 且 `errcode===0`；feishu `HmacSHA256(key=ts+"\n"+secret,"")`、`code===0||StatusCode===0`；discord 2000 字符且 HTTP 204 即成功；slack 强制 `https://hooks.slack.com/` 且纯文本 `ok`；bark 默认 `api.day.app`、`code===200`；ntfy 默认 `ntfy.sh`、`text/plain`+`X-Title`、必须有 JSON receipt；telegram token 形状 + chatId + 4000 字符 + `ok===true`；weixin Bearer/CRLF/3500 字符，root/data/result 任一层 `message_id/messageId/msg_id/msgid`，非零 `ret/errcode/code` 一律失败，无 ack 报 `weixin-noack`
- iLink 会话：`weixinIlink.ts` 只保留 `ilinkAuthHeaders` + `ilinkGetUpdates`（cursor 语义；不迁 QR 登录、无 `qrcode` 依赖）；`weixinSession.ts` 工厂 `createIlinkSession` 移植 warm/recover/后台 getupdates 长轮询与 cursor 持久化，所有内部 sleep 均 `unref()`
- 发送层：`webhookSend.ts` 工厂，POST 15s 超时、`redirect:'error'`、传输错误最多重试 1 次、确定性平台错误不重试、iLink `prepare failed` 先 `recover` 再重试；错误文案经 `redactPushError`（凭据值替换 + URL 剥离 + 单行 300 字符）后才返回/落日志；测试注入 `fetchImpl`
- 存储：`pushStore.ts` 独占 `<userData>/usage-push.json`：渠道 `cred_enc` 用 safeStorage 密文、非打包版无 keychain `plain:` 兜底、打包版无 keychain 拒绝保存、打包版 keychain 可用时把遗留 `plain:` 重加密、损坏文件留 `.bak`；冷却表上限 500、退避表 20、日志 30；公开形状只由 `publicPushChannel` 生成。iLink cursor 在 `<userData>/weixin-ilink-cursor.json`（只存 token 的不可逆哈希键）
- 引擎：`src/main/usage/push.ts` 的 `createPushEngine` 只在 `alerts.enabled && alerts.pushEnabled` 时工作，过滤 `read`/`resolved`；每渠道按 `${channel}:${alertId}` 冷却 4h、失败退避 30min、成功清退避；批次走 Promise 链串行防重；渠道独立失败；手动 `testChannel` 绕过两表且不写冷却；每小时 `.unref()` 定时器用 `getAlerts/getAlertSettings` 复推当前未读集（`refreshMinutes=0` 也能恢复）
- IPC/接线：`USAGE_PUSH_SETTINGS_GET/SET`、`USAGE_PUSH_TEST`、`USAGE_PUSH_LOGS_GET/CLEAR`；`main/ipc.ts` 在 `onAlertsChanged` 里先触发推送再走托盘气泡；`USAGE_ALERTS_SETTINGS_SET` 由关到开、或 `USAGE_PUSH_SETTINGS_SET` 保存渠道后，若 `enabled && pushEnabled` 立即用 `getAlertState().alerts` offer 一次
- 渲染层：`PushChannelsSection.tsx` 9 渠道独立表单（草稿编辑、显式保存、测试、清除凭据；已配置字段占位「已保存，留空保留」）、已配置/未读/最近成功失败摘要、30 条日志与清空；微信只填现有 botToken 与 userId，不提供扫码；样式全走 `var(--ot-*, 兜底)`；`AlertsView` 占位文案已替换为真实配置区
- 测试：`tests/usage-webhook-channels.mjs`（9 渠道 payload/签名/成功失败/截断/Slack host/ntfy receipt/weixin ack、四语言键集一致）、`tests/usage-push.mjs`（真实临时文件 + 本地 HTTP 夹具：密文/plain:/打包拒写/迁移/公开形状无秘密、4h 冷却/30min 退避/串行/重启恢复/手动旁路/小时 timer、wecom+telegram+ntfy 成功失败、错误脱敏、iLink prepare-failed 恢复）；测试 55→57、步骤 56→58


## 套餐工作区 P5 智能体管理（2026-12-14，已落地，未发布）

- 契约：`src/shared/usage/agentConfig.ts` 零 import —— 三家 AgentId/协议表/模态/能力/档位、`orderEfforts`、`maskKey`、`parseProviderInput`、`parseAgentConfigPayload`（带 `candidates`）、`filterProviders`
- 主进程：`agentConfigPaths.ts`（四环境变量优先 + mcode 双默认目录 + `~/.mavis` + opencode JSON/JSONC 双拼写；可选 `{env,homeDir,platform,pathEnv}` 测试缝）、`agentConfigIo.ts`（sha256 CAS、写前 `.bak-agentconfig-*` 字节备份、同路径串行队列、原子 rename）、`kimiConfig.ts`（smol-toml）、`mcodeConfig.ts`（yaml `singleQuote`，`provider.*` 只读 / `custom_provider.*` 可编辑 / 派生键 / 指针改写）、`opencodeConfig.ts`（JSONC 注释剥离、v1/v2 双代、variants 映射/数组双形态、limit 补齐）、`agentModelList.ts` + `agentModelTest.ts`（`net.fetch` 默认、`fetchImpl` 注入、双鉴权、候选路径、错误脱敏）、`agentConfigService.ts`（六操作编排 + 输入校验 + 位置/请求注入缝）
- IPC：`AGENT_CONFIG_READ/REVEAL/SAVE/REMOVE/LIST_MODELS/TEST_MODEL` 全贯通（shared/ipc → shared/api → preload → main/ipc → 浏览器 stub）；显式 reveal 才下发单 provider 明文，读取载荷只带掩码
- 渲染层：`AgentsView.tsx` + `AgentProviderCard.tsx` + `AgentProviderDrawer.tsx` + `AgentModelEditor.tsx`，接入 `UsageWorkspace` 的 `agents` tab（`is-agents` 布局）；样式 `.usage-agents-*` 全走 `var(--ot-*, 兜底)`；为 P6 `LocalUsageCard` 预留 `data-slot="local-usage"`
- 文案：`usage.agents.*` 四语言齐备（含 configPath/wireModel/effortOff），键集一致由测试守门
- 测试：`tests/usage-agent-paths.mjs`（目录/env 优先级、mcode 双默认、json/jsonc、CLI、契约纯函数）、`tests/usage-agent-config.mjs`（esbuild bundle 驱动真实主进程：三家读→增改重命名删→写→回读、未知字段保留、CAS 冲突不覆盖、备份字节一致、密钥揭示、未安装/解析错误带 candidates、本地 HTTP 假服务的模型列表与连通性探测 + 错误脱敏、四语言键集）；测试 57→59、步骤 58→60

## 套餐工作区 P6 本机 Agent 用量（2026-12-14，已落地，未发布）

- 契约：`src/shared/usage/localUsage.ts` 零 import —— 33 家 `AGENT_CLIENTS` + 24 家 `TOKSCALE_CLIENTS`、`AGENT_LABELS`、`displayProviderName`、`mergeGraphPayloads`（按日归并 + 重算 summary/years）、`hasClientEntries`（重复计数守卫）、`parseTokscaleGraph`（今日/本月/累计锚定真实本地日期、每客户端行 + 模型交叉、`dailySeries`、`modelDaily` 矩阵、credits 独立列）、`toLocalTrendData`
- 主进程：`usage/localUsage.ts` 扫描服务（静态 `import tokscalePkg from 'tokscale/package.json'` 作为 verify-deps 门禁锚点；`resolveTokscaleBin()` 平台/架构解析 + asar→unpacked；`spawnTokscaleRunner` 240s 超时 `.unref()`；`--offline` 扫描；全量失败→逐客户端降级→本地补齐兜底；缓存 `<userData>/usage-local-usage.json`；`createLocalUsageService` 注入 runner/缓存路径/读取器/时钟；`scan()` 共享 inflight）
- 本地补齐读取器 `usage/local/`：`payload.ts`、`mcode.ts`、`qoder.ts`（credits）、`codebuddy.ts`（CN IDE，mergeAlways）、`dsh.ts`（zstd 多帧 + 插件存储按事件合并）、`cindy.ts`（两构建 + entry-id 跨构建去重 + 解析缓存）、`antigravity.ts`（protobuf + 输出总量校验 + 按库 mtime 归档）。Trae CN（内存扫密钥 + C# 助手）未移植
- IPC：`USAGE_LOCAL_GET`/`USAGE_LOCAL_SCAN` 全线贯通；渲染层 `usageStore` 增 `localUsage/localScanning/localError/localHydrated/localBinaryAvailable` + `hydrateLocalUsage`/`scanLocalUsage`
- 渲染层：`LocalUsageCard.tsx` 挂在 `AgentsView` 的 `data-slot="local-usage"`（首屏读缓存、无数据才自动扫一次、三种降级提示、客户端行展开模型明细）；`UsageWorkspace` 用 `useMemo` 派生 `localTrend` 传给 `TrendsView`，模型筛选/按模型视图/credits 系列自动启用
- 打包：`electron-builder.yml` 的 `asarUnpack` 加 `"**/node_modules/@tokscale/**"`（spawn 不能执行 asar 内二进制）
- 文案：`usage.local.*` 四语言齐备（20 条），键集一致由测试守门
- 测试：`tests/usage-local-usage.mjs`（共享契约直连 + esbuild bundle 注入假 runner：全量成功/缓存往返/逐客户端降级/stderr 脱敏/重复计数守卫/失败保留旧缓存/并发共享 inflight/组件缺失诚实报错/四语言键集）；测试 59→60、步骤 60→61。**实现中发现并修掉**：全量扫描成功路径原本没合并本地补齐，CodeBuddy CN IDE 与 Cindy 的数据会整体消失

## 套餐工作区 P7a 官方订阅额度卡：共享层 + 主进程（2026-12-14，已落地，未发布）

渲染层 25 张卡片组件与管理抽屉属 P7b，本节点只到共享契约、主进程探针、持久化、IPC 与告警联动。

- 契约：`src/shared/usage/subscriptionCards.ts` 零 import —— 25 张 `SUBSCRIPTION_CARDS`（`group: plan|console|local`，后 4 张 `experimental`：`opendesign`/`alibaba`/`qwen`/`alitoken`）、`ANTIGRAVITY_FLAVOURS`、`DEFAULT_ENABLED_SUBSCRIPTIONS`（21 张非实验卡）、`SubscriptionSettings`（`enabled`/`order`/`credentials` 仅存在标记）、`sanitizeSubscriptionSettings`、`applySubscriptionOrder`、`mergeSubscriptionOrder`（只改写可见卡的槽位，隐藏卡不动）、`QuotaOutcome`/`QuotaSnapshot`
- 摘要器：`src/shared/usage/subscriptionSummarizers.ts` 零 import —— 14 族 `summarize*Quota`（codex/claude/gemini/grok/trae/kimi/antigravity/cursor/copilot/session/qoder/factory/devin/amp/opendesign）+ 统一 `summarizeSubscriptionCard(cardKey, outcome)`。**窗口不捆绑语言**：只带结构化 `labelKey`（+`labelValue`/`labelText`），渲染层按 i18n 展开；Antigravity 窗口带 `remaining: true`，告警侧才反转为已用
- 告警归一化：`src/shared/usage/subscriptionAlerts.ts` —— `SNAPSHOT_MAX_AGE_MS`=24h、Antigravity 三卡合并成单一 `AlertSource`（取最新且已启用的槽位）、未启用卡不产生告警、Qoder 跳过（无重置点，告警永不恢复）
- 持久化 `src/main/usage/subscriptions/store.ts`：`usage-subscriptions.json`（安全存储密文 / 非打包 `plain:` 兜底 / 打包无钥匙串拒写 / 打包+钥匙串迁移遗留 `plain:` / 损坏留 `.bak` / 公开形状只有 `credentials: {card: true}`）；`usage-quota-cache.json`（只落成功、30 天过期、上限 32、300ms 合并写且 timer `unref()`、`antigravity`→`antigravity-ide` 旧槽位迁移、只认 `^[a-z0-9-]{1,40}$` 键）
- 探针 `src/main/usage/subscriptions/probes/`（11 文件，全部可注入 `fetchImpl`/`homeDir`/`env`/`platform`/`appDataDir`/`execFileImpl`/`now`）：`shared.ts`、`codex.ts`、`claudeGeminiGrok.ts`、`trae.ts`、`kimi.ts`、`antigravity.ts`、`localPlans.ts`（Cursor/Copilot/Cline/JetBrains/Windsurf/Kiro/Kilo）、`qoder.ts`、`cliAndVendors.ts`（Factory/Devin/Amp）、`consoleCards.ts`（curl + cookie）。**未登录一律 `available: false` + 具体 reason，绝不伪造 0**
- 服务 `src/main/usage/subscriptions/service.ts`：`QUOTA_CONCURRENCY = 2` 信号量、成功缓存 2min / 失败 45s、`force` 递增 generation 阻止旧在途结果回写（缓存与快照都不写）、每卡 `try/catch` + 15s `withTimeout`（timer `unref()`）、只有成功落快照并触发 `onSnapshotUpdated`
- 告警联动：`refresh.ts` 的 `UsageServiceDeps.getExtraAlertSources` 每轮现读；`UsageService.rederiveAlerts()`（master 关闭时为 no-op）。`src/main/ipc.ts` 先建订阅服务（告警源依赖其快照），再用可空 `subscriptionRederive` 回填 hook，避免 TDZ
- IPC：`USAGE_SUBSCRIPTIONS_GET/SET_SETTINGS/PROBE/SET_CREDENTIAL/CLEAR_CREDENTIAL`，`shared/api.ts`、`preload`、`renderer/src/main.tsx`（浏览器 stub 返回 `unsupported-platform`，凭据保存返回 `no-keystore`）
- 测试：`tests/usage-subscription-cards.mjs`（共享层直连 152 条断言：注册表/顺序合并/清洗/14 族摘要器/告警源/真 `deriveAlerts` 端到端）、`tests/usage-subscription-probes.mjs`（esbuild bundle 驱动真实主进程 175 条断言：两个存储 + 13 类探针 + 服务并发/缓存/generation/快照 hook + `refresh.ts` 端到端告警）。测试 60→62、步骤 61→63
- **本节点的刻意裁剪**：不迁移第三方登录 `BrowserWindow`、OpenDesign 设备码登录窗口、Qoder 的 PowerShell DPAPI 解包（`probeQoder` 恒 `unsupported-platform`，但导出 `probeQoderWithToken` 供测试与后续接线）、Antigravity 的 OAuth client 从 bundle 挖密钥（token 过期退化为 `reauth`）。Antigravity 的 App/CLI 槽位回退读 IDE 的 `state.vscdb`（同一账号额度池）

## 套餐工作区 P7b 官方订阅额度卡：渲染层（2026-12-14，已落地，未发布）

- 纯视图模型 `src/renderer/src/usage/subscriptionsViewModel.ts`（只 import 零依赖的 `subscriptionCards.ts`；`tests/usage-subscriptions-view.mjs` 直连）：`visibleSubscriptionCards`（启用集 ∩ `applySubscriptionOrder`）、`reorderSubscriptionCard`/`moveSubscriptionCard`（**返回全表**，只改写可见槽位，隐藏卡原地不动；越界 / 同位 / 非整数 delta / 不可见 key 全是 no-op）、`subscriptionWindowLabel`/`subscriptionBalanceLabel`/`subscriptionReasonLabel`（`labelText` 优先 → 已知 key → `other`；`hoursLabel`/`daysLabel` 带 `{n}`；`http-<status>` 折叠成 `reason.http` + `{status}`；未知 reason 走 `reason.unknown` + `{reason}`；`subscriptionDetailLabel` 只翻已知 slug 的诊断，自由文本原样显示）、`subscriptionCardStatus`（probing 优先 → 无读数或不可用 = unavailable → 耗尽 danger（已用 ≥100 / 剩余 ≤0 / `reached`）→ warning（已用 ≥80 / 剩余 ≤20）→ ok；超 24h 标 stale；未来时间戳把 age 夹到 0）
- **labelKey 三处对齐**：`SUBSCRIPTION_WINDOW_LABEL_KEYS` / `SUBSCRIPTION_BALANCE_LABEL_KEYS` / `SUBSCRIPTION_REASON_KEYS` 三个字面量表 ↔ 四语言 `usage.subscriptions.*` ↔ 直接从 `subscriptionSummarizers.ts` 源码抽出的 `labelKey: '…'`。测试做三方比对，新增厂商窗口没加翻译会在测试里变红，而不是界面渲染裸 key
- 状态 `src/renderer/src/usage/subscriptionsStore.ts`（独立 zustand，**不并入 `useUsageStore`**）：hydrate 先画快照；probeCard/probeEnabled 维护每卡 probing，**失败只写 failures 不覆盖 snapshot 好读数**，成功才替换；saveCredential 成功即删该卡快照 + hydrate + 强制探测；clearCredential 同时清快照与失败记录
- UI：`SubscriptionCard.tsx`（25 卡统一形态：徽章 / 品牌 / plan Tag / 状态 Tag / 单卡刷新 / 上移下移；窗口按 `remaining` 显示「剩余 X%」或「已用 X%」；余额支持 unlimited/reached；附加行覆盖 banked resets + 到期日、订阅到期、Windsurf 缓存提示、`installed === false`、快照超龄、失败原因与 diagnostic detail；未配置凭据的手动卡给「立即配置」→ 打开抽屉并滚动定位）；`SubscriptionManageDrawer.tsx`（plan/console/local 分组、已启用 N / 25、搜索、每卡 Switch、4 张手动卡内嵌 Cookie/cURL 粘贴区 + 保存 + Popconfirm 清除）
- **`PlansView` 双区块**：`!hydrated` 只挡整个滚动区；账号区块空态降级成区块内紧凑引导，**订阅区块无条件存在**（0 个 API-Key 账号也有「管理订阅」入口）；两个网格各自持有 drag/busy ref，互不干扰；顶部「刷新」用 `Promise.all` 同时刷账号并强制探测订阅卡；页面首次可见 + 已水合做一次**非强制**探测（`autoProbedRef` 只触发一次，主进程 2min/45s 缓存兜底）
- 凭据安全：粘贴文本只存在于抽屉组件 state 与 IPC 载荷，公开 settings 只有 `credentials: {card: true}`，不回显、不日志、不进 store
- 文案：`usage.subscriptions.*` 四语言 176 键 + `usage.plans.accountsSection`，键集一致且无空串由测试守门
- **实现中修掉的两处自身错误**：① 顺序断言整数组比对失败 —— `mergeSubscriptionOrder` 返回的是**全表**（含所有隐藏卡），断言应只比可见段；② 词典覆盖最初手写清单比对，改成直接从 summarizer 源码正则抽 labelKey，才真正能抓「新增窗口没加翻译」
- 测试：`tests/usage-subscriptions-view.mjs`（可见排序 / 拖拽与键盘重排边界 / 状态档位 / 超龄 / 未知原因降级 / labelKey 三方对齐 + 14 族端到端摘要→标签→状态 / 四语言键集与空串）；测试 62→63、步骤 63→64

## 发布流程（下一版本照抄）

1. `package.json` version 升位 + 写 `RELEASE_NOTES.md`（可选 `.zh-TW/.en/.ja` 译文）→ `node scripts/sync-changelog.cjs`（**在 dist 之前**：更新日志会打进安装包）→ `npm run dist`（env：ELECTRON_MIRROR + ELECTRON_BUILDER_BINARIES_MIRROR=npmmirror；dist:dir 后先删 release/win-unpacked 避免占用 EPERM）。`predist` 会先跑 `npm test`（typecheck + 63 个离线测试）再 `npm install --package-lock-only` 同步锁文件根版本号，**release 提交要包含 package-lock.json**（否则根版本会漂移，v1.0.15–1.0.19 曾漂了 5 个版本）
2. `node scripts/release.cjs <版本号>`（**不带 skip 参数**，Gitea 与 GitHub 一起发）：**先发 GitHub release**（主更新通道先落地），再发 Gitea release + 更新通道——GitHub 失败会被捕获，**不影响 Gitea 照发**，最后才以非零退出码抛出（需要重跑；重跑安全，已传资产会跳过）。上传前 `assertNoDowngrade()` 会读**本次要写的那些源**的版本，线上版本更高时直接拒绝——**该探测已 fail-closed**：网络错误 / 非 404 失败 / 解析不出 version 一律抛错中止发布，只有通道真空（404）才放行；通道探测在 `pruneChannel` 前那次是 best-effort（失败只跳过清理并打日志，不中断已生效的发布）。**`--channel-only` 只查国内通道**（它不写 GitHub，探测 GitHub 只会让通道修复被 GitHub 故障拖死）
3. 通道传坏了只补通道：`node scripts/release.cjs <版本号> --channel-only`（不建 release、不发 GitHub；同一版本可重复运行：release 复用、已传资产跳过）
4. 跳过部分目标的 flag：`--skip-github` 只跳 GitHub release；`--skip-gitea-release` 只跳 Gitea release，**更新通道照常上传**；`--skip-gitea` 两者都跳（打印醒目警告——国内用户将收不到该版本，只想跳 release 请用 `--skip-gitea-release`）
5. 校验：无 token `curl .../generic/openterminal-update/stable/latest.yml` 应 200 且 version 正确
6. `git tag vX.Y.Z && git push origin main vX.Y.Z`（GitHub 镜像推代码/tag + release 资产，与 Gitea 保持同步）

> GitHub 请求走 `HTTPS_PROXY=http://127.0.0.1:7890`（脚本只把它用于 GitHub）；国内通道全程直连，不设代理。**代理端口会变**：先 `netstat -ano | grep LISTENING | grep -E "789[0-9]"` 确认实际监听端口再跑

## 测试（全部通过，改动后必跑）

```bash
npm run typecheck   # tsconfig.node.json + tsconfig.web.json
npm run build
npm test            # = pretest(typecheck) + node tests/build-bundles.cjs + 下面 63 个测试（依次，全部离线可跑）
node tests/ssh-loopback.mjs
node tests/commands-store.mjs
node tests/connections-store.mjs       # SSH 书签 CRUD / 公开-密文切分 / 损坏文件备份 / plain: 迁移
node tests/settings-store.mjs          # 设置清洗器（closeAction/高亮规则修复/旧预设升级/告警日志）
node tests/local-path-grants.mjs       # 本地路径准入（对话框授权、realpath+stat、大小写折叠、背景图独立授权槽）
node tests/lock-store.mjs              # 锁屏密码校验值（scrypt 往返、损坏文件）
node tests/lock-controller.mjs         # 冷却阶梯、并发串行化、落盘恢复、闲置触发、清除联动
node tests/lock-shortcuts.mjs          # 锁屏快捷键分类器（表驱动）
node tests/reserved-accelerators.mjs   # 保留快捷键表（设置页录制器与主进程注册守卫共用一张表）
node tests/.terminal-title.cjs         # 终端自动标题多语言反解与原地重渲染
node tests/ipc-guard.mjs               # IPC sender guard（走真实注册路径灌伪造帧）
node tests/updater-fallback.mjs        # 更新源回退与超时预算（GitHub→Gitea）
node tests/log-sanitizer.mjs           # 会话日志纯文本转换（ANSI 状态机 + 字节切分 fuzz）
node tests/sftp-timeout.mjs            # SFTP per-op 超时与半死通道驱逐
node tests/.hl-split-smoke.cjs
node tests/.hl-rules.cjs               # 内置高亮预设（词边界、大小写、负向词、危险命令）
node tests/zmodem-e2e.mjs
node tests/ssh-session-e2e.mjs
node tests/sysinfo-e2e.mjs
node tests/usage-contract.mjs          # 套餐契约 sanitize（账号输入/设置白名单/缓存结果）
node tests/usage-accounts.mjs          # 套餐账号存储（公开-密文切分 / plain: 迁移 / .bak）
node tests/usage-providers.mjs         # 21 家适配器解析 + volcengine 签名路径 + 四语言 tagline
node tests/usage-refresh.mjs           # 刷新并发/401/非 JSON/断连 + 缓存/广播/定时器边界
node tests/usage-accounts-view.mjs     # 账号页视图模型（分组/resultKey/结果摘要/相对时间边界）
node tests/usage-plans.mjs             # 套餐页视图模型（卡片提取/attention 边界/排序合并/倒计时与到期）
node tests/usage-snapshots.mjs         # 快照历史（节流/保留/上限/坏输入/稳定 id/多币种/本地日）
node tests/usage-trends.mjs            # 趋势算法全量 + 30 天快照夹具 + 模型筛选一致性 + chartMath
node tests/usage-alerts.mjs            # 告警纯算法（三规则/stale/clamp/48h/rename 两阶段）+ alertText 四语言 + 设置深合并
node tests/usage-alert-engine.mjs      # 告警引擎（真实文件与刷新服务：派生/恢复 timer/master off/markRead/删除账号 remap）
node tests/usage-webhook-channels.mjs  # 9 渠道 payload/签名/成功失败/截断/Slack host/ntfy receipt/weixin ack + 四语言键集
node tests/usage-push.mjs              # 推送存储与引擎（密文/plain:/拒写/迁移、冷却/退避/串行/重启/手动旁路/小时 timer、本地 HTTP 发送与 iLink 恢复）
node tests/usage-agent-paths.mjs        # 智能体配置定位（四环境变量/mcode 双默认/json-vs-jsonc/CLI）+ 契约纯函数
node tests/usage-agent-config.mjs       # 三家配置读写往返/未知字段/CAS 冲突/备份/密钥揭示/降级 candidates/本地 HTTP 探测与脱敏/四语言键集
node tests/usage-local-usage.mjs        # 本机用量契约（合并/去重守卫/聚合/趋势投影）+ 扫描服务（假 runner：降级/脱敏/缓存/并发/组件缺失）+ 四语言键集
node tests/usage-subscription-cards.mjs # 订阅卡共享契约（25 注册表/顺序合并/清洗/14 族摘要器/告警源/deriveAlerts 端到端）
node tests/usage-subscription-probes.mjs # 订阅探针与存储（esbuild bundle 驱动真实主进程：两存储 + 13 类探针 + 服务并发/缓存/generation + 告警联动）
node tests/usage-subscriptions-view.mjs # 订阅卡渲染层视图模型（可见排序/拖拽与键盘重排/状态档位/超龄/labelKey 三处对齐/四语言键集）
# `node tests/build-bundles.cjs` 单独重建全部 esbuild bundle（别名只存在于该脚本）：
#   .session-e2e.cjs(pty.ts) .ssh.cjs(ssh.ts) .sftp-svc.mjs(sftp.ts，ESM) .commands-store.cjs
#   .connections-store.cjs .known-hosts.cjs .settings-store.cjs .local-path-grants.cjs
#   .lock-store.cjs .lock-controller.cjs .lock-shortcuts.cjs .reserved-accelerators.cjs
#   .terminal-title.cjs .updater.cjs .ipc.cjs .log-sanitizer.cjs .ipc-channels.cjs
#   .usage-accounts.cjs .usage-refresh.cjs .usage-alert-engine.cjs .usage-snapshots.cjs .usage-providers.cjs
#   .usage-webhook-channels.cjs .usage-push-store.cjs .usage-webhook-send.cjs .usage-push.cjs
#   .usage-agent-config.cjs（agentConfigService + smol-toml/yaml 内联；electron external）
#   .usage-local-usage.cjs（localUsage 扫描服务；electron external，runner/缓存路径/读取器全注入）
#   .usage-subscriptions.cjs（入口 tests/usage-subscriptions-entry.mjs：两个存储 + 10 个探针文件 + 服务；electron external）
#   .zmodem-e2e.cjs .hl-split-smoke.cjs .hl-rules.cjs —— 少 --alias:@shared=./src/shared 会编译失败
# 真实服务器测试（需 JD 环境变量凭据，旧凭据已过期，不在 npm test 内）：
# JD_HOST=... JD_USER=root JD_PASS=... node tests/sftp-real.mjs / tests/sftp-chmod.mjs
# 打包：npm run dist（产物 release/）
```

## 关键架构与已踩坑（勿重蹈）

1. **主进程 = 注入式**：pty.ts 的 sessions Map（local/ssh 统一数据面）；sysinfo/sftp/zmodem/日志均经 provider/configure 注入，保持 ssh.ts/commands.ts/zmodem.ts 无 electron 依赖
2. **JD 云服务器三个怪癖**：① SFTP SETSTAT 被静默忽略 → chmod/chown 走 SSH exec；② SFTP 写 ACK 惰性 → 窗口化流水线 + close 兜底；③ 每连接仅一个 SFTP 子系统通道 → 传输复用缓存通道
3. **esbuild CJS bundle 会让 ssh2 fastPut 回调不触发**（数据实际到达）→ 测试用 stat 轮询；真实应用 rollup 未复现
4. **antd Modal 必须包在 `<App>`+darkAlgorithm 内**，`.ant-app` 需 height:100%（高度链）
5. **xterm 清理**：IDisposable 只能 .dispose()，不可当函数调用
6. **zmodem.js 0.1.10**：Node 可 require 核心（Sentry/Session）；`on_input` 交付的是普通 Array 非 Uint8Array（需防御转换）；send_files 在 zmodem_browser.js:58（FileReader 版，已移植 fs 版）
7. ~~**MSI 无图标会链接失败**~~（已修复：build/icon.png 由程序生成，electron-builder 自动转 ico，MSI/NSIS 快捷方式已启用）
8. **electron-updater 不支持 MSI 自动更新** → 更新通道走 NSIS exe；MSI 仅分发
9. **命令库测试时间戳竞态**：saveLibraryItem 连续保存同一毫秒 createdAt 相同排序不稳 → 测试保存间 wait(2)
10. **JD 服务器测试凭据已过期**；凭据一律环境变量且不落盘
11. **`@xterm/xterm` 精确锁定 `6.1.0-beta.304`（不带 ^）**：修中文 IME 候选窗不跟随光标（上游 xtermjs/xterm.js#5759 compositionstart 时同步 textarea 位置 + #5747 composition-view 限宽），stable 6.0.0 未带这两个修复；待 6.1.0 stable 发布后改回 `^` 语义化范围

## 编排约定

- 主代理：契约先行 → 并行派遣子代理（每个带自审清单）→ **code-review 子代理** → 主代理集成验收（typecheck/build/测试/真实打包/UI 活体验证）→ 提交推送 + tag
- 主代理额度紧张时：契约与验收保持主代理，实现全部下沉子代理；GUI 验收（computer-use）必须主代理亲自做
- 自动化差异备忘：antd Popover 触发按钮与 portal 内按钮对 AXPress 不响应（真实鼠标点击正常）——验收一律用 event 策略坐标点击 + 精确 bounds

## 待办（按优先级）

1. ~~应用图标~~（已完成：build/icon.png，程序生成的原创图标）
2. 用户实测项：Ctrl+PgUp/PgDn 真实键盘（合成键盘无法验证修饰键）、真实服务器 rz/sz 一轮、全局唤起快捷键、中文 IME 候选窗跟随光标（每次发版前手测一遍，CI 无法覆盖）
3. `@xterm/xterm` 6.1.0 stable 发布后把精确锁定的 `6.1.0-beta.304` 改回 `^` 范围并回归验证 IME（背景见已踩坑 11；该 pin 随 v1.0.20 的中文输入法候选窗修复上线）
4. 小项：autoWrap=false 固定列宽、OSC 标题跟随、内置 OFL 字体打包、WebGL 终端数上限降级、最近命令历史出现两条命令拼接的记录（广播键入时行捕获合并，低优先级修）
