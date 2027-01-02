// ── Preview CM seam (2026-11-02) ──
//
// The preview menus (⋯ 搜索/替换, shared by the address bar and the
// immersive tab strip) act on the on-screen CodeMirror instance — but
// importing CodeMirrorEditor from the menu module would drag the whole lazy
// CM chunk (grammars + prism themes) into the entry graph, breaking
// FileEditor's React.lazy contract. This module is the inverted seam: pure
// state, ZERO runtime imports (type-only ones are erased at compile). The
// editor registers its view and its panel-opener on mount; the menu asks
// through here.

import type { EditorView } from '@codemirror/view'

let activeView: EditorView | null = null
let openPanel: ((view: EditorView) => void) | null = null
let pendingOpen = false

/** Live cursor/selection snapshot for the preview status bar. Pure data,
 *  zero runtime imports — the lazy editor chunk writes here on every update. */
export interface PreviewCmStatus {
  line: number
  column: number
  selectedChars: number
  selectedLines: number
  totalLines: number
  langId: string | null
}

let activeStatus: PreviewCmStatus | null = null
const statusListeners = new Set<() => void>()

export function reportPreviewCmStatus(next: PreviewCmStatus | null): void {
  // Cheap identity guard: cursor moves produce a fresh object, document edits
  // too; only a null↔stale transition or actual value change wakes listeners.
  if (activeStatus === next) return
  if (
    activeStatus &&
    next &&
    activeStatus.line === next.line &&
    activeStatus.column === next.column &&
    activeStatus.selectedChars === next.selectedChars &&
    activeStatus.selectedLines === next.selectedLines &&
    activeStatus.totalLines === next.totalLines &&
    activeStatus.langId === next.langId
  ) {
    return
  }
  activeStatus = next
  for (const fn of statusListeners) fn()
}

export function getPreviewCmStatus(): PreviewCmStatus | null {
  return activeStatus
}

export function subscribePreviewCmStatus(fn: () => void): () => void {
  statusListeners.add(fn)
  return () => {
    statusListeners.delete(fn)
  }
}

/** Called by CodeMirrorEditor on mount (cleanup on unmount). Only one
 *  preview editor is mounted per window — PreviewContent keys the content
 *  subtree to the active path — so one slot is a faithful registry. */
export function registerPreviewCmView(view: EditorView, openSearchPanelFor: (v: EditorView) => void): void {
  activeView = view
  openPanel = openSearchPanelFor
}

export function unregisterPreviewCmView(view: EditorView): void {
  if (activeView === view) {
    activeView = null
    openPanel = null
  }
}

/** The ⋯ menu's 搜索: opens the search panel on the on-screen editor.
 *  False when none is mounted — the menu's disabled state derives from
 *  kind+mode; this is the belt-and-braces runtime guard. */
export function openPreviewSearchPanel(): boolean {
  if (!activeView || !openPanel) return false
  openPanel(activeView)
  return true
}

/** True when the registered preview editor currently holds focus — the ⌘F
 *  fork's condition (review_20261103 高4). The application menu accelerator
 *  (mac) and the before-input fallback (win/linux) consume the chord BEFORE
 *  any renderer keymap sees it, so a focused editor can never receive
 *  searchKeymap's own ⌘F: AppLayout intercepts the `open-search` action and
 *  routes it here instead of the navigation search page. Reading focus (not
 *  mere existence) keeps ⌘F meaning "search the app" whenever the user is
 *  anywhere else in the UI. */
export function previewCmHasFocus(): boolean {
  return activeView?.hasFocus ?? false
}

/** The menu flipped the pane view→source and wants the panel opened AFTER
 *  the readOnly reconfigure — a panel built under view mode carries no
 *  replace row. Consumed by the editor's mount / mode-flip effects. */
export function parkPreviewPanelOpen(): void {
  pendingOpen = true
}

export function takePreviewPanelOpen(): boolean {
  if (!pendingOpen) return false
  pendingOpen = false
  return true
}

/** Live diagnostics snapshot (2027-01-02 刀一) for the status-bar problems
 *  strip. Pure data, zero runtime imports — the lazy editor's linter reports
 *  here; the strip reads through useSyncExternalStore. */
export interface PreviewCmDiagnostic {
  line: number
  col: number
  endLine: number
  endCol: number
  severity: 'error' | 'warning' | 'info'
  message: string
  code?: string
}

export interface PreviewCmDiagnosticsSnapshot {
  path: string | null
  items: PreviewCmDiagnostic[]
}

let diagnosticsSnapshot: PreviewCmDiagnosticsSnapshot = { path: null, items: [] }
const diagnosticsListeners = new Set<() => void>()

function sameDiagnostic(a: PreviewCmDiagnostic, b: PreviewCmDiagnostic): boolean {
  return (
    a.line === b.line &&
    a.col === b.col &&
    a.endLine === b.endLine &&
    a.endCol === b.endCol &&
    a.severity === b.severity &&
    a.message === b.message &&
    a.code === b.code
  )
}

export function reportPreviewCmDiagnostics(path: string | null, items: readonly PreviewCmDiagnostic[]): void {
  const prev = diagnosticsSnapshot
  if (prev.path === path && prev.items.length === items.length && prev.items.every((it, i) => sameDiagnostic(it, items[i]))) {
    return
  }
  diagnosticsSnapshot = { path, items: [...items] }
  for (const fn of diagnosticsListeners) fn()
}

export function getPreviewCmDiagnostics(): PreviewCmDiagnosticsSnapshot {
  return diagnosticsSnapshot
}

export function subscribePreviewCmDiagnostics(fn: () => void): () => void {
  diagnosticsListeners.add(fn)
  return () => {
    diagnosticsListeners.delete(fn)
  }
}

/** Unmount cleanup: only the editor holding the slot may clear it (a switch
 *  unmounts the old instance after the next mount could already have
 *  reported). */
export function clearPreviewCmDiagnostics(path: string | null): void {
  if (diagnosticsSnapshot.path !== path) return
  reportPreviewCmDiagnostics(null, [])
}
