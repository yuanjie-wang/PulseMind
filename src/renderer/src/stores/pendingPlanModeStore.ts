// ── Pending 计划模式 store ──
// The plan-mode choice picked on the welcome composer, before the conversation
// it applies to exists. Same one-shot shape as pendingApprovalStore: the button
// reads it, useChatController applies it to the conversation the first message
// creates (before the session starts), and a new conversation starts in
// execution mode unless the user flipped it again.
import { create } from 'zustand'

interface PendingPlanModeState {
  /** Plan-mode choice for the conversation about to be created; null = none picked. */
  mode: boolean | null
  setMode: (mode: boolean) => void
  clearMode: () => void
}

export const usePendingPlanModeStore = create<PendingPlanModeState>((set) => ({
  mode: null,
  setMode: (mode) => set({ mode }),
  clearMode: () => set({ mode: null }),
}))

/** Read-and-clear, as a plain function so the non-React materialization path in
 *  useChatController can consume the choice without subscribing to it. */
export function takePendingPlanMode(): boolean | null {
  const { mode, clearMode } = usePendingPlanModeStore.getState()
  if (mode !== null) clearMode()
  return mode
}
