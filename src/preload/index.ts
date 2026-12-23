import { contextBridge, ipcRenderer } from 'electron'
import { Ipc } from '../shared/ipc'
import type { AppSettings } from '../shared/settings'
import type { AppApi } from '../shared/api'
import type { LayoutMeta, PtyCreateOptions, PtyDataEvent, PtyExitEvent, ReleaseNote, SessionSnapshot, UpdateState, ZmodemOfferEvent, ZmodemResponse, ZmodemDoneEvent } from '../shared/ipc'
import type { LockOperationResult, LockPasswordInput, LockSettingsState } from '../shared/ipc'
import type { RuleValidationReport, RuleValidationRequest, RuleValidationState } from '../shared/ipc'
import type {
  HostKeyAction,
  HostKeyPromptEvent,
  SessionOpenOptions,
  SshConnectionInput
} from '../shared/connections'
import type { SysinfoMeta, SysinfoSample } from '../shared/sysinfo'
import type { TransferProgressEvent } from '../shared/sftp'
import type {
  UsageAccountInput,
  UsageAlertChangedEvent,
  UsageAlertSettings,
  UsageSettings,
  UsageState
} from '../shared/usage'
import type { PushChannelId, PushSettingsUpdate } from '../shared/usage/push'
import type { SubscriptionSettings } from '../shared/usage/subscriptionCards'
import type {
  AgentId,
  AgentProviderInput
} from '../shared/usage/agentConfig'
import type {
  AgentChatCapability,
  AgentChatConfigKind,
  AgentChatConfigResult,
  AgentChatEventEnvelope,
  AgentChatOpenOptions,
  AgentChatOpenResult,
  AgentChatPromptResult
} from '../shared/agentChat'

const api: AppApi = {
  appInfo: () => ipcRenderer.invoke(Ipc.APP_INFO),
  appLog: (line: string) => ipcRenderer.send(Ipc.APP_LOG, line),

  createPty: (opts?: PtyCreateOptions) => ipcRenderer.invoke(Ipc.PTY_CREATE, opts),
  openSession: (opts: SessionOpenOptions) => ipcRenderer.invoke(Ipc.SESSION_OPEN, opts),
  getSessionReplay: (id: string) => ipcRenderer.invoke(Ipc.SESSION_REPLAY, id),
  getSessionLiveState: (id: string) => ipcRenderer.invoke(Ipc.SESSION_STATE, id),
  writePty: (id: string, data: string) => ipcRenderer.send(Ipc.PTY_WRITE, id, data),
  resizePty: (id: string, cols: number, rows: number) =>
    ipcRenderer.send(Ipc.PTY_RESIZE, id, cols, rows),
  killPty: (id: string) => ipcRenderer.send(Ipc.PTY_KILL, id),
  onPtyData: (cb: (e: PtyDataEvent) => void) => {
    const listener = (_: unknown, e: PtyDataEvent): void => cb(e)
    ipcRenderer.on(Ipc.PTY_DATA, listener)
    return () => ipcRenderer.removeListener(Ipc.PTY_DATA, listener)
  },
  onPtyExit: (cb: (e: PtyExitEvent) => void) => {
    const listener = (_: unknown, e: PtyExitEvent): void => cb(e)
    ipcRenderer.on(Ipc.PTY_EXIT, listener)
    return () => ipcRenderer.removeListener(Ipc.PTY_EXIT, listener)
  },

  sysinfoStart: (id: string) => ipcRenderer.send(Ipc.SYSINFO_START, id),
  sysinfoStop: (id: string) => ipcRenderer.send(Ipc.SYSINFO_STOP, id),
  onSysinfoMeta: (cb: (e: { id: string; meta: SysinfoMeta }) => void) => {
    const listener = (_: unknown, e: { id: string; meta: SysinfoMeta }): void => cb(e)
    ipcRenderer.on(Ipc.SYSINFO_META, listener)
    return () => ipcRenderer.removeListener(Ipc.SYSINFO_META, listener)
  },
  onSysinfoSample: (cb: (e: { id: string; sample: SysinfoSample }) => void) => {
    const listener = (_: unknown, e: { id: string; sample: SysinfoSample }): void => cb(e)
    ipcRenderer.on(Ipc.SYSINFO_SAMPLE, listener)
    return () => ipcRenderer.removeListener(Ipc.SYSINFO_SAMPLE, listener)
  },

  listRemote: (sessionId: string, dir: string) => ipcRenderer.invoke(Ipc.SFTP_LIST, sessionId, dir),
  mkdirRemote: (sessionId: string, dir: string, name: string) =>
    ipcRenderer.invoke(Ipc.SFTP_MKDIR, sessionId, dir, name),
  renameRemote: (sessionId: string, from: string, to: string) =>
    ipcRenderer.invoke(Ipc.SFTP_RENAME, sessionId, from, to),
  deleteRemote: (sessionId: string, paths: string[]) =>
    ipcRenderer.invoke(Ipc.SFTP_DELETE, sessionId, paths),
  chmodRemote: (sessionId: string, path: string, mode: string) =>
    ipcRenderer.invoke(Ipc.SFTP_CHMOD, sessionId, path, mode),
  chownRemote: (sessionId: string, path: string, uid: number, gid: number) =>
    ipcRenderer.invoke(Ipc.SFTP_CHOWN, sessionId, path, uid, gid),
  uploadRemote: (sessionId: string, localPaths: string[], remoteDir: string) =>
    ipcRenderer.invoke(Ipc.SFTP_UPLOAD, sessionId, localPaths, remoteDir),
  downloadRemote: (sessionId: string, remotePaths: string[], localDir: string) =>
    ipcRenderer.invoke(Ipc.SFTP_DOWNLOAD, sessionId, remotePaths, localDir),
  cancelTransfer: (transferId: string) => ipcRenderer.send(Ipc.TRANSFER_CANCEL, transferId),
  onTransferProgress: (cb: (e: TransferProgressEvent) => void) => {
    const listener = (_: unknown, e: TransferProgressEvent): void => cb(e)
    ipcRenderer.on(Ipc.TRANSFER_PROGRESS, listener)
    return () => ipcRenderer.removeListener(Ipc.TRANSFER_PROGRESS, listener)
  },
  pickFiles: () => ipcRenderer.invoke(Ipc.DIALOG_PICK_FILES),
  pickDirectory: () => ipcRenderer.invoke(Ipc.DIALOG_PICK_DIR),
  pickBackgroundImage: () => ipcRenderer.invoke(Ipc.DIALOG_PICK_BACKGROUND_IMAGE),

  recordCommand: (cmd: string) => ipcRenderer.invoke(Ipc.COMMANDS_RECORD, cmd),
  listHistory: () => ipcRenderer.invoke(Ipc.COMMANDS_HISTORY_LIST),
  clearHistory: () => ipcRenderer.invoke(Ipc.COMMANDS_HISTORY_CLEAR),
  listLibrary: () => ipcRenderer.invoke(Ipc.COMMANDS_LIBRARY_LIST),
  saveLibraryItem: (item) => ipcRenderer.invoke(Ipc.COMMANDS_LIBRARY_SAVE, item),
  deleteLibraryItem: (id: string) => ipcRenderer.invoke(Ipc.COMMANDS_LIBRARY_DELETE, id),
  logStart: (sessionId: string) => ipcRenderer.invoke(Ipc.LOG_START, sessionId),
  logStop: (sessionId: string) => ipcRenderer.invoke(Ipc.LOG_STOP, sessionId),
  listSessionLogs: () => ipcRenderer.invoke(Ipc.LOG_LIST),
  openLogsDir: () => ipcRenderer.send(Ipc.LOG_OPEN_DIR),
  openDirectory: (dir: string) => ipcRenderer.invoke(Ipc.CWD_OPEN, dir),

  listConnections: () => ipcRenderer.invoke(Ipc.CONNECTIONS_LIST),
  saveConnection: (input: SshConnectionInput) => ipcRenderer.invoke(Ipc.CONNECTIONS_SAVE, input),
  deleteConnection: (id: string) => ipcRenderer.invoke(Ipc.CONNECTIONS_DELETE, id),

  onZmodemOffer: (cb: (e: ZmodemOfferEvent) => void) => {
    const listener = (_: unknown, e: ZmodemOfferEvent): void => cb(e)
    ipcRenderer.on(Ipc.ZMODEM_OFFER, listener)
    return () => ipcRenderer.removeListener(Ipc.ZMODEM_OFFER, listener)
  },
  zmodemRespond: (resp: ZmodemResponse) => ipcRenderer.send(Ipc.ZMODEM_RESPOND, resp),
  onZmodemDone: (cb: (e: ZmodemDoneEvent) => void) => {
    const listener = (_: unknown, e: ZmodemDoneEvent): void => cb(e)
    ipcRenderer.on(Ipc.ZMODEM_DONE, listener)
    return () => ipcRenderer.removeListener(Ipc.ZMODEM_DONE, listener)
  },
  onHostKeyPrompt: (cb: (e: HostKeyPromptEvent) => void) => {
    const listener = (_: unknown, e: HostKeyPromptEvent): void => cb(e)
    ipcRenderer.on(Ipc.HOSTKEY_PROMPT, listener)
    return () => ipcRenderer.removeListener(Ipc.HOSTKEY_PROMPT, listener)
  },
  respondHostKey: (promptId: string, action: HostKeyAction) =>
    ipcRenderer.send(Ipc.HOSTKEY_RESPOND, promptId, action),

  getSettings: () => ipcRenderer.invoke(Ipc.SETTINGS_GET),
  saveSettings: (next: Partial<AppSettings>) => ipcRenderer.invoke(Ipc.SETTINGS_SET, next),
  onSettingsChanged: (cb: (s: AppSettings) => void) => {
    const listener = (_: unknown, s: AppSettings): void => cb(s)
    ipcRenderer.on(Ipc.SETTINGS_CHANGED, listener)
    return () => ipcRenderer.removeListener(Ipc.SETTINGS_CHANGED, listener)
  },

  getLockState: () => ipcRenderer.invoke(Ipc.LOCK_STATE_GET),
  setLockPassword: (input: LockPasswordInput) => ipcRenderer.invoke(Ipc.LOCK_SET_PASSWORD, input),
  clearLockPassword: (input: { currentPassword?: string }) =>
    ipcRenderer.invoke(Ipc.LOCK_CLEAR_PASSWORD, input),
  unlockLock: (input: { password?: string }) => ipcRenderer.invoke(Ipc.LOCK_UNLOCK, input),
  lockNow: () => ipcRenderer.invoke(Ipc.LOCK_NOW),
  onLockStateChanged: (cb: (state: LockSettingsState) => void) => {
    const listener = (_: unknown, state: LockSettingsState): void => cb(state)
    ipcRenderer.on(Ipc.LOCK_STATE_CHANGED, listener)
    return () => ipcRenderer.removeListener(Ipc.LOCK_STATE_CHANGED, listener)
  },

  listFonts: () => ipcRenderer.invoke(Ipc.FONTS_LIST),

  usageProviders: () => ipcRenderer.invoke(Ipc.USAGE_PROVIDERS),
  usageList: () => ipcRenderer.invoke(Ipc.USAGE_LIST),
  usageSave: (input: UsageAccountInput) => ipcRenderer.invoke(Ipc.USAGE_SAVE, input),
  usageDelete: (id: string) => ipcRenderer.invoke(Ipc.USAGE_DELETE, id),
  usageTest: (
    providerId: string,
    apiKey: string,
    regionId?: string,
    baseUrl?: string,
    userId?: string,
    currency?: string
  ) => ipcRenderer.invoke(Ipc.USAGE_TEST, providerId, apiKey, regionId, baseUrl, userId, currency),
  usageRefresh: () => ipcRenderer.invoke(Ipc.USAGE_REFRESH),
  usageGetState: () => ipcRenderer.invoke(Ipc.USAGE_GET_STATE),
  usageGetSnapshots: (accountKeys: string[], days: number | null) =>
    ipcRenderer.invoke(Ipc.USAGE_GET_SNAPSHOTS, accountKeys, days),
  usageSetSettings: (partial: Partial<UsageSettings>) =>
    ipcRenderer.invoke(Ipc.USAGE_SET_SETTINGS, partial),
  onUsageChanged: (cb: (state: UsageState) => void) => {
    const listener = (_: unknown, state: UsageState): void => cb(state)
    ipcRenderer.on(Ipc.USAGE_CHANGED, listener)
    return () => ipcRenderer.removeListener(Ipc.USAGE_CHANGED, listener)
  },

  usageAlertsGetState: () => ipcRenderer.invoke(Ipc.USAGE_ALERTS_GET_STATE),
  usageAlertsRead: (target: string | 'all') => ipcRenderer.invoke(Ipc.USAGE_ALERTS_READ, target),
  usageAlertsSettingsGet: () => ipcRenderer.invoke(Ipc.USAGE_ALERTS_SETTINGS_GET),
  usageAlertsSettingsSet: (partial: Partial<UsageAlertSettings>) =>
    ipcRenderer.invoke(Ipc.USAGE_ALERTS_SETTINGS_SET, partial),
  onUsageAlertsChanged: (cb: (event: UsageAlertChangedEvent) => void) => {
    const listener = (_: unknown, event: UsageAlertChangedEvent): void => cb(event)
    ipcRenderer.on(Ipc.USAGE_ALERTS_CHANGED, listener)
    return () => ipcRenderer.removeListener(Ipc.USAGE_ALERTS_CHANGED, listener)
  },

  usagePushSettingsGet: () => ipcRenderer.invoke(Ipc.USAGE_PUSH_SETTINGS_GET),
  usagePushSettingsSet: (update: PushSettingsUpdate) =>
    ipcRenderer.invoke(Ipc.USAGE_PUSH_SETTINGS_SET, update),
  usagePushTest: (channel: PushChannelId) => ipcRenderer.invoke(Ipc.USAGE_PUSH_TEST, channel),
  usagePushLogsGet: () => ipcRenderer.invoke(Ipc.USAGE_PUSH_LOGS_GET),
  usagePushLogsClear: () => ipcRenderer.invoke(Ipc.USAGE_PUSH_LOGS_CLEAR),

  usageLocalGet: () => ipcRenderer.invoke(Ipc.USAGE_LOCAL_GET),
  usageLocalScan: () => ipcRenderer.invoke(Ipc.USAGE_LOCAL_SCAN),

  usageSubscriptionsGet: () => ipcRenderer.invoke(Ipc.USAGE_SUBSCRIPTIONS_GET),
  usageSubscriptionsSetSettings: (
    partial: Partial<Pick<SubscriptionSettings, 'enabled' | 'order'>>
  ) => ipcRenderer.invoke(Ipc.USAGE_SUBSCRIPTIONS_SET_SETTINGS, partial),
  usageSubscriptionsProbe: (cardKey: string, force?: boolean) =>
    ipcRenderer.invoke(Ipc.USAGE_SUBSCRIPTIONS_PROBE, cardKey, force),
  usageSubscriptionsSetCredential: (cardKey: string, rawText: string) =>
    ipcRenderer.invoke(Ipc.USAGE_SUBSCRIPTIONS_SET_CREDENTIAL, cardKey, rawText),
  usageSubscriptionsClearCredential: (cardKey: string) =>
    ipcRenderer.invoke(Ipc.USAGE_SUBSCRIPTIONS_CLEAR_CREDENTIAL, cardKey),

  detectAgentLaunch: (force?: boolean) =>
    ipcRenderer.invoke(Ipc.AGENT_LAUNCH_DETECT, force),

  agentConfigRead: (agent: AgentId) => ipcRenderer.invoke(Ipc.AGENT_CONFIG_READ, agent),
  agentConfigReveal: (agent: AgentId, providerId: string) =>
    ipcRenderer.invoke(Ipc.AGENT_CONFIG_REVEAL, agent, providerId),
  agentConfigSave: (agent: AgentId, revision: string, input: AgentProviderInput) =>
    ipcRenderer.invoke(Ipc.AGENT_CONFIG_SAVE, agent, revision, input),
  agentConfigRemove: (agent: AgentId, revision: string, providerId: string) =>
    ipcRenderer.invoke(Ipc.AGENT_CONFIG_REMOVE, agent, revision, providerId),
  agentConfigListModels: (
    agent: AgentId,
    providerId: string,
    override?: { baseUrl?: string; apiKey?: string; protocol?: string }
  ) => ipcRenderer.invoke(Ipc.AGENT_CONFIG_LIST_MODELS, agent, providerId, override),
  agentConfigTestModel: (agent: AgentId, providerId: string, modelId: string) =>
    ipcRenderer.invoke(Ipc.AGENT_CONFIG_TEST_MODEL, agent, providerId, modelId),

  agentChatCapabilities: (): Promise<AgentChatCapability[]> =>
    ipcRenderer.invoke(Ipc.AGENT_CHAT_CAPABILITIES),
  agentChatOpen: (options: AgentChatOpenOptions): Promise<AgentChatOpenResult> =>
    ipcRenderer.invoke(Ipc.AGENT_CHAT_OPEN, options),
  agentChatPrompt: (chatId: string, text: string): Promise<AgentChatPromptResult> =>
    ipcRenderer.invoke(Ipc.AGENT_CHAT_PROMPT, chatId, text),
  agentChatCancel: (chatId: string): Promise<void> =>
    ipcRenderer.invoke(Ipc.AGENT_CHAT_CANCEL, chatId),
  agentChatPermissionRespond: (
    chatId: string,
    requestId: string,
    optionId: string | null
  ): Promise<void> => ipcRenderer.invoke(Ipc.AGENT_CHAT_PERMISSION_RESPOND, chatId, requestId, optionId),
  agentChatQuestionRespond: (
    chatId: string,
    requestId: string,
    answers: Record<string, unknown> | null
  ): Promise<void> => ipcRenderer.invoke(Ipc.AGENT_CHAT_QUESTION_RESPOND, chatId, requestId, answers),
  agentChatSetConfig: (
    chatId: string,
    kind: AgentChatConfigKind,
    value: string
  ): Promise<AgentChatConfigResult> => ipcRenderer.invoke(Ipc.AGENT_CHAT_SET_CONFIG, chatId, kind, value),
  agentChatClose: (chatId: string): Promise<void> => ipcRenderer.invoke(Ipc.AGENT_CHAT_CLOSE, chatId),
  onAgentChatEvent: (cb: (envelope: AgentChatEventEnvelope) => void) => {
    const listener = (_: unknown, envelope: AgentChatEventEnvelope): void => cb(envelope)
    ipcRenderer.on(Ipc.AGENT_CHAT_EVENT, listener)
    return () => ipcRenderer.removeListener(Ipc.AGENT_CHAT_EVENT, listener)
  },

  validateRules: (request: RuleValidationRequest) => ipcRenderer.invoke(Ipc.RULE_VALIDATE, request),
  getRuleValidationState: () => ipcRenderer.invoke(Ipc.RULE_VALIDATION_STATE_GET),
  onRuleValidationState: (cb: (state: RuleValidationState) => void) => {
    const listener = (_: unknown, state: RuleValidationState): void => cb(state)
    ipcRenderer.on(Ipc.RULE_VALIDATION_STATE, listener)
    return () => ipcRenderer.removeListener(Ipc.RULE_VALIDATION_STATE, listener)
  },

  listLayouts: () => ipcRenderer.invoke(Ipc.LAYOUTS_LIST),
  getLayout: (id: string) => ipcRenderer.invoke(Ipc.LAYOUTS_GET, id),
  saveLayout: (meta: LayoutMeta, json: string) => ipcRenderer.invoke(Ipc.LAYOUTS_SAVE, meta, json),
  deleteLayout: (id: string) => ipcRenderer.invoke(Ipc.LAYOUTS_DELETE, id),

  updateCheck: () => ipcRenderer.invoke(Ipc.UPDATE_CHECK),
  getUpdateState: () => ipcRenderer.invoke(Ipc.UPDATE_STATE_GET),
  updateDownload: () => ipcRenderer.invoke(Ipc.UPDATE_DOWNLOAD),
  updateInstall: (confirmed?: boolean) => ipcRenderer.invoke(Ipc.UPDATE_INSTALL, confirmed),
  updateChangelog: () => ipcRenderer.invoke(Ipc.UPDATE_CHANGELOG),
  onUpdateState: (cb: (s: UpdateState) => void) => {
    const listener = (_: unknown, s: UpdateState): void => cb(s)
    ipcRenderer.on(Ipc.UPDATE_STATE, listener)
    return () => ipcRenderer.removeListener(Ipc.UPDATE_STATE, listener)
  },

  getSessionState: () => ipcRenderer.invoke(Ipc.SESSION_STATE_GET),
  saveSessionState: (snapshot: SessionSnapshot) => ipcRenderer.invoke(Ipc.SESSION_STATE_SET, snapshot),
  resolveCwd: (current: string | undefined, arg: string) => ipcRenderer.invoke(Ipc.CWD_RESOLVE, current, arg),
  reportCwd: (payload: string) => ipcRenderer.invoke(Ipc.CWD_REPORT, payload)
}

contextBridge.exposeInMainWorld('api', api)
