// ── Session file-change store (2026-10-28 工作区树会话改动着色) ──
// The renderer-side copy of each live session's file-change ledger, keyed by
// conversation id, so the 工作区 tree can paint its rows without threading the
// session mirror through four component layers (ChatView → WorkbenchPane →
// WorkspacePane → WorkspaceTree). Writers of `byConversation`: useConversationEngine's
// event fold (the `file_changes` event lands here as it lands in the mirror)
// and the tree's own initial pull (engineCall `getFileChanges` on mount — the
// desktop mirror never snapshots, so a tree mounted after the writes happened
// would otherwise start blank).
//
// `turnStartByConversation` (2026-12-27 回合分桶) is the paired half: the
// ledger's entries as of the last real user turn (engine prepareTurn marks it;
// the `file_turn_start` event, the initial pull `getFileTurnStart` and the
// snapshot's `fileTurnStart` all carry it). The tree's 「只看本轮」 derives
// `turnChangeDelta(byConversation, turnStartByConversation)` — neither half
// alone can. Nothing here persists: a restart gives every conversation a fresh
// engine and therefore an empty ledger (whose hydrated baseline equals its
// entries, so the turn view honestly shows nothing until the next turn).

import { create } from 'zustand'
import type { SessionFileChange } from '../../../shared/agent-protocol'

/** One shared empty list so an unpainted conversation's selector result is
 *  referentially stable (the tree memoizes its paint map on it). */
export const NO_FILE_CHANGES: SessionFileChange[] = []

/** Same stability story for the turn baseline (absent = no live engine has
 *  reported one yet). */
export const NO_TURN_START: SessionFileChange[] = []

interface SessionFileChangesState {
  byConversation: Record<string, SessionFileChange[]>
  turnStartByConversation: Record<string, SessionFileChange[]>
  set: (conversationId: string, changes: SessionFileChange[]) => void
  setTurnStart: (conversationId: string, turnStart: SessionFileChange[]) => void
  /** The conversation's mirror was evicted or reset: forget its ledger copy. */
  drop: (conversationId: string) => void
}

export const useSessionFileChangesStore = create<SessionFileChangesState>()((set) => ({
  byConversation: {},
  turnStartByConversation: {},

  set: (conversationId, changes) =>
    set((s) => ({ byConversation: { ...s.byConversation, [conversationId]: changes } })),

  setTurnStart: (conversationId, turnStart) =>
    set((s) => ({ turnStartByConversation: { ...s.turnStartByConversation, [conversationId]: turnStart } })),

  drop: (conversationId) =>
    set((s) => {
      const next = { ...s.byConversation }
      const nextTurnStart = { ...s.turnStartByConversation }
      let changed = false
      if (conversationId in next) {
        delete next[conversationId]
        changed = true
      }
      if (conversationId in nextTurnStart) {
        delete nextTurnStart[conversationId]
        changed = true
      }
      return changed ? { byConversation: next, turnStartByConversation: nextTurnStart } : s
    }),
}))
