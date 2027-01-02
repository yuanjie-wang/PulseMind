// ── Preview WYSIWYG seam (2026-12-31) ──
//
// Same inverted-seam contract as preview-cm-seam.ts: the menus / probes act on
// the on-screen rich editor without importing it — importing MarkdownWysiwyg
// here would drag the whole Milkdown chunk (ProseMirror + remark) into the
// entry graph and break the React.lazy contract. Pure state, ZERO runtime
// imports (type-only ones are erased at compile). The editor registers itself
// on mount (cleanup on unmount); only one preview editor is mounted per
// window — PreviewContent keys the content subtree to the active path — so
// one slot is a faithful registry.

/** What the outside world may ask the mounted WYSIWYG editor. `getMarkdown`
 *  serializes the live ProseMirror doc back to markdown — the probe's window
 *  into what the editor believes the file says. */
export interface PreviewWysiwygInstance {
  getMarkdown: () => string
  hasFocus: () => boolean
  /** ProseMirror selection.toJSON() — probe observability for the view-state
   *  cache (selection restore across tab switches). Optional: test doubles
   *  may omit it. */
  getSelection?: () => unknown
}

let activeInstance: PreviewWysiwygInstance | null = null

export function registerPreviewWysiwyg(instance: PreviewWysiwygInstance): void {
  activeInstance = instance
}

export function unregisterPreviewWysiwyg(instance: PreviewWysiwygInstance): void {
  if (activeInstance === instance) activeInstance = null
}

/** Serialized text of the mounted editor, or null when none is mounted (e.g.
 *  the pane is in source mode or showing a read-only fallback). */
export function getPreviewWysiwygMarkdown(): string | null {
  return activeInstance ? activeInstance.getMarkdown() : null
}

/** True when the registered WYSIWYG editor currently holds focus. */
export function previewWysiwygHasFocus(): boolean {
  return activeInstance ? activeInstance.hasFocus() : false
}

/** Serialized ProseMirror selection of the mounted editor (probe surface). */
export function getPreviewWysiwygSelection(): unknown {
  return activeInstance?.getSelection ? activeInstance.getSelection() : null
}
