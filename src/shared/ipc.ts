/**
 * IPC channel names + payload contracts shared between main / preload / renderer.
 * DO NOT rename channels or change payload shapes without updating all consumers.
 */

import type { RuleRunState } from './ruleValidation'
import type { LaunchAgentId, LaunchStartup } from './agentLaunch'

/** The host-key prompt's lifetime. The main process stops broadcasting after
 *  this, and the renderer sweeps the queue on the same clock — the two MUST
 *  agree, or the renderer either drops a live prompt or keeps a dead one. */
export const HOST_KEY_PROMPT_TTL_MS = 120_000

export const Ipc = {
  // ---- PTY session lifecycle ----
  // NOTE: since M2 these channels are session-generic: `id` addresses both
  // local pty sessions and ssh sessions; data plane is identical.
  PTY_CREATE: 'pty:create',
  PTY_WRITE: 'pty:write',
  PTY_RESIZE: 'pty:resize',
  PTY_KILL: 'pty:kill',
  /** main -> renderer broadcast: { id, data } */
  PTY_DATA: 'pty:data',
  /** main -> renderer broadcast: { id, exitCode } */
  PTY_EXIT: 'pty:exit',

  // ---- settings ----
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
  /** main -> renderer broadcast after any save */
  SETTINGS_CHANGED: 'settings:changed',

  // ---- rule validation (ReDoS probe gate; the main process owns the Worker) ----
  /** renderer -> main: probe a batch of draft rules (editor / import dialog) */
  RULE_VALIDATE: 'rules:validate',
  /** renderer pulls the validator's aggregate state without waiting for a change */
  RULE_VALIDATION_STATE_GET: 'rules:validationStateGet',
  /** main -> renderer broadcast: RuleValidationState */
  RULE_VALIDATION_STATE: 'rules:validationState',

  // ---- fonts ----
  FONTS_LIST: 'fonts:list',

  // ---- layouts ----
  LAYOUTS_LIST: 'layouts:list',
  LAYOUTS_GET: 'layouts:get',
  LAYOUTS_SAVE: 'layouts:save',
  LAYOUTS_DELETE: 'layouts:delete',

  // ---- sessions (openSession unifies local pty and ssh) ----
  SESSION_OPEN: 'session:open',
  /** main keeps a short replay buffer per session so late subscribers catch up */
  SESSION_REPLAY: 'session:replay',
  /**
   * Compensating query for a missed PTY_EXIT: that broadcast fires exactly once
   * and is never replayed, so a pane bound to a shell that died before it
   * subscribed would wait forever. Distinct from SESSION_STATE_GET/SET, which
   * carry the layout snapshot.
   */
  SESSION_STATE: 'session:state',

  // ---- ssh connections (bookmarks) ----
  CONNECTIONS_LIST: 'connections:list',
  CONNECTIONS_SAVE: 'connections:save',
  CONNECTIONS_DELETE: 'connections:delete',

  // ---- host key verification ----
  /** main -> renderer: needs user decision before connect proceeds */
  HOSTKEY_PROMPT: 'hostkey:prompt',
  HOSTKEY_RESPOND: 'hostkey:respond',

  // ---- sysinfo (M3) ----
  SYSINFO_START: 'sysinfo:start',
  SYSINFO_STOP: 'sysinfo:stop',
  /** main -> renderer broadcast: { id, meta } (once per session) */
  SYSINFO_META: 'sysinfo:meta',
  /** main -> renderer broadcast: { id, sample } (poll interval) */
  SYSINFO_SAMPLE: 'sysinfo:sample',

  // ---- sftp (M4) ----
  SFTP_LIST: 'sftp:list',
  SFTP_MKDIR: 'sftp:mkdir',
  SFTP_RENAME: 'sftp:rename',
  SFTP_DELETE: 'sftp:delete',
  SFTP_CHMOD: 'sftp:chmod',
  SFTP_CHOWN: 'sftp:chown',
  SFTP_UPLOAD: 'sftp:upload',
  SFTP_DOWNLOAD: 'sftp:download',
  TRANSFER_CANCEL: 'transfer:cancel',
  /** main -> renderer broadcast: TransferProgressEvent */
  TRANSFER_PROGRESS: 'transfer:progress',
  DIALOG_PICK_FILES: 'dialog:pickFiles',
  DIALOG_PICK_DIR: 'dialog:pickDirectory',
  /** renderer -> main: native image dialog for the terminal background; grants the background slot only */
  DIALOG_PICK_BACKGROUND_IMAGE: 'dialog:pickBackgroundImage',

  // ---- commands + logs (M5) ----
  COMMANDS_RECORD: 'commands:record',
  COMMANDS_HISTORY_LIST: 'commands:historyList',
  COMMANDS_HISTORY_CLEAR: 'commands:historyClear',
  COMMANDS_LIBRARY_LIST: 'commands:libraryList',
  COMMANDS_LIBRARY_SAVE: 'commands:librarySave',
  COMMANDS_LIBRARY_DELETE: 'commands:libraryDelete',
  LOG_START: 'log:start',
  LOG_STOP: 'log:stop',
  LOG_LIST: 'log:list',
  LOG_OPEN_DIR: 'log:openDir',

  // ---- zmodem (M6: main-process engine, ssh sessions only) ----
  /** main -> renderer: remote ran rz (mode=send) or sz (mode=receive); renderer must ask the user */
  ZMODEM_OFFER: 'zmodem:offer',
  /** renderer -> main: user answered the zmodem offer */
  ZMODEM_RESPOND: 'zmodem:respond',
  /** main -> renderer: zmodem session finished (ok, cancelled or failed) */
  ZMODEM_DONE: 'zmodem:done',

  // ---- misc ----
  APP_INFO: 'app:info',
  /** renderer -> main: append one line to the diagnostic app log (fire-and-forget) */
  APP_LOG: 'app:log',

  // ---- usage workspace (plans: accounts + provider refresh) ----
  /** renderer pulls the provider metadata; adapters stay in the main process */
  USAGE_PROVIDERS: 'usage:providers',
  USAGE_LIST: 'usage:list',
  USAGE_SAVE: 'usage:save',
  USAGE_DELETE: 'usage:delete',
  /** save-before test: no disk write, no cache, no broadcast */
  USAGE_TEST: 'usage:test',
  USAGE_REFRESH: 'usage:refresh',
  USAGE_GET_STATE: 'usage:getState',
  /** renderer asks for snapshot history by CURRENT public account keys */
  USAGE_GET_SNAPSHOTS: 'usage:getSnapshots',
  USAGE_SET_SETTINGS: 'usage:setSettings',
  /** main -> renderer broadcast: UsageState */
  USAGE_CHANGED: 'usage:changed',
  /** Alert center state (alerts + live unread count; never `newAlerts`) */
  USAGE_ALERTS_GET_STATE: 'usage:alerts:getState',
  /** mark one alert (or 'all') read; resolves with the new state */
  USAGE_ALERTS_READ: 'usage:alerts:read',
  USAGE_ALERTS_SETTINGS_GET: 'usage:alerts:settingsGet',
  /** partial alert-settings patch, deep-merged and persisted */
  USAGE_ALERTS_SETTINGS_SET: 'usage:alerts:settingsSet',
  /** main -> renderer broadcast: { alerts, newAlerts } */
  USAGE_ALERTS_CHANGED: 'usage:alerts:changed',
  /** Alert push (P4b): the main process owns every credential and every send */
  USAGE_PUSH_SETTINGS_GET: 'usage:push:settingsGet',
  /** partial channel patch; empty fields keep stored values, clearSecrets drops them */
  USAGE_PUSH_SETTINGS_SET: 'usage:push:settingsSet',
  /** one manual test through a configured channel (bypasses cooldown/backoff) */
  USAGE_PUSH_TEST: 'usage:push:test',
  USAGE_PUSH_LOGS_GET: 'usage:push:logsGet',
  USAGE_PUSH_LOGS_CLEAR: 'usage:push:logsClear',
  /** 本机智能体用量（P6）：读上次扫描的缓存（首屏即画，含 scannedAt） */
  USAGE_LOCAL_GET: 'usage:local:get',
  /** 触发一次主进程扫描；并发调用共享同一个 inflight */
  USAGE_LOCAL_SCAN: 'usage:local:scan',
  /** Official subscription cards (P7): settings + last known-good snapshot */
  USAGE_SUBSCRIPTIONS_GET: 'usage:subscriptions:get',
  /** update `enabled` / `order`; returns the new public settings */
  USAGE_SUBSCRIPTIONS_SET_SETTINGS: 'usage:subscriptions:setSettings',
  /** probe one card (`cardKey`, `force?`); resolves with that card's reading */
  USAGE_SUBSCRIPTIONS_PROBE: 'usage:subscriptions:probe',
  /** encrypt + store a manually pasted credential (cookie / cURL) */
  USAGE_SUBSCRIPTIONS_SET_CREDENTIAL: 'usage:subscriptions:setCredential',
  /** drop one manually pasted credential and its cached reading */
  USAGE_SUBSCRIPTIONS_CLEAR_CREDENTIAL: 'usage:subscriptions:clearCredential',

  // ---- new-terminal launcher (structured startup + CLI detection) ----
  /** renderer -> main: probe every launch agent (force bypasses the cache) */
  AGENT_LAUNCH_DETECT: 'agentLaunch:detect',

  // ---- agent configuration (P5: read/edit the local coding agents' provider setup) ----
  /** renderer -> main: read one agent's config file (never carries plaintext keys) */
  AGENT_CONFIG_READ: 'agentConfig:read',
  /** renderer -> main: plaintext credential of exactly one provider, on demand */
  AGENT_CONFIG_REVEAL: 'agentConfig:reveal',
  /** renderer -> main: create/update a provider, CAS-guarded by `revision` */
  AGENT_CONFIG_SAVE: 'agentConfig:save',
  /** renderer -> main: delete a provider and clear the pointers into it */
  AGENT_CONFIG_REMOVE: 'agentConfig:remove',
  /** renderer -> main: ask a provider which models it serves (live request) */
  AGENT_CONFIG_LIST_MODELS: 'agentConfig:listModels',
  /** renderer -> main: one minimal live request through a configured model */
  AGENT_CONFIG_TEST_MODEL: 'agentConfig:testModel',

  // ---- native agent chat (ACP over stdio; the main process owns the CLI subprocess) ----
  /** renderer -> main: chat capability per registered agent */
  AGENT_CHAT_CAPABILITIES: 'agentChat:capabilities',
  /** renderer -> main: open (or re-attach to) one chat; idempotent by `chatId` */
  AGENT_CHAT_OPEN: 'agentChat:open',
  AGENT_CHAT_PROMPT: 'agentChat:prompt',
  AGENT_CHAT_CANCEL: 'agentChat:cancel',
  AGENT_CHAT_PERMISSION_RESPOND: 'agentChat:permissionRespond',
  AGENT_CHAT_QUESTION_RESPOND: 'agentChat:questionRespond',
  AGENT_CHAT_SET_CONFIG: 'agentChat:setConfig',
  AGENT_CHAT_CLOSE: 'agentChat:close',
  /** main -> renderer broadcast: AgentChatEventEnvelope */
  AGENT_CHAT_EVENT: 'agentChat:event',

  // ---- updater (check/download/install + state broadcast) ----
  UPDATE_CHECK: 'update:check',
  UPDATE_DOWNLOAD: 'update:download',
  UPDATE_INSTALL: 'update:install',
  UPDATE_CHANGELOG: 'update:changelog',
  /** renderer pulls the current updater state without triggering a check */
  UPDATE_STATE_GET: 'update:stateGet',
  /** main -> renderer broadcast: UpdateState */
  UPDATE_STATE: 'update:state',

  // ---- session snapshot (last layout + per-pane cwd) ----
  SESSION_STATE_GET: 'session:stateGet',
  SESSION_STATE_SET: 'session:stateSet',
  /** resolve a cd-style argument against the current cwd, platform-aware */
  CWD_RESOLVE: 'session:cwdResolve',
  /** normalize a cwd reported by the shell (OSC 7 / OSC 9;9) */
  CWD_REPORT: 'session:cwdReport',
  /** open a local directory in the OS file manager (terminal toolbar) */
  CWD_OPEN: 'session:cwdOpen',

  // ---- lock screen (main-window overlay; the main process owns the state) ----
  /** renderer pulls the current lock state without changing it */
  LOCK_STATE_GET: 'lock:stateGet',
  /** set or replace the password; an existing one must be verified first */
  LOCK_SET_PASSWORD: 'lock:setPassword',
  /** remove the password; the existing one must be verified first */
  LOCK_CLEAR_PASSWORD: 'lock:clearPassword',
  LOCK_UNLOCK: 'lock:unlock',
  LOCK_NOW: 'lock:now',
  /** main -> renderer broadcast: LockSettingsState */
  LOCK_STATE_CHANGED: 'lock:state'
} as const

/**
 * The lock state the renderer sees. Deliberately free of salt, hash and
 * password: the stored verifier never leaves the main process.
 */
export interface LockSettingsState {
  /** a password is set, so the lock can engage at all */
  configured: boolean
  enabled: boolean
  autoLockMinutes: number
  lockAtStartup: boolean
  locked: boolean
  /** remaining lockout in ms; absent while no cooldown is running */
  cooldownMs?: number
}

/** Passwords travel one way only: in. Neither field is ever echoed back. */
export interface LockPasswordInput {
  /** required when a password is already set (replace / clear) */
  currentPassword?: string
  /** required when setting or replacing */
  newPassword?: string
}

export type LockOperationError =
  /** the offered new password is unusable (empty, too short, too long) */
  | 'invalid-password'
  /** the offered current password does not match */
  | 'wrong-password'
  /** too many failed attempts: retry after state.cooldownMs */
  | 'cooldown'
  /** the verifier could not be written to disk */
  | 'save-failed'

export interface LockOperationResult {
  ok: boolean
  state: LockSettingsState
  error?: LockOperationError
}

export type AgentLaunchState = 'installed' | 'not-installed' | 'unknown'

export interface AgentLaunchDetection {
  id: LaunchAgentId
  state: AgentLaunchState
  /** absolute path of the resolved executable when state is 'installed' */
  commandPath?: string
  /** single-line, sanitized probe failure when state is 'unknown' */
  error?: string
}

/** Structured startup request: executable + argv only, never a raw shell line. */
export interface PtyStartup extends LaunchStartup {
  agentId?: LaunchAgentId
  model?: string
  effort?: string
}

export interface PtyCreateOptions {
  cwd?: string
  /** executable; omit for platform default shell */
  shell?: string
  /** extra argv for the shell (shell-integration adapters use this) */
  shellArgs?: string[]
  env?: Record<string, string>
  /** typed into the spawned shell once the PTY is registered */
  startup?: PtyStartup
}

export interface PtyCreateResult {
  id: string
  shell: string
  cwd: string
}

/** One dockview panel as remembered between runs. */
export interface SessionPanelState {
  panelId: string
  title: string
  /** `chat` = native agent chat pane; its session is re-opened from the layout params */
  kind: 'local' | 'ssh' | 'chat'
  /** last known working directory (local panels; also recorded for ssh panes
   *  so a reconnected pane starts somewhere sensible) */
  cwd?: string
  /** ssh only: bookmark to offer a reconnect for */
  connectionId?: string
  hostLabel?: string
}

/**
 * The automatic "pick up where you left off" snapshot: the dockview layouts
 * plus a per-panel record. Distinct from the user-managed layout templates.
 */
export interface SessionSnapshot {
  version: 1
  savedAt: number
  /** Which workspace the user was in. `usage` (plans) has no dockview layout. */
  mode: 'terminal' | 'ssh' | 'usage'
  layouts: { terminal?: unknown; ssh?: unknown }
  panels: SessionPanelState[]
  /** newest cwd among local panes — seeds brand-new terminals */
  lastLocalCwd?: string
}

export interface PtyDataEvent {
  id: string
  data: string
}

export interface PtyExitEvent {
  id: string
  exitCode: number | null
}

/** Answer to SESSION_STATE: what the main process still knows about a session. */
export interface SessionStateResult {
  /** the session is alive and still accepts data */
  exists: boolean
  /** the session exited; `exitCode` then carries the status it died with */
  exited: boolean
  /** null unless `exited`; also null when the transport closes without a status */
  exitCode: number | null
}

export interface AppInfo {
  platform: NodeJS.Platform | string
  appVersion: string
  homeDir: string
  /**
   * The environment fingerprint the rule-validation gate compares proofs
   * against (`shared/ruleValidation.ts`). The renderer cannot read the app,
   * Electron and V8 versions itself, so it is handed the exact string the main
   * process installed rather than deriving a second one that could differ.
   */
  runtimeKey: string
}

// ---- rule validation (ReDoS probe gate) ----
/** Which rule family a batch belongs to: it decides the flags probed under. */
export type RuleValidationKind = 'highlight' | 'link'

/**
 * One draft rule to probe. `id` is the caller's own handle, echoed back in the
 * report — the validator knows nothing about rule storage.
 */
export interface RuleValidationRequestItem {
  id: string
  pattern: string
  /** highlight rules only: link rules always compile with `g` */
  caseInsensitive?: boolean
  lineAnchor?: boolean
}

export interface RuleValidationRequest {
  kind: RuleValidationKind
  items: RuleValidationRequestItem[]
}

/** One rule's standing after a batch. */
export interface RuleValidationOutcome {
  id: string
  /** `builtin` = a factory preset, exempt from probing; `pending` = no verdict */
  state: RuleRunState
  /** slowest probe in ms, when a run actually completed */
  ms?: number
}

export interface RuleValidationReport {
  /** the fingerprint the verdicts belong to; `''` when nothing was installed */
  runtime: string
  probeVersion: number
  /**
   * false = a worker creation was ATTEMPTED and failed (or the factory is
   * missing), so every non-builtin rule is pending. Not merely "no worker has
   * been needed yet": a default install with no custom rules reports `true`.
   */
  workerAvailable: boolean
  /** the request carried more items than one batch accepts; the tail was dropped */
  truncated: boolean
  results: RuleValidationOutcome[]
}

/**
 * What the validator is doing overall — the settings page shows a warning from
 * this rather than from a per-rule verdict, because "no worker could be built"
 * is a state of the whole feature. `workerAvailable` is deliberately not
 * "has a worker been started": the pool is lazy, and reporting the normal
 * no-custom-rules install as unavailable would be a false alarm.
 */
export interface RuleValidationState {
  runtime: string
  probeVersion: number
  workerAvailable: boolean
  /** rules waiting for a verdict (no proof, or a proof from another environment) */
  pending: number
  /** rules the validator quarantined: kept for editing, never executed */
  quarantined: number
}

// ---- updater ----
export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'latest'
  | 'downloading'
  | 'downloaded'
  | 'error'
  /** dev builds have no update channel */
  | 'dev'

export interface UpdateState {
  status: UpdateStatus
  /** running app version */
  currentVersion: string
  /** newer version when available/downloading/downloaded */
  version?: string
  /** 0-100 while downloading */
  percent?: number
  error?: string
  /** which feed served the last check: domestic Gitea first, GitHub fallback */
  feed?: 'gitea' | 'github'
  /** the check that produced this state was started by the periodic timer */
  scheduled?: boolean
  /** the in-flight/completed download was started by the auto-download setting */
  auto?: boolean
}

export interface UpdateInstallResult {
  /** live local + SSH sessions that installing would terminate */
  liveSessions: number
}

export interface ReleaseNote {
  version: string
  date: string
  body: string
}

export interface LayoutMeta {
  id: string
  name: string
  createdAt: number
}

export interface SessionOpenResult {
  id: string
}

export interface HostKeyResponse {
  promptId: string
  action: 'accept' | 'reject'
}

// ---- zmodem (M6) ----
/** 'send' = remote ran `rz`, we upload files; 'receive' = remote ran `sz`, we download */
export interface ZmodemOfferEvent {
  id: string
  mode: 'send' | 'receive'
}

export interface ZmodemResponse {
  id: string
  cancelled: boolean
  /** local files to upload (mode=send) */
  paths?: string[]
  /** local directory to save into (mode=receive) */
  dir?: string
}

export interface ZmodemDoneEvent {
  id: string
  ok: boolean
  /** human-readable failure reason when ok=false */
  message?: string
}
