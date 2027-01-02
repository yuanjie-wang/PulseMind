// ── Preview edit pure layer (PLAN-preview-edit T1) ──
// EOL/BOM preservation, dirty determination and the external-change decision,
// all as pure functions so the store and the components stay thin and the
// semantics are unit-testable. The DOM textarea normalizes whatever `value`
// it is given to LF on read — saving that straight back would turn a CRLF
// file into LF file-wide (svcEditFile already guards this main-side; this is
// the renderer-side twin, D6).

export type Eol = '\r\n' | '\n'

/** Pane display mode: html carries preview / element edit / source; every
 *  other kind uses view/source. */
export type PreviewMode = 'view' | 'element' | 'source'

/** Effective mode for a path: an explicit per-file choice wins; otherwise the
 *  immersive window opens code/text files straight in source (edit) mode.
 *  The workbench (immersiveDefaultEdit=false) keeps the historical view
 *  default (2026-11-01 ruling: full editing lives in the immersive window). */
export function effectivePreviewMode(
  explicit: PreviewMode | undefined,
  kind: string | null,
  immersiveDefaultEdit: boolean,
): PreviewMode {
  if (explicit) return explicit
  return immersiveDefaultEdit && kind === 'text' ? 'source' : 'view'
}

/** The file's dominant line ending: any CRLF anywhere makes it a CRLF file. */
export function detectEol(text: string): Eol {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

export function applyEol(text: string, eol: Eol): string {
  if (eol === '\r\n') return text.replace(/\r?\n/g, '\r\n')
  return text.replace(/\r\n/g, '\n')
}

export function stripBom(text: string): { text: string; hadBom: boolean } {
  return text.charCodeAt(0) === 0xfeff ? { text: text.slice(1), hadBom: true } : { text, hadBom: false }
}

export function restoreBom(text: string, hadBom: boolean): string {
  return hadBom ? '\uFEFF' + text : text
}

/** One open draft. `content` is the LF-normalized edited text; `baseline` is
 *  the on-disk text (also LF-normalized) the edit started from; `diskText` is
 *  the disk text EXACTLY as read — the write gate compares raw bytes, and a
 *  CRLF/BOM file's normalized baseline never equals them, which made every
 *  save of such a file refuse with "externally modified" forever (H8). */
export interface DraftEntry {
  content: string
  baseline: string
  /** Raw disk text (BOM/CRLF intact) — the expectContent of the first save. */
  diskText: string
  eol: Eol
  bom: boolean
}

/** Build a draft from freshly read disk text: BOM stripped, EOL detected and
 *  normalized away — both restored on save. */
export function makeDraftFromDisk(diskText: string): DraftEntry {
  const { text, hadBom } = stripBom(diskText)
  const eol = detectEol(text)
  const baseline = applyEol(text, '\n')
  return { content: baseline, baseline, diskText, eol, bom: hadBom }
}

/** WYSIWYG rebase (2026-12-31): the rich editor serializes through remark,
 *  which normalizes formatting the user never touched (emphasis markers,
 *  list tightness, escaping). Landing that first serialization as a normal
 *  edit would mark a freshly opened file dirty and let autosave rewrite it.
 *  This rebased form carries the normalized text as BOTH content and
 *  baseline — isDirty stays false, nothing is written — while `diskText`
 *  keeps the raw bytes for the expectContent gate. The user's first real
 *  edit then dirties against the normalized baseline and saves the whole
 *  file in its normalized form (Typora semantics). */
export function makeRebasedDraft(diskText: string, normalizedText: string): DraftEntry {
  const { text, hadBom } = stripBom(diskText)
  const eol = detectEol(text)
  const baseline = applyEol(normalizedText, '\n')
  return { content: baseline, baseline, diskText, eol, bom: hadBom }
}

/** Dirty compares the edited text to the baseline — both LF-normalized, so
 *  EOL/BOM never make a clean file look dirty. */
export function isDirty(entry: DraftEntry): boolean {
  return entry.content !== entry.baseline
}

export type ConflictDecision = 'silent-refresh' | 'conflict' | 'same'

/**
 * What to do when the file was re-read after an agent write (D7):
 * - clean draft → adopt the new disk text without ceremony;
 * - dirty and disk moved off our baseline → conflict banner (the two choices
 *   belong to the user);
 * - dirty but disk equals our baseline (the agent changed the file and changed
 *   it back) → not a conflict; the draft stays valid as-is.
 */
export function conflictDecision(dirty: boolean, diskText: string, baseline: string): ConflictDecision {
  if (!dirty) return 'silent-refresh'
  return applyEol(stripBom(diskText).text, '\n') === baseline ? 'same' : 'conflict'
}

/** >1MB disables editing (D8) — a textarea rendering megabytes stalls the pane. */
export const MAX_EDITABLE_BYTES = 1024 * 1024

export function isEditableSize(byteLength: number): boolean {
  return byteLength <= MAX_EDITABLE_BYTES
}

/** 保留我的修改 (D7): keep the user's content/baseline but move the expectContent
 *  gate to the disk text that triggered the conflict. Without this the next
 *  save would still send the stale pre-conflict diskText and the main-side
 *  expectContent gate would refuse it forever — with autosave it would also
 *  re-raise the conflict banner ~900ms later. The write still fails honestly
 *  if a THIRD external revision lands before the save. */
export function keepDraftOverExternalDisk(entry: DraftEntry, diskText: string): DraftEntry {
  return { ...entry, diskText }
}

/** Serialize a draft back to disk bytes: edited text, original EOL, original BOM. */
export function serializeDraft(entry: DraftEntry): string {
  return restoreBom(applyEol(entry.content, entry.eol), entry.bom)
}

/** Adopt a successful write without clobbering typing that landed while the
 *  write was in flight. `latest` is the draft in the store NOW; the baseline
 *  and diskText move to the bytes that were actually written. If the user
 *  kept typing during the write, `content` stays newer and isDirty remains
 *  true (the autosave scheduler then writes the next revision). */
export function adoptSavedDraft(
  latest: DraftEntry,
  writtenContent: string,
  serializedDiskText: string,
): DraftEntry {
  return { ...latest, baseline: writtenContent, diskText: serializedDiskText }
}
