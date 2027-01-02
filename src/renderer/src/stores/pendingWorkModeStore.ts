// ── Pending 工作模式 store ──
// The work-mode pick made on the welcome composer, before the conversation it
// applies to exists. Same one-shot shape as pendingPlanModeStore: the menu reads
// it, useChatController applies it to the conversation the first message
// creates (before the session starts), and a new conversation starts in auto
// mode unless the user picked another tier.
import { create } from 'zustand'
import type { WorkMode } from '../../../shared/work-mode'

interface PendingWorkModeState {
  /** Work-mode choice for the conversation about to be created; null = none picked. */
  mode: WorkMode | null
  setMode: (mode: WorkMode) => void
  clearMode: () => void
}

export const usePendingWorkModeStore = create<PendingWorkModeState>((set) => ({
  mode: null,
  setMode: (mode) => set({ mode }),
  clearMode: () => set({ mode: null }),
}))

/** Read-and-clear, as a plain function so the non-React materialization path in
 *  useChatController can consume the choice without subscribing to it. */
export function takePendingWorkMode(): WorkMode | null {
  const { mode, clearMode } = usePendingWorkModeStore.getState()
  if (mode !== null) clearMode()
  return mode
}
