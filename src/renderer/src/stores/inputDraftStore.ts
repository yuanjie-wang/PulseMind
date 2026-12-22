// ── Composer draft store (2026-12-22) ──
// The chat composer is re-mounted with `key={conversationId ?? 'new'}`, so
// every conversation switch used to wipe whatever was half-typed — text,
// attachment chips and quoted excerpts alike (they are component state). The
// user reads that as the app losing their work.
//
// Each conversation gets one slot here; InputArea hydrates from its slot on
// mount and writes back on every change, so a draft follows the user across
// switches. Deliberately IN-MEMORY (no zustand persist): the store holds
// absolute file paths and quoted transcript text, and nothing about them is
// worth pinning to localStorage — a draft that survives the app's own restart
// is a different (and riskier: stale paths) feature. An empty draft is not
// stored, so the map only ever holds slots with something to restore.

import { create } from 'zustand'

export interface ComposerDraft {
  /** The typed text. */
  text: string
  /** Absolute paths of attached files (`[file:…]` chips). */
  files: string[]
  /** Absolute paths of attached folders (`[folder:…]` chips). */
  folders: string[]
  /** Quoted excerpts in insertion order. */
  quotes: Array<{ id: number; text: string }>
}

/** A draft with nothing in it — the value a cleared slot restores as. */
export const EMPTY_COMPOSER_DRAFT: ComposerDraft = Object.freeze({ text: '', files: [], folders: [], quotes: [] }) as ComposerDraft

/** True when the draft carries nothing a user would miss losing. */
export function isDraftEmpty(draft: ComposerDraft | undefined): boolean {
  if (!draft) return true
  return draft.text.length === 0 && draft.files.length === 0 && draft.folders.length === 0 && draft.quotes.length === 0
}

interface ComposerDraftState {
  drafts: Record<string, ComposerDraft>
  /** The slot's draft, or undefined when it holds nothing. */
  read: (slot: string) => ComposerDraft | undefined
  /** Store the draft; an empty draft removes the slot instead of keeping a
   *  record of nothing. */
  write: (slot: string, draft: ComposerDraft) => void
  /** Drop the slot (a successful send). */
  clear: (slot: string) => void
}

export const useInputDraftStore = create<ComposerDraftState>((set, get) => ({
  drafts: {},
  read: (slot) => get().drafts[slot],
  write: (slot, draft) =>
    set((state) => {
      if (isDraftEmpty(draft)) {
        if (!(slot in state.drafts)) return state
        const next = { ...state.drafts }
        delete next[slot]
        return { drafts: next }
      }
      return { drafts: { ...state.drafts, [slot]: draft } }
    }),
  clear: (slot) =>
    set((state) => {
      if (!(slot in state.drafts)) return state
      const next = { ...state.drafts }
      delete next[slot]
      return { drafts: next }
    }),
}))
