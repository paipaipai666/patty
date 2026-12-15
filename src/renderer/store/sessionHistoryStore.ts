import { create } from 'zustand'
import type { SessionHistorySnapshot, SessionHistoryTurnDetail } from '../../shared/sessionHistoryTypes'

export type SessionHistoryDetail =
  | { status: 'loading' }
  | { status: 'ready'; detail: SessionHistoryTurnDetail }
  | { status: 'error'; error: string }

export interface PaneSessionHistoryState {
  status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'
  snapshot: SessionHistorySnapshot | null
  error: string | null
  selectedEntryId: string | null
  detail: SessionHistoryDetail | null
}

interface SessionHistoryStore {
  byPane: Record<string, PaneSessionHistoryState | undefined>
  generation: Record<string, number>
  start: (paneId: string) => Promise<void>
  refresh: (paneId: string, options?: { quiet?: boolean }) => Promise<void>
  select: (paneId: string, entryId: string) => Promise<void>
  step: (paneId: string, direction: -1 | 1) => void
  clearSelection: (paneId: string) => void
  stop: (paneId: string) => void
}

const emptyState: PaneSessionHistoryState = {
  status: 'idle',
  snapshot: null,
  error: null,
  selectedEntryId: null,
  detail: null
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export const useSessionHistoryStore = create<SessionHistoryStore>((set, get) => ({
  byPane: {},
  generation: {},

  start: async (paneId) => {
    const state = get().byPane[paneId]
    if (state?.status === 'loading' || state?.status === 'ready') return
    await get().refresh(paneId)
  },

  refresh: async (paneId, options) => {
    const previous = get().byPane[paneId]
    const quiet = Boolean(options?.quiet && previous?.status === 'ready')
    const generation = (get().generation[paneId] ?? 0) + 1
    set((state) => ({
      generation: { ...state.generation, [paneId]: generation },
      byPane: {
        ...state.byPane,
        [paneId]: {
          ...(state.byPane[paneId] ?? emptyState),
          status: quiet ? 'ready' : 'loading',
          error: null,
          ...(quiet ? {} : { selectedEntryId: null, detail: null })
        }
      }
    }))
    try {
      const snapshot = await window.terminalAPI.sessionHistorySnapshot(paneId)
      if (get().generation[paneId] !== generation) return
      set((state) => {
        const current = state.byPane[paneId] ?? emptyState
        const sameConversation = current.snapshot?.source === snapshot.source
          && current.snapshot.conversationId === snapshot.conversationId
        const selectedEntryId = quiet && sameConversation && snapshot.turns.some((turn) => turn.entryId === current.selectedEntryId)
          ? current.selectedEntryId
          : null
        const retainDetail = selectedEntryId && (current.detail?.status === 'loading'
          || (current.detail?.status === 'ready' && current.detail.detail.revision === snapshot.revision))
        return {
          byPane: {
            ...state.byPane,
            [paneId]: {
              status: snapshot.turns.length ? 'ready' : 'unavailable',
              snapshot,
              error: null,
              selectedEntryId,
              detail: retainDetail ? current.detail : null
            }
          }
        }
      })
    } catch (error) {
      if (get().generation[paneId] !== generation) return
      const message = messageOf(error)
      set((state) => {
        return {
          byPane: {
            ...state.byPane,
            [paneId]: {
              ...emptyState,
              status: message.includes('No local session file') || message.includes('No conversation turns were found') ? 'unavailable' : 'error',
              error: message,
              detail: null
            }
          }
        }
      })
    }
  },

  select: async (paneId, entryId) => {
    const state = get().byPane[paneId]
    if (!state?.snapshot) return
    const turn = state.snapshot.turns.find((item) => item.entryId === entryId)
    if (!turn) return
    if (state.detail?.status === 'ready' && state.detail.detail.entryId === entryId && state.detail.detail.revision === state.snapshot.revision) {
      set((current) => {
        const pane = current.byPane[paneId]
        if (!pane) return current
        return { byPane: { ...current.byPane, [paneId]: { ...pane, selectedEntryId: entryId } } }
      })
      return
    }
    const loading = { status: 'loading' } as const
    set((current) => ({
      byPane: {
        ...current.byPane,
        [paneId]: { ...(current.byPane[paneId] ?? state), selectedEntryId: entryId, detail: loading }
      }
    }))
    try {
      const detail = await window.terminalAPI.sessionHistoryTurn(paneId, entryId)
      const current = get().byPane[paneId]
      if (current?.detail !== loading) return
      if (current.snapshot?.revision !== detail.revision) await get().refresh(paneId, { quiet: true })
      if (get().byPane[paneId]?.snapshot?.revision !== detail.revision || detail.entryId !== entryId) {
        throw new Error('The conversation changed while loading the turn.')
      }
      set((current) => {
        const pane = current.byPane[paneId]
        if (pane?.detail !== loading || pane.selectedEntryId !== entryId) return current
        return { byPane: { ...current.byPane, [paneId]: { ...pane, detail: { status: 'ready', detail } } } }
      })
    } catch (error) {
      set((current) => {
        const pane = current.byPane[paneId]
        if (pane?.detail !== loading || pane.selectedEntryId !== entryId) return current
        return { byPane: { ...current.byPane, [paneId]: { ...pane, detail: { status: 'error', error: messageOf(error) } } } }
      })
    }
  },

  step: (paneId, direction) => {
    const state = get().byPane[paneId]
    const turns = state?.snapshot?.turns ?? []
    if (!turns.length) return
    const index = turns.findIndex((turn) => turn.entryId === state?.selectedEntryId)
    const next = index === -1 ? (direction > 0 ? 0 : turns.length - 1) : Math.max(0, Math.min(turns.length - 1, index + direction))
    void get().select(paneId, turns[next]!.entryId)
  },

  clearSelection: (paneId) => {
    set((current) => {
      const pane = current.byPane[paneId]
      if (!pane) return current
      return { byPane: { ...current.byPane, [paneId]: { ...pane, selectedEntryId: null, detail: null } } }
    })
  },

  stop: (paneId) => {
    set((state) => {
      const next = { ...state.byPane }
      delete next[paneId]
      return {
        byPane: next,
        generation: { ...state.generation, [paneId]: (state.generation[paneId] ?? 0) + 1 }
      }
    })
  }
}))
