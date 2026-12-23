// ── View-mode caps for the preview pane (2026-10-30 perf batch) ──
//
// The preview pane's READ path had no size gate at all: MAX_EDITABLE_BYTES
// (preview-edit.ts) only guards the editor, and svcReadFile's 256MB process
// guard only guards binary reads. A multi-megabyte text file was read whole
// and shipped across the IPC whole. MAX_PREVIEW_CHARS caps what the pane will
// RENDER at all: above it the text is truncated and an honest notice points
// at the full file. This is the DOM/memory guard.
//
// (The second cap this file once carried — HIGHLIGHT_MAX_CHARS gating the
// string-built highlighter against PlainCode — retired with the preview view
// path: since PLAN-codemirror-view (2026-11-01) text files render through the
// CodeMirror instance, whose viewport renders only the visible lines.)
//
// Measured in UTF-16 code units (string .length), not bytes: a byte measure
// would need TextEncoder on every load for a distinction (multibyte headroom)
// no consumer uses. A capped file is therefore never smaller than the name
// suggests, never larger than 2× — and since every char costs ≥1 byte, a
// MAX_PREVIEW_CHARS-truncated text is always over MAX_EDITABLE_BYTES, so the
// editor gate still rejects it on its own terms.

/** The pane renders at most this many characters of a text file; the rest is
 *  truncated with a notice. */
export const MAX_PREVIEW_CHARS = 2_000_000

/** Byte gate for the unknown-extension text sniff (file-kind.ts): above it the
 *  pane never reads the file to sniff — a UTF-8 byte is at least one UTF-16
 *  code unit, so this also keeps a sniffed file within the view cap below. */
export const MAX_TEXT_SNIFF_BYTES = 2_000_000

export interface CappedText {
  text: string
  truncated: boolean
}

export function capPreviewText(text: string): CappedText {
  if (text.length <= MAX_PREVIEW_CHARS) return { text, truncated: false }
  return { text: text.slice(0, MAX_PREVIEW_CHARS), truncated: true }
}

/** Human label of the render cap for the truncation notice ('2M'), derived so
 *  the notice and the constant never drift apart. */
export function previewLimitLabel(): string {
  return MAX_PREVIEW_CHARS % 1_000_000 === 0
    ? `${MAX_PREVIEW_CHARS / 1_000_000}M`
    : `${Math.floor(MAX_PREVIEW_CHARS / 1000)}K`
}
