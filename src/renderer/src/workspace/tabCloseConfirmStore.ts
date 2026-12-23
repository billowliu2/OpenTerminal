import { create } from 'zustand'
import type { IDockviewPanel } from 'dockview-react'

import { useSettingsStore } from '@renderer/settings/store'
import { panelsNeedingCloseConfirm } from './tabCloseRules'

function closeLiveTargets(targets: readonly IDockviewPanel[]): void {
  const seen = new Set<IDockviewPanel>()
  for (const target of targets) {
    if (seen.has(target)) continue
    seen.add(target)
    if (!target.group.panels.includes(target)) continue
    try {
      target.api.close()
    } catch {
      // A panel already torn down by another close path is gone either way.
    }
  }
}

interface TabCloseConfirmState {
  pending: IDockviewPanel[] | null
  request: (targets: readonly IDockviewPanel[]) => void
  cancel: () => void
  confirm: () => void
}

export const useTabCloseConfirmStore = create<TabCloseConfirmState>((set, get) => ({
  pending: null,
  request: (targets) => {
    const list = Array.from(new Set(targets.filter(Boolean)))
    if (list.length === 0) return
    const terminal = useSettingsStore.getState().settings.terminal
    if (panelsNeedingCloseConfirm(list, terminal).length === 0) {
      closeLiveTargets(list)
      return
    }
    set({ pending: list })
  },
  cancel: () => set({ pending: null }),
  confirm: () => {
    const pending = get().pending
    set({ pending: null })
    if (pending) closeLiveTargets(pending)
  }
}))

export function requestCloseTargets(targets: readonly IDockviewPanel[]): void {
  useTabCloseConfirmStore.getState().request(targets)
}
