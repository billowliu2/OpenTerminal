import type {
  AgentLaunchDetection,
  AppInfo,
  LayoutMeta,
  PtyCreateOptions,
  PtyCreateResult,
  PtyDataEvent,
  PtyExitEvent,
  SessionOpenResult,
  SessionSnapshot,
  SessionStateResult
} from './ipc'
import type { AppSettings } from './settings'
import type {
  AgentChatCapability,
  AgentChatConfigKind,
  AgentChatConfigResult,
  AgentChatEventEnvelope,
  AgentChatOpenOptions,
  AgentChatOpenResult,
  AgentChatPromptResult
} from './agentChat'
import type { ReleaseNote, UpdateInstallResult, UpdateState } from './ipc'
import type { LockOperationResult, LockPasswordInput, LockSettingsState } from './ipc'
import type { RuleValidationReport, RuleValidationRequest, RuleValidationState } from './ipc'
import type {
  HostKeyAction,
  HostKeyPromptEvent,
  SessionOpenOptions,
  SshConnection,
  SshConnectionInput
} from './connections'
import type { SysinfoMeta, SysinfoSample } from './sysinfo'
import type { SftpEntry, TransferProgressEvent } from './sftp'
import type { CommandItem, SessionLogMeta } from './commands'
import type { ZmodemDoneEvent, ZmodemOfferEvent, ZmodemResponse } from './ipc'
import type {
  UsageAccount,
  UsageAccountInput,
  UsageAlertChangedEvent,
  UsageAlertSettings,
  UsageAlertState,
  UsageProviderMeta,
  UsageResult,
  UsageSettings,
  UsageState
} from './usage'
import type { AccountSnapshot } from './usage/snapshots'
import type { TokScanResult } from './usage/localUsage'
import type {
  QuotaOutcome,
  QuotaSnapshot,
  SubscriptionSettings
} from './usage/subscriptionCards'
import type {
  PushChannelId,
  PushLogEntry,
  PushSendResult,
  PushSettingsUpdate,
  UsagePushSettings
} from './usage/push'
import type {
  AgentConfigPayload,
  AgentId,
  AgentKeyReveal,
  AgentModelListResult,
  AgentModelTestResult,
  AgentProviderInput,
  AgentWriteResult
} from './usage/agentConfig'

/**
 * The single API surface exposed on `window.api` by the preload script.
 * Main process implements the handlers; renderer consumes this contract.
 */
export interface AppApi {
  appInfo(): Promise<AppInfo>
  /** append one line to the diagnostic app log (watchdog reports) */
  appLog(line: string): void

  // ---- sessions (pty data plane is shared by local and ssh sessions) ----
  createPty(opts?: PtyCreateOptions): Promise<PtyCreateResult>
  /** open a local or ssh session; resolves once the session is ready to stream */
  openSession(opts: SessionOpenOptions): Promise<SessionOpenResult>
  /** output a session produced before this renderer subscribed (capped ring buffer) */
  getSessionReplay(id: string): Promise<string>
  /**
   * Compensating query for a missed PTY_EXIT: that broadcast fires exactly once
   * and is never replayed, so a pane subscribing after its shell died would
   * wait forever. `exited` (with `exitCode`) is the death state PTY_EXIT would
   * have set.
   */
  getSessionLiveState(id: string): Promise<SessionStateResult>
  writePty(id: string, data: string): void
  resizePty(id: string, cols: number, rows: number): void
  killPty(id: string): void
  /** subscribe to all session output; returns unsubscribe */
  onPtyData(cb: (e: PtyDataEvent) => void): () => void
  onPtyExit(cb: (e: PtyExitEvent) => void): () => void

  // ---- sysinfo (M3: ssh sessions only; main polls the remote and broadcasts) ----
  /** start polling for an ssh session; stop happens automatically on session close */
  sysinfoStart(id: string): void
  sysinfoStop(id: string): void
  onSysinfoMeta(cb: (e: { id: string; meta: SysinfoMeta }) => void): () => void
  onSysinfoSample(cb: (e: { id: string; sample: SysinfoSample }) => void): () => void

  // ---- sftp (M4: bound to an established ssh session) ----
  listRemote(sessionId: string, dir: string): Promise<SftpEntry[]>
  mkdirRemote(sessionId: string, dir: string, name: string): Promise<void>
  renameRemote(sessionId: string, from: string, to: string): Promise<void>
  deleteRemote(sessionId: string, paths: string[]): Promise<void>
  /** mode = octal string, e.g. "755" or "0644" */
  chmodRemote(sessionId: string, path: string, mode: string): Promise<void>
  chownRemote(sessionId: string, path: string, uid: number, gid: number): Promise<void>
  /** upload local files into remote dir; returns transferId */
  uploadRemote(sessionId: string, localPaths: string[], remoteDir: string): Promise<string>
  /** download remote paths into local dir; returns transferId */
  downloadRemote(sessionId: string, remotePaths: string[], localDir: string): Promise<string>
  cancelTransfer(transferId: string): void
  onTransferProgress(cb: (e: TransferProgressEvent) => void): () => void
  /** native open dialog; returns picked file paths (empty when cancelled) */
  pickFiles(): Promise<string[]>
  pickDirectory(): Promise<string>
  /**
   * native open dialog limited to images, for the terminal background; returns
   * the picked path ('' when cancelled). Grants the background slot only — an
   * upload grant does not make a file servable through `otimg://`.
   */
  pickBackgroundImage(): Promise<string>

  // ---- command history / library + session logs (M5) ----
  /** record one executed command (deduped, newest first, capped) */
  recordCommand(cmd: string): Promise<void>
  listHistory(): Promise<CommandItem[]>
  clearHistory(): Promise<void>
  listLibrary(): Promise<CommandItem[]>
  saveLibraryItem(item: CommandItem): Promise<CommandItem>
  deleteLibraryItem(id: string): Promise<void>
  /** session output logging */
  logStart(sessionId: string): Promise<SessionLogMeta>
  logStop(sessionId: string): Promise<void>
  listSessionLogs(): Promise<SessionLogMeta[]>
  openLogsDir(): void
  /** open a local directory in the OS file manager; false if not a directory */
  openDirectory(dir: string): Promise<boolean>

  // ---- ssh connections ----
  listConnections(): Promise<SshConnection[]>
  saveConnection(input: SshConnectionInput): Promise<SshConnection>
  deleteConnection(id: string): Promise<void>
  onHostKeyPrompt(cb: (e: HostKeyPromptEvent) => void): () => void
  respondHostKey(promptId: string, action: HostKeyAction): void

  // ---- zmodem (M6: main-process engine over ssh sessions; progress reuses transfer events) ----
  onZmodemOffer(cb: (e: ZmodemOfferEvent) => void): () => void
  zmodemRespond(resp: ZmodemResponse): void
  onZmodemDone(cb: (e: ZmodemDoneEvent) => void): () => void

  // ---- settings ----
  getSettings(): Promise<AppSettings>
  saveSettings(next: Partial<AppSettings>): Promise<AppSettings>
  onSettingsChanged(cb: (s: AppSettings) => void): () => void

  // ---- lock screen (main-window overlay; main owns the lock state) ----
  getLockState(): Promise<LockSettingsState>
  /** set or replace the password; verifies currentPassword when one exists */
  setLockPassword(input: LockPasswordInput): Promise<LockOperationResult>
  /** remove the password; verifies currentPassword when one exists */
  clearLockPassword(input: { currentPassword?: string }): Promise<LockOperationResult>
  /** answer the lock screen; resets the failure cooldown on success */
  unlockLock(input: { password?: string }): Promise<LockOperationResult>
  lockNow(): Promise<LockSettingsState>
  onLockStateChanged(cb: (state: LockSettingsState) => void): () => void

  // ---- fonts ----
  listFonts(): Promise<string[]>

  // ---- rule validation (ReDoS probe gate; the main process owns the Worker) ----
  /**
   * Probe a batch of draft rules (editor / import dialog). Verdicts come back
   * per item and are NOT persisted: a proof becomes durable only when the rule
   * itself is saved, which runs the background pass over stored rules.
   */
  validateRules(request: RuleValidationRequest): Promise<RuleValidationReport>
  /** read the validator's aggregate state (pending/quarantine counts, worker health) */
  getRuleValidationState(): Promise<RuleValidationState>
  onRuleValidationState(cb: (state: RuleValidationState) => void): () => void

  // ---- usage workspace (plans) ----
  /** provider metadata (id/name/regions/links/tagline key); no adapter code crosses IPC */
  usageProviders(): Promise<UsageProviderMeta[]>
  usageList(): Promise<UsageAccount[]>
  /** create (empty id) or update; empty/omitted apiKey keeps the stored key */
  usageSave(input: UsageAccountInput): Promise<UsageAccount>
  usageDelete(id: string): Promise<void>
  /** test an unsaved credential; never persists, caches or broadcasts */
  usageTest(
    providerId: string,
    apiKey: string,
    regionId?: string,
    baseUrl?: string,
    userId?: string,
    currency?: string
  ): Promise<UsageResult>
  /** refresh every enabled account; resolves with the full result map */
  usageRefresh(): Promise<Record<string, UsageResult>>
  usageGetState(): Promise<UsageState>
  /**
   * Snapshot history for the given public account keys, trimmed to the trailing
   * `days` (null = the whole retention window, 90 days). The main process maps
   * each current key to its stable account id; unknown keys are ignored.
   */
  usageGetSnapshots(
    accountKeys: string[],
    days: number | null
  ): Promise<Record<string, AccountSnapshot[]>>
  usageSetSettings(partial: Partial<UsageSettings>): Promise<UsageSettings>
  onUsageChanged(cb: (state: UsageState) => void): () => void

  // ---- alert center (P4) ----
  /** current alerts + live unread count; never carries the "new this round" list */
  usageAlertsGetState(): Promise<UsageAlertState>
  /** mark one alert (`id`) or every alert (`'all'`) read */
  usageAlertsRead(target: string | 'all'): Promise<UsageAlertState>
  usageAlertsSettingsGet(): Promise<UsageAlertSettings>
  /** partial patch, deep-merged (channel switches never reset the thresholds) */
  usageAlertsSettingsSet(partial: Partial<UsageAlertSettings>): Promise<UsageAlertSettings>
  onUsageAlertsChanged(cb: (event: UsageAlertChangedEvent) => void): () => void

  // ---- alert push (P4b: nine external channels) ----
  /** public channel state (enabled/configured/display); never credential values */
  usagePushSettingsGet(): Promise<UsagePushSettings>
  /** save a draft; empty fields keep stored values, clearSecrets drops them */
  usagePushSettingsSet(update: PushSettingsUpdate): Promise<UsagePushSettings>
  /** send one test through a configured channel; bypasses cooldown/backoff */
  usagePushTest(channel: PushChannelId): Promise<PushSendResult>
  /** newest-first attempt history (bounded to 30) */
  usagePushLogsGet(): Promise<PushLogEntry[]>
  usagePushLogsClear(): Promise<void>

  // ---- local agent usage (P6: tokscale scan + locally read agents) ----
  /**
   * Last scan's cached payload (drawn on first paint, carries `scannedAt`).
   * `null` until a scan has completed on this machine.
   */
  usageLocalGet(): Promise<TokScanResult | null>
  /**
   * Run one scan in the main process. Overlapping calls share the same
   * in-flight scan; a failure with a cache present resolves with the cached
   * `daily` plus `error` (stale, not empty).
   */
  usageLocalScan(): Promise<TokScanResult>

  // ---- official subscription cards (P7a) ----
  /**
   * Public card settings plus the last known-good snapshot. The snapshot is the
   * paint-first record: a card shows its previous reading while the live probe
   * runs behind it.
   */
  usageSubscriptionsGet(): Promise<{ settings: SubscriptionSettings; snapshot: QuotaSnapshot }>
  /** enable/disable/reorder cards; returns the new public settings */
  usageSubscriptionsSetSettings(
    partial: Partial<Pick<SubscriptionSettings, 'enabled' | 'order'>>
  ): Promise<SubscriptionSettings>
  /**
   * Probe one card. `force` bypasses the in-memory cache; a failure never
   * overwrites the stored good reading.
   */
  usageSubscriptionsProbe(
    cardKey: string,
    force?: boolean
  ): Promise<{ key: string; at: number; result: QuotaOutcome }>
  /**
   * Encrypt and store a manually pasted credential for `opendesign` (a Cookie
   * header) or `alibaba` / `qwen` / `alitoken` (a "copy as cURL" command).
   * The text never comes back out through any public shape.
   */
  usageSubscriptionsSetCredential(
    cardKey: string,
    rawText: string
  ): Promise<{ ok: true } | { ok: false; reason: string }>
  /** Drop one manually pasted credential and its cached reading */
  usageSubscriptionsClearCredential(cardKey: string): Promise<void>

  // ---- new-terminal launcher (CLI detection) ----
  /** probe every launch agent; `force` bypasses the 45s in-process cache */
  detectAgentLaunch(force?: boolean): Promise<AgentLaunchDetection[]>

  // ---- agent configuration (P5: local coding agents' provider setup) ----
  /** read one agent's config; masked previews only, never plaintext credentials */
  agentConfigRead(agent: AgentId): Promise<AgentConfigPayload>
  /** plaintext credential of one provider, fetched only on a reveal click */
  agentConfigReveal(agent: AgentId, providerId: string): Promise<AgentKeyReveal>
  /** create/update a provider; `revision` is the CAS token from the read */
  agentConfigSave(
    agent: AgentId,
    revision: string,
    input: AgentProviderInput
  ): Promise<AgentWriteResult>
  /** delete a provider and every pointer into it */
  agentConfigRemove(
    agent: AgentId,
    revision: string,
    providerId: string
  ): Promise<AgentWriteResult>
  /** ask a provider which models it serves; unsaved form values may override the file */
  agentConfigListModels(
    agent: AgentId,
    providerId: string,
    override?: { baseUrl?: string; apiKey?: string; protocol?: string }
  ): Promise<AgentModelListResult>
  /** one minimal live request through a configured model (costs a few tokens) */
  agentConfigTestModel(
    agent: AgentId,
    providerId: string,
    modelId: string
  ): Promise<AgentModelTestResult>

  // ---- native agent chat (ACP; the main process owns the CLI subprocess) ----
  /** chat capability of every registered agent (cached in main) */
  agentChatCapabilities(): Promise<AgentChatCapability[]>
  /** open a chat, or re-attach to a live one by `chatId`; resolves with the event replay */
  agentChatOpen(options: AgentChatOpenOptions): Promise<AgentChatOpenResult>
  /** start a turn; the reply streams through `onAgentChatEvent` */
  agentChatPrompt(chatId: string, text: string): Promise<AgentChatPromptResult>
  /** cancel the running turn */
  agentChatCancel(chatId: string): Promise<void>
  /** answer a permission card; `null` cancels */
  agentChatPermissionRespond(chatId: string, requestId: string, optionId: string | null): Promise<void>
  /** answer an elicitation question; `null` cancels */
  agentChatQuestionRespond(
    chatId: string,
    requestId: string,
    answers: Record<string, unknown> | null
  ): Promise<void>
  /** switch model / thinking / permission mode for the live session */
  agentChatSetConfig(chatId: string, kind: AgentChatConfigKind, value: string): Promise<AgentChatConfigResult>
  /** close the chat and terminate its subprocess */
  agentChatClose(chatId: string): Promise<void>
  onAgentChatEvent(cb: (envelope: AgentChatEventEnvelope) => void): () => void

  // ---- layout templates ----
  listLayouts(): Promise<LayoutMeta[]>
  getLayout(id: string): Promise<string | null>
  /** json = serialized dockview layout (DockviewApi.toJSON()) */
  saveLayout(meta: LayoutMeta, json: string): Promise<void>
  deleteLayout(id: string): Promise<void>

  // ---- updater (domestic feed first, GitHub fallback) ----
  updateCheck(): Promise<UpdateState>
  /** read the updater's current state without triggering a network check */
  getUpdateState(): Promise<UpdateState>
  updateDownload(): Promise<void>
  /**
   * Install a downloaded update. Resolves with the live-session count that the
   * install interrupts; when sessions are alive and `confirmed` is not true the
   * updater does not quit (the renderer asks first, then calls again).
   */
  updateInstall(confirmed?: boolean): Promise<UpdateInstallResult>
  updateChangelog(): Promise<ReleaseNote[]>
  onUpdateState(cb: (s: UpdateState) => void): () => void

  // ---- session snapshot (restore last layout + per-pane cwd) ----
  getSessionState(): Promise<SessionSnapshot | null>
  saveSessionState(snapshot: SessionSnapshot): Promise<SessionSnapshot | null>
  /** resolve a cd-style argument against the current cwd (platform-aware) */
  resolveCwd(current: string | undefined, arg: string): Promise<string | null>
  /** normalize a shell-reported cwd payload (OSC 7 / OSC 9;9) */
  reportCwd(payload: string): Promise<string | null>
}
