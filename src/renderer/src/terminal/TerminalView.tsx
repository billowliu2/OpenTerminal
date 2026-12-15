import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import type { ILink, ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import '@xterm/xterm/css/xterm.css'
import { ClearOutlined, CopyOutlined, ExportOutlined, FolderOpenOutlined, PauseOutlined, SearchOutlined, SelectOutlined, SnippetsOutlined, SoundOutlined } from '@ant-design/icons'
import { App as AntdApp, Checkbox, Modal } from 'antd'
import { DEFAULT_LANGUAGE, tFor, type Language } from '@shared/i18n'
import { getThemeById } from '@shared/theme'
import { isLightTheme, semanticVars } from '@renderer/theme/semantic'
import type { CommandItem } from '@shared/commands'
import { highlightModeOf, type HighlightRule, type TerminalSettings } from '@shared/settings'
import { rulesForProfile } from '@shared/highlightProfiles'
import { compileLinkRules, EMPTY_LINK_RULES, findRuleLinks, mergeLinkSpans, type CompiledLinkRule } from '@shared/linkRules'
import { useResolvedTheme, useSettingsStore } from '@renderer/settings/store'
import { useShallow } from 'zustand/react/shallow'
import { writeBroadcast } from '@renderer/workspace/broadcastStore'
import { compileRules, HighlightStream, type MatchListener, type RuleStat } from './highlightEngine'
import { publishHighlightStats, unregisterHighlightStats } from './highlightStats'
import { applyThemeColors } from '@renderer/theme/highlightColors'
import { findUrls } from './urlLinks'
import { WriteBatcher } from './writeBatcher'
import { flushPendingOutput } from './sessionFlush'
import { wheelFallbackSequence } from './wheelFallback'
import { contrastFloor } from '@shared/contrastFloor'
import { refitDelay } from './fitThrottle'
import {
  emitPerfLog,
  FIT_LOG_INTERVAL_MS,
  fitTriggerFor,
  formatFitReport,
  formatSlowWriteReport,
  formatWebglReport,
  getPaneStats,
  intervalLogDecision,
  newIntervalGate,
  noteFit,
  notePaneRenderer,
  noteWebgl,
  noteWriteDone,
  noteWriteEnqueue,
  noteWriteStart,
  registerPane,
  SLOW_WRITE_ACK_MS,
  unregisterPane,
  type FitSample,
  type FitTrigger,
  type FitTriggerInput,
  type IntervalGate,
  type PaneRendererMode,
  type WebglEvent
} from './perfDiagnostics'

/**
 * A fit slower than this is worth recording: reflow cost scales with scrollback
 * length, so a slow fit is the direct evidence that history size is hurting the
 * renderer. Chosen well under the 3s stall watchdog so the cause is logged
 * before the symptom.
 */
const FIT_SLOW_LOG_MS = 200

/**
 * Width of xterm 6.1's own scrollbar. It also sizes the overview-ruler canvas
 * and the dead right-edge gutter the slider occupies. FitAddon still reserves a
 * flat 14px on the right (`options.overviewRuler?.width` no longer exists in
 * 6.1, so its `|| 14` always wins), so this value never changes the column
 * count — it only decides how wide the painted bar is inside that gutter.
 */
const SCROLLBAR_WIDTH = 8
import { quoteFontStack } from './fontStack'
import { subscribePtyData, subscribePtyExit } from './ptyDispatcher'
import { cdArgument, conemuCwd } from './cwdTracker'
import { getSessionCwd, setSessionCwd } from '@renderer/workspace/sessionCwdStore'
import './terminal.css'

/** Platform-modifier-based chord (Cmd on macOS, Ctrl elsewhere), plus Shift. */
function isModShiftChord(e: KeyboardEvent, key: string): boolean {
  const mod = navigator.platform.toLowerCase().includes('mac') ? e.metaKey : e.ctrlKey
  return Boolean(mod) && e.shiftKey && e.key.toLowerCase() === key
}

/** Keep xterm cursor/font weights in its accepted FontWeight format. */
function toFontWeight(n: number): 'normal' | 'bold' | number {
  if (n === 400) return 'normal'
  if (n === 700) return 'bold'
  return n
}

/**
 * Append the CJK fallback family to the tail of the configured stack.
 *
 * The primary faces are chosen for code (narrow, boxed ASCII); the wide CJK
 * cells — and the emoji/box-drawing glyphs a CJK font tends to carry — fall
 * through to whatever the OS picks last, which is exactly where a terminal
 * ends up with double-width cells rendered at a different advance and columns
 * drifting out of alignment. Pinning a CJK family at the end makes those cells
 * come from one known face. Appending happens before quoting so the stack is
 * split once, on the user's text.
 */
function appendCjk(family: string, cjk: string | undefined): string {
  const extra = (cjk ?? '').trim()
  if (!extra) return family
  return `${family}, ${extra}`
}

/**
 * Paste-risk heuristic, split by shape rather than by raw length:
 *   - a paste ending in a newline always confirms — the trailing \r is the
 *     shell's run keystroke, so it executes before the user can review it;
 *   - two or more lines always confirm — a stray newline executes a command
 *     the user never reviewed;
 *   - a single line without a trailing newline pastes straight through, unless
 *     it is unusually long (those are pasted scripts rather than something
 *     typed by hand).
 */
const SINGLE_LINE_CONFIRM_LENGTH = 1000
function needsPasteConfirm(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, '\n')
  // Decided on the raw shape: stripping the trailing newline first would let
  // the most common copy shape (`curl … | sh\n`, one line + newline from a
  // doc) straight through to immediate execution.
  if (normalized.endsWith('\n')) return true
  const trimmed = normalized.replace(/\n$/, '')
  if (trimmed.includes('\n')) return true
  return trimmed.length > SINGLE_LINE_CONFIRM_LENGTH
}

/**
 * "本次会话不再提示" from the paste confirmation dialog. Deliberately in memory
 * only: it lasts until the app exits and never becomes a stored preference
 * (that is what 关闭后续粘贴检测 in the dialog is for).
 */
let pasteConfirmedForSession = false

const SEARCH_DECORATIONS: NonNullable<NonNullable<Parameters<SearchAddon['findNext']>[1]>['decorations']> = {
  matchBackground: '#3b8eea',
  matchBorder: '#2d2d2d',
  matchOverviewRuler: '#3b8eea',
  activeMatchBackground: '#c77800',
  activeMatchBorder: '#2d2d2d',
  activeMatchColorOverviewRuler: '#c77800'
}

// xterm's default overviewRulerBorder (#7f7f7f) renders as a light vertical line
// on the dark surface once scrollback exists. Force it transparent; search-match
// marks in the ruler keep their own colors.
function withChromeColors(colors: ITheme, transparentBackground: boolean, lightTheme: boolean): ITheme {
  const semantic = semanticVars({ background: colors.background ?? '', foreground: colors.foreground ?? '' }, lightTheme)
  return {
    ...colors,
    overviewRulerBorder: '#00000000',
    scrollbarSliderBackground: semantic['--ot-scrollbar'],
    scrollbarSliderHoverBackground: semantic['--ot-scrollbar-active'],
    scrollbarSliderActiveBackground: semantic['--ot-scrollbar-active'],
    // While a custom background image is set the xterm surface goes fully
    // transparent so the image layer behind the host is what shows through.
    ...(transparentBackground ? { background: '#00000000' } : {})
  }
}

/** URL for a background image, served by the main process's otimg:// handler
 *  (the page itself cannot reference file: paths from non-file origins). */
function toFileUrl(path: string): string {
  return `otimg://bg/${encodeURIComponent(path)}`
}

/**
 * Whether the configured background image can actually be displayed.
 *
 * A stored path whose file was deleted (or whose read is refused) must behave
 * as if no image were configured: the dark underlay, the transparent xterm
 * surface and the 4.5 contrast floor all exist for a visible wallpaper, and
 * applying them to a broken path leaves a black pane that reads as "the theme
 * stopped working". The setting itself is left alone, so the image comes back
 * on its own once the file exists again.
 */
function useBackgroundImageReady(path: string): boolean {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (path === '') {
      setReady(false)
      return
    }
    let cancelled = false
    setReady(false)
    const probe = new Image()
    probe.onload = () => {
      if (!cancelled) setReady(true)
    }
    probe.onerror = () => {
      if (!cancelled) setReady(false)
    }
    probe.src = toFileUrl(path)
    return () => {
      cancelled = true
      probe.onload = null
      probe.onerror = null
    }
  }, [path])
  return ready
}

export interface TerminalViewProps {
  /** pty session created via window.api.createPty() */
  sessionId: string
  /** called once after the pty process exits and the user closes the dead pane */
  onClose: () => void
  className?: string
  /** ssh sessions have a remote cwd — the open-directory button is hidden */
  isSsh?: boolean
  /** saved connection behind an ssh session, used to look up its highlight profile */
  connectionId?: string
}

interface SearchBarProps {
  value: string
  onChange: (v: string) => void
  onPrev: () => void
  onNext: () => void
  onClose: () => void
  enabled: boolean
  result: SearchResult
  /** Subscribed in TerminalView; passed down so the bar's own labels follow a
   *  language switch (a module-level `t()` would be read at the wrong moment). */
  language: Language
}

/**
 * Result slot of the search bar: the addon's match counter, or a manual find's
 * verdict. Kept as a tag rather than as a rendered string because both
 * producers run outside the render (a click handler and an addon event), so a
 * stored string would keep the language it was built in for as long as it is
 * on screen.
 */
type SearchResult = { index: number; count: number } | 'found' | 'notFound' | null

function searchResultText(result: SearchResult, language: Language): string {
  if (result === null) return ''
  if (typeof result === 'object') return `${result.index}/${result.count}`
  return tFor(language, result === 'found' ? 'terminal.search.found' : 'terminal.search.notFound')
}

/** M5: cap for the floating completion popup height in px. */
const SUGGEST_POPUP_H = 200

/**
 * Minimum gap between two "rule hit" alerts for the same rule in one pane.
 * A leaking-secret rule matches every token of a repeating command's output,
 * so without this one `kubectl get secret` would stack a hundred cards.
 */
const NOTIFY_COOLDOWN_MS = 60_000

/**
 * Display name of a rule for the alert body: the translated note for a built-in,
 * the user's own note for a rule they wrote, and the pattern as the last resort
 * (a rule with neither is still identifiable that way). The matched text is
 * never part of this — see `notifyMatch`.
 */
function notifyRuleName(rule: HighlightRule, language: Language): string {
  const key = `settings.highlight.builtin.${rule.id}`
  const translated = tFor(language, key)
  if (translated !== key) return translated
  const note = rule.note?.trim()
  return note !== undefined && note !== '' ? note : rule.pattern
}

/** M5: estimated popup height for a given number of suggestion rows. */
function estimatePopupHeight(itemCount: number): number {
  // item ≈ 21px, hint row ≈ 18px, popup v-padding + gaps ≈ 10px.
  return Math.min(SUGGEST_POPUP_H, Math.max(70, itemCount * 22 + 28))
}

function SearchBar({ value, onChange, onPrev, onNext, onClose, enabled, result, language }: SearchBarProps): React.JSX.Element {
  return (
    <div className="term-searchbar">
      <input
        className="term-searchbar-input"
        type="text"
        value={value}
        placeholder={tFor(language, 'terminal.search.placeholder')}
        spellCheck={false}
        autoFocus
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Enter') onNext()
          else if (e.key === 'Escape') onClose()
        }}
      />
      <button type="button" className="term-searchbar-btn" disabled={!enabled} onClick={onPrev}>{tFor(language, 'terminal.search.prev')}</button>
      <button type="button" className="term-searchbar-btn" disabled={!enabled} onClick={onNext}>{tFor(language, 'terminal.search.next')}</button>
      <span className="term-searchbar-count">{searchResultText(result, language)}</span>
      <button type="button" className="term-searchbar-btn" onClick={onClose}>{tFor(language, 'common.close')}</button>
    </div>
  )
}

/**
 * [M5] Feed one data chunk into the per-session line buffer. Returns the
 * accumulated (non-empty) line for the completion overlay, or '' when the
 * buffer is empty (some control data only). Enter/backspace/espace/ctrl-c are
 * handled here; escape sequences (\x1b) and the leading non-printable control
 * bytes on a chunk — like \x1b[K clear-line — never enter the buffer.
 *
 * readline's line-editing keys (Ctrl+U/W/K, Ctrl+A/E/L/Y, …) are handled too:
 * the shell applies them to its own line and never echoes the resulting edit
 * back to us, so appending the raw control byte would silently desync this
 * buffer from the shell's line and make the history record the pre-edit text.
 */
function stepLineBuffer(
  outBuf: React.MutableRefObject<string>,
  data: string
): { line: string; submit?: string } {
  const b = outBuf.current
  if (!data) return { line: b }
  // xterm-native paste (plain Ctrl+V): with the shell's bracketed-paste mode
  // on, the pasted block arrives wrapped in \x1b[200~ / \x1b[201~ and the chunk
  // starts with ESC, which the guards below would drop wholesale. Strip the
  // markers and keep the pasted text as ordinary input.
  if (data.includes('\x1b[200~') || data.includes('\x1b[201~')) {
    const text = data.replace(/\x1b\[20[01]~/g, '')
    if (text) outBuf.current = b + text
    return { line: outBuf.current }
  }
  // A chunk that begins with escape/control sequences (e.g. the terminal's
  // clear-line) only removes buffer content; never appends.
  const first = data[0]
  if (b === '' && first === '\x1b') return { line: '' }
  if (first === '\r') return submitOr(outBuf, b)
  if (first === '\x7f') {
    outBuf.current = b.slice(0, -1)
    return { line: outBuf.current }
  }
  if (first === '\x03') {
    outBuf.current = ''
    return { line: '' }
  }
  if (first === '\x1b') return { line: b }
  // Ctrl+U / Ctrl+K kill the shell's line (before / after the cursor); with no
  // cursor tracking the safe mirror of that is an empty buffer.
  if (first === '\x15' || first === '\x0b') {
    outBuf.current = ''
    return { line: '' }
  }
  // Ctrl+W: readline skips trailing whitespace and kills the word before it.
  if (first === '\x17') {
    outBuf.current = b.replace(/\S+\s*$/, '')
    return { line: outBuf.current }
  }
  // Any other C0 byte is a key the shell interprets itself (Ctrl+A/E/L/Y,
  // Ctrl+R, Ctrl+D, Tab, …) and adds no text to the line — the buffer must not
  // grow either.
  if (data.charCodeAt(0) < 0x20) return { line: b }
  outBuf.current = b + data
  return { line: outBuf.current }
}

function submitOr(outBuf: React.MutableRefObject<string>, b: string): { line: string; submit?: string } {
  const t = b.trim()
  // Commit the line out of the buffer: the shell has it now, and anything typed
  // next belongs to a fresh line. Leaving it in made every following command
  // accumulate onto the previous one (`ls` + `pwd` → `lspwd` in the history).
  outBuf.current = ''
  return t ? { line: '', submit: t } : { line: '', submit: '' }
}

/** M5: build the inline suggestion list (history + library, prefix, capped 5). */
function buildSuggestions(cache: CommandItem[], buffer: string): CommandItem[] {
  const q = buffer.trim()
  if (!q) return []
  const out: CommandItem[] = []
  for (const item of cache) {
    if (item.command.startsWith(q)) out.push(item)
    if (out.length >= 5) break
  }
  return out
}

/**
 * [M5] Accept a completion by forcing the pty to rewrite the whole line rather
 * than appending only the missing tail.
 *
 * The previous implementation wrote just `full.slice(buf.length)` when the
 * shell line buffer (`buf`) was a prefix of the target (`full`). That delta
 * approach is what lost characters: `lineBufRef` is accumulated locally from
 * user keystrokes and races the shell's real line buffer. Whenever the shell
 * redraws the line (e.g. it emits a clear-line/control sequence, or the pty
 * echoes control output back to us) the local buffer drifts out of sync with
 * the shell, and the next keystroke overwrites the completion we just wrote.
 *
 * Rewriting the whole line removes that shared-mutable-buffer dependence:
 *   1. `\x15` (Ctrl+U) kills the current line. bash, zsh, fish, and Windows
 *      PowerShell's PSReadLine all honor it, and — unlike `\x03` (Ctrl+C) —
 *      it leaves no caret and does not start a fresh prompt, so the shell stays
 *      on the same line ready for the replacement text. (A control-sequence
 *      fallback of `\x1b[D` repeated N times + `\x1b[K` would also work but is
 *      noisier and shell-specific; Ctrl+U is simpler and reliably supported.)
 *   2. We then write `full`; the pty echoes it into the session buffer.
 *
 * `buf` is retained purely for call-site symmetry with the old signature; the
 * rewrite always sends the Ctrl+U + full command. Whatever the local buffer
 * previously held is irrelevant to the pty after the kill.
 */
function differenceWrite(sessionId: string, full: string, buf: string): void {
  writeBroadcast(sessionId, '\x15')
  writeBroadcast(sessionId, full)
}

export function TerminalView({
  sessionId,
  onClose,
  className,
  isSsh = false,
  connectionId
}: TerminalViewProps): React.JSX.Element {
  // antd's context-bound notification instance: it inherits the ConfigProvider
  // theme, and its portal lives outside `#root` — which is exactly what the lock
  // screen's MutationObserver marks inert, so a hit alert cannot steal focus
  // from the password field.
  const { notification } = AntdApp.useApp()
  // Field-level subscriptions. A single `s.settings` subscription made every
  // pane re-write every xterm option and refit on ANY settings write — the
  // whole-`settings` object identity changes even when an unrelated group
  // (lock, system, connections) is what got written. Each group below is one
  // shallow subscription, so a write only reaches the panes whose own fields
  // actually changed.
  const fontOpts = useSettingsStore(
    useShallow((s) => ({
      fontSize: s.settings.terminal.fontSize,
      fontFamily: s.settings.terminal.fontFamily,
      cjkFontFamily: s.settings.terminal.cjkFontFamily,
      fontWeight: s.settings.terminal.fontWeight,
      boldFontWeight: s.settings.terminal.boldFontWeight,
      letterSpacing: s.settings.terminal.letterSpacing,
      lineHeight: s.settings.terminal.lineHeight,
      scrollback: s.settings.terminal.scrollback,
      cursorBlink: s.settings.terminal.cursorBlink,
      cursorStyle: s.settings.terminal.cursorStyle,
      cursorInactiveStyle: s.settings.terminal.cursorInactiveStyle
    }))
  )
  // The theme effect assigns `term.options.theme`, and xterm 6.1 builds and
  // discards a TextureAtlas on EVERY such assignment (xtermjs/xterm.js#6291,
  // unfixed upstream). So this group carries EXACTLY what the assignment
  // consumes — the theme id and the custom themes. The background-image side
  // arrives separately as `bgActive` (a path that cannot be loaded must not
  // count). The contrast floor and the scrim opacity/dim live in their own
  // groups: they cannot change the theme, and depending on them would burn an
  // atlas per slider tick.
  const themeOpts = useSettingsStore(
    useShallow((s) => ({
      themeId: s.settings.terminal.themeId,
      customThemes: s.settings.customThemes
    }))
  )
  const contrastOpts = useSettingsStore(
    useShallow((s) => ({
      ratio: s.settings.terminal.minimumContrastRatio
    }))
  )
  const bgOpts = useSettingsStore(
    useShallow((s) => ({
      image: s.settings.terminal.backgroundImage,
      opacity: s.settings.terminal.backgroundImageOpacity,
      dim: s.settings.terminal.backgroundImageDim
    }))
  )
  // Only a wallpaper that actually loaded may drive the terminal surface.
  const bgReady = useBackgroundImageReady(bgOpts.image)
  const bgActive = bgOpts.image !== '' && bgReady
  const rendererMode = useSettingsStore((s) => s.settings.terminal.rendererMode)
  // dockview owns this component's render slot, so an App→Workspace re-render
  // never reaches it: the language must be subscribed here and passed to
  // `tFor` explicitly, or every label would keep the language it was first
  // rendered with. One single-field selector — kept out of the five shallow
  // groups below so a language write cannot re-run their work.
  const language = useSettingsStore((s) => s.settings.system.language ?? DEFAULT_LANGUAGE)
  const highlightOpts = useSettingsStore(
    useShallow((s) => ({
      mode: highlightModeOf(s.settings.terminal.highlightMode),
      rules: s.settings.highlightRules,
      profiles: s.settings.highlightProfiles,
      perHost: s.settings.terminal.highlightPerHost,
      themeColors: s.settings.terminal.highlightThemeColors,
      stats: s.settings.terminal.highlightStats,
      respectAppColor: s.settings.terminal.highlightRespectAppColor !== false
    }))
  )
  // Clickable link rules: one field, its own subscription, so an unrelated
  // settings write cannot recompile the provider's rule set.
  const linkRules = useSettingsStore((s) => s.settings.linkRules ?? EMPTY_LINK_RULES)
  const toolbar = useSettingsStore(
    useShallow((s) => ({
      showRecButton: s.settings.terminal.showRecButton,
      showOpenLogsButton: s.settings.terminal.showOpenLogsButton,
      showOpenCwdButton: s.settings.terminal.showOpenCwdButton
    }))
  )

  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitAddonRef = useRef<FitAddon | null>(null)
  const webglRef = useRef<WebglAddon | null>(null)
  const searchRef = useRef<SearchAddon | null>(null)
  const observerRef = useRef<ResizeObserver | null>(null)
  const timerRef = useRef<number>(0)
  // Reflow throttle: `lastFitAtRef` is the last fit attempt's timestamp (0 =
  // none yet, so a rebound session's first fit runs immediately),
  // `fitTrailingRef` is the trailing timer that guarantees a final fit at the
  // settled size once a drag's resize-event stream stops.
  const lastFitAtRef = useRef(0)
  const fitTrailingRef = useRef<number>(0)
  // PTY resize bookkeeping: `ptyTimerRef` debounces the resize while a window
  // drag/maximize settles, `ptySizeRef` drops the no-op resizes in between.
  // Poking the pty on every intermediate layout tick makes full-screen TUIs
  // (Claude Code et al.) redraw repeatedly at half-settled sizes, which is what
  // leaves duplicated frames behind in the scrollback.
  const ptyTimerRef = useRef<number>(0)
  const ptySizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const deadRef = useRef(false)
  const searchOpenRef = useRef(false)
  const searchTermRef = useRef('')
  const nativePasteRef = useRef<string | null>(null)
  const onCloseRef = useRef(onClose)
  const streamRef = useRef<HighlightStream | null>(null)
  // Renderer mode currently installed on the terminal, so the mode effect can
  // tell a real switch from its own mount-time run.
  const rendererModeRef = useRef<TerminalSettings['rendererMode'] | null>(null)
  // M5: per-session line-capture buffer + completion candidate cache.
  const lineBufRef = useRef<string>('')
  const completionCacheRef = useRef<CommandItem[]>([])
  const completionKeyRef = useRef('')
  const recordingRef = useRef(false)
  // M5: completion selection tracked in refs so the construction-time key
  // handler always reads the live values without a stale closure.
  const suggestionsRef = useRef<CommandItem[]>([])
  const selIndexRef = useRef(0)
  // Absolute-positioning hook for the completion popup (the box that wraps the
  // xterm surface), so popup coordinates start at the terminal content area.
  const suggestHookRef = useRef<HTMLDivElement | null>(null)
  // M5: absolute position (view-relative) of the floating completion popup.
  const [popupPos, setPopupPos] = useState<{ left: number; top: number; flip: boolean } | null>(null)
  // Diagnostics (phase B1, observation only). The id is per *bind*, not per
  // component: a rebind tears the terminal down while the pane lives on, and a
  // `term.write` callback or fit note still in flight from the old terminal
  // must land on a dropped entry instead of polluting the new pane's numbers.
  const paneDiagIdRef = useRef('')
  // Per-bind fit log gate (one line per FIT_LOG_INTERVAL_MS, with suppressed=N).
  const fitLogGateRef = useRef<IntervalGate>(newIntervalGate())
  // Last trigger that asked for a fit; the rAF/trailing run reports it.
  const fitTriggerRef = useRef<FitTrigger>('mount')
  // Previous font-group FIELD VALUES (not the object), so the metrics effect can
  // tell a font change from a scrollback-only change from "the group was rebuilt
  // but nothing we compare moved" — diagnostics label only, never a fit gate.
  const prevMetricsRef = useRef<FitTriggerInput | null>(null)

  // Compile keyword-highlight rules once per rules change; keep them in a ref so
  // the (stable, single-construction) pty/term subscriptions always read the
  // latest rules without triggering a terminal rebuild. Only new output is
  // highlighted — the existing scrollback buffer is left untouched.
  //
  // The mode empties the rule set instead of bypassing the stream: the stream
  // holds a trailing text run back, and skipping it would drop those bytes. An
  // empty set is ~free — applyHighlights returns the chunk before it tokenizes.
  const highlightTheme = useResolvedTheme()
  // Per-host profiles (opt-in): an SSH session bound to a profile runs only that
  // subset. The binding lives on the saved connection, so it is looked up once
  // per session — and only while the feature is switched on.
  const [boundProfileId, setBoundProfileId] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (connectionId === undefined || !highlightOpts.perHost) {
      setBoundProfileId(undefined)
      return undefined
    }
    let cancelled = false
    void window.api
      .listConnections()
      .then((list) => {
        if (!cancelled) {
          setBoundProfileId(list.find((conn) => conn.id === connectionId)?.highlightProfileId)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [connectionId, highlightOpts.perHost])

  /**
   * The rules this pane actually runs: mode filter, then the bound host profile.
   * Single source of truth — both the compiled set and the "notify on hit" set
   * are derived from it, so a rule silenced by `basic` mode or left out by the
   * host profile can never alert either.
   */
  const activeRules = useMemo<HighlightRule[]>(() => {
    if (highlightOpts.mode === 'off') return []
    const active =
      highlightOpts.mode === 'basic'
        ? highlightOpts.rules.filter((rule) => rule.basic === true)
        : highlightOpts.rules
    return highlightOpts.perHost
      ? rulesForProfile(active, boundProfileId, highlightOpts.profiles)
      : active
  }, [highlightOpts, boundProfileId])

  const compiledRules = useMemo(() => {
    // Palette-consistent highlighting (opt-in): the rule keeps its meaning, the
    // colour comes from the theme the terminal is actually drawn with.
    return compileRules(
      highlightOpts.themeColors ? applyThemeColors(activeRules, highlightTheme) : activeRules
    )
  }, [activeRules, highlightOpts.themeColors, highlightTheme])

  // Rules flagged "notify on hit", resolved against the active set: the match
  // event carries only a rule id, so this map is what turns it into a name.
  // Rebuilt with the rule set (not per chunk) — the write path just does a Map
  // lookup.
  const notifyRules = useMemo(() => {
    const map = new Map<string, HighlightRule>()
    for (const rule of activeRules) {
      if (rule.notify === true) map.set(rule.id, rule)
    }
    return map
  }, [activeRules])
  const notifyRulesRef = useRef(notifyRules)
  useEffect(() => {
    notifyRulesRef.current = notifyRules
  }, [notifyRules])

  // User clickable-link rules, compiled once per rules change and read through
  // a ref by the link provider. The provider is registered with the terminal
  // (once per session bind), so re-pointing the ref is the hot update — a
  // rebuilt provider would mean tearing down and recreating the terminal just
  // to add a URL pattern.
  const compiledLinkRules = useMemo<CompiledLinkRule[]>(
    () => compileLinkRules(linkRules),
    [linkRules]
  )
  const linkRulesRef = useRef(compiledLinkRules)
  useEffect(() => {
    linkRulesRef.current = compiledLinkRules
  }, [compiledLinkRules])

  /**
   * Match-event consumer for the rules flagged `notify`. Per-pane cooldown:
   * `secret` fires on every token in a looping command's output, and one alert
   * per rule per minute is the difference between a warning and a machine gun.
   * The map is per pane instance (not global) so two panes each get their own
   * budget — a pane is what the user is actually looking at.
   *
   * The notification body names the rule and nothing else: the matched text is
   * the secret in the very case this feature exists for, so it must never reach
   * a rendered string (or a log).
   *
   * Runs inside the highlight path, so it is wrapped in a try/catch: a broken
   * notification surface must never take the terminal's write path down with it.
   */
  const [notifyLastAt] = useState(() => new Map<string, number>())
  const notifyMatch = useCallback<MatchListener>(
    (ruleId) => {
      const rule = notifyRulesRef.current.get(ruleId)
      if (rule === undefined) return
      const at = Date.now()
      const last = notifyLastAt.get(ruleId)
      if (last !== undefined && at - last < NOTIFY_COOLDOWN_MS) return
      notifyLastAt.set(ruleId, at)
      try {
        // Read the language at fire time: this callback outlives any one render,
        // and a notification built from a captured value would keep the language
        // the pane was mounted with.
        const language = useSettingsStore.getState().settings.system.language ?? DEFAULT_LANGUAGE
        notification.warning({
          // One slot per rule: a repeat replaces the previous card instead of
          // stacking a second one on top of it.
          key: `hl-notify-${ruleId}`,
          title: tFor(language, 'settings.highlight.notifyTitle'),
          description: tFor(language, 'settings.highlight.notifyBody', {
            name: notifyRuleName(rule, language)
          }),
          duration: 10
        })
      } catch {
        /* a missing notification surface must not break the write path */
      }
    },
    [notification, notifyLastAt]
  )

  // Optional per-rule stats (settings → highlight → "count hits and time").
  // Attached and detached here, so toggling the switch never rebuilds the
  // terminal, and published on a timer — a busy terminal would otherwise
  // re-render the settings page once per chunk. The publish registers this
  // pane's map under a per-instance id, so the settings page sees every pane's
  // numbers added up instead of whichever pane happened to publish last. The id
  // is NOT the session id: an SSH split shows one session in two panes, and a
  // shared key would let the second pane overwrite the first one's counters.
  const [statsPaneId] = useState(() => crypto.randomUUID())
  const statsRef = useRef<Map<string, RuleStat> | null>(null)
  useEffect(() => {
    const sink = highlightOpts.stats
      ? (statsRef.current ?? new Map<string, RuleStat>())
      : null
    statsRef.current = sink
    streamRef.current?.setStats(sink ?? undefined)
    if (sink === null) {
      // Switching the feature off unmounts the sink but not the pane, so its
      // frozen counters have to leave the registry too — otherwise they would
      // sit in the merged totals while other panes keep publishing.
      unregisterHighlightStats(statsPaneId)
      return undefined
    }
    publishHighlightStats(statsPaneId, sink)
    const timer = window.setInterval(() => publishHighlightStats(statsPaneId, sink), 1000)
    return () => window.clearInterval(timer)
  }, [highlightOpts.stats, statsPaneId])
  // Deregister on unmount only. A session rebind tears the terminal down
  // through the layout effect's cleanup below, but the pane keeps living — and
  // React runs all cleanups before the next setups, so unregistering there
  // would leave a rebound pane missing from the totals until its next publish.
  useEffect(() => () => unregisterHighlightStats(statsPaneId), [statsPaneId])
  // Push the latest compiled rules into the stream from an effect — assigning
  // during render would be a side effect in the render body.
  useEffect(() => {
    streamRef.current?.setRules(compiledRules)
  }, [compiledRules])
  // Same for the match outlet: it is stable (useCallback with fixed deps), but
  // re-attaching keeps a stream created before this effect ran in sync.
  useEffect(() => {
    streamRef.current?.setOnMatch(notifyMatch)
  }, [notifyMatch])
  // And the highlight policy: flipping "don't repaint the program's own
  // colours" must take effect without reopening the session.
  useEffect(() => {
    streamRef.current?.setOptions({ respectAppColor: highlightOpts.respectAppColor })
  }, [highlightOpts.respectAppColor])

  // M5: load completion candidates once per session (history + library cached).
  const ensureCompletionCache = useCallback((): void => {
    if (completionCacheRef.current.length > 0) return
    const key = `${sessionId}|${window.location.pathname}`
    if (completionKeyRef.current === key) return
    completionKeyRef.current = key
    void Promise.all([window.api.listHistory(), window.api.listLibrary()])
      .then(([h, l]) => {
        // Newest-first history is already ordered; library keeps insertion order.
        completionCacheRef.current = [...h, ...l]
      })
      .catch(() => undefined)
  }, [sessionId])

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [searchResult, setSearchResult] = useState<SearchResult>(null)
  // Right-click context menu: position + whether a selection existed at open
  // time (decides if 复制 is enabled).
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null)
  const [menuHasSel, setMenuHasSel] = useState(false)
  const [paste, setPaste] = useState<{ noPrompt: boolean; disableDetection: boolean } | null>(null)
  const [dead, setDead] = useState(false)
  const [exitCode, setExitCode] = useState<number | null>(0)
  const [recording, setRecording] = useState(false)
  // Inline command-completion overlays built from history/library (M5).
  const [suggestions, setSuggestions] = useState<CommandItem[]>([])
  const [suggestionIndex, setSuggestionIndex] = useState(0)

  // [M5] Mirror completion selection into state's single source of truth. Kept
  // as a pair of effects so the construction-time key handler (below) always
  // reads the live values through refs, never a stale closure.
  useEffect(() => {
    suggestionsRef.current = suggestions
  }, [suggestions])
  useEffect(() => {
    selIndexRef.current = suggestionIndex
  }, [suggestionIndex])

  /**
   * Report a WebGL lifecycle event to both the console and the diagnostic log.
   * Metadata only — no pixels, no terminal content, no buffer text.
   */
  const logWebgl = useCallback(
    (event: WebglEvent, mode: PaneRendererMode, detail?: string): void => {
      const paneId = paneDiagIdRef.current
      if (paneId === '') return
      noteWebgl(paneId, event)
      if (event === 'context-loss' || event === 'init-failed') notePaneRenderer(paneId, mode)
      emitPerfLog(formatWebglReport(event, paneId, mode, detail))
    },
    []
  )

  const applyRenderers = useCallback(
    (mode: TerminalSettings['rendererMode'], trigger?: 'init' | 'switch') => {
      const term = termRef.current
      if (!term) return
      const paneId = paneDiagIdRef.current
      const switched = trigger === 'switch'
      if (webglRef.current) {
        webglRef.current.dispose()
        webglRef.current = null
        logWebgl('dispose', 'dom', 'mode-change')
      }
      if (mode === 'dom') {
        rendererModeRef.current = mode
        // No addon loaded: this is xterm's own DOM renderer.
        if (paneId !== '') notePaneRenderer(paneId, 'dom')
        return
      }
      try {
        const webgl = new WebglAddon()
        webgl.onContextLoss(() => {
          // WebGL context lost -> fall back to the DOM renderer, keep the buffer.
          if (!webglRef.current) return
          // Log BEFORE the fallback: this is the event that explains a sudden
          // render cost change, and the marker must exist even if disposal throws.
          logWebgl('context-loss', 'dom', 'fell back to dom renderer')
          webglRef.current.dispose()
          webglRef.current = null
        })
        term.loadAddon(webgl)
        webglRef.current = webgl
        if (paneId !== '') notePaneRenderer(paneId, 'webgl')
        logWebgl('init', 'webgl', `${mode}${switched ? ' after-switch' : ''}`)
      } catch (err) {
        webglRef.current = null
        if (paneId !== '') notePaneRenderer(paneId, 'dom')
        logWebgl('init-failed', 'dom', err instanceof Error ? err.message : 'unknown error')
      }
      rendererModeRef.current = mode
    },
    [logWebgl]
  )

  /**
   * Request a fit. `trigger` names the call site and is only used for
   * diagnostics — the fit itself runs on exactly the same schedule as before
   * (rAF, refitDelay throttle, trailing timer). A throttled request keeps the
   * trigger so the trailing fit reports why the resize stream started.
   */
  const scheduleFit = useCallback((trigger: FitTrigger = 'unknown') => {
    fitTriggerRef.current = trigger
    const ranTrigger = trigger
    window.cancelAnimationFrame(timerRef.current)
    timerRef.current = window.requestAnimationFrame(() => {
      // Throttle reflows while a window drag resizes the pane every frame: one
      // fit rewraps the whole scrollback (tens of ms at the default 5000
      // lines, more with CJK), and one per frame saturates the main thread and
      // starves xterm's write queue — the UI then stays frozen for seconds
      // after the drag while the backlog drains. During a drag fits run at
      // most every FIT_REFLOW_THROTTLE_MS; the trailing timer lands a final
      // fit at the settled size.
      const wait = refitDelay(lastFitAtRef.current, performance.now())
      if (wait > 0) {
        if (!fitTrailingRef.current) {
          fitTrailingRef.current = window.setTimeout(() => {
            fitTrailingRef.current = 0
            // The trailing fit belongs to whichever request was throttled.
            scheduleFit(fitTriggerRef.current)
          }, wait)
        }
        return
      }
      lastFitAtRef.current = performance.now()
      const fit = fitAddonRef.current
      if (!fit) return
      // Instrument fit: it reflows the entire scrollback, which is the one
      // renderer-side operation whose cost scales with session history. The
      // generic stall watchdog can only say "the renderer froze", which is not
      // actionable; this names the culprit and its size. Phase B1 additionally
      // records the trigger, the real buffer length and both grid dimensions,
      // so a stall can be tied to a resize storm or to history growth — and
      // rate-limits the line per pane, because a drag fits many times a second.
      const fitStart = performance.now()
      try {
        fit.fit()
      } catch {
        return
      }
      const fitMs = performance.now() - fitStart
      const t = termRef.current
      const bufferLines = t?.buffer.active.length ?? 0
      const scrollback = t?.options.scrollback ?? 0
      const paneId = paneDiagIdRef.current
      const sample: FitSample = {
        trigger: ranTrigger,
        startedAt: fitStart,
        durationMs: fitMs,
        cols: t?.cols ?? 0,
        rows: t?.rows ?? 0,
        bufferLines,
        scrollback
      }
      // Always recorded (the watchdog's snapshot reports the latest fit even
      // when the line below is rate-limited); only the log line is gated.
      if (paneId !== '') {
        noteFit(paneId, sample)
        if (fitMs > FIT_SLOW_LOG_MS) {
          const decision = intervalLogDecision(fitLogGateRef.current, fitStart, FIT_LOG_INTERVAL_MS)
          fitLogGateRef.current = decision.next
          if (decision.emit) {
            emitPerfLog(formatFitReport(sample, decision.suppressed, paneId), { now: fitStart })
          }
        }
      }
      const term = termRef.current
      if (!term || deadRef.current) return
      // The xterm grid is already correct; only tell the pty once it settles.
      const last = ptySizeRef.current
      if (last && last.cols === term.cols && last.rows === term.rows) return
      const send = (): void => {
        const live = termRef.current
        if (!live || deadRef.current) return
        // A pane without a layout box (hidden or not-yet-laid-out dock tab)
        // reports a degenerate grid; that — and any other sub-minimum size —
        // must never reach the pty, which would reflow the shell into a
        // one-column line. Skipping leaves ptySizeRef untouched, so the next
        // fit retries instead of remembering the bad size.
        if (hostRef.current?.offsetParent === null) return
        if (live.cols < 20 || live.rows < 4) return
        if (live.cols === ptySizeRef.current?.cols && live.rows === ptySizeRef.current?.rows) return
        ptySizeRef.current = { cols: live.cols, rows: live.rows }
        window.api.resizePty(sessionId, live.cols, live.rows)
      }
      window.clearTimeout(ptyTimerRef.current)
      // First size for a session goes out immediately (the pty spawns at a
      // placeholder 80x24 and a shell may already be drawing); later changes —
      // window drags, maximize/restore — wait for the layout to settle.
      if (!last) {
        send()
        return
      }
      // 100ms mirrors what other Electron terminals use: long enough to swallow
      // a maximize/restore animation tick storm, short enough that a plain
      // window drag does not visibly wrap against a stale width.
      ptyTimerRef.current = window.setTimeout(send, 100)
    })
  }, [sessionId])

  const openSearch = useCallback(() => {
    searchOpenRef.current = true
    setSearchOpen(true)
  }, [])

  const openContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setMenuHasSel(Boolean(termRef.current?.getSelection()))
    // Clamp so the menu never overflows the window edge.
    const x = Math.min(e.clientX, window.innerWidth - 216)
    const y = Math.min(e.clientY, window.innerHeight - 200)
    setMenuPos({ x: Math.max(x, 4), y: Math.max(y, 4) })
  }, [])

  // Global dismiss: Escape / scroll / window blur close the context menu.
  useEffect(() => {
    if (!menuPos) return
    const close = (): void => setMenuPos(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      }
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('wheel', close, true)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('wheel', close, true)
      window.removeEventListener('blur', close)
    }
  }, [menuPos])

  const closeSearch = useCallback(() => {
    searchOpenRef.current = false
    searchRef.current?.clearDecorations()
    setSearchOpen(false)
    setSearchResult(null)
    termRef.current?.focus()
  }, [])

  const search = useCallback((dir: 1 | -1) => {
    const addon = searchRef.current
    const q = searchTermRef.current.trim()
    if (!addon || !q) return
    const found =
      dir === 1
        ? addon.findNext(q, { decorations: SEARCH_DECORATIONS })
        : addon.findPrevious(q, { decorations: SEARCH_DECORATIONS })
    // Store the verdict, not the string: this runs from a click handler, and a
    // stored translation would stay in the language it was produced in.
    setSearchResult(found ? 'found' : 'notFound')
  }, [])

  /** Record a submitted command line; cd-style lines also update cwd memory. */
  const trackSubmittedLine = useCallback(
    (submit: string): void => {
      void window.api.recordCommand(submit).catch(() => undefined)
      // Remember the directory for the next launch: a cd-style line is
      // resolved in the main process (the only side with node's `path`).
      const cdArg = cdArgument(submit)
      if (cdArg !== null) {
        void window.api
          .resolveCwd(getSessionCwd(sessionId), cdArg)
          .then((next: string | null) => {
            if (next) setSessionCwd(sessionId, next)
          })
          .catch(() => undefined)
      }
    },
    [sessionId]
  )

  const confirmPaste = useCallback(
    (text: string) => {
      const data = nativePasteRef.current ?? text
      nativePasteRef.current = null
      setPaste(null)
      // Route through xterm's own paste: when the shell asked for bracketed
      // paste (PSReadLine does), the text is wrapped in \x1b[200~ / \x1b[201~
      // and inserted as ONE edit instead of executing line by line — which is
      // what a large multi-line paste needs. It also feeds onData, so the line
      // buffer, command history and cwd memory see the pasted text.
      if (!deadRef.current) termRef.current?.paste(data)
      termRef.current?.focus()
    },
    []
  )

  const cancelPaste = useCallback(() => {
    nativePasteRef.current = null
    setPaste(null)
    termRef.current?.focus()
  }, [])

  /** [M5] Start recording this session's output to a log file. */
  const handleLogStart = useCallback(async (): Promise<void> => {
    try {
      await window.api.logStart(sessionId)
      recordingRef.current = true
      setRecording(true)
    } catch {
      /* log start denied — stay idle */
    }
  }, [sessionId])

  /** [M5] Stop recording; finalize the session's log file. */
  const handleLogStop = useCallback(async (): Promise<void> => {
    try {
      await window.api.logStop(sessionId)
      recordingRef.current = false
      setRecording(false)
    } catch {
      /* log stop denied — keep the current visual state */
    }
  }, [sessionId])

  const beginPaste = useCallback(
    (text: string) => {
      // Read the setting at call time: this runs from a long-lived keydown
      // listener, so a captured value would go stale after a settings change.
      const confirmOn = useSettingsStore.getState().settings.terminal.pasteRiskConfirm
      if (!deadRef.current && confirmOn && !pasteConfirmedForSession && needsPasteConfirm(text)) {
        nativePasteRef.current = text
        setPaste({ noPrompt: false, disableDetection: false })
        return
      }
      confirmPaste(text)
    },
    [confirmPaste]
  )

  /** Confirm the risky-paste dialog: apply its choices, then paste. */
  const acceptPaste = useCallback((): void => {
    if (paste?.noPrompt) pasteConfirmedForSession = true
    if (paste?.disableDetection) {
      void useSettingsStore.getState().updateTerminal({ pasteRiskConfirm: false })
    }
    confirmPaste(nativePasteRef.current ?? '')
  }, [paste, confirmPaste])

  const copySelection = useCallback(async () => {
    const term = termRef.current
    if (!term) return
    const sel = term.getSelection()
    if (!sel) return
    try {
      await navigator.clipboard.writeText(sel)
    } catch {
      /* clipboard write denied */
    }
    // Read the setting at call time: this runs from the terminal's custom key
    // handler, which is attached once per session and would otherwise keep the
    // copyOnSelect value captured at mount.
    if (!useSettingsStore.getState().settings.terminal.copyOnSelect) term.clearSelection()
  }, [])

  const pasteFromClipboard = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text) beginPaste(text)
    } catch {
      /* clipboard read denied */
    }
    termRef.current?.focus()
  }, [beginPaste])

  /** [M5] Accept the selected suggestion: substitute the buffer via a pty write. */
  const handleTab = useCallback(
    (selected: CommandItem): void => {
      const cmd = selected.command
      // Rewrite the whole shell line (Ctrl+U then `cmd`) instead of appending a
      // delta, so the pty never has to reconcile our local buffer with its own
      // (see differenceWrite). The local buffer mirrors the rewrite — the shell
      // does not echo it back through onData, so nothing else would update it,
      // and the next Enter would otherwise record the pre-accept text.
      differenceWrite(sessionId, cmd, lineBufRef.current)
      lineBufRef.current = cmd
      suggestionsRef.current = []
      selIndexRef.current = 0
      setSuggestions([])
      setSuggestionIndex(0)
      termRef.current?.focus()
    },
    [sessionId]
  )

  /** [M5] Nudge the completion selection up (↑) or down (↓). */
  const moveSelection = useCallback((dir: 1 | -1): void => {
    const n = suggestionsRef.current.length
    if (n === 0) return
    const next = (selIndexRef.current + dir + n) % n
    selIndexRef.current = next
    setSuggestionIndex(next)
  }, [])

  const onTerminalKey = useCallback(
    (e: KeyboardEvent): boolean => {
      if (e.type !== 'keydown') return true
      if (searchOpenRef.current && e.key === 'Escape') {
        closeSearch()
        return false
      }
      const mod = navigator.platform.toLowerCase().includes('mac') ? e.metaKey : e.ctrlKey
      if ((e.key === 'f' || e.key === 'F') && mod && !e.altKey) {
        openSearch()
        return false
      }
      if (isModShiftChord(e, 'c')) {
        void copySelection()
        return false
      }
      if (isModShiftChord(e, 'v')) {
        void pasteFromClipboard()
        return false
      }
      // M5: inline completion keyboard handling (pure overlay; never blocks the
      // underlying pty write when suggestions are absent).
      const list = suggestionsRef.current
      if (list.length > 0) {
        if (e.key === 'Escape') {
          suggestionsRef.current = []
          selIndexRef.current = 0
          setSuggestions([])
          setSuggestionIndex(0)
          return false
        }
        if (e.key === 'ArrowDown') {
          moveSelection(1)
          return false
        }
        if (e.key === 'ArrowUp') {
          moveSelection(-1)
          return false
        }
        if (e.key === 'Tab') {
          // Tab accepts the highlighted suggestion: rewrite the whole line.
          // Enter deliberately falls through — it must always execute the
          // typed line (the old enter-accepts path resubmitted with the
          // suggestion appended, e.g. `kimi` → `kimikimi`).
          const selected = list[selIndexRef.current] ?? list[0]
          if (selected) handleTab(selected)
          return false
        }
        if (e.key === 'Enter') {
          // Never let the popup swallow Enter: dismiss it and submit as typed.
          suggestionsRef.current = []
          selIndexRef.current = 0
          setSuggestions([])
          setSuggestionIndex(0)
          return true
        }
      }
      return true
    },
    [closeSearch, openSearch, copySelection, pasteFromClipboard, moveSelection, handleTab]
  )

  // ---- terminal instance: built once per session ----
  useLayoutEffect(() => {
    const themeColors = getThemeById(themeOpts.themeId, themeOpts.customThemes).colors
    const lightTheme = isLightTheme(themeColors.background)
    const term = new Terminal({
      fontSize: fontOpts.fontSize,
      fontFamily: quoteFontStack(appendCjk(fontOpts.fontFamily, fontOpts.cjkFontFamily)),
      fontWeight: toFontWeight(fontOpts.fontWeight),
      fontWeightBold: toFontWeight(fontOpts.boldFontWeight),
      letterSpacing: fontOpts.letterSpacing,
      lineHeight: fontOpts.lineHeight,
      // Squeeze glyphs that overflow a single cell back into their cell. The
      // default font sets draw box-drawing/block characters, and some CJK
      // faces, wider than the advance xterm assumes, which paints over the
      // neighbouring cell and breaks column alignment across the whole line.
      // WebGL renderer only (the DOM renderer lays out per cell by the browser).
      rescaleOverlappingGlyphs: true,
      scrollback: fontOpts.scrollback,
      scrollbar: { width: SCROLLBAR_WIDTH },
      cursorBlink: fontOpts.cursorBlink,
      cursorStyle: fontOpts.cursorStyle,
      cursorInactiveStyle: fontOpts.cursorInactiveStyle,
      theme: withChromeColors(themeColors as ITheme, bgActive, lightTheme),
      allowProposedApi: true,
      allowTransparency: true,
      // Light themes ship WCAG-compliant palettes, but apps still emit
      // dark-tuned bright/bold colors; bold must NOT jump to the bright set.
      drawBoldTextInBrightColors: !lightTheme,
      // The contrast floor repairs cells the application itself made
      // unreadable — it paints its own light background and leaves the
      // foreground at the terminal's default, so a dark theme would draw
      // near-white text on a near-white card (see contrastFloor.ts). The
      // renderer only touches a cell whose pair falls below the floor, so
      // the theme's own colours are untouched. A background image keeps its
      // own 4.5 floor (xterm reads a transparent background as black).
      // (Spelled minimumContrastRatio — minContrastRatio is silently ignored.)
      minimumContrastRatio: contrastFloor(contrastOpts.ratio, bgActive),
      convertEol: false,
      windowsPty: { backend: 'conpty', buildNumber: 0 }
    })

    term.attachCustomKeyEventHandler(onTerminalKey)

    if (!hostRef.current) return
    term.open(hostRef.current)

    // Unicode 11 width tables. xterm ships Unicode 6 by default, where emoji
    // and a chunk of the CJK/emoji presentation ranges are measured as narrow:
    // a shell that emits those characters leaves xterm's column count out of
    // step with the app's own idea of the line width, so everything after them
    // on that line misaligns. The addon registers the table and belongs to this
    // terminal instance, so it is disposed with `term`.
    const unicode11 = new Unicode11Addon()
    term.loadAddon(unicode11)
    term.unicode.activeVersion = '11'

    const fit = new FitAddon()
    term.loadAddon(fit)
    fitAddonRef.current = fit
    // Place any popup that was already showing (e.g. the pty started with a
    // visible completion) once the terminal surface has real dimensions.
    requestAnimationFrame(() => {
      if (termRef.current === term && suggestionsRef.current.length > 0) placeSuggestPopup()
    })

    const searchAddon = new SearchAddon()
    searchAddon.onDidChangeResults((ev) => {
      if (searchOpenRef.current && searchTermRef.current.trim()) {
        // Keep the identity of an unchanged counter: this fires on every search
        // step in a busy pane, and React bails out only on an unchanged value.
        const next = { index: Math.max(ev.resultIndex + 1, 0), count: ev.resultCount }
        setSearchResult((prev) =>
          typeof prev === 'object' && prev?.index === next.index && prev.count === next.count ? prev : next
        )
      }
    })
    term.loadAddon(searchAddon)
    searchRef.current = searchAddon

    // cwd reports straight from the shell: OSC 7 is the portable form (bash,
    // zsh, fish, iTerm2, WezTerm, kitty all speak it), OSC 9;9 is ConEmu's,
    // used by the Windows shells. Normalization happens in the main process.
    const reportCwd = (payload: string): void => {
      void window.api
        .reportCwd(payload)
        .then((cwd: string | null) => {
          if (cwd) setSessionCwd(sessionId, cwd)
        })
        .catch(() => undefined)
    }
    const oscDisposables = [
      term.parser.registerOscHandler(7, (payload) => {
        reportCwd(payload)
        return true
      }),
      term.parser.registerOscHandler(9, (payload) => {
        const value = conemuCwd(payload)
        if (value) reportCwd(value)
        return true
      })
    ]

    termRef.current = term
    // Rebind (e.g. template apply) must clear a death marker left by the
    // previous session's exit — otherwise the pane stays under the dead mask.
    deadRef.current = false
    setDead(false)
    setExitCode(0)
    // M5: reset per-session state on (re)bind — fresh line buffer, no leftovers
    // from a template apply or panel reuse; recording resumes idle.
    lineBufRef.current = ''
    ptySizeRef.current = null
    // A rebound session must not inherit the previous session's throttle window
    // — the pty spawns at a placeholder size and the shell may already be
    // drawing. The diagnostic pane id is per BIND for the same reason: leaving
    // writes/acks from the old terminal in the new pane's counters would make
    // the aggregate numbers meaningless.
    lastFitAtRef.current = 0
    if (paneDiagIdRef.current !== '') unregisterPane(paneDiagIdRef.current)
    paneDiagIdRef.current = crypto.randomUUID()
    fitLogGateRef.current = newIntervalGate()
    registerPane(paneDiagIdRef.current, { rendererMode: 'unknown' })
    setSuggestions([])
    setSuggestionIndex(0)
    if (recordingRef.current) {
      recordingRef.current = false
      setRecording(false)
    }
    applyRenderers(rendererMode, 'init')
    scheduleFit('mount')

    // xterm event hooks return IDisposable objects, api subscriptions return
    // unsubscribe functions — keep the two shapes apart or cleanup throws.
    // A fresh HighlightStream is created per session so carry data never leaks
    // across a sessionId rebind (e.g. template apply).
    const stream = new HighlightStream(compiledRules, notifyMatch, {
      respectAppColor: highlightOpts.respectAppColor
    })
    streamRef.current = stream
    // A session created while stats are on keeps collecting into the same map.
    stream.setStats(statsRef.current ?? undefined)
    // The stream holds a trailing text run for cross-chunk anchor consistency.
    // A shell prompt is exactly such a run with no follow-up data, so flush the
    // carry on a short timer — prompts render within a frame, anchors survive.
    let carryTimer: number | undefined
    // Batch xterm writes: a busy TUI delivers one IPC message per pty read,
    // and every term.write re-arms xterm's parser scheduler — hundreds of
    // tiny writes a second keep the parser permanently behind the producer,
    // which is what froze the UI for seconds after an output burst. The
    // batcher hands output over in one write per ~16ms window (the carry
    // cadence), so a flood costs one parser run per frame instead of one per
    // IPC message.
    //
    // Phase B1 measures the two halves separately, without changing either:
    //   - enqueue: how long the `term.write` call itself took;
    //   - ack: how long xterm's parser took to consume it (the write callback).
    // The callback only updates counters (and rate-limited logs): it never
    // touches the data, never re-flushes and never pauses the pty.
    const paneDiagId = paneDiagIdRef.current
    const batcher = new WriteBatcher((text) => {
      if (deadRef.current) return
      const chars = text.length
      noteWriteStart(paneDiagId, chars)
      const enqueueStart = performance.now()
      try {
        term.write(text, () => {
          // Fires when xterm's parser has consumed the chunk: `ackMs` is the
          // consume latency, counted from the handover, so it grows when the
          // parser is behind even though the enqueue itself was instant.
          const ackMs = performance.now() - enqueueStart
          noteWriteDone(paneDiagId, chars, ackMs)
          if (ackMs > SLOW_WRITE_ACK_MS) {
            const stats = getPaneStats(paneDiagId)
            if (stats !== undefined) {
              emitPerfLog(
                formatSlowWriteReport(
                  paneDiagId,
                  ackMs,
                  stats.writes.inflight,
                  stats.writes.queuedChars
                )
              )
            }
          }
        })
      } finally {
        noteWriteEnqueue(paneDiagId, performance.now() - enqueueStart)
      }
    })
    // The watchdog reads this to tell "the batcher is still holding output"
    // apart from "xterm is behind"; cleared on teardown so a rebound pane never
    // reports the old batcher's backlog.
    const paneEntry = getPaneStats(paneDiagId)
    if (paneEntry !== undefined) paneEntry.pendingCharsProbe = () => batcher.pendingChars
    const scheduleCarryFlush = (): void => {
      if (carryTimer !== undefined || !stream.hasPending()) return
      carryTimer = window.setTimeout(() => {
        carryTimer = undefined
        if (deadRef.current) return
        const rest = stream.flush()
        if (rest) batcher.push(rest)
      }, 16)
    }
    const writeHighlighted = (data: string) => {
      const out = stream.push(data)
      if (out) batcher.push(out)
      scheduleCarryFlush()
    }
    // Clickable URLs. Ctrl/Cmd+Click opens the target in the system browser;
    // the pointer cursor + underline advertise it on hover. A plain click stays
    // with the terminal (cursor placement / selection), so a link can never
    // open by accident while selecting text.
    //
    // Two sources feed one range list: the built-in URL heuristics
    // (`findUrls`) and the user's own clickable-link rules. The user rules win
    // every overlap — a rule is a deliberate statement about this output, while
    // the built-ins are guesses — and `findRuleLinks` has already dropped any
    // target that is not http(s), so a `file://`/`javascript:` template can
    // never even become an underlined range. Rules are read through
    // `linkRulesRef`, which is what makes editing them take effect without
    // rebuilding the terminal.
    const linkProvider = term.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const buffer = term.buffer.active
        // provideLinks speaks 1-based line numbers, IBuffer.getLine 0-based.
        let first = bufferLineNumber - 1
        if (first < 0) {
          callback(undefined)
          return
        }
        while (first > 0 && buffer.getLine(first)?.isWrapped) first--
        const rows: { index: number; text: string }[] = []
        for (let row = first; row < buffer.length; row++) {
          const line = buffer.getLine(row)
          if (!line || (row > first && !line.isWrapped)) break
          rows.push({ index: row, text: line.translateToString(false) })
        }
        const text = rows.map((r) => r.text).join('')
        // translateToString emits one char per cell run — a double-width char
        // is ONE char spanning TWO columns — so a char offset cannot be mapped
        // to a column with `% cols` (every CJK char on the line shifts the
        // link range). Walk the cells once and record the 1-based x / buffer
        // row of each char position in `text`.
        const cols = term.cols > 0 ? term.cols : 1
        const colAt: number[] = []
        const rowAt: number[] = []
        for (const { index: row } of rows) {
          const line = buffer.getLine(row)
          for (let col = 0; col < cols; col++) {
            if ((line?.getCell(col)?.getWidth() ?? 1) === 0) continue // wide-char tail
            colAt.push(col + 1)
            rowAt.push(row)
          }
        }
        const found = mergeLinkSpans(findRuleLinks(text, linkRulesRef.current), findUrls(text))
        const links: ILink[] = found.map((link) => {
          return {
            range: {
              start: { x: colAt[link.start] ?? 1, y: (rowAt[link.start] ?? first) + 1 },
              end: { x: colAt[link.end - 1] ?? 1, y: (rowAt[link.end - 1] ?? first) + 1 }
            },
            // The prompt shows the expanded target, so a template's result is
            // visible before the click rather than after it.
            text: link.url,
            decorations: { pointerCursor: true, underline: true },
            activate: (event: MouseEvent): void => {
              const mod = navigator.platform.toLowerCase().includes('mac')
                ? event.metaKey
                : event.ctrlKey
              if (!mod) return
              // The main process routes window.open through shell.openExternal.
              window.open(link.url, '_blank', 'noopener')
            }
          }
        })
        callback(links.length > 0 ? links : undefined)
      }
    })
    const disposables: { dispose(): void }[] = [
      ...oscDisposables,
      linkProvider,
      term.onData((data) => {
        if (!deadRef.current) writeBroadcast(sessionId, data)
        // Full-screen TUIs (vim, Claude Code, …) own the alternate buffer, their
        // own key handling and their own cursor: the line buffer, the command
        // history and the completion popup have no business there. Interfering
        // swallowed ↑/↓/Tab/Esc (Esc could not even leave vim's insert mode) and
        // wrote TUI keystrokes into the command history.
        if (term.buffer.active.type === 'alternate') {
          lineBufRef.current = ''
          if (suggestionsRef.current.length > 0) {
            suggestionsRef.current = []
            selIndexRef.current = 0
            setSuggestions([])
            setSuggestionIndex(0)
          }
          return
        }
        // M5: line capture → recordCommand + inline completion overlay. Only user
        // input reaches onData; the shell's own redraws arrive on the pty path,
        // which never touches the buffer.
        const step = stepLineBuffer(lineBufRef, data)
        if (typeof step.submit === 'string' && step.submit) {
          trackSubmittedLine(step.submit)
        }
        if (deadRef.current) {
          suggestionsRef.current = []
          selIndexRef.current = 0
          setSuggestions([])
          setSuggestionIndex(0)
        } else if (step.line) {
          ensureCompletionCache()
          // Suggest only when enabled, and drop entries identical to the line
          // already typed — a popup repeating the full input is pure noise.
          const suggestOn = useSettingsStore.getState().settings.terminal.suggestEnabled
          const list = suggestOn
            ? buildSuggestions(completionCacheRef.current, step.line).filter(
                (s) => s.command !== step.line
              )
            : []
          suggestionsRef.current = list
          selIndexRef.current = Math.min(selIndexRef.current, Math.max(list.length - 1, 0))
          if (list.length === 0) selIndexRef.current = 0
          setSuggestions(list)
          setSuggestionIndex(selIndexRef.current)
        } else {
          suggestionsRef.current = []
          selIndexRef.current = 0
          setSuggestions([])
          setSuggestionIndex(0)
        }
      }),
      term.onSelectionChange(() => {
        if (!useSettingsStore.getState().settings.terminal.copyOnSelect) return
        const sel = term.getSelection()
        if (!sel) return
        void navigator.clipboard.writeText(sel).catch(() => undefined)
      }),
      // Keep the floating completion popup pinned to wherever the text cursor
      // currently is (repositioned only while suggestions are visible; opening
      // the popup also places it once in the effect further below).
      term.onCursorMove(() => {
        if (suggestionsRef.current.length > 0) placeSuggestPopup()
      })
    ]
    // [M5] Placement for a visible popup — one measurement per popup opening,
    // so the overlay appears before a subsequent cursor-move event fires.
    if (suggestionsRef.current.length > 0) placeSuggestPopup()
    // Live data is queued until the replay lands so output keeps its order.
    let replayDone = false
    const pending: string[] = []
    // Death state, shared by the PTY_EXIT subscription and the SESSION_STATE
    // query below: the two paths must land identically.
    const markDead = (code: number | null): void => {
      // Two buffers may still hold the session's final output: the highlight
      // stream (it holds every escape-free chunk's trailing text run) and the
      // batcher (a ~16ms window of what the stream already released). Both must
      // reach xterm BEFORE the dead flag starts dropping writes — PTY_EXIT
      // lands right after the last PTY_DATA, so what is still held IS the last
      // line of output, and a dead session has no replay to re-fetch it from.
      flushPendingOutput(stream, batcher)
      deadRef.current = true
      setExitCode(code)
      setDead(true)
    }
    const unsubscribes: (() => void)[] = [
      // Routed via the shared dispatcher (one IPC listener for all panes)
      // instead of a per-pane global listener.
      subscribePtyData(sessionId, (data: string) => {
        if (deadRef.current) return
        if (!replayDone) {
          pending.push(data)
          return
        }
        writeHighlighted(data)
      }),
      subscribePtyExit(sessionId, markDead)
    ]
    // Late-subscriber catch-up: output emitted before this subscription
    // (shell banner, template-apply rebind) replays from the main buffer.
    void window.api
      .getSessionReplay(sessionId)
      .then((replay: string) => {
        if (!deadRef.current && replay) writeHighlighted(replay)
      })
      .catch(() => undefined)
      .finally(() => {
        replayDone = true
        if (!deadRef.current) for (const chunk of pending) writeHighlighted(chunk)
        pending.length = 0
      })

    // PTY_EXIT is broadcast once and never replayed, so a shell that died in
    // the gap between openSession and this subscription (or before the pane was
    // rebound to it) would leave the pane blank forever. Ask once, now that the
    // subscription can no longer miss it. `disposed` rather than deadRef: the
    // cleanup below also runs on a rebind, where the pane is alive again under
    // another session and this answer is stale.
    let disposed = false
    void window.api
      .getSessionLiveState(sessionId)
      .then((state) => {
        if (disposed || !state.exited) return
        markDead(state.exitCode)
      })
      .catch(() => undefined)

    let observer: ResizeObserver | undefined
    if (hostRef.current) {
      observer = new ResizeObserver(() => scheduleFit('resize'))
      observer.observe(hostRef.current)
      observerRef.current = observer
    }

    // Plain Ctrl/Cmd+V: not a chord xterm handles, so it used to reach the pty
    // as a literal ^V (0x16) — nothing pasted. Handled here, on the terminal
    // host in the capture phase, with preventDefault so the pty never sees it
    // and Chromium's own paste cannot double up. Text follows the same
    // single-line / multi-line rule as the Ctrl+Shift+V path.
    const host = hostRef.current
    const onPasteKey = (e: KeyboardEvent): void => {
      if (e.type !== 'keydown' || e.altKey) return
      const mod = navigator.platform.toLowerCase().includes('mac') ? e.metaKey : e.ctrlKey
      if (!mod || e.shiftKey || e.key.toLowerCase() !== 'v') return
      const target = e.target as HTMLElement | null
      const isXtermHelper =
        target instanceof HTMLTextAreaElement && target.classList.contains('xterm-helper-textarea')
      if (
        target &&
        !isXtermHelper &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return // ordinary inputs keep the browser's native paste
      }
      e.preventDefault()
      e.stopPropagation()
      void pasteFromClipboard()
    }
    host?.addEventListener('keydown', onPasteKey, true)

    // Full-screen TUIs whose mouse reporting never arrived (Windows ConPTY drops
    // the child's `\x1b[?1000h…?1003h…?1006h`, see wheelFallback.ts) leave xterm
    // with no tracking, so it degrades each notch to ESC[A/ESC[B — which such a
    // TUI either ignores or (worse) feeds to its text editor as history. Page
    // keys are what it does scroll on, so translate there. Capture phase and
    // passive:false because xterm's own wheel listener calls preventDefault;
    // when tracking IS live this returns early and changes nothing.
    const onWheelFallback = (e: WheelEvent): void => {
      const seq = wheelFallbackSequence(
        { alternate: term.buffer.active.type === 'alternate', mouseTrackingMode: term.modes.mouseTrackingMode },
        e.deltaY
      )
      if (seq === undefined) return
      e.preventDefault()
      e.stopPropagation()
      if (!deadRef.current) writeBroadcast(sessionId, seq)
    }
    host?.addEventListener('wheel', onWheelFallback, { capture: true, passive: false })

    return () => {
      if (carryTimer !== undefined) window.clearTimeout(carryTimer)
      if (ptyTimerRef.current) window.clearTimeout(ptyTimerRef.current)
      if (fitTrailingRef.current) {
        window.clearTimeout(fitTrailingRef.current)
        fitTrailingRef.current = 0
      }
      // Teardown/rebind drops whatever the batcher still holds; a rebound
      // pane re-fetches the session replay, so nothing visible is lost.
      batcher.dispose()
      host?.removeEventListener('keydown', onPasteKey, true)
      host?.removeEventListener('wheel', onWheelFallback, true)
      for (const unsubscribe of unsubscribes) unsubscribe()
      for (const disposable of disposables) disposable.dispose()
      observer?.disconnect()
      observerRef.current = null
      // The pane is unmounted or rebinding to another session: an in-flight
      // SESSION_STATE answer must not mark the next session dead.
      disposed = true
      deadRef.current = true
      if (webglRef.current) {
        webglRef.current.dispose()
        webglRef.current = null
        logWebgl('dispose', 'dom', 'teardown')
      }
      // Drop this bind's diagnostic counters on unmount/rebind: in-flight write
      // callbacks from the disposed terminal must land on a dropped entry, not
      // on the counters the next bind will publish.
      if (paneDiagId !== '') unregisterPane(paneDiagId)
      paneDiagIdRef.current = ''
      // Drop the stream with the session; a fresh one is created next bind so no
      // carry survives across sessions. The held bytes are DISCARDED on purpose:
      // a rebind re-fetches the session replay (which carries the same text),
      // and an unmount disposes the terminal two lines below — writing them
      // would be a no-op at best and a write into a dying terminal at worst.
      // The session-DEATH path does release them (see markDead): that session
      // is gone, so there is no replay to re-fetch.
      streamRef.current?.flush()
      streamRef.current = null
      term.dispose()
      termRef.current = null
      fitAddonRef.current = null
      searchRef.current = null
      if (timerRef.current) window.cancelAnimationFrame(timerRef.current)
      timerRef.current = 0
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- terminal constructed exactly once
  }, [sessionId])

  // ---- options reactivity (no instance rebuild) ----
  // Split by concern: font/cursor metrics refit on change, the palette (theme +
  // background-image mode, which decides transparency and the contrast floor)
  // repaints without a refit. Keeping them apart stops each group from
  // re-triggering the other's work on every keystroke in the settings dialog.
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.fontSize = fontOpts.fontSize
    term.options.fontFamily = quoteFontStack(appendCjk(fontOpts.fontFamily, fontOpts.cjkFontFamily))
    term.options.fontWeight = toFontWeight(fontOpts.fontWeight)
    term.options.fontWeightBold = toFontWeight(fontOpts.boldFontWeight)
    term.options.letterSpacing = fontOpts.letterSpacing
    term.options.lineHeight = fontOpts.lineHeight
    term.options.cursorBlink = fontOpts.cursorBlink
    term.options.cursorStyle = fontOpts.cursorStyle
    term.options.cursorInactiveStyle = fontOpts.cursorInactiveStyle
    // Live-appliable in xterm 6: without this the setting only took effect for
    // terminals opened after the change, which reads as "the setting is broken".
    term.options.scrollback = fontOpts.scrollback
    // Diagnostics only: label the fit with what actually changed. A scrollback
    // write and a font-size change reflow very different amounts of history, so
    // the log line has to say which one it was — and it compares the previous
    // FIELD VALUES, because this effect also runs for a group member (cursor
    // blink/style) that changes neither. See `fitTriggerFor`.
    const snapshot: FitTriggerInput = {
      fontSize: fontOpts.fontSize,
      fontFamily: fontOpts.fontFamily,
      cjkFontFamily: fontOpts.cjkFontFamily ?? '',
      fontWeight: fontOpts.fontWeight,
      boldFontWeight: fontOpts.boldFontWeight,
      letterSpacing: fontOpts.letterSpacing,
      lineHeight: fontOpts.lineHeight,
      scrollback: fontOpts.scrollback
    }
    const trigger = fitTriggerFor(prevMetricsRef.current, snapshot)
    prevMetricsRef.current = snapshot
    scheduleFit(trigger)
  }, [fontOpts, scheduleFit])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    const colors = getThemeById(themeOpts.themeId, themeOpts.customThemes).colors
    const lightTheme = isLightTheme(colors.background)
    term.options.theme = withChromeColors(colors as ITheme, bgActive, lightTheme)
    term.options.drawBoldTextInBrightColors = !lightTheme
  }, [themeOpts, bgActive])

  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.minimumContrastRatio = contrastFloor(contrastOpts.ratio, bgActive)
  }, [contrastOpts, bgActive])

  // ---- renderer mode changes: keep the instance, swap renderer, refit ----
  useEffect(() => {
    const next = rendererMode
    // The construction effect above already applied the mode on mount (this
    // effect runs on mount too); only an actual switch should re-run it.
    if (next === rendererModeRef.current) return
    if (next === 'dom') {
      applyRenderers('dom', 'switch')
    } else if (!webglRef.current) {
      applyRenderers(next, 'switch')
    }
    scheduleFit('renderer-switch')
  }, [rendererMode, applyRenderers, scheduleFit])

  // keep onClose fresh for the dead mask
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const terminalClassName = useMemo(
    () =>
      ['terminal-view', bgActive && 'has-bg-image', className]
        .filter(Boolean)
        .join(' '),
    [className, bgActive]
  )

  /**
   * [M5] Compute and store the floating popup position so it hugs the text
   * cursor. Called whenever the suggestions become visible (the cursor does not
   * move while a completion is open, so one placement per popup is enough) and
   * on every cursor move while the popup is open. Coordinates are relative to
   * `suggestHookRef` (the container that wraps the xterm surface), so `top`
   * starts from the terminal content row area.
   */
  /**
   * [M5] Compute and store the floating popup position so it hugs the text
   * cursor. Called whenever the suggestions become visible (the cursor does not
   * move while a completion is open, so one placement per popup is enough) and
   * on every cursor move while the popup is open. Coordinates are relative to
   * `suggestHookRef` (the container that wraps the xterm surface), so `top`
   * starts from the terminal content row area.
   */
  const placeSuggestPopup = useCallback((): void => {
    const term = termRef.current
    if (!term) return
    // xterm 6 internal API (`term._core._renderService.dimensions.css.cell`)
    // may change across versions — keep the guarded fallback to a
    // font-size-based cell estimate.
    const ctx = term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } } }
    const dim = ctx._core?._renderService?.dimensions?.css?.cell
    const fontSize = term.options.fontSize ?? 14
    const lineHeight = term.options.lineHeight ?? 1
    const cellWidth = dim && dim.width > 0 ? dim.width : fontSize * 0.6
    const cellHeight = dim && dim.height > 0 ? dim.height : fontSize * lineHeight
    const padLeft = 4
    const cursorX = term.buffer.active.cursorX
    const cursorY = term.buffer.active.cursorY
    const left = Math.round(cursorX * cellWidth + padLeft)
    const hook = suggestHookRef.current
    const roof = hook ? hook.getBoundingClientRect().height : 0
    const hookWidth = hook ? hook.getBoundingClientRect().width : 0
    // Keep a right-side margin so a wide popup (min 240px) never overflows the
    // terminal container — e.g. a narrow split pane with the cursor mid-text.
    const leftClamped = Math.min(Math.max(left, 0), Math.max(0, hookWidth - 240))
    // Below the cursor row by default; only flip above when there is not enough
    // room under the cursor (uses a height estimate keyed off live count).
    const popH = estimatePopupHeight(suggestionsRef.current.length)
    const belowTop = (cursorY + 1) * cellHeight
    const flip = belowTop > Math.max(roof - popH, 100)
    const top = Math.round(flip ? Math.max(0, cursorY * cellHeight - popH) : belowTop)
    setPopupPos({ left: leftClamped, top, flip })
  }, [])

  const onSearchChange = useCallback((value: string) => {
    setSearchTerm(value)
    searchTermRef.current = value
  }, [])

  const runMenuAction = useCallback(
    (action: () => void) => {
      setMenuPos(null)
      action()
      termRef.current?.focus()
    },
    []
  )

  return (
    <div className={terminalClassName} onMouseDown={() => termRef.current?.focus()} onContextMenu={openContextMenu}>
      {menuPos && (
        <>
          <div
            className="term-menu-overlay"
            onMouseDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setMenuPos(null)
              termRef.current?.focus()
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setMenuPos(null)
            }}
          />
          <div className="term-menu" style={{ left: menuPos.x, top: menuPos.y }}>
            <button
              type="button"
              className="term-menu-item"
              disabled={!menuHasSel}
              onClick={() => runMenuAction(() => void copySelection())}
            >
              <CopyOutlined />
              <span className="term-menu-label">{tFor(language, 'common.copy')}</span>
              <kbd>Ctrl+Shift+C</kbd>
            </button>
            <button
              type="button"
              className="term-menu-item"
              disabled={dead}
              onClick={() => runMenuAction(() => void pasteFromClipboard())}
            >
              <SnippetsOutlined />
              <span className="term-menu-label">{tFor(language, 'common.paste')}</span>
              <kbd>Ctrl+Shift+V</kbd>
            </button>
            <div className="term-menu-sep" />
            <button type="button" className="term-menu-item" onClick={() => runMenuAction(openSearch)}>
              <SearchOutlined />
              <span className="term-menu-label">{tFor(language, 'terminal.menu.find')}</span>
              <kbd>Ctrl+F</kbd>
            </button>
            <button type="button" className="term-menu-item" onClick={() => runMenuAction(() => termRef.current?.selectAll())}>
              <SelectOutlined />
              <span className="term-menu-label">{tFor(language, 'terminal.menu.selectAll')}</span>
              <kbd />
            </button>
            <button type="button" className="term-menu-item" onClick={() => runMenuAction(() => termRef.current?.clear())}>
              <ClearOutlined />
              <span className="term-menu-label">{tFor(language, 'terminal.menu.clear')}</span>
              <kbd />
            </button>
          </div>
        </>
      )}
      {searchOpen && (
        <SearchBar
          value={searchTerm}
          onChange={onSearchChange}
          onPrev={() => search(-1)}
          onNext={() => search(1)}
          onClose={closeSearch}
          enabled={searchTerm.trim().length > 0}
          result={searchResult}
          language={language}
        />
      )}
      <div className="term-recbar">
        {toolbar.showRecButton && (
          <button
            type="button"
            className={`term-rec-btn${recording ? ' is-recording' : ''}`}
            title={recording ? tFor(language, 'terminal.rec.stopLog') : tFor(language, 'terminal.rec.startLog')}
            aria-label={recording ? tFor(language, 'terminal.rec.stop') : tFor(language, 'terminal.rec.start')}
            onClick={() => {
              if (recording) void handleLogStop()
              else void handleLogStart()
            }}
          >
            {recording ? <PauseOutlined /> : <SoundOutlined />}
          </button>
        )}
        {toolbar.showOpenLogsButton && (
          <button
            type="button"
            className="term-rec-btn"
            title={tFor(language, 'terminal.rec.openLogs')}
            aria-label={tFor(language, 'terminal.rec.openLogs')}
            onClick={() => window.api.openLogsDir()}
          >
            <FolderOpenOutlined />
          </button>
        )}
        {toolbar.showOpenCwdButton && !isSsh && (
          <button
            type="button"
            className="term-rec-btn"
            title={tFor(language, 'terminal.rec.openCwd')}
            aria-label={tFor(language, 'terminal.rec.openCwd')}
            onClick={() => {
              const dir = getSessionCwd(sessionId)
              if (dir) void window.api.openDirectory(dir)
            }}
          >
            <ExportOutlined />
          </button>
        )}
      </div>
      <Modal
        open={paste !== null}
        title={tFor(language, 'terminal.paste.title')}
        okText={tFor(language, 'common.paste')}
        cancelText={tFor(language, 'common.cancel')}
        width={420}
        maskClosable={false}
        onOk={acceptPaste}
        onCancel={cancelPaste}
      >
        <div className="term-paste-confirm">
          <p>{tFor(language, 'terminal.paste.message')}</p>
          <Checkbox
            checked={paste?.noPrompt ?? false}
            onChange={(e) => setPaste((prev) => (prev ? { ...prev, noPrompt: e.target.checked } : prev))}
          >
            {tFor(language, 'terminal.paste.noPrompt')}
          </Checkbox>
          <Checkbox
            checked={paste?.disableDetection ?? false}
            onChange={(e) => setPaste((prev) => (prev ? { ...prev, disableDetection: e.target.checked } : prev))}
          >
            {tFor(language, 'terminal.paste.disableDetection')}
          </Checkbox>
          <p className="term-paste-confirm-hint">{tFor(language, 'terminal.paste.hint')}</p>
        </div>
      </Modal>
      {/* Relative-positioned wrapper around the xterm surface: the suggestion
          popup anchors to this box, so its coordinates start at the terminal
          content rows (the search bar above never offsets the top). */}
      <div className="term-suggest-hook" ref={suggestHookRef}>
        {popupPos !== null && suggestions.length > 0 && (
          <div
            className={'term-suggestbar' + (popupPos.flip ? ' is-flipped' : '')}
            style={{ left: popupPos.left, top: popupPos.top }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="term-suggest-list">
              {suggestions.map((s, i) => (
                <button
                  key={s.id}
                  type="button"
                  className={`term-suggest-item${i === suggestionIndex ? ' is-active' : ''}`}
                  onClick={() => handleTab(s)}
                  title={s.command}
                >
                  <span className="term-suggest-cmd">{s.command}</span>
                  {s.name && <span className="term-suggest-tag">{s.name}</span>}
                </button>
              ))}
            </div>
            <div className="term-suggest-hint">{tFor(language, 'terminal.suggest.hint')}</div>
          </div>
        )}
        <div className="terminal-view-dock" ref={hostRef}>
          {bgActive && (
            <div
              className="term-bg-image"
              style={{
                backgroundImage: `url("${toFileUrl(bgOpts.image)}")`,
                opacity: Math.min(100, Math.max(10, bgOpts.opacity)) / 100
              }}
            />
          )}
          {bgActive && bgOpts.dim > 0 && (
            <div
              className="term-bg-dim"
              style={{
                opacity: Math.min(90, Math.max(0, bgOpts.dim)) / 100
              }}
            />
          )}
          {dead && (
            <div className="term-dead-mask">
              <div>{tFor(language, 'terminal.dead.message', { code: exitCode ?? tFor(language, 'terminal.dead.unknownCode') })}</div>
              <button type="button" className="term-dead-btn" onClick={() => onCloseRef.current()}>{tFor(language, 'common.close')}</button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}