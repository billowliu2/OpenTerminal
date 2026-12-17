import { create } from 'zustand'

import type { NewTerminalPlacement } from './terminalPlacement'
import { sanitizeAnchorRect, type LauncherAnchorRect } from './newTerminalLauncherAnchor'

export type { NewTerminalPlacement, LauncherAnchorRect }

interface NewTerminalLauncherState {
  /** Whether the singleton launcher panel is open. */
  open: boolean
  /** Where the new panel should land; the latest request wins. */
  placement: NewTerminalPlacement
  /** Serialized trigger rect for anchored placement (null = default position). */
  anchor: LauncherAnchorRect | null
  /** Bumped on every `request()` so a re-open can reset component state. */
  requestId: number
  /** Bumped on every `requestBlank()`; Workspace watches this to add a blank shell. */
  blankRequestId: number
  /** Open the launcher for `placement`, optionally anchored to a serialized rect. */
  request: (placement: NewTerminalPlacement, anchor?: LauncherAnchorRect | null) => void
  /** Skip the launcher and create a blank terminal in `placement`. */
  requestBlank: (placement: NewTerminalPlacement) => void
  /** Close the launcher without creating anything. */
  close: () => void
}

/**
 * Module-level singleton store for the new-terminal launcher.
 *
 * `createTabActions` renders in dockview's own header slot and cannot reach
 * `Workspace.addTerminal`, so every entry point only records a request here;
 * `Workspace` subscribes for blank requests and renders the one launcher
 * panel. Requests carry plain rect data (never a React event or DOM node).
 */
export const useNewTerminalLauncherStore = create<NewTerminalLauncherState>((set) => ({
  open: false,
  placement: { kind: 'default' },
  anchor: null,
  requestId: 0,
  blankRequestId: 0,
  request: (placement, anchor) =>
    set((state) => ({
      open: true,
      placement,
      anchor: sanitizeAnchorRect(anchor),
      requestId: state.requestId + 1
    })),
  requestBlank: (placement) =>
    set((state) => ({
      placement,
      blankRequestId: state.blankRequestId + 1
    })),
  close: () => set({ open: false, anchor: null })
}))
