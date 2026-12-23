// ── Preview editor autosave scheduler ──
// Pure timer/state machine behind the preview source editor's auto-save. The
// save itself stays in preview-save.ts (one write sequence shared with ⌘S and
// the toolbar); this module owns only WHEN a dirty draft should be written:
// debounce after the last edit, skip external-conflict banners, never overlap
// a save for the same path, and never tight-retry a failed write.
//
// Kept React-free so the debounce / in-flight / typed-during-save branches can
// be exercised with fake timers in tests (tests/preview-autosave.test.ts).

import { isDirty, type DraftEntry } from '../../stores/preview-edit'

/** Idle time after a keystroke before the draft is written. */
export const PREVIEW_AUTOSAVE_DELAY_MS = 900

export interface PreviewAutosaveState {
  drafts: Record<string, DraftEntry>
  externalChanges: Record<string, true>
}

export type PreviewAutosaveTimer = ReturnType<typeof setTimeout>

export interface PreviewAutosaveOptions {
  delayMs?: number
  getState: () => PreviewAutosaveState
  /** Must resolve true when the write succeeded, false when it failed. */
  save: (path: string) => Promise<boolean>
  setTimeoutFn?: (fn: () => void, ms: number) => PreviewAutosaveTimer
  clearTimeoutFn?: (timer: PreviewAutosaveTimer) => void
}

export interface PreviewAutosaveScheduler {
  /** Re-evaluate drafts after a store change (or explicitly with a snapshot). */
  sync: (state?: PreviewAutosaveState) => void
  dispose: () => void
  /** Test/inspection helper: paths with a debounce timer pending. */
  pendingPaths: () => string[]
}

export function createPreviewAutosaveScheduler(opts: PreviewAutosaveOptions): PreviewAutosaveScheduler {
  const delayMs = opts.delayMs ?? PREVIEW_AUTOSAVE_DELAY_MS
  const setTimer = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimeoutFn ?? ((timer) => clearTimeout(timer))
  const timers = new Map<string, PreviewAutosaveTimer>()
  // Last dirty content observed per path: unrelated store updates (save state,
  // reload ticks, selection) must not keep pushing the debounce deadline out.
  const seen = new Map<string, string>()
  const inFlight = new Set<string>()
  const rerun = new Set<string>()
  let disposed = false

  const eligibleEntry = (state: PreviewAutosaveState, path: string): DraftEntry | null => {
    const entry = state.drafts[path]
    if (!entry || !isDirty(entry) || state.externalChanges[path]) return null
    return entry
  }

  const clear = (path: string): void => {
    const timer = timers.get(path)
    if (timer !== undefined) {
      clearTimer(timer)
      timers.delete(path)
    }
  }

  const schedule = (path: string): void => {
    if (disposed) return
    clear(path)
    const timer = setTimer(() => {
      timers.delete(path)
      void fire(path)
    }, delayMs)
    timers.set(path, timer)
  }

  const sync = (state: PreviewAutosaveState = opts.getState()): void => {
    if (disposed) return
    const paths = new Set<string>([...Object.keys(state.drafts), ...seen.keys(), ...timers.keys()])
    for (const path of paths) {
      const entry = eligibleEntry(state, path)
      if (!entry) {
        clear(path)
        seen.delete(path)
        rerun.delete(path)
        continue
      }
      if (seen.get(path) === entry.content) continue
      seen.set(path, entry.content)
      // A new edit (or a conflict banner just dismissed with 保留我的修改)
      // restarts the idle countdown for this path.
      schedule(path)
    }
  }

  const fire = async (path: string): Promise<void> => {
    if (disposed) return
    const before = opts.getState()
    const entry = eligibleEntry(before, path)
    if (!entry) return
    if (inFlight.has(path)) {
      rerun.add(path)
      return
    }
    const startedContent = entry.content
    inFlight.add(path)
    let ok = false
    try {
      ok = await opts.save(path)
    } catch {
      ok = false
    } finally {
      inFlight.delete(path)
    }
    if (disposed) return
    const after = opts.getState()
    if (rerun.delete(path)) {
      const latest = eligibleEntry(after, path)
      if (latest) {
        seen.set(path, latest.content)
        schedule(path)
      }
      return
    }
    const latest = eligibleEntry(after, path)
    if (!latest) return
    // Successful write while more text landed mid-flight (or the store still
    // marks it dirty): run one more debounced pass. A failed write deliberately
    // waits for the next user edit — no toast/retry loop on every timer tick.
    if (ok && latest.content !== startedContent) {
      seen.set(path, latest.content)
      schedule(path)
    }
  }

  return {
    sync,
    dispose: () => {
      disposed = true
      for (const timer of timers.values()) clearTimer(timer)
      timers.clear()
      seen.clear()
      rerun.clear()
    },
    pendingPaths: () => [...timers.keys()],
  }
}
