// ── Preview pane tab-list operations (PLAN-preview-pane §设计2) ──
// Pure helpers over the per-conversation tab list — no store, no React — so
// vitest covers them directly. `path` is the tab identity: the same file
// never opens twice.

import { baseName, detectFileKind, type FileKind } from '../../../shared/preview/file-kind'

export interface PreviewTab {
  path: string
  kind: FileKind
  title: string
}

/** Tab-strip ceiling; oldest tab (front) is evicted when exceeded. */
export const MAX_OPEN_TABS = 12

export function makeTab(path: string): PreviewTab {
  return { path, kind: detectFileKind(path), title: baseName(path) || path }
}

/** Append or no-op (already open). Evicts from the front beyond the cap. */
export function openTabInList(tabs: PreviewTab[], path: string): PreviewTab[] {
  if (tabs.some((t) => t.path === path)) return tabs
  const next = [...tabs, makeTab(path)]
  while (next.length > MAX_OPEN_TABS) next.shift()
  return next
}

export interface CloseTabResult {
  tabs: PreviewTab[]
  /** When the closed tab was active: its successor (same index), else the
   *  last tab; null when the strip emptied. Undefined when the closed tab
   *  was not the active one. */
  nextActive: string | null | undefined
}

export interface CloseManyResult extends CloseTabResult {
  /** The paths actually removed, in list order — the store keys its per-path
   *  cleanup (drafts, edit sessions, …) off this, not off the request. */
  closed: string[]
}

/** Batch close (页签右键菜单 2026-12-08: 关闭其它/左侧/右侧/全部). Successor
 *  rule extends the single close's: the first survivor at or after the
 *  active's original slot, else the last survivor — "close others" therefore
 *  lands the kept (right-clicked) tab in front, matching every editor's
 *  muscle memory, and a strip emptied outright reports null. */
export function closeManyInList(tabs: PreviewTab[], paths: string[], activePath: string | null): CloseManyResult {
  const closing = new Set(paths)
  const closed = tabs.filter((t) => closing.has(t.path)).map((t) => t.path)
  if (closed.length === 0) return { tabs, closed, nextActive: undefined }
  const next = tabs.filter((t) => !closing.has(t.path))
  if (activePath === null || !closing.has(activePath)) return { tabs: next, closed, nextActive: undefined }
  const activeIndex = tabs.findIndex((t) => t.path === activePath)
  if (activeIndex < 0) return { tabs: next, closed, nextActive: undefined }
  const successor = next.find((t) => tabs.indexOf(t) >= activeIndex) ?? next[next.length - 1]
  return { tabs: next, closed, nextActive: successor ? successor.path : null }
}

export function closeTabInList(tabs: PreviewTab[], path: string, activePath: string | null): CloseTabResult {
  const r = closeManyInList(tabs, [path], activePath)
  return { tabs: r.tabs, nextActive: r.nextActive }
}

/** Move `path` to `toIndex` — the index in the POST-removal list (页签拖拽排序
 *  2026-12-08; the strip converts the pointer's half-split drop edge into
 *  this form before calling). Unknown path or a no-op move returns the same
 *  reference. Order only: active/drafts are not touched. */
export function reorderTabsInList(tabs: PreviewTab[], path: string, toIndex: number): PreviewTab[] {
  const from = tabs.findIndex((t) => t.path === path)
  if (from < 0) return tabs
  const to = Math.max(0, Math.min(toIndex, tabs.length - 1))
  if (to === from) return tabs
  const next = [...tabs]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved!)
  return next
}
