# 套餐工作区（账号管理 / 套餐计划 / 趋势分析 / 告警中心 / 智能体管理）迁移方案（2026-12-13）

> 来源项目：`D:/Coding/Coding-Usage`（v0.12.0，MIT，本地 AI 用量与套餐额度面板）。
> 目标：在 OpenTerminal 现有「终端 / SSH」双工作区旁新增第三个工作区「套餐」，包含账号管理、套餐计划、趋势分析、告警中心、智能体管理五个视图。
> 状态：**范围已确认（2026-12-13 用户拍板：功能完整性优先，P0–P7 全做，含 Agent 配置读写与 9 渠道推送），未动代码**。按 P0→P7 分阶段实施，每阶段独立可验收。

## 1. 范围

### 做（P0–P7，全量）

| 视图 | 对应来源 | 内容 |
|---|---|---|
| 账号管理 | `AccountsPage` + `AccountDrawer` + `AddAccountMenu` | 19 家 API-Key 服务商的多账号 CRUD、启用开关、区域选择、连接测试 |
| 套餐计划 | `PlansPage` | 每账号套餐卡：5h/周/月窗口百分比、重置倒计时、余额明细、到期时间、高用量标记、拖拽排序；**含 27 张官方订阅额度卡**（P7） |
| 趋势分析 | `snapshots.ts` + `trend-analysis.ts` + `agent-usage` | 快照趋势（消耗量/余额/窗口百分比）+ **本机 Agent token 用量趋势**（P6，含模型维度） |
| 告警中心 | `alerts.ts` + `alert-text.ts` + `AlertsPage` + `alert-push.ts` | 三类规则（窗口即将重置 / 高用量 / 低余额）+ 窗口恢复播报；未读角标、已读/resolved 历史、阈值编辑、总开关；**9 渠道 webhook 推送全量迁移**（P4b） |
| 智能体管理 | `AgentsPage` + `agent-config/*` + `electron/agent-config-*` | 本机 Agent 用量识别（33 家客户端）+ **Agent 配置台完整读写**（Kimi Code / MiniMax Code / OpenCode 三家 provider/model 增删改、密钥揭示、模型列表、连通性测试、全局项） |

### 明确不做（架构性取舍，非功能裁剪）

- **告警动态岛 / 独立悬浮窗**（`AlertIsland` / `IslandSurface`）：OpenTerminal 只有「主窗口内遮罩」一种窗口形态（锁屏铁律），不引入多窗口。功能等价替换为 antd notification（前台）+ 托盘气泡（后台）。
- 迁移包、设置导入导出、扫码登录类交互（微信 iLink 只支持已有 token）。→ 不迁移
- **@lobehub/icons 品牌图标**：源项目自己都在给它瘦身（barrel 入口带进 1.5MB）。OpenTerminal 用字母头像 + 主题色，不加依赖。

## 2. 两项目关键差异

| 维度 | Coding-Usage | OpenTerminal | 迁移决策 |
|---|---|---|---|
| UI 栈 | Tailwind v4 + 自建 beui + motion + lucide | antd 6 + `--ot-*` 语义变量 + 手写 CSS | **视图层全部重写**；纯逻辑移植 |
| 状态/存储 | 渲染层 React state + localStorage + safeStorage 密文 | zustand + 主进程 JSON store（`writeJson` 原子写） | **数据落主进程 userData**，渲染层只拿公开形状 |
| 密钥边界 | 渲染层持有水合后的明文 key，自己拼 `Authorization` | 主进程独占（connectionsStore 模式），渲染层只见 `savedAuth` 标志 | **收紧为主进程持有**，渲染层只见 `hasKey` |
| 网络 | 渲染层经 `net:fetch` 桥（主进程转发） | 渲染层 CSP `default-src 'self'`（无 connect-src），**无法直连外网**；主进程 `net.fetch` 已有先例（updater） | **全部 provider 请求在主进程发起** |
| i18n | 2 语言（zh-CN/en-US），嵌套 dict，856 键 | 4 语言（zh-CN/zh-TW/en/ja），扁平 key + 命名空间文件 | 新增 `usage` 命名空间 × 4 语言 |
| 测试 | vitest（38 + 56 个 .test.ts） | Node 原生类型剥离直连 `.ts` + esbuild bundle（`tests/*.mjs`，`ok()` 断言） | 纯逻辑用 node 直连；主进程模块进 `build-bundles.cjs` |
| 工作区 | hash 路由 11 页 | `WorkspaceMode = 'terminal' \| 'ssh'`，IconRail 切换，双 dockview 常驻 | 扩成三模式；套餐页是**普通 React 页**，不进 dockview |

## 3. 架构决策

**D1 挂载方式（与终端 / SSH 工作区平级）**：`WorkspaceMode` 扩为 `'terminal' | 'ssh' | 'usage'`，三者是**同一层级的三个工作区**——共用同一组 IconRail 模式按钮（第三个与终端/SSH 并列）、同一份 `workspaceModeStore` 持久化（`ot.workspaceMode`）、同一个 `SessionSnapshot.mode` 字段（重启恢复停留的工作区）。`Workspace.tsx` 加第三个常驻容器（`is-hidden` 切换，与两个 dockview 同策略），内含 `UsageWorkspace` 页面。套餐工作区**内部**再分「账号管理 / 套餐计划 / 趋势分析」三个子视图（页内分段导航，不是第四层工作区）。套餐模式下隐藏 ConnectionSidebar（它是终端/SSH 专用），IconRail 的侧栏开关按钮同步隐藏。

**D2 密钥边界**：API Key 只存主进程 `usage-accounts.json`，safeStorage 加密（复用 `connectionsStore` 的 `encrypt/decrypt` + `plain:` 迁移思路，打包版 keychain 不可用**拒绝保存**）。渲染层契约只有 `hasKey: boolean`，编辑时留空 = 不改 key。比源项目「渲染层持有明文」更严，且省掉一次水合解密。

**D3 网络全在主进程**：CSP 决定渲染层根本发不出外网请求，provider 请求必须走主进程 `net.fetch`（`AbortSignal.timeout(15s)`，`Promise.allSettled` 并发、无自动重试）。顺带解决 CORS 与「第三方代理」问题（源项目浏览器态的 corsproxy 回退不需要）。

**D4 存储布局**（全部 `<userData>/`，走 `readJson/writeJson`）：

| 文件 | 内容 | 备注 |
|---|---|---|
| `usage-accounts.json` | 账号（密文 key） | 公开/密文字段切分，同 connectionsStore |
| `usage-snapshots.json` | 每账号时序快照 | 90 天保留、每账号上限 1000 条、5 分钟节流；注意 `readJson` 有 8MB 上限 |
| `usage-cache.json` | 最近一次刷新结果 | 重启后首屏即画，不等网络 |
| `usage-settings.json` | 刷新间隔、显示币种、告警开关与阈值 | 自带 IPC，**不进全局 AppSettings**（避免动 settingsStore 的 deepMerge/白名单三处） |
| `usage-alerts.json` | 告警集合（P4） | 存活项 + 48h resolved 历史；结构化存储，文案渲染期经 i18n 生成 |
| `usage-push.json` | 推送凭据 + 冷却表 + 退避表 + 推送日志（P4b） | 凭据密文（同 accountsStore），渲染层只见「已配置」 |
| `usage-subscriptions.json` | 订阅卡启用集合 + 拖拽顺序（P7） | 卡本身无凭据，凭据来自本机登录态不落盘 |
| `usage-local-usage.json` | 本机 Agent 用量扫描结果缓存（P6） | 重启首屏即画；含「数据截至」时间戳 |

**D5 适配器落位**：19 个 provider 适配器（`buildRequest`/`parseResponse` 纯函数）放 `src/main/usage/providers/`，i18n 错误文案改调 `shared/i18n` 的 `t()`。渲染层不打包适配器——页面所需的 provider 元数据（id/name/regions/docsUrl/keyUrl/tagline key）由主进程经 IPC 下发，单一事实源。

**D6 UI 重写规则**：antd 6 组件 + `var(--ot-*, 兜底)`；`tests/css-theme-vars.mjs` 是 fail-closed 门禁，图表 SVG 的 `fill/stroke` 也必须走 CSS 变量（SVG 属性支持 `var()`）。不引入 Tailwind/motion/lucide。

**D7 刷新模型**：主进程持有定时器（**必须 `.unref()`**，AGENTS.md 铁律），间隔默认 30min、可配 0=手动；手动刷新无条件触发；刷新成功即记录快照并广播 `usage:changed`。渲染层无自建定时器。

**D8 测试接线**：纯逻辑（`plan-order` / `snapshots` 数学 / `trend-analysis` 子集 / 账号清洗）放 `src/shared/usage/`，`tests/usage-*.mjs` 直连 `.ts`；主进程模块（accountsStore / providers / refresh）加进 `tests/build-bundles.cjs` 的 BUNDLES 清单，electron stub 已有 safeStorage 面。

**D9 会话快照兼容**：`SessionSnapshot.mode` 类型与 `sessionState.ts` 的 `sanitize`（现在是 `raw.mode === 'ssh' ? 'ssh' : 'terminal'`）都要认 `'usage'`；`layouts` 仍只有 terminal/ssh 两个键，usage 无布局可存。

**D10 告警引擎落位**：`alerts.ts` 的推导部分（`deriveAlerts` / `newAlertsFor` / `unreadCount` / `markRead*` / `renameAlertAccountKeys`）与 `alert-text.ts`（标题/明细格式化）是**零 React、零存储依赖的纯函数**，放 `src/shared/usage/alerts.ts` + `alertText.ts`，`tests/usage-alerts.mjs` 直连。规则三条照搬：窗口即将重置（info，≤阈值分钟且 <100%）、高用量（≥阈值，≥100% 升 danger）、低余额（按币种下限）；merge 时存活项保留 `firstSeenAt`/`read`、已消失项按 `lastSeenAt` 保留 48h 作为 resolved 历史（仅告警中心可见，不计数不推送）。**源项目的 `localStorage` 持久化换成主进程 `usage-alerts.json`**（`writeJson` 原子写），渲染层只收派发结果。

**D11 告警触发与开关（你要的「新增分区里加开关」）**：告警是**套餐工作区的子能力**，开关放工作区头部（与账号/套餐/趋势导航同级），默认**开**。整条链路：每次刷新结果落地 → 主进程 `deriveAlerts` → 广播 `USAGE_ALERTS_CHANGED` → 渲染层更新铃铛角标与告警列表。关闭时**不派生、不弹窗、不推送**，但保留历史文件与已读状态（重开不丢）。另有三个独立子开关：`desktopPopup`（应用内 antd notification 弹窗）、`trayBalloon`（后台托盘气泡，复用 `tray.ts` 的 `notifyUpdate` 模式，仅 win32 + 无可见窗口）、`pushEnabled`（webhook 推送，默认关）。阈值（`resetSoonMin` / `highUsagePct` / `lowBalance` 按币种）在告警中心编辑，沿用源项目默认值与 clamp 规则（5–720 分钟 / 50–100% / 0–1e6）。

**D12 窗口恢复播报**：`window-restored` 行由主进程对每条 high-usage 告警的 `resetsAt` 挂**一次性 `setTimeout`**（**必须 `unref()`**；延迟超 `2^31-1` 时半程唤醒重挂，源项目同款处理），到点写入「已恢复」行并把同窗口的 high-usage / window-reset 行标 resolved。渲染层不参与计时。

**D13 推送渠道**：`alert-push.ts`（冷却/退避/日志）与 `webhook-channels.ts` / `webhook-send.ts`（9 渠道 payload 适配，纯函数）整体移植到主进程——渲染层 CSP 发不出 webhook，且凭据（webhook URL / token）必须加密落盘（同 accountsStore 的 safeStorage 模式）。渠道凭据存 `usage-push.json`，冷却表与推送日志同文件。渠道列表照搬：企业微信 / 飞书 / 钉钉 / Discord / Slack / Bark / ntfy / Telegram / 微信 iLink（iLink 的扫码登录流程不迁，只支持已有 token）。

**D14 智能体管理两半都做**：源项目「智能体管理」页是两块能力拼在一起——① **本机 Agent 用量**（`LocalUsageCard`，识别 33 家客户端的真实 token 消耗）依赖 tokscale 扫会话日志，归入 P6；② **Agent 配置台**（`AgentConfigSection`，可编辑的只有 **3 家**：Kimi Code / MiniMax Code / OpenCode）是纯文件读写能力，不依赖 tokscale，独立为 P5。**用户已确认配置台保留完整读写能力**（含 provider/model 增删改、密钥揭示、模型列表、连通性测试），安全约束照搬：每次写入用 `revision` 令牌做 compare-and-swap（文件被外部改过就拒绝，提示刷新）、写前自动落一份字节级备份、密钥只在显式点击「显示」时经 IPC 返回**单个 provider** 的明文（渲染层常态只有 `hasKey` + 掩码预览）。三家的解析器各自独立（`kimi-config.ts` 445 行 / `mcode-config.ts` 509 行 / `opencode-config.ts` 493 行），依赖 `smol-toml` 与 `yaml` 两个包——OpenTerminal 需新增这两个**主进程**依赖（`dependencies`，非 devDependencies，因为主进程真实 import）。配置文件定位沿用源项目的多候选探测（`KIMI_CODE_HOME` / `MINIMAX_DATA_DIR` / `OPENCODE_CONFIG_DIR` 等环境变量优先，再探默认目录），且「配置文件存在」是最终判据（mcode 正在换默认目录，`~/.minimax` 与 `~/.minimax-code` 都要探）。

## 4. 数据模型（契约先行，`src/shared/usage.ts`）

```ts
export interface UsageProviderMeta {
  id: string; name: string
  regions?: { id: string; labelKey: string }[]
  docsUrl: string; keyUrl: string
  taglineKey: string
}
export interface UsageAccount { id: string; providerId: string; label?: string; regionId?: string; enabled: boolean; hasKey: boolean }
export interface UsageAccountInput extends Omit<UsageAccount, 'hasKey'> { apiKey?: string }  // '' = 不改
export interface UsageMetric { id: string; label: string; kind: 'percent' | 'balance' | 'expiry'; percent?: number; remaining?: number; used?: number; total?: number; detail?: { label: string; value: number }[]; unit?: string; resetsAt?: number; expiresAt?: number }
export interface UsageResult { status: 'idle' | 'loading' | 'ok' | 'error' | 'unconfigured'; metrics?: UsageMetric[]; error?: string; fetchedAt?: number }
export interface UsageSnapshot { t: number; pct?: number; used?: number; total?: number; balances?: Record<string, number> }
export interface UsageSettings { refreshMinutes: number; displayCurrency: string }

// ---- 告警（P4）----
export type UsageAlertKind = 'window-reset' | 'high-usage' | 'low-balance' | 'window-restored'
export type UsageAlertLevel = 'danger' | 'warning' | 'info'
export interface UsageAlertItem {
  id: string                 // `${accountKey}:${kind}:${metricId}`，恢复行再带 resetsAt
  level: UsageAlertLevel
  accountKey: string         // "providerId-index"
  agentName: string
  kind: UsageAlertKind
  metricId?: string
  windowLabel?: string       // 上次派生时的窗口名，仅用于已存行渲染
  resetInMin?: number        // window-reset
  resetsAt?: number          // high-usage / window-restored
  pct?: number; used?: number; total?: number   // high-usage
  balance?: number; currency?: string           // low-balance
  resolved?: boolean         // 条件已消失，仅告警中心显示为灰历史
  firstSeenAt: number
  lastSeenAt: number
  read: boolean
}
export interface UsageAlertThresholds {
  resetSoonMin: number       // 5–720
  highUsagePct: number       // 50–100
  lowBalance: Record<string, number>  // 币种 -> 下限
}
export interface UsageAlertSettings {
  enabled: boolean           // 总开关（工作区头部），默认 true
  desktopPopup: boolean      // 应用内 antd notification
  trayBalloon: boolean       // 后台托盘气泡
  pushEnabled: boolean       // webhook 推送，默认 false
  thresholds: UsageAlertThresholds
}
export type UsagePushChannel = 'wecom' | 'feishu' | 'dingtalk' | 'discord' | 'slack' | 'bark' | 'ntfy' | 'telegram' | 'weixin'
export interface UsagePushCredential {
  url?: string; key?: string; topic?: string; token?: string; chatId?: string; userId?: string; secret?: string
}
export interface UsagePushSettings { channels: Partial<Record<UsagePushChannel, UsagePushCredential>> }

// ---- Agent 配置台（P5，完整读写）----
export type AgentId = 'kimi' | 'mcode' | 'opencode'
export interface AgentProvider {
  id: string; name: string; protocol: string; baseUrl?: string
  hasKey: boolean; maskedKey?: string      // 常态只有掩码，明文仅 AGENT_CONFIG_REVEAL
  enabled?: boolean                        // mcode only
  readOnly?: boolean; readOnlyReason?: string
  models: AgentModel[]
}
export interface AgentModel {
  id: string; name?: string
  contextWindow?: number; maxOutputTokens?: number
  inputModalities: string[]                // text/image/video/audio/pdf
  supportEfforts: string[]; defaultEffort?: string   // none→max 七档
  thinkingMode: 'switchable' | 'forced_on' | 'forced_off' | 'hidden' | 'unknown'
}
export interface AgentGlobals {
  defaultModel?: string; defaultProvider?: string      // kimi: default_provider
  permissionMode?: string                              // kimi: default_permission_mode / mcode: permissionMode
  defaultModelVariant?: string                         // mcode only
}
export interface AgentConfigPayload {
  agent: AgentId; installed: boolean; configPath: string | null
  revision: string                        // CAS 令牌，写回时必带
  globals: AgentGlobals; providers: AgentProvider[]
  cliAvailable: boolean; note?: string
}
export interface AgentWriteResult { ok: boolean; backupPath?: string; reason?: 'conflict' | 'missing' | 'invalid' | 'failed'; message?: string }

// ---- 本机 Agent 用量（P6）----
export interface AgentUsageVM {
  clients: { id: string; exists: boolean; today: AgentPeriodVM; month: AgentPeriodVM; allTime: AgentPeriodVM }[]
  dailySeries: { day: string; label: string; value: number }[]
  modelDaily: ModelDailySeriesVM[]
  allTimeTotal: AgentPeriodVM
  scannedAt: number                        // 「数据截至」标注
  scanError?: string
}
export interface AgentPeriodVM { tokens: number; cost: number; messages: number; credits: number; cacheRead: number; cacheWrite: number }
export interface ModelDailySeriesVM { model: string; points: { day: string; tokens: number; calls: number }[] }

// ---- 官方订阅额度卡（P7）----
export interface SubscriptionCardDef { key: string; name: string; group: 'plan' | 'console' | 'local'; experimental?: boolean }
export interface SubscriptionQuotaVM {
  key: string; status: 'ok' | 'unauthenticated' | 'not-installed' | 'error'
  windows: { id: string; label: string; pct: number; resetsAt: number | null; used: number | null; total: number | null }[]
  probedAt: number; error?: string
}
```

## 5. IPC 契约（`shared/ipc.ts` + `shared/api.ts` + preload）

```
USAGE_PROVIDERS      -> UsageProviderMeta[]            // 元数据，渲染层不打包适配器
USAGE_LIST           -> UsageAccount[]
USAGE_SAVE           (UsageAccountInput) -> UsageAccount
USAGE_DELETE         (id) -> void
USAGE_TEST           (providerId, apiKey, regionId?) -> UsageResult   // 保存前测试，不落盘
USAGE_REFRESH        () -> Promise<Record<string, UsageResult>>       // 手动全量刷新
USAGE_GET_STATE      -> { accounts, results, settings, lastRefreshAt }
USAGE_SET_SETTINGS   (partial) -> UsageSettings
USAGE_GET_SNAPSHOTS  (accountKeys[], days) -> 日序列
USAGE_CHANGED        // 主 -> 渲染广播：刷新完成 / 账号变更
// ---- 告警（P4）----
USAGE_ALERTS_LIST    -> UsageAlertItem[]
USAGE_ALERTS_READ    (id | 'all') -> void
USAGE_ALERTS_SETTINGS_GET / _SET    -> UsageAlertSettings
USAGE_ALERTS_CHANGED // 主 -> 渲染广播：派生完成 / 恢复行写入
USAGE_PUSH_SETTINGS_GET / _SET      -> UsagePushSettings（渲染层只见「已配置」标志）
USAGE_PUSH_TEST      (channel) -> { ok: boolean; error?: string }
// ---- Agent 配置台（P5）----
AGENT_CONFIG_READ    (agent) -> AgentConfigPayload
AGENT_CONFIG_REVEAL  (agent, providerId) -> { ok, key? }        // 单 provider 明文，仅显式点击
AGENT_CONFIG_SAVE    (agent, revision, input) -> AgentWriteResult  // CAS：revision 不符即拒绝
AGENT_CONFIG_REMOVE  (agent, revision, providerId) -> AgentWriteResult
AGENT_CONFIG_LIST_MODELS (agent, providerId, override?) -> AgentModelListResult
AGENT_CONFIG_TEST_MODEL  (agent, providerId, modelId) -> AgentModelTestResult
// ---- 本机 Agent 用量（P6）----
USAGE_LOCAL_SCAN     () -> AgentUsageVM          // tokscale 扫描（240s 超时，串行去重）
USAGE_LOCAL_SCAN_CANCEL () -> void
// ---- 官方订阅额度卡（P7）----
USAGE_SUBSCRIPTION_LIST    -> { cards: SubscriptionCardDef[]; enabled: string[]; order: string[] }
USAGE_SUBSCRIPTION_SET     (enabled, order) -> void
USAGE_SUBSCRIPTION_PROBE   () -> Record<string, SubscriptionQuotaVM>   // 全量探测，带时间戳
```

## 6. 目录结构

```
src/shared/usage.ts                  # 契约 + 纯函数（plan-order、快照日序列、账号清洗）
src/shared/usage/alerts.ts           # P4：deriveAlerts/newAlertsFor/unreadCount/markRead*
src/shared/usage/alertText.ts        # P4：标题/明细格式化（i18n 占位符形式）
src/shared/i18n/dicts/<lang>/usage.ts
src/main/usage/accountsStore.ts      # safeStorage 加密、公开/密文切分、损坏兜底
src/main/usage/providers/*.ts        # 19 适配器移植（~1.6k 行非测试）
src/main/usage/refresh.ts            # net.fetch 调度、超时、并发、快照记录、广播
src/main/usage/snapshots.ts          # 时序存取 + 保留期清扫
src/main/usage/settings.ts           # usage-settings.json
src/main/usage/alertEngine.ts        # P4：刷新后派生 + usage-alerts.json + 恢复 timer
src/main/usage/push.ts               # P4：冷却/退避/推送日志 + 9 渠道分发
src/main/usage/webhookChannels.ts    # P4：各平台 payload 与成功判定（纯函数，node 可测）
src/main/usage/webhookSend.ts        # P4：net.fetch 发送
src/main/usage/agentConfig/         # P5：kimi/mcode/opencode 三家解析器 + 编排 + 路径探测
src/shared/agentConfig.ts           # P5：契约 + 纯函数（协议表、输入解析、provider 过滤）
src/renderer/src/usage/UsageWorkspace.tsx   # 分段导航（账号/套餐/趋势/告警/智能体）+ 告警铃铛/总开关
src/renderer/src/usage/AccountsView.tsx      # + AccountDrawer（antd Drawer）
src/renderer/src/usage/PlansView.tsx         # + PlanGridCard、拖拽排序
src/renderer/src/usage/TrendsView.tsx        # + 移植的 SVG 图表（Line/MultiSeries 子集）
src/renderer/src/usage/AlertsCenter.tsx      # P4：告警列表 + 阈值编辑 + 推送渠道配置
src/renderer/src/usage/AgentsView.tsx        # P5：三家 Agent 配置台 + provider/model 抽屉
src/renderer/src/usage/LocalUsageCard.tsx    # P6：本机 33 家 Agent 用量卡
src/renderer/src/usage/SubscriptionCards.tsx # P7：27 张官方订阅额度卡 + 管理抽屉
src/main/usage/localUsage.ts         # P6：tokscale 扫描 + 本地库补齐 + 重复计数守卫
src/main/usage/subscriptionProbes/   # P7：23 个本地登录探针（codex/claude/gemini/...）
src/shared/usage/subscriptionCards.ts # P7：卡注册表 + 启用集合 + 拖拽顺序 + 告警归一化
src/renderer/src/usage/usage.css
tests/usage-plan-order.mjs / usage-snapshots.mjs / usage-accounts.mjs
tests/usage-alerts.mjs / usage-webhook-channels.mjs       # P4
tests/usage-agent-config.mjs / usage-agent-paths.mjs     # P5
tests/usage-local-usage.mjs / usage-subscription-cards.mjs # P6/P7
```

## 7. 分阶段任务

### P0 骨架（0.5–1 天）
- `WorkspaceMode` 扩 `'usage'`；`workspaceModeStore.readInitial` 认新值
- IconRail 第三按钮（`DashboardOutlined`），`modeRailGesture.RailMode` 与 `tests/mode-rail-gesture.mjs` 同步
- `Workspace.tsx` 第三容器 + 空态页；usage 模式隐藏 ConnectionSidebar 与侧栏开关
- `SessionSnapshot.mode` + `sessionState.sanitize` 认 `'usage'`
- i18n `usage` 命名空间 4 语言骨架（先只放导航与空态文案）
- **验收**：三模式切换流畅、重启后停留模式正确、`npm test` 全绿

### P1 账号管理 + 数据面（3–4 天）
- `shared/usage.ts` 契约 + `accountsStore`（加密/迁移/损坏备份，测试对齐 `connections-store.mjs` 的用例风格）
- 19 个适配器移植：`buildRequest` 原样、`parseResponse` 的 `t.*` 换成 `t('usage.provider.xxx')`；每家保留源项目的 `.test.ts` 用例转成 node 断言（挑 representative：deepseek/zhipu/kimi/openrouter/volcengine 签名）
- `refresh.ts`：并发拉取 + 15s 超时 + 快照记录 + `USAGE_CHANGED` 广播；定时器 `.unref()`
- IPC 全链路（`shared/ipc.ts` 通道 → preload → `shared/api.ts` → `main/ipc.ts` 注册）
- 账号页 UI：分组列表 + 抽屉编辑（key 密码框 + 显示切换 + 测试连接）+ 添加菜单
- **验收**：真实 key 跑通 3 家以上；`npm test` 含新增用例全绿；typecheck 三端过

### P2 套餐计划（1.5–2 天）
- `buildPlanCards` VM 移植（`overview.ts` 的窗口/余额/到期/attention 提取）
- 卡片网格 + 空态 + 高用量标记；`plan-order.ts` 的拖拽排序（`applyPlanOrder`/`mergeVisibleOrder`/`moveKey` 三个纯函数原样移植 + 测试）
- 重置倒计时按秒 tick（`useNowTick` 等价物，注意隐藏页时暂停）
- **验收**：与源项目 PlansPage 的 API-Key 卡片行为一致；拖拽顺序持久化并随账号增删正确合并

### P3 趋势分析（2–3 天）
- `snapshots.ts` 移植：`recordSnapshot`（5min 节流）/`getDailySeries`/`getConsumedSeries`/90 天保留
- `trend-analysis.ts` **全量移植**（P6 已纳入范围，模型维度与 credits 系列一并要）：`sliceRange`/`densifySeries`/`selectTrendSource`/`bucketize`/`computeTotals`/`buildCumulative`/`buildModelRows`/`groupModelDaily`/`modelSlots`/`modelColor`/`shortModelName`
- 图表：移植 `StackedBarLineChart`/`MultiSeriesChart`/`ModelCompareChart` 的 SVG 实现，配色全部换 `--ot-*`；canvas 不可用（吃不到 var()），维持 SVG
- 页面：窗口选择（7/14/30/90/全部）、账号/模型过滤、聚合 vs 按模型两个视图、日消耗柱线 + 余额折线 + 累计 KPI、空态（快照不足时诚实提示「数据从首次启用开始积累」）
- **验收**：造 30 天快照夹具跑出正确序列；`tests/css-theme-vars.mjs` 不报裸色；模型过滤切换后各图表数据一致

### P4 告警中心（2–3 天，依赖 P1 的刷新链路）
- `shared/usage/alerts.ts` 移植：`deriveAlerts`（三条规则 + stale 窗口守卫 + loading/error 账号保留旧状态）/ `newAlertsFor` / `unreadCount` / `markRead` / `markAllRead` / `renameAlertAccountKeys`（账号索引变化时迁移告警归属）/ `resolveThresholds`（clamp 与逐字段兜底）
- `shared/usage/alertText.ts`：`alertTitle` / `alertDetail`（耗尽窗口显示恢复倒计时、100% 以下显示已用/总量、低余额带币种符号）
- `main/usage/alertEngine.ts`：刷新结果落地后派生 → merge 已存集合 → 写 `usage-alerts.json` → 广播；**总开关关闭时整段跳过**（文件保留）
- 恢复 timer：对每条 high-usage 的 `resetsAt` 挂一次性 `setTimeout`（`unref()`，超 `2^31-1` 半程唤醒重挂），到点写 `window-restored` 行并把同窗口的 high-usage / window-reset 标 resolved
- 应用内通知：新告警（`newAlertsFor` 判定）→ antd `notification`；铃铛角标走 `unreadCount`（resolved 不计数）
- 托盘气泡：新增 `notifyAlert`（复用 `tray.ts` 的 `displayBalloon` 条件：win32 + 无可见窗口 + `trayBalloon` 开关）
- 阈值与开关 UI：告警中心页（未读/全部筛选、单条点击已读、全部已读、resolved 灰显）+ 阈值编辑（分钟/百分比/按币种下限）
- **验收**：造夹具覆盖三条规则 + 48h resolved 保留 + loading 不误清 + 阈值 clamp；关闭总开关后不再派生且历史/已读不丢

### P4b 推送渠道（1–1.5 天，可与 P4 同批）
- `main/usage/webhookChannels.ts` 移植 9 渠道的 payload 构造与成功判定（纯函数，node 测试逐渠道喂夹具：含飞书/钉钉签名、Telegram 明文、Discord 204、Slack 纯文本 ok、微信 fail-closed ack）
- `main/usage/push.ts`：4h 每渠道冷却 + 30min 失败退避 + 推送日志（30 条环形）+ 串行化（`pushChain` 防并发重复）
- 凭据：`usage-push.json` 加密存储（webhook URL / token 走 safeStorage，`plain:` 兜底仅非打包版），渲染层只见「已配置」标志
- UI：推送渠道配置（每渠道独立表单 + 「发送测试」按钮，测试绕过冷却与退避）
- **验收**：本地起 HTTP 夹具服务跑通 2 个渠道的成功/失败/退避路径；`USAGE_PUSH_TEST` 不写冷却表

### P5 智能体管理：Agent 配置台（2–3 天，不依赖 tokscale）
- 三家解析器移植：`kimi-config.ts`（TOML，`smol-toml`）/ `mcode-config.ts`（YAML，`yaml`）/ `opencode-config.ts`（JSON/JSONC），各含 parse/serialize/readPayload/applyEdit/removeProvider/revealKey
- 编排层 `agent-config-service.ts`：统一流程「定位文件 → 读快照 → 解析 → 变换 → 序列化 → CAS 写入」，差异只在 `AgentOps` 表（parse/read/serialize/applyEdit/removeProvider/revealKey）；写入前自动备份（字节级副本落同目录）
- 主进程依赖新增：`smol-toml` + `yaml`（主进程真实 import，进 `dependencies`；打包后 `verify-deps.cjs` 会校验）
- IPC：`AGENT_CONFIG_READ/REVEAL/SAVE/REMOVE/LIST_MODELS/TEST_MODEL` 六通道（契约先行 `shared/agentConfig.ts`）
- UI：`AgentsView`（三家 tab 切换 + provider 卡片列表 + 搜索过滤）+ `ProviderDrawer`（新建/编辑 provider 与 model：协议、baseUrl、key、模型 id/名称/上下文窗口/输出上限/输入模态/推理档位）+ 密钥「显示」按钮（单 provider 明文，其余时刻只有掩码）
- 全局项编辑：`defaultModel` / `defaultProvider` / `permissionMode`（kimi 的 `default_permission_mode` 与 mcode 的 `permissionMode` 字段名不同，UI 统一呈现）
- 模型列表拉取与连通性测试：`agent-model-list.ts`（按 provider 端点拉模型列表）/ `agent-model-test.ts`（发一次最小请求测延迟，只在显式点击时发）
- **验收**：三家各造一份真实结构配置夹具跑通读→改→写→回读一致；CAS 冲突（编辑期间外部改文件）被拒；备份文件生成；未安装时 UI 显示「未检测到配置文件 + 探测过的候选路径」

### P6 本机 Agent 用量（3–4 天，依赖 tokscale 二进制随包）
- `tokscale` 依赖 + `asarUnpack` 平台二进制解析（`resolveTokscaleBin` 的 app.asar.unpacked 路径处理）
- `tokscale:scan` 主进程通道：spawn 二进制跑 `tokscale graph`，240s 超时，stderr 脱敏（`sanitizeScanError`：路径与凭据形状一律掩掉）
- 合并层：tokscale 不覆盖的客户端由主进程直读本地库补齐（Cindy / CodeBuddy / Qoder / Trae / DSH 等），带重复计数守卫
- UI：`LocalUsageCard`（33 家客户端 × 今日/本月/累计 + 「数据截至」标注 + 仅显示检测到数据的工具）
- **验收**：本机装了 ≥3 家 Agent 时数字与 `tokscale graph` 直跑一致；未装任何 Agent 时空态诚实

### P7 官方订阅额度卡（4–6 天，依赖 23 个主进程本地登录探针）
- 27 张卡全量移植：`SUBSCRIPTION_CARDS` 注册表 + 各卡探针（`codex-quota` / `claude-quota` / `gemini-quota` / `grok-quota` / `trae-quota` / `kimi-quota` / `antigravity-quota` 三味 / `cursor` / `copilot` / `qoder-quota` / `cline-quota` / `jetbrains-quota` / `windsurf-quota` / `kiro-quota` / `kilo-quota` / `factory-quota` / `devin-quota` / `amp-quota` / `opendesign-quota` / `aliyun-quota` / `alibaba-connect` / `local-plan-quota`）
- 探针数据源三类：① 本机 IDE 登录态（state.vscdb / localStorage / 配置文件）；② 系统 keyring（Windows `CredReadW` / macOS `security` / Linux `secret-tool`，源项目用平台自带工具不引入原生依赖）；③ 官方接口（带登录态请求）
- `quota:snapshot` 快照机制照搬：每卡一次探测结果带时间戳，页面共享、避免重复探测；带并发扇出上限
- 卡片 UI：`CodexQuotaCard` / `ClaudeQuotaCard` / `GeminiQuotaCard` / `GrokQuotaCard` / `TraeQuotaCard` / `TraeIntlQuotaCard` / `FactoryQuotaCard` / `DevinQuotaCard` / `AmpQuotaCard` / `OpenDesignQuotaCard` / `KimiQuotaCard` / `AntigravityQuotaCard` / `LocalQuotaCard` / `QoderQuotaCard`（14 个组件，antd 重写）
- 订阅卡管理抽屉：启用/禁用、拖拽排序（`subscriptionOrder`）、实验性卡默认关闭
- 告警联动：`subscription-alerts.ts` 把订阅卡窗口归一化成 `AlertSource` 喂给 `deriveAlerts`（P4 的 `extraSources` 参数）
- **验收**：本机装 ≥3 家（如 Claude Code / Codex / Cursor）时卡片数字与官方 CLI 显示一致；未登录时明确「未检测到登录」而非 0；探针失败不影响其他卡

## 8. 测试策略

| 层 | 方式 |
|---|---|
| 纯函数（plan-order / 快照数学 / 趋势 bucket / 账号清洗） | `tests/usage-*.mjs` 直连 `.ts`（Node ≥22.18 类型剥离），表驱动 `ok()` |
| 告警引擎（P4） | `tests/usage-alerts.mjs` 直连：三规则、stale 守卫、merge 保留 firstSeenAt/read、48h resolved、loading 不误清、阈值 clamp、`renameAlertAccountKeys` |
| webhook 渠道（P4b） | `tests/usage-webhook-channels.mjs` 直连纯函数，逐渠道 payload 快照 + 成功判定（含签名断言） |
| 适配器 parse | 主进程 bundle（加进 `build-bundles.cjs`），喂脱敏 JSON 夹具 |
| accountsStore / push 凭据 | electron stub 的 safeStorage 面（已有 `encryptionAvailable` 开关） |
| 主题合规 | 现有 `css-theme-vars.mjs` / `theme-contrast.mjs` 自动覆盖新 CSS |
| 手测 | 真实 key 三家 + 刷新 + 快照落盘 + 重启恢复；告警：造低余额触发角标/弹窗/托盘三路，关总开关后静默 |
| Agent 配置台（P5） | 主进程 bundle + 三家真实结构夹具：读→改→写→回读、CAS 冲突、备份生成、未安装降级；`agent-config-paths` 的多候选探测与环境变量优先级表驱动 |
| tokscale 合并（P6） | 合并层纯函数直连（重复计数守卫、缺客户端补齐、日期序列补零）；扫描本身手测（需真机装 Agent） |
| 订阅卡（P7） | 注册表纯函数直连（启用集合、拖拽顺序合并、告警归一化）；探针用假登录态夹具测解析，真机手测 ≥3 家 |

## 9. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 上游 provider 端点漂移（源项目活跃维护） | 适配器保持与源文件同构（逐文件对应），后续按文件 diff 跟搬；每适配器带 parse 夹具测试，漂移即红 |
| 快照文件超 `readJson` 8MB 上限 | 每账号上限 1000 条（约 100B/条），19 账号约 2MB；超限裁最旧 |
| 图表颜色踩 `css-theme-vars` 门禁 | SVG 全部 `fill: var(--ot-*)`；写完先跑 `node tests/css-theme-vars.mjs` |
| 4 语言词条工作量大（约 300 键 + 告警约 60 键 + Agent 配置约 50 键 + 订阅卡约 80 键） | 分批：P0 导航/空态、P1 起随视图补；zh-TW/ja 可先机翻再人工校 |
| usage 模式下误触发终端快捷键/会话清理 | 模式判断处逐一 grep（`Workspace.tsx` 现有 9 处 `mode === 'terminal'/'ssh'`），usage 分支一律不动会话 |
| 告警在页面关闭时不再派生 | 派生挂主进程刷新链路而非渲染层（源项目挂渲染层 data-context），后台/托盘场景照常触发 |
| 恢复 timer 泄漏（每轮派生重挂） | timer 存 Map<alertId, timer>，重挂前先 clear 旧的同 id；`.unref()` 防拖住退出 |
| 推送凭据明文落盘 | 走 accountsStore 同款 `encrypt`/`decrypt` + `plain:` 迁移；打包版 keychain 不可用拒绝保存 |
| 微信 iLink token 过期导致推送静默失败 | 失败退避 + 推送日志可见；不做扫码登录（明确写进文档） |
| Agent 配置写坏用户的 config.toml/config.yaml | 写前字节级备份 + CAS 冲突拒绝 + 只改目标子树（`smol-toml` 对真实 591 行文件往返 100% 字节一致，源项目实测） |
| Agent 配置文件路径随版本漂移（mcode 正在换默认目录） | 多候选探测 + 环境变量优先 + 「配置文件存在」为最终判据；未命中时 UI 列出探测过的候选路径 |
| tokscale 二进制未随包导致扫描静默失败 | `resolveTokscaleBin` 返回 null 时 UI 明确提示「扫描组件缺失」，不伪造 0 数据 |
| 订阅卡探针读到过期/损坏的 IDE 登录态 | 每卡独立 try/catch，一卡失败不影响其他；未登录显示「未检测到登录」而非 0；探针结果带时间戳，超龄标「数据可能过期」 |
| 27 张订阅卡探测并发打满 | 沿用源项目的扇出上限（`boundedFanOut`），超时 15s/卡；页面不可见时不探测 |
| `smol-toml`/`yaml`/`tokscale` 新增依赖拖累安装包 | `smol-toml`+`yaml` 很小（KB 级）；`tokscale` 平台二进制约数 MB，需评估 `asarUnpack` 后的包体增量，必要时把 P6 做成可选下载 |

## 10. 工作量

| 阶段 | 内容 | 人日 |
|---|---|---|
| P0 | 骨架（三模式 + 空态 + i18n 骨架） | 0.5–1 |
| P1 | 账号管理 + 数据面（19 适配器 + 账号存储 + 刷新调度 + IPC + UI） | 3–4 |
| P2 | 套餐计划（API-Key 卡 + 拖拽排序） | 1.5–2 |
| P3 | 趋势分析（快照趋势 + 图表） | 2–3 |
| P4 | 告警中心（引擎 + 弹窗 + 托盘 + 阈值 UI） | 2–3 |
| P4b | 推送渠道（9 渠道 + 冷却/退避/日志 + 配置 UI） | 1–1.5 |
| P5 | Agent 配置台（三家解析器 + CAS + 模型列表/测试 + UI） | 2–3 |
| P6 | 本机 Agent 用量（tokscale 二进制随包 + 合并层 + UI） | 3–4 |
| P7 | 官方订阅额度卡（27 卡 + 23 探针 + 14 组件 + 告警联动） | 4–6 |
| **合计** | | **19–27.5 人日** |

建议分三个交付批次：**批次一 = P0–P3**（套餐核心，7–10 天）；**批次二 = P4/P4b/P5**（告警 + 推送 + Agent 配置，5–7.5 天）；**批次三 = P6/P7**（本地用量 + 订阅卡，7–10 天）。每批次独立可发版。

## 11. 已确认（2026-12-13 用户拍板）

1. **功能完整性优先**：P0–P7 全做，不裁剪。
2. **Agent 配置台保留完整读写**（含写入用户家目录下其他软件的配置文件，有字节级备份 + CAS 双保护）。
3. **告警推送一起做**（P4b 9 渠道）。
4. **官方订阅额度卡纳入范围**（P7，原「可选不做」）。

## 12. 待确认（剩余 3 条）

1. provider 名单：照搬全部 19 家（本方案默认），还是先挑常用缩短 P1？
2. 告警总开关默认开还是关？本方案默认**开**（新装用户第一次刷新就能看到低余额/高用量提醒）；若担心打扰可改默认关。
3. 交付批次是否按「批次一/二/三」切分，每批独立发版？还是全部完成再发？
