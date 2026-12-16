import { create } from 'zustand'

import type { NewTerminalPlacement } from './terminalPlacement'

export type { NewTerminalPlacement }

interface NewTerminalLauncherState {
  /** Whether the singleton launcher modal is open. */
  open: boolean
  /** Where the new panel should land; the latest request wins. */
  placement: NewTerminalPlacement
  /** Bumped on every `request()` so a re-open can reset component state. */
  requestId: number
  /** Bumped on every `requestBlank()`; Workspace watches this to add a blank shell. */
  blankRequestId: number
  /** Open the launcher for `placement`. */
  request: (placement: NewTerminalPlacement) => void
  /** Skip the modal and create a blank terminal in `placement`. */
  requestBlank: (placement: NewTerminalPlacement) => void
  /** Close the launcher without creating anything. */
  close: () => void
}

/**
 * Module-level singleton store for the new-terminal launcher.
 *
 * `createTabActions` renders in dockview's own header slot and cannot reach
 * `Workspace.addTerminal`, so every entry point only records a request here;
 * `Workspace` subscribes for blank requests and renders the one Modal instance.
 */
export const useNewTerminalLauncherStore = create<NewTerminalLauncherState>((set) => ({
  open: false,
  placement: { kind: 'default' },
  requestId: 0,
  blankRequestId: 0,
  request: (placement) =>
    set((state) => ({
      open: true,
      placement,
      requestId: state.requestId + 1
    })),
  requestBlank: (placement) =>
    set((state) => ({
      placement,
      blankRequestId: state.blankRequestId + 1
    })),
  close: () => set({ open: false })
}))
