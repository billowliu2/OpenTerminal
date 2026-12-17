/**
 * Anchored placement for the new-terminal launcher panel.
 *
 * Zero runtime imports — `tests/new-terminal-launcher-view.mjs` loads this file
 * directly through Node's native type stripping. The store only ever persists
 * the plain rect data produced here; React events and DOM nodes never leave
 * the calling component.
 */

export interface LauncherAnchorRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface LauncherViewport {
  width: number
  height: number
}

export interface LauncherPanelSize {
  width: number
  height: number
}

export interface LauncherPanelPlacement {
  left: number
  top: number
  width: number
  height: number
  /** 'below' / 'above' anchor the panel to the entry; 'default' has no anchor. */
  placement: 'below' | 'above' | 'default'
}

export const LAUNCHER_GAP = 6
export const LAUNCHER_MARGIN = 8
export const LAUNCHER_PREFERRED_WIDTH = 680
export const LAUNCHER_PREFERRED_HEIGHT = 460

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Normalize an anchor into plain serializable numbers. Width/height must be
 * non-negative; right/bottom are derived so a caller can pass just the four
 * Rect fields without trusting stale right/bottom values.
 */
export function sanitizeAnchorRect(raw: unknown): LauncherAnchorRect | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const { left, top, width, height } = record
  if (!isFiniteNumber(left) || !isFiniteNumber(top) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
    return null
  }
  if (width < 0 || height < 0) return null
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height
  }
}

/** Read a serializable rect from any element-like target (null on failure). */
export function anchorRectFromTarget(target: unknown): LauncherAnchorRect | null {
  if (typeof target !== 'object' || target === null) return null
  const getter = (target as { getBoundingClientRect?: unknown }).getBoundingClientRect
  if (typeof getter !== 'function') return null
  try {
    const rect = (getter as () => unknown).call(target)
    return sanitizeAnchorRect(rect)
  } catch {
    return null
  }
}

/**
 * Serialize `event.currentTarget` from a React mouse/keyboard event. Missing
 * or non-element targets yield null so the panel falls back to the default
 * position instead of crashing.
 */
export function anchorRectFromEvent(event: unknown): LauncherAnchorRect | null {
  if (typeof event !== 'object' || event === null) return null
  return anchorRectFromTarget((event as { currentTarget?: unknown }).currentTarget)
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(max, Math.max(min, value))
}

function finiteOr(value: unknown, fallback: number): number {
  return isFiniteNumber(value) && value > 0 ? value : fallback
}

/**
 * Place the non-modal panel inside the viewport. Anchored entries open just
 * below the trigger (right-aligned to it when the panel would cross the right
 * edge); when there is no room below it tries above, otherwise it clamps into
 * the viewport. Without an anchor it lands near the top-centre of the window.
 * Small viewports shrink the panel and let the inner panes scroll.
 */
export function placeLauncherPanel(
  anchor: LauncherAnchorRect | null | undefined,
  viewport: LauncherViewport,
  preferred: LauncherPanelSize = {
    width: LAUNCHER_PREFERRED_WIDTH,
    height: LAUNCHER_PREFERRED_HEIGHT
  },
  margin: number = LAUNCHER_MARGIN,
  gap: number = LAUNCHER_GAP
): LauncherPanelPlacement {
  const vw = finiteOr(viewport?.width, 0)
  const vh = finiteOr(viewport?.height, 0)
  const availW = Math.max(0, vw - margin * 2)
  const availH = Math.max(0, vh - margin * 2)
  const width = Math.min(finiteOr(preferred?.width, LAUNCHER_PREFERRED_WIDTH), availW)
  const height = Math.min(finiteOr(preferred?.height, LAUNCHER_PREFERRED_HEIGHT), availH)
  const maxLeft = Math.max(margin, vw - margin - width)
  const maxTop = Math.max(margin, vh - margin - height)

  if (!anchor) {
    const left = clamp(Math.round((vw - width) / 2), margin, maxLeft)
    const top = clamp(Math.round(vh * 0.16), margin, maxTop)
    return { left, top, width, height, placement: 'default' }
  }

  let left = anchor.left
  if (left + width > vw - margin) left = anchor.right - width
  left = clamp(Math.round(left), margin, maxLeft)

  let top = anchor.bottom + gap
  let placement: 'below' | 'above' = 'below'
  if (top + height > vh - margin) {
    const above = anchor.top - gap - height
    if (above >= margin) {
      top = above
      placement = 'above'
    } else {
      top = clamp(top, margin, maxTop)
    }
  }
  top = clamp(Math.round(top), margin, maxTop)

  return { left, top, width, height, placement }
}
