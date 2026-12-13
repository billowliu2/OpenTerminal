import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  FileAddOutlined,
  FileOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  FormOutlined,
  ReloadOutlined,
  SafetyOutlined,
  UploadOutlined,
  ZoomInOutlined,
  ZoomOutOutlined
} from '@ant-design/icons'
import { App, Button, Checkbox, Dropdown, Input, Modal, Popconfirm, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import type { SftpEntry, TransferProgressEvent } from '@shared/sftp'
import { DEFAULT_LANGUAGE, tFor, type Language } from '@shared/i18n'
import { useSettingsStore } from '@renderer/settings/store'
import './sftp.css'

/** Remote file browser for one SSH session (M4). */
export interface FilePanelProps {
  sessionId: string
}

/**
 * Permission bits: [owner r,w,x, group r,w,x, other r,w,x, setuid, setgid, sticky].
 * The last three (indices 9..11) only exist as the 4th octal digit — the grid
 * does not toggle them, the octal input does.
 */
type PermBits = boolean[]

const MODE_LETTERS = ['r', 'w', 'x', 'r', 'w', 'x', 'r', 'w', 'x']
/** x-column index → index of the special bit that changes its letter. */
const SPECIAL_BIT_AT: Record<number, number> = { 2: 9, 5: 10, 8: 11 }

const emptyBits = (): PermBits => Array.from({ length: 12 }, () => false)

function parseModeBits(mode: string | undefined): PermBits {
  const chars = mode ? Array.from(mode.slice(1)) : []
  const bits = emptyBits()
  for (let i = 0; i < 9; i++) {
    const c = chars[i]
    if (c == null || c === '-') continue
    // uppercase S/T means "special bit set, execute bit clear"
    bits[i] = c !== 'S' && c !== 'T'
  }
  if (chars[2] === 's' || chars[2] === 'S') bits[9] = true
  if (chars[5] === 's' || chars[5] === 'S') bits[10] = true
  if (chars[8] === 't' || chars[8] === 'T') bits[11] = true
  return bits
}

function formatModeType(mode: string | undefined): string {
  if (!mode || mode.length === 0) return '-'
  return mode[0]
}

function bitsToModeStr(type: string, bits: PermBits): string {
  const letters = MODE_LETTERS.map((on, i) => {
    const special = SPECIAL_BIT_AT[i]
    if (special !== undefined && bits[special]) {
      // setuid/setgid → s/S, sticky → t/T
      return bits[i] ? (i === 8 ? 't' : 's') : i === 8 ? 'T' : 'S'
    }
    return bits[i] ? on : '-'
  })
  return type + letters.join('')
}

/** e.g. r+w+x = 7 → returns the 3-bit octal digit (0..7). */
function octalDigit(start: number, bits: PermBits): number {
  return (bits[start] ? 4 : 0) + (bits[start + 1] ? 2 : 0) + (bits[start + 2] ? 1 : 0)
}

function bitsToOctal(bits: PermBits): string {
  // Concatenate octal digits as a string — 5,1,1 → "511". (The previous
  // arithmetic version computed 5*64+1*8+1 = 329 decimal, which is NOT the
  // octal "511" and made chmod a silent no-op when both sides agreed on the
  // same wrong value.)
  const special = (bits[9] ? 4 : 0) + (bits[10] ? 2 : 0) + (bits[11] ? 1 : 0)
  const perms = `${octalDigit(0, bits)}${octalDigit(3, bits)}${octalDigit(6, bits)}`
  // Keep the 3-digit form when no special bit is set so it round-trips with
  // what main sends (its mode string is 9 bits wide).
  return special > 0 ? `${special}${perms}` : perms
}

/** tFor() falls back to the key itself when a translation is missing. */
function tOr(lang: Language, key: string, fallback: string): string {
  const value = tFor(lang, key)
  return value === key ? fallback : value
}

/** FinalShell-style size: a unit at every magnitude, one decimal from KB up. */
function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

/** e.g. "2023/8/10 17:24" — a full year, unpadded month/day, padded clock. */
function fmtTime(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * Owner column: names parsed from the OpenSSH longname when available, numeric
 * uid/gid otherwise. The numeric form is what the permission dialog edits, so
 * it stays reachable through the cell's title tooltip.
 */
function ownerLabel(e: SftpEntry): string {
  if (e.owner && e.group) return `${e.owner}/${e.group}`
  if (e.owner) return e.owner
  if (e.group) return `/${e.group}`
  if (e.uid != null && e.gid != null) return `${e.uid}/${e.gid}`
  if (e.uid != null) return String(e.uid)
  if (e.gid != null) return String(e.gid)
  return '—'
}

/** Permission-grid labels are resolved per render so they follow the language. */
function permRowLabels(lang: Language): string[] {
  return [
    tFor(lang, 'ssh.file.permRowOwner'),
    tFor(lang, 'ssh.file.permRowGroup'),
    tFor(lang, 'ssh.file.permRowOther')
  ]
}

function permColLabels(lang: Language): string[] {
  return [
    tFor(lang, 'ssh.file.permColRead'),
    tFor(lang, 'ssh.file.permColWrite'),
    tFor(lang, 'ssh.file.permColExec')
  ]
}

/**
 * Row height at scale 1, in px — the single source of truth for the list's
 * geometry. The actual height is `BASE_ROW_HEIGHT * scale` and reaches CSS as
 * the `--sftp-row-h` variable, so `.sftp-row` must never hard-code a height.
 */
const BASE_ROW_HEIGHT = 26
/** Rows rendered above and below the viewport so a fast scroll never blanks. */
const OVERSCAN = 8
/**
 * Above this entry count the list switches to windowed rendering. Each row
 * carries an antd Dropdown, so a node_modules-sized listing (tens of thousands
 * of entries) mounted at once locked the window up entirely; below the
 * threshold a plain map is cheaper than the bookkeeping.
 */
const VIRTUALIZE_THRESHOLD = 200

const FONT_SCALE_KEY = 'openterminal.sftpFontScale'
const MIN_FONT_SCALE = 0.8
const MAX_FONT_SCALE = 1.8
const FONT_SCALE_STEP = 0.1

/** Clamped scale with a tolerance for float drift across 0.1 steps. */
function normalizeScale(value: number): number {
  const clamped = Math.min(MAX_FONT_SCALE, Math.max(MIN_FONT_SCALE, value))
  // 0.8 + 0.1 * 3 = 1.1000000000000001, so round to the step's precision.
  return Math.round(clamped * 10) / 10
}

/** Persisted zoom level; anything unreadable or out of range falls back to 1. */
function readStoredScale(): number {
  try {
    const raw = window.localStorage.getItem(FONT_SCALE_KEY)
    if (raw == null) return 1
    const parsed = Number(raw)
    if (!Number.isFinite(parsed) || parsed < MIN_FONT_SCALE || parsed > MAX_FONT_SCALE) return 1
    return normalizeScale(parsed)
  } catch {
    return 1
  }
}

/** Sortable columns. Directories always lead, whatever the key. */
type SortKey = 'name' | 'size' | 'mtime'
type SortDir = 'asc' | 'desc'

/** Slice of the entry list to mount for the current scroll position. */
interface WindowSlice {
  start: number
  end: number
}

/** First index to render for a given scroll offset, row height and viewport. */
function windowStart(scrollTop: number, rowHeight: number): number {
  return Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN)
}

interface PermissionModalProps {
  open: boolean
  sessionId: string
  entry: SftpEntry | null
  onClose: () => void
  onSaved: () => void
  /** from FilePanel, which owns the language subscription — see there */
  language: Language
}

function PermissionModal({ open, sessionId, entry, onClose, onSaved, language }: PermissionModalProps): React.JSX.Element {
  const { message } = App.useApp()
  const [bits, setBits] = useState<PermBits>(emptyBits)
  const [octal, setOctal] = useState('')
  const [uid, setUid] = useState('')
  const [gid, setGid] = useState('')
  const [saving, setSaving] = useState(false)
  const hasUidGid = entry != null && (entry.uid != null || entry.gid != null)
  /** lstat failed while listing → no mode to compare against or preserve. */
  const modeKnown = Boolean(entry?.mode)
  const rowLabels = permRowLabels(language)
  const colLabels = permColLabels(language)

  const modeStr = useMemo(() => {
    if (!entry) return { type: '-', str: '---------' }
    return { type: formatModeType(entry.mode), str: (entry.mode ?? '').slice(1) || '---------' }
  }, [entry])

  // seed state when opening
  useEffect(() => {
    if (!open) return
    if (entry) {
      const b = parseModeBits(entry.mode)
      setBits(b)
      setOctal(entry.mode ? bitsToOctal(b) : '')
      setUid(entry.uid != null ? String(entry.uid) : '')
      setGid(entry.gid != null ? String(entry.gid) : '')
    } else {
      setBits(emptyBits())
      setOctal('')
      setUid('')
      setGid('')
    }
  }, [open, entry])

  const applyOctal = (v: string | null): void => {
    const s = (v ?? '').trim()
    if (/^[0-7]{1,4}$/.test(s)) {
      const num = parseInt(s, 8) || 0
      const special = s.length === 4 ? parseInt(s[0], 8) : 0
      setBits([
        (num >> 6) & 4 ? true : false,
        (num >> 6) & 2 ? true : false,
        (num >> 6) & 1 ? true : false,
        (num >> 3) & 4 ? true : false,
        (num >> 3) & 2 ? true : false,
        (num >> 3) & 1 ? true : false,
        num & 4 ? true : false,
        num & 2 ? true : false,
        num & 1 ? true : false,
        (special & 4) !== 0,
        (special & 2) !== 0,
        (special & 1) !== 0
      ])
    }
    setOctal(s)
  }

  const toggleBit = (idx: number): void => {
    // Computed outside the updater on purpose: calling setOctal from inside
    // setBits' updater is a side effect in a function React may call twice
    // (StrictMode) or replay, and a replayed setOctal would desync the octal
    // field from the checkboxes. One click = one event = one fresh `bits`.
    const next = bits.slice()
    next[idx] = !next[idx]
    setBits(next)
    setOctal(bitsToOctal(next))
  }

  /** Non-negative integer input, '' meaning "keep current". */
  const parseId = (v: string): number | null => {
    const s = v.trim()
    if (s === '') return null
    const n = Number(s)
    return Number.isInteger(n) && n >= 0 ? n : null
  }
  const idInvalid = (v: string): boolean => v.trim() !== '' && parseId(v) === null

  const onSave = (): void => {
    void (async () => {
      if (!entry) return
      setSaving(true)
      try {
        const octalStr = bitsToOctal(bits)
        const curOctal = entry.mode ? bitsToOctal(parseModeBits(entry.mode)) : null
        // Unknown mode (lstat failed): bits start all-false, so only chmod when
        // the user actually touched something — otherwise an untouched dialog
        // would send "chmod 000".
        const modeChanged = curOctal === null ? bits.some(Boolean) : octalStr !== curOctal
        // Only chown when the uid/gid actually differ from the entry's current
        // owner — the inputs are seeded with the current values, so "untouched"
        // would otherwise chown on every save.
        const newUid = parseId(uid)
        const newGid = parseId(gid)
        const ownerChanged =
          (newUid !== null && newUid !== entry.uid) || (newGid !== null && newGid !== entry.gid)

        if (modeChanged) {
          await window.api.chmodRemote(sessionId, entry.path, octalStr)
        }
        if (ownerChanged) {
          const u = newUid ?? entry.uid ?? 0
          const g = newGid ?? entry.gid ?? 0
          await window.api.chownRemote(sessionId, entry.path, u, g)
        }
        if (modeChanged || ownerChanged) {
          message.success(tFor(language, 'ssh.file.permApplied'))
        }
        onClose()
        onSaved()
      } catch (err) {
        message.error((err as Error).message)
      } finally {
        setSaving(false)
      }
    })()
  }

  return (
    <Modal
      title={tFor(language, 'ssh.file.permTitle', { name: entry?.name ?? '' })}
      open={open}
      onOk={onSave}
      onCancel={onClose}
      confirmLoading={saving}
      okText={tFor(language, 'common.save')}
      cancelText={tFor(language, 'common.cancel')}
      okButtonProps={{ disabled: idInvalid(uid) || idInvalid(gid) }}
      width={380}
    >
      <div className="sftp-perm">
        {entry && (
          <div className="sftp-perm-mode">
            <span className="sftp-perm-sym">{modeStr.str}</span>
            <span className="sftp-perm-octal">{bitsToOctal(bits)}</span>
          </div>
        )}

        <div className="sftp-perm-grid">
          <div className="sftp-perm-grid-head">
            <span />
            {colLabels.map((l) => (
              <span key={l}>{l}</span>
            ))}
          </div>
          {rowLabels.map((row, r) => (
            <div className="sftp-perm-grid-row" key={row}>
              <span className="sftp-perm-grid-label">{row}</span>
              {colLabels.map((_, c) => {
                const idx = r * 3 + c
                return (
                  <Checkbox key={idx} checked={bits[idx]} onChange={() => toggleBit(idx)} />
                )
              })}
            </div>
          ))}
        </div>

        <div className="sftp-perm-octal-input">
          <span className="sftp-perm-label">{tFor(language, 'ssh.file.octal')}</span>
          <Input
            value={octal}
            onChange={(e) => applyOctal(e.target.value)}
            placeholder={tFor(language, 'ssh.file.octalPlaceholder')}
            addonAfter={bitsToModeStr(modeStr.type, bits)}
          />
        </div>

        <div className="sftp-perm-own">
          <div className="sftp-perm-own-field">
            <span className="sftp-perm-label">UID</span>
            <Input
              value={uid}
              onChange={(e) => setUid(e.target.value)}
              placeholder={hasUidGid ? tFor(language, 'ssh.file.keepEmpty') : '0'}
            />
          </div>
          <div className="sftp-perm-own-field">
            <span className="sftp-perm-label">GID</span>
            <Input
              value={gid}
              onChange={(e) => setGid(e.target.value)}
              placeholder={hasUidGid ? tFor(language, 'ssh.file.keepEmpty') : '0'}
            />
          </div>
        </div>
        <div className="sftp-perm-hint">{tFor(language, 'ssh.file.ownerHint')}</div>
        {entry && !modeKnown && <div className="sftp-perm-hint">{tFor(language, 'ssh.file.modeUnavailable')}</div>}
        {(idInvalid(uid) || idInvalid(gid)) && (
          <div className="sftp-perm-hint">{tFor(language, 'main.sftp.invalidUidGid')}</div>
        )}
      </div>
    </Modal>
  )
}

/**
 * Memoized: `sessionId` is the only prop and it is stable for the panel's
 * lifetime, so dragging the SSH divider (which re-renders SshBottomPanel on
 * every pointermove) no longer re-renders the whole file browser. Switching to
 * a different directory still works — it is internal state.
 *
 * The stable prop is also why the language has to be subscribed here: memo
 * blocks the parent's re-render, and the panel lives in dockview's own render
 * slot on top of that, so nothing else would ever re-render it. Every string
 * below therefore goes through `tFor(language, …)` — `t()` would read the
 * module-level language of whatever render last touched it.
 */
export const FilePanel = memo(function FilePanel({ sessionId }: FilePanelProps): React.JSX.Element {
  const language = useSettingsStore((s) => s.settings.system.language ?? DEFAULT_LANGUAGE)
  const { message, modal } = App.useApp()
  const [dir, setDir] = useState('/')
  const [entries, setEntries] = useState<SftpEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<SftpEntry | null>(null)
  const [menuEntry, setMenuEntry] = useState<SftpEntry | null>(null)
  const [mkdirOpen, setMkdirOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [permOpen, setPermOpen] = useState(false)
  const [inputValue, setInputValue] = useState('')
  /** Sort column + direction; directories always lead regardless of the key. */
  const [sortKey, setSortKey] = useState<SortKey>('name')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  /** Font zoom, persisted per user rather than per session. */
  const [scale, setScale] = useState(readStoredScale)

  const rowHeight = Math.round(BASE_ROW_HEIGHT * scale)
  const scaleVars = {
    '--sftp-scale': scale,
    '--sftp-row-h': `${rowHeight}px`,
    '--sftp-fs': `${13 * scale}px`,
    '--sftp-fs-meta': `${12 * scale}px`
  } as React.CSSProperties

  const entriesSorted = useMemo((): SftpEntry[] => {
    const mul = sortDir === 'asc' ? 1 : -1
    return entries.slice().sort((a, b) => {
      // Grouping beats the chosen key: directories always lead.
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      if (sortKey === 'size') return (a.size - b.size) * mul
      if (sortKey === 'mtime') return (a.mtime - b.mtime) * mul
      return a.name.localeCompare(b.name) * mul
    })
  }, [entries, sortKey, sortDir])

  const toggleSort = (key: SortKey): void => {
    if (key === sortKey) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))
      return
    }
    setSortKey(key)
    setSortDir('asc')
  }

  const adjustScale = useCallback((delta: number): void => {
    setScale((prev) => normalizeScale(prev + delta))
  }, [])

  // Persist outside the updater: React may replay updater functions, and any
  // side effect in there is not allowed to run more than once.
  useEffect(() => {
    try {
      window.localStorage.setItem(FONT_SCALE_KEY, String(scale))
    } catch {
      // ignore
    }
  }, [scale])

  // Windowed list state. `viewportH` is measured off the scroll container and
  // `firstVisible` only advances when the scroll offset crosses a row boundary,
  // so dragging the scrollbar re-renders at most once per rowHeight of travel.
  const listRef = useRef<HTMLDivElement | null>(null)
  const [viewportH, setViewportH] = useState(0)
  const [firstVisible, setFirstVisible] = useState(0)
  const virtualized = entriesSorted.length > VIRTUALIZE_THRESHOLD

  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const measure = (): void => setViewportH(el.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
    // `error` swaps the scroll container out for the error banner, so the
    // observer has to be re-attached whenever the container is replaced.
  }, [error])

  // React's onWheel is registered passively, so preventDefault() there is a
  // no-op and Ctrl+wheel would zoom the whole window instead. An explicit
  // non-passive listener is the only way to swallow it.
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey) return
      e.preventDefault()
      adjustScale(e.deltaY < 0 ? FONT_SCALE_STEP : -FONT_SCALE_STEP)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
    // `error` swaps the scroll container, so the listener has to move with it.
  }, [error, adjustScale])

  // A new directory starts at the top; the stale scroll offset would otherwise
  // leave the window slice pointing past the (now shorter) listing.
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = 0
    setFirstVisible(0)
  }, [dir])

  // Zooming changes the row height, so the offset that used to be row N now
  // points at a different row — realign the window with what the viewport shows.
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    setFirstVisible(windowStart(el.scrollTop, rowHeight))
  }, [rowHeight])

  const onListScroll = useCallback(() => {
    const el = listRef.current
    if (!el) return
    const start = windowStart(el.scrollTop, rowHeight)
    setFirstVisible((prev) => (prev === start ? prev : start))
  }, [rowHeight])

  const slice = useMemo((): WindowSlice => {
    const visible = Math.ceil(viewportH / rowHeight) + OVERSCAN * 2
    return { start: firstVisible, end: Math.min(entriesSorted.length, firstVisible + visible) }
  }, [viewportH, firstVisible, rowHeight, entriesSorted.length])

  /** the entry the context menu is operating on (selected when right-clicked) */
  const menuTarget = menuEntry ?? selected

  /**
   * The rows carry their own context-menu Dropdown, so a right click on one
   * bubbles up to the container's trigger too and both menus would open. antd
   * installs its trigger in the bubble phase, so the flag is recorded in the
   * capture phase (which React dispatches first) and read by `onOpenChange`.
   */
  const contextMenuInRowRef = useRef(false)
  const [blankMenuOpen, setBlankMenuOpen] = useState(false)

  /** Monotonic token: only the most recently issued listing may paint state. */
  const refreshSeqRef = useRef(0)
  /** Mirrors `dir` for callbacks created before a navigation (upload finish). */
  const dirRef = useRef(dir)
  /** Unsubscribe handles for the transfer listeners the in-flight uploads
   *  registered. A Set, not a single ref: a second upload must not orphan the
   *  first one's handle — it could then never be removed, and its terminal
   *  event would never refresh the listing. */
  const uploadOffsRef = useRef<Set<() => void>>(new Set())

  useEffect(() => {
    return () => {
      // An upload can still be running — or never deliver a terminal event —
      // when the panel unmounts; without this its IPC listener outlives it.
      for (const off of uploadOffsRef.current) off()
      uploadOffsRef.current.clear()
    }
  }, [])

  const refresh = useCallback(
    async (target: string): Promise<void> => {
      const seq = ++refreshSeqRef.current
      setLoading(true)
      setError('')
      try {
        const list = await window.api.listRemote(sessionId, target)
        // A slower earlier listing (breadcrumb click racing a double-click) must
        // never overwrite a newer one; only the latest request may paint.
        if (seq !== refreshSeqRef.current) return
        dirRef.current = target
        setEntries(list)
        setDir(target)
        setSelected(null)
      } catch (err) {
        if (seq !== refreshSeqRef.current) return
        setError((err as Error).message)
      } finally {
        // The spinner belongs to the latest request; a stale one completing
        // first must not hide it while the latest is still in flight.
        if (seq === refreshSeqRef.current) setLoading(false)
      }
    },
    [sessionId]
  )

  useEffect(() => {
    void refresh('/')
  }, [refresh])

  const segments = dir.split('/').filter(Boolean)
  const jumpTo = (index: number): string => '/' + segments.slice(0, index + 1).join('/')
  const parent = '/' + segments.slice(0, -1).join('/')

  const selectedPath = selected?.path ?? ''

  /** local file name as main computes it for the remote path (basename). */
  const remoteNameOf = (local: string): string => local.split(/[\\/]/).pop() ?? local

  /**
   * Start the upload. The listener is registered BEFORE the transfer id is
   * known: uploadRemote resolves with the id right away while the transfer
   * itself runs detached, so a small file can finish before the id arrives —
   * registering afterwards would miss the terminal event and never refresh.
   */
  const startUpload = (files: string[]): void => {
    let targetId: string | null = null
    let settled = false
    const earlyTerminalIds: string[] = []
    const finish = (): void => {
      if (settled) return
      settled = true
      off()
      uploadOffsRef.current.delete(off)
      // `dir` here is the directory the upload was started from; if the user
      // has navigated away since, refreshing it would yank the panel back.
      if (dirRef.current === dir) void refresh(dir)
    }
    const off = window.api.onTransferProgress((e: TransferProgressEvent) => {
      if (e.state !== 'done' && e.state !== 'error' && e.state !== 'cancelled') return
      if (targetId === null) {
        earlyTerminalIds.push(e.transferId)
        return
      }
      if (e.transferId === targetId) finish()
    })
    uploadOffsRef.current.add(off)
    window.api.uploadRemote(sessionId, files, dir).then(
      (id: string) => {
        targetId = id
        if (earlyTerminalIds.includes(id)) finish()
      },
      (err: unknown) => {
        off()
        uploadOffsRef.current.delete(off)
        message.error((err as Error).message)
      }
    )
  }

  const doUpload = (): void => {
    void (async () => {
      try {
        // Explicit type: env.d.ts resolves `AppApi` through a wrong path, so
        // `window.api` is untyped and the callback params lose their context.
        const files: string[] = await window.api.pickFiles()
        if (files.length === 0) return
        // Main opens the target with 'w' (truncate), so an existing file would
        // be silently overwritten — ask first, like delete and clear-history do.
        const existing = files.map(remoteNameOf).filter((name) => entries.some((e) => e.name === name))
        if (existing.length === 0) {
          startUpload(files)
          return
        }
        const desc = tOr(language, 'ssh.file.overwriteDesc', '')
        modal.confirm({
          title: tOr(language, 'ssh.file.overwriteTitle', tFor(language, 'ssh.file.uploadFile')),
          content: (
            <div>
              {existing.map((name) => (
                <div key={name}>{name}</div>
              ))}
              {desc && <div>{desc}</div>}
            </div>
          ),
          okText: tFor(language, 'common.ok'),
          okButtonProps: { danger: true },
          cancelText: tFor(language, 'common.cancel'),
          onOk: () => startUpload(files)
        })
      } catch (err) {
        message.error((err as Error).message)
      }
    })()
  }

  const doDownload = (entry: SftpEntry): void => {
    void (async () => {
      try {
        const dirTo = await window.api.pickDirectory()
        if (!dirTo) return
        await window.api.downloadRemote(sessionId, [entry.path], dirTo)
      } catch (err) {
        message.error((err as Error).message)
      }
    })()
  }

  const doDelete = (): void => {
    void (async () => {
      if (!selected) return
      try {
        await window.api.deleteRemote(sessionId, [selected.path])
        void refresh(dir)
      } catch (err) {
        message.error((err as Error).message)
      }
    })()
  }

  const doMkdir = (): void => {
    void (async () => {
      const name = inputValue.trim()
      if (!name) return
      try {
        await window.api.mkdirRemote(sessionId, dir, name)
        setMkdirOpen(false)
        setInputValue('')
        void refresh(dir)
      } catch (err) {
        message.error((err as Error).message)
      }
    })()
  }

  const doRename = (): void => {
    void (async () => {
      const name = inputValue.trim()
      if (!name || !selected) return
      try {
        const to = `${dir.replace(/\/$/, '')}/${name}`
        await window.api.renameRemote(sessionId, selected.path, to)
        setRenameOpen(false)
        setInputValue('')
        void refresh(dir)
      } catch (err) {
        message.error((err as Error).message)
      }
    })()
  }

  const doCopyPath = (entry: SftpEntry): void => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(entry.path)
        message.success(tFor(language, 'ssh.file.pathCopied'))
      } catch {
        message.error(tFor(language, 'ssh.file.copyPathFailed'))
      }
    })()
  }

  /** opens the mkdir modal in create-a-file mode (no-op: new files unsupported) */
  const menu: MenuProps = useMemo(() => {
    const target = menuTarget
    const isDir = target?.isDir
    const canAction = target != null
    return {
      items: [
        { key: 'refresh', label: tFor(language, 'ssh.file.refresh'), icon: <ReloadOutlined /> },
        { type: 'divider' },
        {
          key: 'open',
          label: isDir ? tFor(language, 'ssh.file.open') : tFor(language, 'ssh.file.download'),
          icon: isDir ? <FolderOpenOutlined /> : <DownloadOutlined />,
          disabled: !canAction
        },
        {
          key: 'download',
          label: tFor(language, 'ssh.file.download'),
          icon: <DownloadOutlined />,
          disabled: !canAction || Boolean(isDir)
        },
        { key: 'upload', label: tFor(language, 'ssh.file.upload'), icon: <UploadOutlined /> },
        {
          key: 'rename',
          label: tFor(language, 'ssh.file.rename'),
          icon: <FormOutlined />,
          disabled: !canAction
        },
        {
          type: 'submenu',
          key: 'new',
          label: tFor(language, 'ssh.file.new'),
          icon: <FileAddOutlined />,
          children: [
            { key: 'mkdir', label: tFor(language, 'ssh.file.newFolder'), icon: <FolderAddOutlined /> }
            // 新建文件：无现成 SFTP 创建文件 API（main 仅 mkdir/rename/chmod/chown），不做
          ]
        },
        { type: 'divider' },
        {
          key: 'copyPath',
          label: tFor(language, 'ssh.file.copyPath'),
          icon: <CopyOutlined />,
          disabled: !canAction
        },
        {
          key: 'permission',
          label: tFor(language, 'ssh.file.permission'),
          icon: <SafetyOutlined />,
          disabled: !canAction
        },
        { key: 'delete', label: tFor(language, 'common.delete'), icon: <DeleteOutlined />, danger: true, disabled: !canAction }
      ],
      onClick: ({ key }) => {
        const entry = menuTarget
        if (key === 'refresh') {
          void refresh(dir)
        } else if (key === 'open') {
          if (!entry) return
          if (entry.isDir) void refresh(entry.path)
          else doDownload(entry)
        } else if (key === 'download') {
          if (entry && !entry.isDir) doDownload(entry)
        } else if (key === 'upload') {
          doUpload()
        } else if (key === 'rename') {
          setInputValue(entry?.name ?? '')
          setRenameOpen(true)
        } else if (key === 'mkdir') {
          setInputValue('')
          setMkdirOpen(true)
        } else if (key === 'copyPath') {
          if (entry) doCopyPath(entry)
        } else if (key === 'permission') {
          setPermOpen(true)
        } else if (key === 'delete') {
          modal.confirm({
            title: tFor(language, 'ssh.file.deleteTitle'),
            content: entry ? `${entry.name}（${entry.path}）` : undefined,
            okText: tFor(language, 'common.delete'),
            okButtonProps: { danger: true },
            cancelText: tFor(language, 'common.cancel'),
            onOk: () =>
              new Promise<void>((resolve, reject) => {
                if (!entry) {
                  resolve()
                  return
                }
                window.api.deleteRemote(sessionId, [entry.path]).then(
                  () => {
                    void refresh(dir)
                    resolve()
                  },
                  (err: unknown) => reject(err)
                )
              })
          })
        }
      }
    }
    // `entries` is read by doUpload's overwrite check — a stale snapshot could
    // skip the "file exists" confirmation that protects main's truncating 'w'.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuTarget, dir, entries, refresh, language])

  /** One directory entry: icon+name, size, mtime, permissions, owner + menu. */
  const renderRow = (e: SftpEntry): React.JSX.Element => (
    <Dropdown
      key={e.path}
      menu={menu}
      trigger={['contextMenu']}
      getPopupContainer={() => document.body}
      onOpenChange={(open) => {
        if (!open) setMenuEntry(null)
      }}
    >
      <div
        className={`sftp-row${selected?.path === e.path ? ' sftp-row-selected' : ''}`}
        onClick={() => setSelected(e)}
        onContextMenu={() => {
          setSelected(e)
          setMenuEntry(e)
        }}
        onDoubleClick={() => (e.isDir ? void refresh(e.path) : doDownload(e))}
      >
        <span className="sftp-icon">{e.isDir ? <FolderOutlined className="sftp-icon-dir" /> : <FileOutlined />}</span>
        <span className="sftp-name" title={e.name}>
          {e.name}
        </span>
        <span className="sftp-size" title={e.isDir ? '' : `${e.size} bytes`}>
          {e.isDir ? '' : fmtSize(e.size)}
        </span>
        <span className="sftp-time">{fmtTime(e.mtime)}</span>
        <span className="sftp-mode" title={e.mode ?? tFor(language, 'ssh.file.modeUnavailable')}>
          {e.mode ?? '----------'}
        </span>
        <span className="sftp-owner" title={`UID ${e.uid ?? '—'} / GID ${e.gid ?? '—'}`}>
          {ownerLabel(e)}
        </span>
      </div>
    </Dropdown>
  )

  /** Sortable header cell; the arrow only shows on the active column. */
  const headCell = (key: SortKey, colClass: string, label: string): React.JSX.Element => (
    <span
      className={`sftp-head-cell ${colClass}${sortKey === key ? ' sftp-head-on' : ''}`}
      onClick={() => toggleSort(key)}
    >
      {label}
      <span className="sftp-head-arrow">{sortKey === key ? (sortDir === 'asc' ? '▲' : '▼') : ''}</span>
    </span>
  )

  return (
    <div className="sftp-panel" style={scaleVars}>
      <div className="sftp-toolbar">
        <Tooltip title={tFor(language, 'ssh.file.up')}>
          <Button
            type="text"
            size="small"
            icon={<ArrowUpOutlined />}
            disabled={dir === '/'}
            onClick={() => void refresh(parent)}
          />
        </Tooltip>
        <Tooltip title={tFor(language, 'ssh.file.refresh')}>
          <Button type="text" size="small" icon={<ReloadOutlined />} onClick={() => void refresh(dir)} />
        </Tooltip>
        <Tooltip title={tFor(language, 'ssh.file.newFolder')}>
          <Button
            type="text"
            size="small"
            icon={<FolderAddOutlined />}
            onClick={() => {
              setInputValue('')
              setMkdirOpen(true)
            }}
          />
        </Tooltip>
        <Tooltip title={tFor(language, 'ssh.file.uploadFile')}>
          <Button type="text" size="small" icon={<UploadOutlined />} onClick={doUpload} />
        </Tooltip>
        <Tooltip title={tFor(language, 'ssh.file.downloadSelected')}>
          <Button
            type="text"
            size="small"
            icon={<DownloadOutlined />}
            disabled={!selected}
            onClick={() => selected && doDownload(selected)}
          />
        </Tooltip>
        <Tooltip title={tFor(language, 'ssh.file.rename')}>
          <Button
            type="text"
            size="small"
            icon={<FormOutlined />}
            disabled={!selected}
            onClick={() => {
              setInputValue(selected?.name ?? '')
              setRenameOpen(true)
            }}
          />
        </Tooltip>
        <Tooltip title={tFor(language, 'ssh.file.permOwner')}>
          <Button
            type="text"
            size="small"
            icon={<SafetyOutlined />}
            disabled={!selected}
            onClick={() => setPermOpen(true)}
          />
        </Tooltip>
        <Popconfirm
          title={tFor(language, 'ssh.file.deleteTitle')}
          okText={tFor(language, 'common.delete')}
          cancelText={tFor(language, 'common.cancel')}
          onConfirm={doDelete}
        >
          <Button type="text" size="small" icon={<DeleteOutlined />} disabled={!selected} danger />
        </Popconfirm>
        <span className="sftp-toolbar-gap" />
        <Tooltip title={tFor(language, 'ssh.file.zoomOut')}>
          <Button
            type="text"
            size="small"
            icon={<ZoomOutOutlined />}
            disabled={scale <= MIN_FONT_SCALE}
            onClick={() => adjustScale(-FONT_SCALE_STEP)}
          />
        </Tooltip>
        <Tooltip title={tFor(language, 'ssh.file.zoomIn')}>
          <Button
            type="text"
            size="small"
            icon={<ZoomInOutlined />}
            disabled={scale >= MAX_FONT_SCALE}
            onClick={() => adjustScale(FONT_SCALE_STEP)}
          />
        </Tooltip>
      </div>

      <div className="sftp-breadcrumb">
        <span className="sftp-crumb" onClick={() => void refresh('/')}>
          /
        </span>
        {segments.map((seg, i) => (
          <span key={i} className="sftp-crumb" onClick={() => void refresh(jumpTo(i))}>
            {seg}/
          </span>
        ))}
      </div>

      {error ? (
        <div className="sftp-error">{error}</div>
      ) : (
        <Dropdown
          menu={menu}
          trigger={['contextMenu']}
          getPopupContainer={() => document.body}
          open={blankMenuOpen}
          onOpenChange={(open) => {
            // The rows carry their own Dropdown; a right click on one bubbles up
            // here too and would open both menus. The row's handler flags the
            // click (in the capture phase, which runs first), so this trigger
            // refuses to open for it.
            if (open && contextMenuInRowRef.current) return
            setBlankMenuOpen(open)
            if (!open) setMenuEntry(null)
          }}
        >
          <div
            className="sftp-list"
            ref={listRef}
            onScroll={onListScroll}
            onContextMenuCapture={(e) => {
              const inRow = (e.target as HTMLElement).closest('.sftp-row') != null
              contextMenuInRowRef.current = inRow
              if (inRow) {
                // A row click must not leave a blank-area menu behind; the row
                // opens its own. (Re-opening is refused above, so this only ever
                // closes.)
                setBlankMenuOpen(false)
                return
              }
              // Blank space (or the empty/loading hint): the menu keeps only the
              // target-less entries, every row action disables itself.
              setSelected(null)
              setMenuEntry(null)
            }}
          >
            <div className="sftp-head">
              <span className="sftp-head-cell" />
              {headCell('name', 'sftp-col-name', tFor(language, 'ssh.file.colName'))}
              {headCell('size', 'sftp-col-size', tFor(language, 'ssh.file.colSize'))}
              {headCell('mtime', 'sftp-col-time', tFor(language, 'ssh.file.colModified'))}
              <span className="sftp-head-cell sftp-col-mode">{tFor(language, 'ssh.file.colPerm')}</span>
              <span className="sftp-head-cell sftp-col-owner">{tFor(language, 'ssh.file.colOwner')}</span>
            </div>
            {loading && entriesSorted.length === 0 && (
              <div className="sftp-empty">{tFor(language, 'ssh.file.loading')}</div>
            )}
            {!loading && entriesSorted.length === 0 && <div className="sftp-empty">{tFor(language, 'ssh.file.empty')}</div>}
            {virtualized ? (
              <div className="sftp-list-virtual" style={{ height: entriesSorted.length * rowHeight }}>
                <div
                  className="sftp-list-window"
                  style={{ transform: `translateY(${slice.start * rowHeight}px)` }}
                >
                  {entriesSorted.slice(slice.start, slice.end).map(renderRow)}
                </div>
              </div>
            ) : (
              entriesSorted.map(renderRow)
            )}
          </div>
        </Dropdown>
      )}

      <PermissionModal
        open={permOpen}
        sessionId={sessionId}
        entry={selected}
        onClose={() => setPermOpen(false)}
        onSaved={() => void refresh(dir)}
        language={language}
      />
      <Modal
        title={tFor(language, 'ssh.file.newFolder')}
        open={mkdirOpen}
        onOk={doMkdir}
        onCancel={() => setMkdirOpen(false)}
        okText={tFor(language, 'ssh.file.create')}
        cancelText={tFor(language, 'common.cancel')}
        width={360}
      >
        <Input
          autoFocus
          placeholder={tFor(language, 'ssh.file.folderName')}
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onPressEnter={doMkdir}
        />
      </Modal>
      <Modal
        title={tFor(language, 'ssh.file.renameTitle', { name: selected?.name ?? '' })}
        open={renameOpen}
        onOk={doRename}
        onCancel={() => setRenameOpen(false)}
        okText={tFor(language, 'common.ok')}
        cancelText={tFor(language, 'common.cancel')}
        width={360}
      >
        <Input
          autoFocus
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onPressEnter={doRename}
        />
      </Modal>
    </div>
  )
})
