import { create } from 'zustand'

import type { WorkspaceMode } from './workspaceMode'

/**
 * 工作区模式类型来自 `./workspaceMode`（单一事实源），这里只 re-export，
 * 免得两份 `WorkspaceMode` 声明各自漂移。
 */
export type { WorkspaceMode }

interface WorkspaceModeState {
  mode: WorkspaceMode
  setMode: (mode: WorkspaceMode) => void
}

const LS_KEY = 'ot.workspaceMode'

function readInitial(): WorkspaceMode {
  try {
    const v = window.localStorage.getItem(LS_KEY)
    if (v === 'ssh' || v === 'usage') return v
    return 'terminal'
  } catch {
    return 'terminal'
  }
}

/**
 * 全局工作区模式 store。IconRail 的模式入口、Workspace 的分流、
 * ConnectionSidebar 的区块过滤都订阅它。
 */
export const useWorkspaceModeStore = create<WorkspaceModeState>((set) => ({
  mode: readInitial(),
  setMode: (mode) => {
    try {
      window.localStorage.setItem(LS_KEY, mode)
    } catch {
      // ignore
    }
    set({ mode })
  }
}))
