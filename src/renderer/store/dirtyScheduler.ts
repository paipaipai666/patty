import type { PersistedState } from '../../shared/stateTypes'
import { toast } from './toastStore'

const FLUSH_DELAY_MS = 1000

let dirty = false
let flushTimer: ReturnType<typeof setTimeout> | null = null
let buildPersistedState: (() => PersistedState | null) | null = null
let saving: Promise<void> | null = null

export function configureDirtyScheduler(builder: () => PersistedState | null): void {
  buildPersistedState = builder
  dirty = false
}

export function markDirty(): void {
  dirty = true
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    void flushNow().catch(() => toast('Could not save your workspace. Patty will retry on the next change or when you close the window.'))
  }, FLUSH_DELAY_MS)
}

export async function flushNow(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  while (dirty || saving) {
    if (saving) {
      await saving
      continue
    }
    const state = buildPersistedState?.()
    if (!state) return
    dirty = false
    try {
      saving = window.terminalAPI.stateSave(state)
      await saving
    } catch (error) {
      dirty = true
      throw error
    } finally {
      saving = null
    }
  }
}
