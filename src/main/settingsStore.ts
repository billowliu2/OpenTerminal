import { app, ipcMain, powerSaveBlocker } from 'electron'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { Ipc } from '../shared/ipc'
import { contrastFloor } from '../shared/contrastFloor'
import {
  DEFAULT_HIGHLIGHT_RULES,
  DEFAULT_SETTINGS,
  clampFontSetting,
  FONT_LIMITS,
  pickCursorInactiveStyle,
  pickCursorStyle,
  pickRendererMode,
  isHighlightCategory,
  isLockAutoDelay,
  isUpdateCheckInterval,
  highlightModeOf,
  lockAutoDelayOf,
  type AppSettings,
  type HighlightRule,
  type LinkRule,
  type LockSettings,
  type SystemSettings,
  type TerminalSettings
} from '../shared/settings'
import { DEFAULT_DARK, type TerminalTheme, type ThemeColors } from '../shared/theme'
import { DEFAULT_LANGUAGE, isLanguage, setLanguage } from '../shared/i18n'
import { sanitizeProfiles } from '../shared/highlightProfiles'
import { sanitizeLinkRules } from '../shared/linkRules'
import { PROBE_VERSION } from '../shared/redosProbes'
import {
  LINK_RULE_FLAGS,
  MAX_PATTERN_LEN,
  highlightFlags,
  normalizeRuleValidation,
  sanitizeRuleValidation,
  type RuleValidation
} from '../shared/ruleValidation'
import { broadcast } from './broadcast'
import { writeJson } from './store'
import { installRuleRuntime } from './ruleRuntime'
import { applyGlobalShortcut } from './globalShortcuts'
import { readBackgroundSource } from './localPathGrants'
import { applyWindowChrome } from './windowChrome'
import { appLog, setAppLogEnabled } from './appLog'

// The fingerprint every stored proof is normalized against (see
// `normalizeRuleValidation`) has to be installed before the first load — and
// loadSettings runs from many entry points (IPC, tray, lock controller). Doing
// it here makes that an import guarantee rather than a startup ordering rule no
// compiler checks.
installRuleRuntime()

const settingsPath = (): string => join(app.getPath('userData'), 'settings.json')

/**
 * Snapshot of the shared system defaults, derived rather than retyped so the two
 * cannot drift (a hand-written copy once shipped closeAction 'ask', which made a
 * fresh install prompt on close while the docs and UI promised the tray).
 */
const DEFAULT_SYSTEM: SystemSettings = { ...DEFAULT_SETTINGS.system }

const TERMINAL_KEYS = new Set(Object.keys(DEFAULT_SETTINGS.terminal) as (keyof TerminalSettings)[])

/** Load-time warnings (bad terminal keys, repaired/dropped rules). Surfaced via
 *  reportWarnings() so a hand-edited or migrated settings.json leaves a trace
 *  instead of silently losing data. */
type Warnings = string[]

/** Fallback colour for a rule whose own colour is unusable. */
const DEFAULT_RULE_COLOR = '#e3b341'

/** Repair one persisted rule instead of dropping it. Shape problems with an
 *  obvious fix (priority as "5", enabled as 1/0, a missing fg colour) are
 *  corrected; only entries that cannot be a rule at all are skipped. Unknown
 *  extra fields are preserved so newer/older schemas survive a round trip —
 *  with one exception: `validation` is internal metadata, so it is rebuilt
 *  from its known fields (`sanitizeRuleValidation`) rather than copied. */
function coerceRule(value: unknown, index: number, warnings: Warnings): HighlightRule | null {
  if (value === null || typeof value !== 'object') {
    warnings.push(`highlightRules[${index}]: not an object — skipped`)
    return null
  }
  const rule = value as Record<string, unknown>
  if (typeof rule.id !== 'string' || typeof rule.pattern !== 'string') {
    warnings.push(`highlightRules[${index}]: missing id/pattern — skipped`)
    return null
  }
  // The engine drops anything over this bound anyway; refusing it here makes
  // the paste leave a trace instead of vanishing at compile time.
  if (rule.pattern.length > MAX_PATTERN_LEN) {
    warnings.push(`highlightRules[${index}]: pattern too long — skipped`)
    return null
  }

  let enabled = true
  if (typeof rule.enabled === 'boolean') enabled = rule.enabled
  else if (rule.enabled === 1 || rule.enabled === 0) {
    enabled = rule.enabled === 1
    warnings.push(`highlightRules[${index}].enabled repaired: ${String(rule.enabled)} → ${enabled}`)
  } else if (rule.enabled !== undefined) {
    warnings.push(`highlightRules[${index}].enabled repaired → true`)
  }

  const rawPriority = typeof rule.priority === 'number' ? rule.priority : Number(rule.priority)
  let priority = 10
  if (Number.isFinite(rawPriority)) {
    priority = Math.min(100, Math.max(1, Math.round(rawPriority)))
    if (priority !== rule.priority) {
      warnings.push(`highlightRules[${index}].priority repaired: ${String(rule.priority)} → ${priority}`)
    }
  } else {
    warnings.push(`highlightRules[${index}].priority repaired → ${priority}`)
  }

  const color: { fg: string; bg?: string } = { fg: DEFAULT_RULE_COLOR }
  if (rule.color !== null && typeof rule.color === 'object') {
    const candidate = rule.color as Record<string, unknown>
    if (typeof candidate.fg === 'string' && candidate.fg !== '') color.fg = candidate.fg
    else warnings.push(`highlightRules[${index}].color.fg repaired → ${DEFAULT_RULE_COLOR}`)
    if (typeof candidate.bg === 'string' && candidate.bg !== '') color.bg = candidate.bg
  } else {
    warnings.push(`highlightRules[${index}].color repaired → ${DEFAULT_RULE_COLOR}`)
  }

  if (rule.caseInsensitive !== undefined && typeof rule.caseInsensitive !== 'boolean') {
    warnings.push(`highlightRules[${index}].caseInsensitive ignored (not a boolean)`)
  }
  if (rule.lineAnchor !== undefined && typeof rule.lineAnchor !== 'boolean') {
    warnings.push(`highlightRules[${index}].lineAnchor ignored (not a boolean)`)
  }
  if (rule.notify !== undefined && typeof rule.notify !== 'boolean') {
    warnings.push(`highlightRules[${index}].notify ignored (not a boolean)`)
  }
  if (rule.basic !== undefined && typeof rule.basic !== 'boolean') {
    warnings.push(`highlightRules[${index}].basic ignored (not a boolean)`)
  }
  if (rule.category !== undefined && !isHighlightCategory(rule.category)) {
    warnings.push(`highlightRules[${index}].category ignored (unknown value)`)
  }

  // Value bands are repaired one entry at a time: a band without a usable min or
  // colour is dropped, and what survives is sorted so the engine can walk it.
  let bands: { min: number; fg: string }[] | undefined
  if (rule.bands !== undefined) {
    if (Array.isArray(rule.bands)) {
      const kept: { min: number; fg: string }[] = []
      rule.bands.forEach((entry, bandIndex) => {
        const band = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>) : null
        const min = typeof band?.min === 'number' ? band.min : Number(band?.min)
        const fg = typeof band?.fg === 'string' ? band.fg.trim() : ''
        if (band === null || !Number.isFinite(min) || !/^#[0-9a-fA-F]{3}$|^#[0-9a-fA-F]{6}$/.test(fg)) {
          warnings.push(`highlightRules[${index}].bands[${bandIndex}]: unusable — skipped`)
          return
        }
        kept.push({ min, fg })
      })
      kept.sort((a, b) => a.min - b.min)
      if (kept.length > 0) bands = kept
    } else {
      warnings.push(`highlightRules[${index}].bands ignored (not an array)`)
    }
  }

  // The proof is internal metadata, so only its SHAPE is checked here: a
  // hand-edited settings.json (or a record written by an older schema) can
  // carry anything under `validation`, and a malformed record must not be
  // carried into the next save. Whether a well-formed record still matches the
  // rule's pattern, its flags, the current probe version and the current
  // runtime is decided right here rather than left to the gate: a proof from
  // another app build or another corpus is rewritten to `pending`, so neither
  // the file nor the renderer ever carries a `passed` verdict that no longer
  // applies. The renderer would fail closed on it anyway — this keeps the
  // stored data honest about it too.
  const { validation: rawValidation, ...rest } = rule
  const sanitized = sanitizeRuleValidation(rawValidation)
  if (rawValidation !== undefined && sanitized === undefined) {
    warnings.push(`highlightRules[${index}].validation: malformed — dropped`)
  }
  const validation = normalizeRuleValidation(
    sanitized,
    rule.pattern,
    highlightFlags(rule.caseInsensitive === true, rule.lineAnchor === true),
    PROBE_VERSION
  )

  return {
    ...rest,
    ...(validation ? { validation } : {}),
    id: rule.id,
    pattern: rule.pattern,
    enabled,
    priority,
    color,
    bands,
    // `undefined` rather than `false` so the flag stays absent unless it is on.
    caseInsensitive: rule.caseInsensitive === true ? true : undefined,
    lineAnchor: rule.lineAnchor === true ? true : undefined,
    notify: rule.notify === true ? true : undefined,
    basic: rule.basic === true ? true : undefined,
    category: isHighlightCategory(rule.category) ? rule.category : undefined,
    note: typeof rule.note === 'string' ? rule.note : undefined
  } as HighlightRule
}

/**
 * Preset patterns shipped by earlier versions, keyed by rule id. A built-in rule
 * whose pattern is still one of these was never edited by the user, so the
 * load-time refresh below may swap in the current preset for it.
 *
 * MAINTENANCE RULE: whenever a built-in preset's pattern changes, the pattern it
 * replaces MUST be appended here in the same change — an unregistered old
 * pattern means every install that shipped it keeps the stale pattern forever
 * (the refresh only upgrades patterns it recognizes). The entries below are the
 * complete set of historically changed presets, extracted from git history.
 */
const LEGACY_BUILTIN_PATTERNS: Record<string, string[]> = {
  perm: ['^[-dlbcps][rwxstST-]{9}'],
  okstate: ['\\b(SUCCESS|PASS|OK|DONE|PASSED)\\b'],
  badstate: ['\\b(FAILED|ERROR|FAIL|FATAL|WARN|WARNING|DENIED)\\b'],
  // v0.x preset, widened in 237265e (ftp/www alternation)
  url: ['https?://[^\\s]+']
}

/** Built-in ids of the preset set as it stood before `warnstate`/`danger` existed. */
const LEGACY_BUILTIN_IDS = [
  'perm',
  'path',
  'shellkw',
  'okstate',
  'badstate',
  'quoted',
  'envvar',
  'ipv4',
  'datetime',
  'numbers',
  'url'
]

/**
 * Carry an older install's preset rules onto the current ones.
 *
 * An upgrade must not throw the user's own work away, so both steps are guarded:
 *  - a built-in rule still holding a shipped pattern is refreshed in place; the
 *    pattern and case flag come from the preset, while id, colour, priority,
 *    note and the enabled switch stay exactly as the user left them;
 *  - preset rules that did not exist yet are appended only while the stored set
 *    is still exactly the older preset set (nothing deleted, nothing added) —
 *    the moment the list is the user's own, a rule they removed stays removed.
 * Both steps are idempotent: a refreshed pattern no longer matches a legacy one,
 * and an upgraded set never matches the older preset id list again.
 */
function refreshBuiltinRules(rules: HighlightRule[], warnings: Warnings): HighlightRule[] {
  const presets = new Map(DEFAULT_HIGHLIGHT_RULES.map((rule) => [rule.id, rule]))
  let changed = false
  const refreshed = rules.map((rule) => {
    const legacy = LEGACY_BUILTIN_PATTERNS[rule.id]
    const preset = presets.get(rule.id)
    if (!legacy || preset === undefined || rule.builtin !== true || !legacy.includes(rule.pattern)) {
      return rule
    }
    changed = true
    warnings.push(`highlightRules.${rule.id}: preset pattern updated`)
    // The preset's own tags come along with the pattern. `basic` and
    // `category` were introduced by the same commit that changed these
    // patterns, so an install older than that carries neither: refreshing the
    // pattern alone left the rule out of the `basic` highlight mode and out
    // of the category grouping in the settings page. A tag the preset does not
    // define is left alone — that is the user's own marking of a rule.
    return {
      ...rule,
      pattern: preset.pattern,
      caseInsensitive: preset.caseInsensitive,
      ...(preset.basic === true ? { basic: true } : {}),
      ...(preset.category !== undefined ? { category: preset.category } : {})
    }
  })

  // Presets added since are appended only while the stored set is *exactly* the
  // older preset set. Anything else — a rule deleted, one added by hand — means
  // the set is the user's, and a preset they threw away must not come back on
  // every load.
  const present = refreshed.map((rule) => rule.id)
  const pristine =
    present.length === LEGACY_BUILTIN_IDS.length &&
    LEGACY_BUILTIN_IDS.every((id) => present.includes(id))
  if (!pristine) return changed ? refreshed : rules
  const missing = DEFAULT_HIGHLIGHT_RULES.filter((rule) => !present.includes(rule.id))
  if (missing.length === 0) return changed ? refreshed : rules
  for (const rule of missing) warnings.push(`highlightRules.${rule.id}: new built-in rule added`)
  return [...refreshed, ...missing.map((rule) => ({ ...rule }))].sort((a, b) => a.priority - b.priority)
}

/**
 * Fresh copies of the preset rules for a caller that may mutate what it gets
 * back. Handing out the module-level array (or its objects) would let one
 * store's edit leak into every later load in the process.
 */
function copyDefaultRules(): HighlightRule[] {
  return DEFAULT_HIGHLIGHT_RULES.map((rule) => ({ ...rule }))
}

function sanitizeRules(value: unknown, warnings: Warnings): HighlightRule[] {
  // An explicit empty array is a valid choice ("no highlighting"); only
  // malformed data falls back to the built-in rules. Returning the defaults for
  // [] made deleting the last rule look like it silently failed.
  if (!Array.isArray(value)) {
    warnings.push('highlightRules: not an array — built-in rules restored')
    return copyDefaultRules()
  }
  const rules: HighlightRule[] = []
  value.forEach((entry, index) => {
    const rule = coerceRule(entry, index, warnings)
    if (rule) rules.push(rule)
  })
  return refreshBuiltinRules(rules, warnings)
}

const THEME_COLOR_KEYS = Object.keys(DEFAULT_DARK.colors) as (keyof ThemeColors)[]

/**
 * Validate custom themes, repairing colours instead of dropping the theme.
 *
 * These reach `getThemeById`, which does a bare `.find()` over the list and
 * hands the result to xterm *and* to the window/title-bar colours — an entry
 * without an id or without colours used to throw inside `whenReady`, i.e. before
 * the tray and updater were wired, leaving a windowless process holding the
 * single-instance lock. Every colour missing from the stored entry is filled
 * from the built-in dark theme so a theme is always complete.
 */
function sanitizeThemes(value: unknown, warnings: Warnings): TerminalTheme[] {
  if (!Array.isArray(value)) return []
  const themes: TerminalTheme[] = []
  value.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object') {
      warnings.push(`customThemes[${index}]: not an object — skipped`)
      return
    }
    const theme = entry as Record<string, unknown>
    if (typeof theme.id !== 'string' || theme.id === '' || typeof theme.name !== 'string') {
      warnings.push(`customThemes[${index}]: missing id/name — skipped`)
      return
    }
    if (theme.colors === null || typeof theme.colors !== 'object') {
      warnings.push(`customThemes[${index}].colors repaired → built-in dark palette`)
    }
    const candidate =
      theme.colors !== null && typeof theme.colors === 'object'
        ? (theme.colors as Record<string, unknown>)
        : null
    const colors: ThemeColors = { ...DEFAULT_DARK.colors }
    const target = colors as unknown as Record<string, string>
    const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
    for (const key of THEME_COLOR_KEYS) {
      const color = candidate?.[key]
      // Only well-formed hex colours survive: xterm would render anything else
      // as black, and the theme editor's native colour input needs #rrggbb.
      if (typeof color === 'string' && HEX_COLOR.test(color.trim())) {
        target[key] = color.trim()
      } else if (color !== undefined) {
        warnings.push(`customThemes[${index}].colors.${key}: not a hex color — repaired`)
      }
    }
    themes.push({
      ...theme,
      id: theme.id,
      name: theme.name,
      builtin: theme.builtin === true,
      colors
    } as TerminalTheme)
  })
  return themes
}

/**
 * Sanitize the lock block. Every field is forced to its type, so a partial
 * patch, a hand-edited file or a config written before the block existed all
 * land on the defaults; the delay must be one of the offered steps, because an
 * arbitrary number here would silently change the idle-lock schedule.
 */
function sanitizeLock(value: unknown, errors: string[]): LockSettings {
  const candidate =
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  if (candidate.autoLockMinutes !== undefined && !isLockAutoDelay(candidate.autoLockMinutes)) {
    errors.push('lock.autoLockMinutes')
  }
  return {
    enabled: candidate.enabled === true,
    autoLockMinutes: lockAutoDelayOf(candidate.autoLockMinutes),
    lockAtStartup: candidate.lockAtStartup === true
  }
}

/** Finite number in [min, max], otherwise the shipped default (clamped too). */
function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(max, Math.max(min, n))
}

function deepMerge(raw: unknown): { settings: AppSettings; errors: string[] } {
  const errors: string[] = []
  const lock = sanitizeLock(
    raw !== null && typeof raw === 'object' ? (raw as { lock?: unknown }).lock : undefined,
    errors
  )
  let terminal: TerminalSettings = { ...DEFAULT_SETTINGS.terminal }
  let customThemes: unknown = DEFAULT_SETTINGS.customThemes
  let highlightRules: unknown = DEFAULT_HIGHLIGHT_RULES
  let highlightProfiles: unknown = []
  let linkRules: unknown = []

  if (raw !== null && typeof raw === 'object') {
    const packageSettings = raw as {
      terminal?: unknown
      customThemes?: unknown
      highlightRules?: unknown
      highlightProfiles?: unknown
      linkRules?: unknown
    }
    if (packageSettings.terminal !== null && typeof packageSettings.terminal === 'object') {
      const candidate = packageSettings.terminal as Record<string, unknown>
      const merged: Record<string, unknown> = { ...terminal }
      for (const key of TERMINAL_KEYS) {
        const keyType = typeof DEFAULT_SETTINGS.terminal[key]
        if (candidate[key] !== undefined && typeof candidate[key] === keyType) {
          merged[key] = candidate[key]
        } else if (candidate[key] !== undefined) {
          errors.push(`terminal.${key}`)
        }
      }
      terminal = merged as unknown as TerminalSettings
      // The accent colour reaches setProperty('--tab-accent', …) and antd's
      // ColorPicker. It is the one colour-bearing terminal setting with no
      // format check, so a hand-edited "not-a-color" became an invalid CSS
      // value and a broken picker.
      if (!/^#[0-9a-f]{6}$/i.test(terminal.tabAccentColor)) {
        errors.push('terminal.tabAccentColor')
        terminal.tabAccentColor = DEFAULT_SETTINGS.terminal.tabAccentColor
      }
      // A bad value in any of these is FATAL rather than cosmetic: xterm's
      // `term.options.x = v` setter (the settings hot-update path) throws with
      // no try/catch, and the throw unmounts the whole dockview pane. The cursor
      // option is swallowed during construction while still blowing up on
      // hot-update, so the pane's "retry" button re-crashes forever — a hand-
      // edited or legacy value must therefore be repaired here, on load.
      terminal.lineHeight = clampFontSetting('lineHeight', terminal.lineHeight, DEFAULT_SETTINGS.terminal.lineHeight)
      terminal.fontSize = clampFontSetting('fontSize', terminal.fontSize, DEFAULT_SETTINGS.terminal.fontSize)
      terminal.letterSpacing = clampFontSetting(
        'letterSpacing',
        terminal.letterSpacing,
        DEFAULT_SETTINGS.terminal.letterSpacing
      )
      terminal.scrollback = clampFontSetting('scrollback', terminal.scrollback, DEFAULT_SETTINGS.terminal.scrollback)
      terminal.minimumContrastRatio = contrastFloor(
        terminal.minimumContrastRatio,
        false
      )
      terminal.cursorStyle = pickCursorStyle(terminal.cursorStyle, DEFAULT_SETTINGS.terminal.cursorStyle)
      terminal.cursorInactiveStyle = pickCursorInactiveStyle(
        terminal.cursorInactiveStyle,
        DEFAULT_SETTINGS.terminal.cursorInactiveStyle
      )
      terminal.rendererMode = pickRendererMode(terminal.rendererMode, DEFAULT_SETTINGS.terminal.rendererMode)
      // These two feed antd Sliders (10..100 / 0..90). A hand-edited value
      // outside the band used to render past the track; repair on load like
      // the font numerics above, with the shipped default for junk numbers.
      terminal.backgroundImageOpacity = clampNumber(
        terminal.backgroundImageOpacity,
        DEFAULT_SETTINGS.terminal.backgroundImageOpacity,
        10,
        100
      )
      terminal.backgroundImageDim = clampNumber(
        terminal.backgroundImageDim,
        DEFAULT_SETTINGS.terminal.backgroundImageDim,
        0,
        90
      )
      terminal.highlightMode = highlightModeOf(terminal.highlightMode)
    }
    if (Array.isArray(packageSettings.customThemes)) {
      customThemes = packageSettings.customThemes
    }
    if (packageSettings.highlightRules !== undefined) {
      highlightRules = packageSettings.highlightRules
    }
    if (packageSettings.highlightProfiles !== undefined) {
      highlightProfiles = packageSettings.highlightProfiles
    }
    if (packageSettings.linkRules !== undefined) {
      linkRules = packageSettings.linkRules
    }
  }

  let system: unknown = { ...DEFAULT_SYSTEM }
  if (raw !== null && typeof raw === 'object') {
    const sys = (raw as { system?: unknown }).system
    if (sys !== null && typeof sys === 'object') {
      const candidate = sys as Record<string, unknown>
      const globalShowHide =
        typeof candidate.globalShowHide === 'string' ? candidate.globalShowHide : ''
      const closeAction =
        candidate.closeAction === 'tray' ||
        candidate.closeAction === 'exit' ||
        candidate.closeAction === 'ask'
          ? candidate.closeAction
          : 'tray'
      system = {
        launchAtLogin: candidate.launchAtLogin === true,
        preventSleep: candidate.preventSleep === true,
        globalShowHide,
        closeAction,
        autoCheckUpdate: candidate.autoCheckUpdate !== false,
        // The interval is a whitelist (UPDATE_CHECK_INTERVALS): an arbitrary
        // number here would silently rewrite how often we hit the update feed.
        updateCheckIntervalHours: isUpdateCheckInterval(candidate.updateCheckIntervalHours)
          ? candidate.updateCheckIntervalHours
          : DEFAULT_SYSTEM.updateCheckIntervalHours,
        // Default on for new and older configs, but preserve an explicit opt-out.
        autoDownloadUpdate: candidate.autoDownloadUpdate !== false,
        // Both default on/off as in DEFAULT_SETTINGS; absent means "not chosen".
        restoreSession: candidate.restoreSession !== false,
        diagnosticLog: candidate.diagnosticLog !== false,
        shellIntegration: candidate.shellIntegration === true,
        language: isLanguage(candidate.language) ? candidate.language : DEFAULT_LANGUAGE
      }
    }
  }

  const themes = sanitizeThemes(customThemes, errors)
  const rules = sanitizeRules(highlightRules, errors)
  const linkRuleList = normalizeLinkProofs(sanitizeLinkRules(linkRules, (message) => errors.push(message)))

  return {
    settings: {
      terminal,
      customThemes: themes,
      highlightRules: rules,
      highlightProfiles: sanitizeProfiles(
        highlightProfiles,
        new Set(rules.map((rule) => rule.id)),
        (message) => errors.push(message)
      ),
      linkRules: linkRuleList,
      system: system as SystemSettings,
      lock
    },
    errors
  }
}

/**
 * Same runtime/corpus normalization the highlight rules get in `coerceRule`:
 * a link rule's proof is only evidence for the pattern, flags, corpus and
 * engine it was measured in, so anything else becomes an explicit `pending`
 * record instead of a stale `passed` one.
 */
function normalizeLinkProofs(rules: LinkRule[]): LinkRule[] {
  return rules.map((rule) => {
    const validation = normalizeRuleValidation(rule.validation, rule.pattern, LINK_RULE_FLAGS, PROBE_VERSION)
    return validation === rule.validation ? rule : { ...rule, validation }
  })
}

// ---- real system side effects ------------------------------------------------

let sleepBlockerId: number | undefined

/**
 * The updater's scheduler, injected rather than imported: `updater.ts` already
 * imports this module, so importing it back would be a cycle — the timer would be
 * armed against a half-initialised updater (and, depending on load order, on an
 * `undefined` binding). `index.ts` wires this once with the updater's scheduler.
 */
let updateScheduleApplier: ((system: SystemSettings) => void) | null = null

/**
 * Wire the updater's scheduler. The current settings are handed over immediately
 * as well, so the schedule is armed no matter where in startup the caller wires
 * this: `index.ts` wires the updater around `applyStartupSystemSettings`, and the
 * order of the two is not part of the contract. `loadSettings` is a pure read — it
 * never calls `applySystemSettings` — so applying here cannot recurse, and the
 * extra call is idempotent: the applier is a plain "set the timer for this
 * interval" step that already re-runs on every settings save.
 */
export function setUpdateScheduleApplier(fn: (system: SystemSettings) => void): void {
  updateScheduleApplier = fn
  fn(loadSettings().system)
}

/**
 * The rule validator, injected rather than imported: `redosValidator.ts`
 * imports this module (it writes verdicts back through `mutateSettings`), so
 * importing it back would be a cycle — the applier would run against a
 * half-initialised validator. `index.ts` wires it once, together with the
 * worker factory the validator needs.
 *
 * Called with the freshly merged settings on every mutation (and once at wiring
 * time, which is what probes the rules already on disk at startup). It never
 * blocks this path: it publishes the aggregate state and starts an async pass,
 * and the verdicts come back through `mutateSettings` like any other write.
 */
let ruleValidationApplier: ((settings: AppSettings) => void) | null = null

export function setRuleValidationApplier(fn: (settings: AppSettings) => void): void {
  ruleValidationApplier = fn
  fn(loadSettings())
}

/** Apply OS-level effects of the system settings (login item, sleep blocker). */
function applySystemSettings(system: SystemSettings): void {
  // The main process renders its own strings (tray menu, dialogs), so it tracks
  // the language itself; subscribers rebuild whatever they own.
  setLanguage(system.language ?? DEFAULT_LANGUAGE)
  try {
    app.setLoginItemSettings({ openAtLogin: system.launchAtLogin })
  } catch (err) {
    console.error('[settings] setLoginItemSettings failed', err)
  }
  if (system.preventSleep && sleepBlockerId === undefined) {
    sleepBlockerId = powerSaveBlocker.start('prevent-app-suspension')
  } else if (!system.preventSleep && sleepBlockerId !== undefined) {
    powerSaveBlocker.stop(sleepBlockerId)
    sleepBlockerId = undefined
  }
  // Re-register the global show/hide shortcut whenever system settings change.
  applyGlobalShortcut(system.globalShowHide)
  // The diagnostic log gate follows the setting live (appLog is imported here —
  // it only touches electron/fs, so there is no cycle).
  setAppLogEnabled(system.diagnosticLog !== false)
  // Re-arm (or disarm) the periodic update check the same way. Routed through the
  // injected applier instead of importing the updater, which would be a cycle.
  updateScheduleApplier?.(system)
}

/** Apply system side effects for the settings loaded at startup. */
export function applyStartupSystemSettings(settings: AppSettings): void {
  applySystemSettings(settings.system)
}

/**
 * Persist load-time warnings to `<userData>/settings-warnings.log`.
 *
 * Repeated identical warnings are collapsed (loadSettings runs on every save and
 * on every command-history write) and the file is trimmed when it grows, so a
 * broken config leaves a trace without filling the disk.
 */
let lastWarnings = ''

function reportWarnings(warnings: string[]): void {
  const line = warnings.join('; ')
  if (!line) {
    lastWarnings = ''
    return
  }
  if (line === lastWarnings) return
  lastWarnings = line
  try {
    const file = join(app.getPath('userData'), 'settings-warnings.log')
    const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const kept = existing.length > 64 * 1024 ? existing.slice(-32 * 1024) : existing
    writeFileSync(file, `${kept}[${new Date().toISOString()}] ${line}\n`, 'utf8')
  } catch {
    // best effort: warnings must never break settings loading
  }
}

/**
 * A file that exists but cannot be parsed must never be silently destroyed:
 * loadSettings falls back to defaults, and the next mutation (any settings save,
 * even the tray persisting its close action) would rewrite settings.json from
 * those defaults — taking the user's custom themes and highlight rules with it.
 * Keep a one-time copy the user can recover from before that can happen.
 */
function backupUnparseableSettings(err: unknown): void {
  try {
    const file = settingsPath()
    if (!existsSync(file)) return
    const bak = `${file}.bak`
    if (existsSync(bak)) return // keep the first backup; later loads must not clobber it
    copyFileSync(file, bak)
    reportWarnings([
      `settings.json unparseable (${err instanceof Error ? err.message : String(err)}) — original kept at settings.json.bak`
    ])
  } catch {
    // best effort: the backup must never break settings loading
  }
}

/**
 * The defaults loadSettings falls back to. Fresh objects every call so a caller
 * mutating what it got back cannot poison the module-level presets.
 */
function defaultSettings(): AppSettings {
  return {
    terminal: { ...DEFAULT_SETTINGS.terminal },
    customThemes: [...DEFAULT_SETTINGS.customThemes],
    highlightRules: copyDefaultRules(),
    highlightProfiles: [],
    linkRules: [],
    system: { ...DEFAULT_SYSTEM },
    lock: { ...DEFAULT_SETTINGS.lock }
  }
}

/**
 * The single exit for an unusable settings.json — parse failure and wrong shape
 * both end here, so neither can quietly skip the backup.
 */
function discardUnparseableSettings(err: unknown): AppSettings {
  backupUnparseableSettings(err)
  return defaultSettings()
}

export function loadSettings(): AppSettings {
  try {
    const raw: unknown = JSON.parse(readFileSync(settingsPath(), 'utf8'))
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      // Valid JSON of the wrong shape (`[1,2,3]`, `"text"`, `null`) is not "no
      // settings": it is a file we cannot read, and the next mutation would
      // rewrite it from the defaults — taking the custom themes and highlight
      // rules with it. Per-field repair below only applies to a real object.
      return discardUnparseableSettings(
        new Error('settings.json shape mismatch: expected an object')
      )
    }
    const { settings, errors } = deepMerge(raw)
    reportWarnings(errors)
    healClampedFontSettings(raw, settings)
    return settings
  } catch (err) {
    return discardUnparseableSettings(err)
  }
}

/**
 * Rewrite the file when the sanitizer had to clamp a fatal numeric font value.
 * Without this the bad number stays on disk and is re-clamped on every start:
 * harmless at runtime, but it leaves settings.json disagreeing with what the
 * app actually uses, and any hand-edit that "works" on disk keeps looking valid.
 * Best-effort — a failed heal must never stop the app from loading.
 */
function healClampedFontSettings(raw: unknown, healed: AppSettings): void {
  try {
    const stored = (raw as { terminal?: Record<string, unknown> }).terminal
    if (stored === null || typeof stored !== 'object') return
    const fatalKeys = [
      ...(Object.keys(FONT_LIMITS) as Array<keyof typeof FONT_LIMITS>),
      'cursorStyle',
      'cursorInactiveStyle',
      'rendererMode',
      'highlightMode',
      'backgroundImageOpacity',
      'backgroundImageDim'
    ] as Array<keyof TerminalSettings>
    const changed = fatalKeys.some((key) => stored[key] !== undefined && stored[key] !== healed.terminal[key])
    if (changed) writeJson(settingsPath(), healed)
  } catch {
    // Ignore: the in-memory settings are already correct.
  }
}

let settingsQueue: Promise<unknown> = Promise.resolve()

/**
 * One-time reset for existing installs: input suggestions and command history
 * are now off by default, but installs that upgraded from earlier versions
 * already have `true` persisted — flip those off exactly once, then leave a
 * marker so the user's later choices are never touched again.
 */
function migrateDefaultsOnce(): void {
  try {
    const flag = join(app.getPath('userData'), '.migrate-defaults-v2')
    if (existsSync(flag)) return
    const current = loadSettings()
    if (current.terminal.suggestEnabled || current.terminal.historyEnabled) {
      current.terminal.suggestEnabled = false
      current.terminal.historyEnabled = false
      writeJson(settingsPath(), current)
    }
    writeFileSync(flag, '', 'utf8')
  } catch {
    // best effort: a failed migration just keeps the old values
  }
}

/**
 * Serialize a settings mutation against every other writer. Each queued step
 * re-reads the file so the mutation applies on top of the latest state — a
 * full-snapshot save can no longer silently revert a change written between
 * its read and its write (e.g. tray close-action vs settings UI save).
 */
export function mutateSettings(mutate: (settings: AppSettings) => AppSettings): Promise<AppSettings> {
  const run = settingsQueue.then((): AppSettings => {
    const merged = deepMerge(mutate(loadSettings())).settings
    applySystemSettings(merged.system)
    applyWindowChrome(merged)

    // writeJson gives the same atomic write as every other store, including
    // short EPERM/EBUSY retries when Windows holds the destination open.
    writeJson(settingsPath(), merged)

    // Rules whose proof no longer applies are re-probed in the background, and
    // the verdicts return through this same path. Runs before the broadcast so
    // the renderer's warning about the validator's state is already current when
    // it reacts to the new settings.
    ruleValidationApplier?.(merged)

    broadcast(Ipc.SETTINGS_CHANGED, merged)
    return merged
  })
  // Keep the queue alive when a mutation throws; the caller still sees it.
  settingsQueue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

/** Merge a (partial) settings patch into the persisted settings. */
export function saveSettings(next: Partial<AppSettings>): Promise<AppSettings> {
  // system/terminal merge one level deep, so a partial patch cannot wipe sibling
  // keys. The renderer now sends a minimal patch, so *absent* fields no longer
  // win over the stored state; stale-but-sent fields still do, which is why
  // main-process writes go through mutateSettings on the freshly read state
  // instead of this path.
  return mutateSettings((current) => {
    const merged: AppSettings = {
      ...current,
      ...next,
      terminal: { ...current.terminal, ...next.terminal },
      system: { ...current.system, ...next.system },
      lock: { ...current.lock, ...next.lock }
    }
    // Renderer→main path: a path the user did not pick in the BACKGROUND-image
    // dialog must not become the configured image (otimg:// then trusts that
    // setting). The upload/ZMODEM grant deliberately does not count here — see
    // localPathGrants' header. Empty removes the image, so it is always allowed.
    // mutateSettings is the trusted main-process path and deliberately bypasses
    // this check.
    const image: unknown = next.terminal?.backgroundImage
    if (
      typeof image === 'string' &&
      image !== '' &&
      image !== current.terminal.backgroundImage &&
      readBackgroundSource(image) === null
    ) {
      // A silent refusal reads as "the picker did nothing" when a user reports
      // it, so leave a line in the diagnostic log. The path itself stays out of
      // it: the log is metadata only.
      void appLog('main', 'settings: refused a background image that no image dialog granted')
      merged.terminal.backgroundImage = current.terminal.backgroundImage
    }
    return merged
  })
}

/** Test seam: let the offline store test grant a path through this instance. */
export { grantPickedBackgroundImage, grantPickedFiles } from './localPathGrants'

export function registerSettingsIpc(): void {
  migrateDefaultsOnce()
  ipcMain.handle(Ipc.SETTINGS_GET, () => loadSettings())
  ipcMain.handle(Ipc.SETTINGS_SET, (_event, next: Partial<AppSettings>) => saveSettings(next))
}