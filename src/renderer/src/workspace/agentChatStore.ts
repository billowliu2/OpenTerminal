import { create } from 'zustand'

import type {
  AgentChatConfigKind,
  AgentChatConfigResult,
  AgentChatEventEnvelope,
  AgentChatFailureReason,
  AgentChatOpenOptions,
  AgentChatOpenResult,
  AgentChatPromptResult
} from '@shared/agentChat'
import {
  applyAgentChatReplay,
  initialAgentChatView,
  reduceAgentChatEvent,
  type AgentChatViewState
} from './agentChatViewModel'

/** Why `open` failed in the renderer (IPC errors are folded into `ipc`). */
export type AgentChatOpenFailureReason = AgentChatFailureReason | 'cli-missing' | 'ipc'

export interface AgentChatOpenFailure {
  reason: AgentChatOpenFailureReason
  message: string
}

export interface AgentChatEntry {
  view: AgentChatViewState
  opening: boolean
  openError?: AgentChatOpenFailure
}

export interface AgentChatStoreState {
  chats: Record<string, AgentChatEntry>
  ensureChat: (chatId: string) => void
  open: (options: AgentChatOpenOptions) => Promise<AgentChatOpenResult>
  /** Record a renderer-side open failure (CLI not detected, IPC threw). */
  setOpenFailure: (chatId: string, failure: AgentChatOpenFailure) => void
  prompt: (chatId: string, text: string) => Promise<AgentChatPromptResult>
  cancel: (chatId: string) => Promise<void>
  respondPermission: (chatId: string, requestId: string, optionId: string | null) => Promise<void>
  respondQuestion: (chatId: string, requestId: string, answers: Record<string, unknown> | null) => Promise<void>
  setConfig: (chatId: string, kind: AgentChatConfigKind, value: string) => Promise<AgentChatConfigResult>
  close: (chatId: string) => Promise<void>
  drop: (chatId: string) => void
}

let unsubscribeEvents: (() => void) | null = null

function ensureEventSubscription(): void {
  if (unsubscribeEvents !== null) return
  if (typeof window === 'undefined' || window.api?.onAgentChatEvent === undefined) return
  unsubscribeEvents = window.api.onAgentChatEvent((envelope: AgentChatEventEnvelope) => {
    if (!envelope || typeof envelope.chatId !== 'string') return
    // Unknown chatIds are dropped: the panel always opens before live events
    // for it can matter, so a stray event has nobody to render it.
    useAgentChatStore.setState((state) => {
      const entry = state.chats[envelope.chatId]
      if (!entry) return state
      const view = reduceAgentChatEvent(entry.view, envelope)
      if (view === entry.view) return state
      return { chats: { ...state.chats, [envelope.chatId]: { ...entry, view } } }
    })
  })
}

/** Detach the event listener (HMR / tests); any later open re-arms it. */
export function disposeAgentChatStore(): void {
  unsubscribeEvents?.()
  unsubscribeEvents = null
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim().slice(0, 300)
  if (typeof error === 'string' && error.trim().length > 0) return error.trim().slice(0, 300)
  return String(error).slice(0, 300)
}

function newEntry(): AgentChatEntry {
  return { view: initialAgentChatView(), opening: false }
}

export const useAgentChatStore = create<AgentChatStoreState>((set, get) => ({
  chats: {},

  ensureChat: (chatId) => {
    ensureEventSubscription()
    if (get().chats[chatId]) return
    set((state) => ({ chats: { ...state.chats, [chatId]: newEntry() } }))
  },

  open: async (options) => {
    ensureEventSubscription()
    const chatId = options.chatId
    set((state) => {
      const existing = state.chats[chatId]
      if (existing) {
        return {
          chats: { ...state.chats, [chatId]: { ...existing, opening: true, openError: undefined } }
        }
      }
      return {
        chats: {
          ...state.chats,
          [chatId]: { view: initialAgentChatView(), opening: true, openError: undefined }
        }
      }
    })
    let result: AgentChatOpenResult
    try {
      result = await window.api.agentChatOpen(options)
    } catch (error) {
      const failure: AgentChatOpenFailure = { reason: 'ipc', message: errorText(error) }
      set((state) => {
        const entry = state.chats[chatId] ?? newEntry()
        return { chats: { ...state.chats, [chatId]: { ...entry, opening: false, openError: failure } } }
      })
      return { ok: false, reason: 'internal', message: failure.message }
    }
    set((state) => {
      const entry = state.chats[chatId] ?? newEntry()
      if (!result.ok) {
        return { chats: { ...state.chats, [chatId]: { ...entry, opening: false, openError: result } } }
      }
      const base =
        entry.view.generation === result.generation ? entry.view : initialAgentChatView()
      const view = applyAgentChatReplay(
        base,
        result.events,
        result.generation,
        typeof result.firstSeq === 'number' ? result.firstSeq : 1
      )
      return {
        chats: {
          ...state.chats,
          [chatId]: { view: { ...view, generation: result.generation }, opening: false, openError: undefined }
        }
      }
    })
    return result
  },

  setOpenFailure: (chatId, failure) => {
    ensureEventSubscription()
    set((state) => {
      const entry = state.chats[chatId] ?? newEntry()
      return { chats: { ...state.chats, [chatId]: { ...entry, opening: false, openError: failure } } }
    })
  },

  prompt: async (chatId, text) => {
    try {
      return await window.api.agentChatPrompt(chatId, text)
    } catch (error) {
      return { ok: false, reason: 'closed', message: errorText(error) }
    }
  },

  cancel: async (chatId) => {
    try {
      await window.api.agentChatCancel(chatId)
    } catch {
      // A cancel racing a closed chat is not worth surfacing.
    }
  },

  respondPermission: async (chatId, requestId, optionId) => {
    try {
      await window.api.agentChatPermissionRespond(chatId, requestId, optionId)
    } catch {
      // The card clears from the resolved event; a failed IPC means it is gone.
    }
  },

  respondQuestion: async (chatId, requestId, answers) => {
    try {
      await window.api.agentChatQuestionRespond(chatId, requestId, answers)
    } catch {
      // Same as above: the resolved event is the source of truth.
    }
  },

  setConfig: async (chatId, kind, value) => {
    try {
      return await window.api.agentChatSetConfig(chatId, kind, value)
    } catch (error) {
      return { ok: false, reason: 'closed', message: errorText(error) }
    }
  },

  close: async (chatId) => {
    try {
      await window.api.agentChatClose(chatId)
    } catch {
      // Closing an already-dead chat is idempotent in the main process.
    }
  },

  drop: (chatId) => {
    set((state) => {
      if (!state.chats[chatId]) return state
      const chats = { ...state.chats }
      delete chats[chatId]
      return { chats }
    })
  }
}))
