// ── CodeMirror 6 editor+viewer for the preview pane (2026-10-31 CM batch;
//    2026-11-01: the VIEW half unified onto this component —
//    PLAN-codemirror-view) ──
//
// One lazy component serves BOTH preview modes for text files. The edit half
// (highlighted editing, ⌘S, tab indent) landed 2026-10-31; the view half —
// retired from the string-built CodeHighlight/PlainCode render — rides the
// same instance through a mode Compartment: switching 查看↔编辑 reconfigures
// in place, never remounts, so scroll position, undo history and drafts
// survive the flip.
//
// Controlled-contract notes (the invariants the probe pins):
// 1. Echo guard: the updateListener only emits `onChange` — and only when a
//    listener exists (the view half passes none). The external-value effect
//    compares the incoming prop against `view.state.doc`; an emitted value
//    round-trips equal, so no dispatch, no echo loop.
// 2. No remount on external value adoption: conflict reload / agent write
//    (bumpReload) flow through that same effect as a full-doc dispatch — the
//    DOM node survives. `Transaction.remote` keeps adoption OUT of the undo
//    history (⌘Z after an agent write must not resurrect the pre-adoption
//    draft text and silently diverge from disk).
// 3. The view half MUST NOT pass onChange: the view→edit flip adopts the
//    draft value through the external-value effect, and a live listener
//    would feed that disk text straight back into the draft setter — wiping
//    the dirty draft the flip was meant to keep (PreviewContent guards this
//    by passing `onChange` only in edit mode).
//
// Tokens come from the SAME oneDark/oneLight Prism theme objects the old
// view half used (fast-code's `theme[className]` keys — bare token names),
// mapped to Lezer tags via HighlightStyle; the highlight Compartment swaps
// it on theme flips. The chrome rides CSS variables and follows the theme
// class for free.
//
// Reveal (PLAN-ide-linkage 1b; read tools / edit errors / search hits): a
// StateEffect carrying a 1-based line drives a line-decoration StateField —
// the `.pm-cm-reveal` class paints the warn background for REVEAL_FLASH_MS
// (PreviewContent owns the timer and passes null to drop it), and
// `scrollIntoView(y: 'center')` lands the target. Works in both modes.
//
// Completion + search (user 2026-11-01, reversing the 10-31 weak-IDE ruling
// for exactly these two): `autocompletion()` in the edit group activates the
// sources the language packages already ship; `search()` + `searchKeymap`
// are global so ⌘F works while reading (the view content carries tabindex
// for that). Still no `codemirror` meta package, no lint, no LSP.
//
// Search panel i18n + chrome (2026-11-02): every visible panel string rides
// `state.phrase()` — `searchPhrases` maps the package's English phrase keys
// onto the app dictionary through a `localeComp` Compartment (locale flip
// reconfigures in place; an already-open panel keeps its DOM until it is
// closed again). The label checkboxes center via inline-flex — CM's base
// theme leaves them on the text baseline, which reads as hanging low.

import React, { useEffect, useRef, useState } from 'react'
import {
  Compartment,
  EditorState,
  Extension,
  StateEffect,
  StateField,
  Text,
  Transaction,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  crosshairCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
  type DecorationSet,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentLess, indentMore, toggleComment } from '@codemirror/commands'
import { HighlightStyle, bracketMatching, codeFolding, foldGutter, foldKeymap, indentOnInput, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { acceptCompletion, autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { closeSearchPanel, highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search'
import { tags } from '@lezer/highlight'
import { oneDark, oneLight } from 'react-syntax-highlighter/dist/esm/styles/prism'
import {
  clearPreviewCmDiagnostics,
  registerPreviewCmView,
  reportPreviewCmStatus,
  takePreviewPanelOpen,
  unregisterPreviewCmView,
} from './preview-cm-seam'
import { useTranslation } from '../../i18n/useTranslation'
import { useThemeMode } from '../../theme/mode'
import { extensionOf } from '../../../../shared/preview/file-kind'
import { resolveCodeLang } from '../../../../shared/preview/code-lang'
import { indentUnitFor, resolveEditorSettings } from '../../../../shared/preview/editor-settings'
import { detectIndentation } from '../../../../shared/preview/indent-detect'
import { useEditorSettingsSnapshot } from '../../stores/editorSettingsStore'
import { cmLangFor } from './codemirror-lang'
import { reviewDiffExtension, type ReviewDiffStyle } from './review-diff'
import { definitionJumpExtension } from './definition-jump'
import { hoverExtension } from './hover-extension'
import { completionExtension } from './completion-extension'
import { diagnosticsExtension } from './diagnostics-extension'
import { textEditActionsExtension } from './text-edit-actions'
import type { StyleObj, ThemeObj } from '../common/fast-code'

export interface CodeMirrorEditorProps {
  value: string
  /** Edit half only. Deliberately ignored in view mode (header note 3). */
  onChange?: (next: string) => void
  /** Edit half only: ⌘S / Ctrl+S asks the parent to save. */
  onSave?: () => void
  /** Resolved against the shared language table to pick the grammar; an
   *  unknown extension still renders/edits, just unhighlighted. */
  path?: string
  /** Read-only fallback (default false): no cursor, no editing, the retired
   *  CodeHighlight card look, soft wrapping. Flipping it reconfigures the mode
   *  Compartment in place — never a remount. text 的 view 态自 2027-01-01
   *  「预览即编辑」起默认可编辑（仅截断/超大回落 readOnly）。 */
  readOnly?: boolean
  /** 1-based line to scroll into view + flash (`pm-cm-reveal` warn line);
   *  null drops the decoration. */
  revealLine?: number | null
  /** Agent-change review diff (2026-11-01 pivot): the PRE-CHANGE text the
   *  view half highlights the current (disk) doc against — what the agent
   *  changed, read-only, no accept/reject controls. View half only (the edit
   *  half is the user's own typing — no diff there, user ruling); null drops
   *  the merge extension entirely. */
  viewDiffBase?: string | null
  /** Review presentation: 'full' (diff view: deletion blocks + fragment marks)
   *  or 'markers' (normal editing: light line tint + gutter bars only). */
  reviewDiffStyle?: ReviewDiffStyle
}

/** Selection-match highlighting scans the doc on every selection change —
 *  measured +20ms on a 1.6MB mount. Threshold it so small/medium files get
 *  the feature and huge files stay snappy. */
const SELECTION_MATCH_LIMIT = 200_000

/** Per-file editor state cache (P0-2): tab switches unmount the CM view
 *  (PreviewContent keys the subtree per path), so keep the last EditorState +
 *  scroll offset per path to preserve undo history, cursor and scroll. Bound
 *  the map so a long session cannot retain unbounded docs; entries are only
 *  reused when their document still equals the incoming value. */
const EDITOR_STATE_CACHE_LIMIT = 12
interface CachedEditorState {
  state: EditorState
  scrollTop: number
}
const editorStateCache = new Map<string, CachedEditorState>()
/** Stable callback slots read by cached/keymap closures: the closures live in
 *  the EditorState, which outlives a single React component instance. */
const liveCallbacks: {
  onChange?: (next: string) => void
  onSave?: () => void
} = {}

function rememberEditorState(path: string | undefined, state: EditorState, scrollTop: number): void {
  if (!path) return
  editorStateCache.delete(path)
  editorStateCache.set(path, { state, scrollTop })
  while (editorStateCache.size > EDITOR_STATE_CACHE_LIMIT) {
    const oldest = editorStateCache.keys().next().value
    if (oldest === undefined) break
    editorStateCache.delete(oldest)
  }
}

function reportViewStatus(state: EditorState, langId: string | null): void {
  const sel = state.selection.main
  const line = state.doc.lineAt(sel.head)
  const hasSelection = sel.to > sel.from
  reportPreviewCmStatus({
    line: line.number,
    column: sel.head - line.from + 1,
    selectedChars: hasSelection ? sel.to - sel.from : 0,
    selectedLines: hasSelection ? state.doc.lineAt(sel.to).number - line.number + 1 : 0,
    totalLines: state.doc.lines,
    langId,
  })
}

const MONO_STACK = "'SF Mono', 'Menlo', 'Consolas', 'Courier New', monospace"
/** The retired view half's font stack (CodeHighlight.tsx) — the card look
 *  carries over unchanged. */
const VIEW_FONT_STACK = "'Menlo', 'Consolas', monospace"

/** Prism token entry → HighlightStyle entry props (color + fontStyle only;
 *  the themes carry nothing else the editor should inherit). */
function tokenOf(theme: ThemeObj, name: string): { color?: string; fontStyle?: string } {
  const entry = theme[name] as StyleObj | undefined
  if (!entry) return {}
  const out: { color?: string; fontStyle?: string } = {}
  if (typeof entry.color === 'string') out.color = entry.color
  if (typeof entry.fontStyle === 'string') out.fontStyle = entry.fontStyle
  return out
}

/** Map the Prism token names (the bare keys the rsh theme objects use) onto
 *  Lezer highlight tags. Curated to the tags CM's grammars actually emit —
 *  entries whose theme key is missing are dropped. */
function buildHighlightStyle(theme: ThemeObj): HighlightStyle {
  const define = (tag: Parameters<typeof HighlightStyle.define>[0][number]['tag'], name: string) => ({
    tag,
    ...tokenOf(theme, name),
  })
  const entries = [
    define(tags.keyword, 'keyword'),
    define([tags.string, tags.special(tags.string)], 'string'),
    define(tags.comment, 'comment'),
    define([tags.number, tags.bool, tags.atom], 'number'),
    define(tags.function(tags.variableName), 'function'),
    define([tags.className, tags.typeName], 'class-name'),
    define(tags.tagName, 'tag'),
    define(tags.attributeName, 'attr-name'),
    define(tags.propertyName, 'property'),
    define(tags.operator, 'operator'),
    define(tags.punctuation, 'punctuation'),
    define(tags.variableName, 'variable'),
    define(tags.standard(tags.variableName), 'builtin'),
    define(tags.regexp, 'regex'),
    define(tags.character, 'char'),
    define([tags.url, tags.link], 'url'),
    define(tags.strong, 'bold'),
    define(tags.emphasis, 'italic'),
    define(tags.meta, 'important'),
  ].filter((e) => e.color !== undefined)
  return HighlightStyle.define(entries)
}

const HIGHLIGHT_DARK = buildHighlightStyle(oneDark as unknown as ThemeObj)
const HIGHLIGHT_LIGHT = buildHighlightStyle(oneLight as unknown as ThemeObj)

/** Swap point for the theme flip (CSS vars handle the chrome; only the token
 *  colors need a JS-side reconfigure). */
const highlightComp = new Compartment()

/** Swap point for the mode flip (view ↔ edit): the whole editable/chrome/
 *  active-line/keymap group reconfigures in place. */
const modeComp = new Compartment()

/** 编辑器设置（2027-01-02 刀三）：缩进 / 换行 / 字号三个独立 Compartment，
 *  设置面板改动即时就地重配（不重建 EditorState、不丢草稿与撤销栈）。 */
const editorIndentComp = new Compartment()
const editorWrapComp = new Compartment()
const editorFontComp = new Compartment()

function editorFontTheme(fontSize: number): Extension {
  return EditorView.theme({
    '&': { fontSize: `${fontSize}px` },
  })
}

/** Edit-half chrome: the pane's editor look (probe-theme-dark §15 pins this
 *  ink pair — do not retune without re-baselining that probe). */
const chromeTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--pm-bg)',
    color: 'var(--pm-text-strong)',
  },
  '.cm-scroller': {
    fontFamily: MONO_STACK,
    lineHeight: '1.6',
  },
  '.cm-content': {
    padding: '12px 0 12px 8px',
    caretColor: 'var(--pm-ink)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-gutters': {
    backgroundColor: 'var(--pm-bg)',
    color: 'var(--pm-text-faint)',
    border: 'none',
  },
  '.cm-activeLine': { backgroundColor: 'var(--pm-hover)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--pm-hover)' },
  '.cm-cursor': { borderLeftColor: 'var(--pm-ink)' },
})

/** View-half chrome: the retired CodeHighlight card look — the
 *  `--pm-preview-code-bg` wash (2026-12-22: lighter than `--pm-code-bg`, the
 *  user found the gray too deep for text-file previews), the view font stack,
 *  the 12px padding — with no active-line pair and no cursor. No soft wrap on
 *  either half (2026-12-27 user「不要自动换行」): both halves horizontal-scroll,
 *  like an IDE / GitHub code view. */
const viewTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--pm-preview-code-bg)',
    color: 'var(--pm-text-strong)',
    borderRadius: '8px',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: VIEW_FONT_STACK,
    lineHeight: '1.6',
  },
  '.cm-content': {
    padding: '12px 12px 12px 8px',
    caretColor: 'transparent',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--pm-preview-code-bg)',
    color: 'var(--pm-text-faint)',
    border: 'none',
  },
})

/** Fold-gutter marker DOM: an SVG chevron whose ink is geometrically centered
 *  in its 16×16 viewBox (open = down, folded = right). Replaces the upstream
 *  text glyphs so the cell's flex centering is exact on every platform font. */
const SVG_NS = 'http://www.w3.org/2000/svg'
function foldMarkerDOM(open: boolean): HTMLElement {
  const span = document.createElement('span')
  span.className = 'pm-cm-fold-marker'
  span.title = open ? 'Fold line' : 'Unfold line'
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', open ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4')
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.5')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  span.appendChild(svg)
  return span
}

/** Search panel / completion tooltip / match highlights on the app's
 *  variables (CM's own base theme hard-codes light-ish colors that would sit
 *  wrong on the dark palette). Mode-independent — rides the global group.
 *
 *  2026-11-02 rework (user round 2): the package's DOM is one flat inline
 *  flow with a `<br>` before the replace row — flexed into centered rows
 *  (baseline flow left the checkboxes/labels misaligned against the taller
 *  inputs/buttons), `<br>` hidden, gap does the spacing. Buttons get the
 *  app's quiet secondary look (card surface, hairline border, 6px radius,
 *  ink hover). The close × gets a real ~22px hit target with a hover state.
 *  Match highlights: the bare warn tint was too faint — every hit gets a
 *  warn OUTLINE (outline paints outside the flow; a border would reflow the
 *  line) and the current match deepens the fill. */
const uiTheme = EditorView.theme({
  // Fold gutter markers (2026-12-22 user「折叠按钮没有在行内垂直居中」):
  // upstream draws `⌄` / `›` as text, whose Menlo glyph rides the baseline and
  // visibly sags inside a 1.6 line-height row. Center an SVG chevron in the
  // gutter cell itself so alignment never depends on font metrics.
  '.cm-foldGutter .cm-gutterElement': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  '.cm-foldGutter .pm-cm-fold-marker': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '0 1px',
    cursor: 'pointer',
  },
  '.cm-foldGutter .pm-cm-fold-marker svg': {
    display: 'block',
    width: '14px',
    height: '14px',
  },
  '.cm-panels': {
    backgroundColor: 'var(--pm-bg)',
    color: 'var(--pm-text-strong)',
    fontSize: '12px',
  },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--pm-border-hairline)' },
  '.cm-panel.cm-search': {
    // Right padding reserves the close button's corner.
    padding: '6px 36px 6px 8px',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
  },
  '.cm-panel.cm-search br': { display: 'none' },
  '.cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label': { margin: '0' },
  // Textfields: card surface, 24px box matching the buttons. :not(checkbox)
  // — the type-rule below must not pad the three checkboxes.
  '.cm-panel.cm-search input:not([type=checkbox])': {
    fontSize: '12px',
    lineHeight: '20px',
    padding: '1px 8px',
    color: 'var(--pm-text-strong)',
    backgroundColor: 'var(--pm-card)',
    border: '1px solid var(--pm-border-hairline)',
    borderRadius: '6px',
  },
  '.cm-panel.cm-search input[name=search], .cm-panel.cm-search input[name=replace]': { width: '160px' },
  '.cm-panel.cm-search input:not([type=checkbox]):focus': { outline: 'none', borderColor: 'var(--pm-ink)' },
  '.cm-panel.cm-search button': {
    fontSize: '12px',
    lineHeight: '20px',
    padding: '1px 10px',
    color: 'var(--pm-text-strong)',
    backgroundColor: 'var(--pm-card)',
    // CM's baseTheme paints .cm-button a LIGHT gradient via background-image
    // (`&light .cm-button`) — the editor root is always cm-light here (no
    // {dark:true} theme exists), so the gradient rides over the card color
    // and glares in dark mode. background-COLOR does not override it; only
    // an explicit none does. The :active re-paint gets the same treatment.
    backgroundImage: 'none',
    border: '1px solid var(--pm-border-hairline)',
    borderRadius: '6px',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search button:active': { backgroundImage: 'none' },
  '.cm-panel.cm-search button:hover': { borderColor: 'var(--pm-ink)' },
  // The close ×: base theme leaves it a 0-padding bare glyph in the corner —
  // a real hit target plus hover, matching the app's icon-button feel.
  '.cm-panel.cm-search button[name=close]': {
    position: 'absolute',
    top: '4px',
    right: '6px',
    width: '22px',
    height: '22px',
    padding: '0',
    fontSize: '15px',
    lineHeight: '20px',
    textAlign: 'center',
    borderRadius: '6px',
    backgroundColor: 'transparent',
    border: 'none',
    color: 'var(--pm-text-faint)',
  },
  '.cm-panel.cm-search button[name=close]:hover': {
    backgroundColor: 'var(--pm-hover)',
    color: 'var(--pm-text-strong)',
  },
  // Checkbox labels: inline-flex + center — the base theme leaves the box on
  // the text baseline (its only concession is `marginRight: .2em`), which
  // reads as hanging low next to the text. accent-color rides the app ink
  // instead of the UA's blue.
  '.cm-panel.cm-search label': { fontSize: '12px', display: 'inline-flex', alignItems: 'center' },
  '.cm-panel.cm-search input[type=checkbox]': { margin: '0 4px 0 0', accentColor: 'var(--pm-ink)' },
  // Matches (user round 2: the all-matches tint alone was too faint): warn
  // outline on every hit, deeper fill on the current one. Outline, not
  // border — a border adds to the inline box and shifts the line's glyphs.
  '.cm-searchMatch': {
    backgroundColor: 'var(--pm-warn-bg)',
    outline: '1px solid var(--pm-warn)',
    outlineOffset: '-1px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'var(--pm-warn-border)',
    outline: '1px solid var(--pm-warn)',
    outlineOffset: '-1px',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--pm-bg)',
    color: 'var(--pm-text-strong)',
    border: '1px solid var(--pm-border-hairline)',
    borderRadius: '6px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: MONO_STACK, fontSize: '12px' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'var(--pm-hover)',
    color: 'var(--pm-text-strong)',
  },
})

/** Swap point for the agent-change review diff — empty in edit mode and
 *  whenever there is no pre-change base to show. */
const mergeComp = new Compartment()

/** Swap point for the search-panel phrase table (locale flip). */
const localeComp = new Compartment()

/** The @codemirror/search panel phrases EVERY visible string through
 *  `state.phrase()` — this map is the i18n seam. Keys are the package's
 *  English phrase keys, verbatim (lookup is hasOwnProperty on the exact
 *  string, so a renamed upstream key falls back to its new English until
 *  this map follows; the wire-scan test pins the key set). The `$` in the
 *  two announcement templates is CM's insertion slot — `phrase()`
 *  substitutes the line number / match count for it. */
function searchPhrases(t: (path: string) => string): Record<string, string> {
  return {
    Find: t('previewPane.cmSearch.find'),
    Replace: t('previewPane.cmSearch.replace'),
    next: t('previewPane.cmSearch.next'),
    previous: t('previewPane.cmSearch.previous'),
    all: t('previewPane.cmSearch.all'),
    'match case': t('previewPane.cmSearch.matchCase'),
    regexp: t('previewPane.cmSearch.regexp'),
    'by word': t('previewPane.cmSearch.byWord'),
    replace: t('previewPane.cmSearch.replaceOne'),
    'replace all': t('previewPane.cmSearch.replaceAll'),
    close: t('previewPane.cmSearch.close'),
    'Go to line': t('previewPane.cmSearch.gotoLine'),
    go: t('previewPane.cmSearch.gotoSubmit'),
    'current match': t('previewPane.cmSearch.currentMatch'),
    'on line': t('previewPane.cmSearch.onLine'),
    'replaced match on line $': t('previewPane.cmSearch.replacedOnLine'),
    'replaced $ matches': t('previewPane.cmSearch.replacedCount'),
  }
}

/** The merge chrome on the app palette (2026-12-22 user「预览里的 AI 改动
 *  diff 标识样式还能再好看一些吗」): the editor root carries `cm-merge-b` in
 *  view-diff mode (from review-diff.ts), while the theme tokens replace the
 *  upstream light-leaning colors (`#2b2` / `#e43` gutter bars,
 *  `#22bb22aa` changed-text underline, `#ff000033` deleted text,
 *  `rgba(160,128,100,.08)` deleted-chunk wash). Every change role maps to
 *  the app tokens in a two-step wash per side:
 *    added   — line fill 9% success, inline changed token 20% success,
 *              3px solid success gutter bar;
 *    deleted — chunk fill 8% error, deleted token 20% error, error gutter bar;
 *    folded  — collapsed-line band on the theme ink (no #f3f3f3 glare).
 *  The 2px token radius is the REPO's micro radius (RADIUS.micro). */
const mergeTheme = EditorView.baseTheme({
  '&.cm-merge-b.cm-editor .cm-changeGutter': { width: '3px', paddingLeft: '0' },
  '&.cm-merge-b.cm-editor .cm-changeGutter .cm-changedLineGutter': { background: 'var(--pm-success)' },
  '&.cm-merge-b.cm-editor .cm-changeGutter .cm-deletedLineGutter': { background: 'var(--pm-error)' },
  '&.cm-merge-b.cm-editor .cm-changedLine': {
    backgroundColor: 'color-mix(in srgb, var(--pm-success) 9%, transparent)',
  },
  // 行内修改自 2026-12-27 起按业界两行形态渲染（−/+ 各一行、行内片段高亮，
  // review-diff.ts）——合并黄行（cm-inlineChangedLine）与其 gutter 随退役，
  // 旧行走 cm-deletedChunk、新行走 cm-changedLine。
  '&.cm-merge-b.cm-editor .cm-changedText': {
    background: 'color-mix(in srgb, var(--pm-success) 20%, transparent)',
    borderRadius: '2px',
  },
  '&.cm-merge-b.cm-editor .cm-deletedChunk': {
    backgroundColor: 'color-mix(in srgb, var(--pm-error) 8%, transparent)',
    // 无水平内边距：两行形态（2026-12-27）下删除块与配对的 cm-changedLine 是
    // 上下邻行，文本必须同基线对齐（GitHub unified 形态）——6px 内缩会把每处
    // 修改的红行推右、读成错位。
    paddingLeft: '0',
  },
  '&.cm-merge-b.cm-editor .cm-insertedLine, &.cm-merge-b.cm-editor .cm-deletedLine, &.cm-merge-b.cm-editor .cm-deletedLine del': {
    textDecoration: 'none',
    // pre 而非 pre-wrap：view 态不换行（2026-12-27 user），删除块内的长行
    // 必须与编辑行一样横向溢出，各自折行会破坏 −/+ 两行的行对齐。
    whiteSpace: 'pre',
  },
  '&.cm-merge-b.cm-editor .cm-deletedChunk .cm-deletedText, &.cm-merge-b.cm-editor .cm-deletedText': {
    background: 'color-mix(in srgb, var(--pm-error) 20%, transparent)',
    borderRadius: '2px',
  },
  '&.cm-merge-b.cm-editor .cm-collapsedLines': {
    color: 'var(--pm-text-muted)',
    background: 'var(--pm-code-bg)',
  },
  '&.cm-ai-markers.cm-editor .cm-changeGutter': { width: '3px', paddingLeft: '0' },
  '&.cm-ai-markers.cm-editor .cm-changeGutter .cm-aiChangedGutter': { background: 'var(--pm-success)' },
  '&.cm-ai-markers.cm-editor .cm-aiChangedLine': {
    backgroundColor: 'color-mix(in srgb, var(--pm-success) 6%, transparent)',
  },
})

function buildMergeExt(original: string, style: ReviewDiffStyle = 'full'): Extension[] {
  return [
    // Read-only review surface (user ruling 「不用接受和拒绝按钮」): changed
    // lines tinted, deleted chunks shown as widgets, nothing clickable.
    // review-diff.ts (2026-12-27 业界两行形态) renders each modified line as a
    // −/+ ROW PAIR — the old line as a cm-deletedChunk widget above (changed
    // fragments darkened via cm-deletedText), the new line as cm-changedLine
    // with cm-changedText fragment marks — instead of relying on upstream's
    // delete-ratio cutoff or the retired merged yellow line.
    reviewDiffExtension(original, { style }),
    mergeTheme,
  ]
}

/** One Compartment, one extension group per mode: editable flag, chrome
 *  theme, active-line pair, edit keymap and completion flip together.
 *  lineNumbers/bracketMatching/history/defaultKeymap/search stay
 *  global. The view content is NOT editable but IS focusable (tabindex, so
 *  ⌘F reaches the keymap — searching while reading is the main use); the
 *  read-only state refuses every doc change, and without contenteditable no
 *  input/beforeinput ever fires, so typing is inert and the undo history
 *  survives the flip. */
function modeGroup(isView: boolean, onSave: () => void): Extension[] {
  if (isView) {
    return [
      EditorView.editable.of(false),
      EditorState.readOnly.of(true),
      EditorView.contentAttributes.of({ tabindex: '0' }),
      viewTheme,
      // 不换行（2026-12-27 user）：view 与编辑态同规则，长行横向滚动——diff
      // 两行形态尤其依赖这点，块内折行会把 −/+ 行各自折得参差。
    ]
  }
  return [
    EditorView.editable.of(true),
    chromeTheme,
    highlightActiveLine(),
    highlightActiveLineGutter(),
    // Completion (user 2026-11-01, reversing the weak-IDE ruling): the
    // language packages already ship their sources (scope/keywords/
    // snippets for js, tags+attrs for html, properties for css…) and
    // @codemirror/autocomplete rode in as their transitive dependency — this
    // one extension is what activates them. Edit half only: the view has no
    // caret to complete at.
    autocompletion(),
    keymap.of([
      { key: 'Mod-s', run: () => { onSave(); return true } },
      // Tab：补全打开时接受当前项，否则缩进（acceptCompletion 无补全返回 false）
      { key: 'Tab', run: (view) => acceptCompletion(view) || indentMore(view) },
      { key: 'Shift-Tab', run: indentLess },
      { key: 'Mod-/', run: toggleComment },
    ]),
  ]
}

// ── Reveal machinery (header note) ──

const setRevealEffect = StateEffect.define<number | null>()

const revealMark = Decoration.line({ class: 'pm-cm-reveal' })

/** The flash look (the retired fast-code row style, verbatim). A baseTheme
 *  scopes the rule under the editor root — no global sheet, no per-window
 *  injection (popouts are separate documents). */
const revealTheme = EditorView.baseTheme({
  '.pm-cm-reveal': {
    backgroundColor: 'var(--pm-warn-bg)',
    borderRadius: '4px',
    transition: 'background 0.4s',
  },
})

/** Clamp a 1-based reveal line into the live document (a reveal racing an
 *  edit may point past EOF — land on the last line rather than throw). */
function clampLine(n: number, doc: Text): number {
  return Math.min(Math.max(1, Math.floor(n)), doc.lines)
}

const revealField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    let next = set.map(tr.changes)
    for (const e of tr.effects) {
      // MUST filter by effect identity: tr.effects carries every effect in
      // the transaction (Compartment reconfigures included), and those
      // values are not line numbers.
      if (!e.is(setRevealEffect)) continue
      if (e.value == null) next = Decoration.none
      else next = Decoration.set([revealMark.range(tr.state.doc.line(clampLine(e.value, tr.state.doc)).from)])
    }
    return next
  },
  provide: (f) => EditorView.decorations.from(f),
})

function applyReveal(view: EditorView, line: number | null): void {
  if (line == null) {
    view.dispatch({ effects: setRevealEffect.of(null) })
    return
  }
  const l = view.state.doc.line(clampLine(line, view.state.doc))
  view.dispatch({
    effects: [
      setRevealEffect.of(l.number),
      EditorView.scrollIntoView(l.from, { y: 'center' }),
    ],
  })
}

export default function CodeMirrorEditor({ value, onChange, onSave, path, readOnly, revealLine, viewDiffBase, reviewDiffStyle = 'full' }: CodeMirrorEditorProps): React.ReactElement {
  const mode = useThemeMode()
  const { locale, t } = useTranslation()
  // Resolved in the body so the host can carry it as a probe/inspection
  // attribute; the grammar itself is fixed at mount (path is constant per
  // editor lifetime — PreviewContent keys the subtree per path).
  const langId = resolveCodeLang(extensionOf(path ?? ''))
  // 文件缩进自动识别（2027-01-02 刀五）：4 空格项目与 2 空格项目混存时，
  // 按当前文件内容判定缩进步长；显式按语言覆盖 > 文件识别 > 全局设置。
  const [detectedIndent, setDetectedIndent] = useState(() => detectIndentation(value))
  // 编辑器设置（2027-01-02 刀三）：全局 + 按语言缩进覆盖；订阅 store，
  // 设置面板保存后本编辑器就地重配（不依赖 SettingsProvider 上下文，探针安全）。
  const editorSettings = resolveEditorSettings(useEditorSettingsSnapshot(), langId, detectedIndent)
  const editorTabSize = editorSettings.tabSize
  const editorInsertSpaces = editorSettings.insertSpaces
  const editorWordWrap = editorSettings.wordWrap
  const editorFontSize = editorSettings.fontSize
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  // Latest-callback refs: the keymap/updateListener closures are baked into
  // the one-time state, but the parent re-creates these props every render.
  // The sync effect is declared BEFORE the mount effect, so on first commit
  // the refs are populated before the closures read them.
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)
  const modeRef = useRef(mode)
  const initialValueRef = useRef(value)
  const initialReadOnlyRef = useRef(!!readOnly)
  const pathRef = useRef(path)
  useEffect(() => {
    onChangeRef.current = onChange
    onSaveRef.current = onSave
    modeRef.current = mode
    liveCallbacks.onChange = onChange
    liveCallbacks.onSave = onSave
  }, [onChange, onSave, mode])

  // Mount once per editor lifetime; the grammar is fixed to the mount path
  // (PreviewContent keys the content subtree per path).
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const mountedPath = pathRef.current
    liveCallbacks.onChange = onChangeRef.current
    liveCallbacks.onSave = onSaveRef.current
    const grammar = langId ? cmLangFor(langId) : null
    const cached = path ? editorStateCache.get(path) : undefined
    const reusable = cached && cached.state.doc.toString() === initialValueRef.current ? cached : null
    if (reusable) {
      // Refresh LRU position on reuse.
      editorStateCache.delete(path as string)
      editorStateCache.set(path as string, reusable)
    }
    const state = reusable
      ? reusable.state
      : EditorState.create({
          doc: initialValueRef.current,
          extensions: [
            lineNumbers(),
            bracketMatching(),
            editorIndentComp.of(indentUnit.of(indentUnitFor(editorSettings))),
            editorWrapComp.of(editorSettings.wordWrap ? EditorView.lineWrapping : []),
            editorFontComp.of(editorFontTheme(editorSettings.fontSize)),
            history(),
            foldGutter({ markerDOM: foldMarkerDOM }),
            codeFolding(),
            keymap.of(foldKeymap),
            indentOnInput(),
            closeBrackets(),
            keymap.of(closeBracketsKeymap),
            rectangularSelection(),
            crosshairCursor(),
            // Search (user 2026-11-01, with completion): ⌘F panel (top, next to
            // the address bar), ⌘G/⇧⌘G next/prev, ⌘D select-next-occurrence,
            // ⌥⌘G go-to-line. Global — searching while READING is the main use,
            // hence the view half's tabindex (modeGroup). Before defaultKeymap so
            // its Escape (panel scope) wins over simplifySelection.
            search({ top: true }),
            keymap.of(searchKeymap),
            ...(initialValueRef.current.length <= SELECTION_MATCH_LIMIT ? [highlightSelectionMatches()] : []),
            localeComp.of(EditorState.phrases.of(searchPhrases(t))),
            keymap.of([...defaultKeymap, ...historyKeymap]),
            modeComp.of(modeGroup(initialReadOnlyRef.current, () => liveCallbacks.onSave?.())),
            highlightComp.of(syntaxHighlighting(modeRef.current === 'dark' ? HIGHLIGHT_DARK : HIGHLIGHT_LIGHT)),
            revealField,
            revealTheme,
            uiTheme,
            mergeComp.of([]),
            // 跳转定义（2026-12-31 第一刀）：Ctrl/Cmd+Click → 主进程符号索引，
            // Alt+Left 导航栈回退；覆盖层弹候选/提示。语言包只影响高亮形态，
            // 跳转对任意已索引语言可用。
            definitionJumpExtension({ path }),
            // 悬浮签名（2026-12-31 第三刀）：TS 语义签名优先、Lezer 大纲签名回落。
            hoverExtension({ path }),
            // 语义补全（2026-12-31 第六刀）：TS LS 条目挂在 languageData 槽，
            // 语言包自带源保留；edit 分支的 autocompletion() 才消费它。
            completionExtension({ path }),
            // 诊断（2027-01-02 刀一）：TS 语法/语义错误 → 波浪线 + gutter
            // 标记 + 状态栏问题条；只读回落（超大/截断）不跑（文本不完整）。
            diagnosticsExtension({ path, enabled: !initialReadOnlyRef.current }),
            // 代码操作（2027-01-02 刀二）：Shift-Alt-F 格式化 / F2 重命名 /
            // Mod-. 快速修复；当前文件走编辑器草稿，其它文件交主进程落盘。
            textEditActionsExtension({ path, enabled: !initialReadOnlyRef.current }),
            ...(grammar ? [grammar] : []),
            EditorView.updateListener.of((update) => {
              if (update.docChanged && liveCallbacks.onChange) liveCallbacks.onChange(update.state.doc.toString())
              reportViewStatus(update.state, langId)
            }),
          ],
        })
    const view = new EditorView({ state, parent: host })
    viewRef.current = view
    if (reusable && reusable.scrollTop > 0) {
      view.scrollDOM.scrollTop = reusable.scrollTop
      requestAnimationFrame(() => {
        if (viewRef.current === view) view.scrollDOM.scrollTop = reusable.scrollTop
      })
    }
    reportViewStatus(view.state, langId)
    // Menu seam (preview-cm-seam): the ⋯ menu's 搜索/替换 act on the
    // on-screen editor through the zero-import registry.
    registerPreviewCmView(view, openSearchPanel)
    // A parked intent on a FRESH mount: the menu flipped a rich-render view
    // (markdown etc.) to source — this instance is that flip's product.
    // Already editable, so the panel builds with the replace row.
    if (!initialReadOnlyRef.current && takePreviewPanelOpen()) openSearchPanel(view)
    // Probe seam (scripts/probe-preview-edit.mjs): the doc text is not
    // reconstructible from contenteditable's textContent (per-line divs).
    ;(window as unknown as { __pmPreviewCM?: unknown }).__pmPreviewCM = view
    return () => {
      rememberEditorState(pathRef.current, view.state, view.scrollDOM.scrollTop)
      view.destroy()
      viewRef.current = null
      unregisterPreviewCmView(view)
      reportPreviewCmStatus(null)
      clearPreviewCmDiagnostics(mountedPath ?? null)
      delete (window as unknown as { __pmPreviewCM?: unknown }).__pmPreviewCM
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-time mount; later value/mode changes are separate effects
  }, [])

  // External value adoption (conflict reload / agent write): replace the doc
  // in place — the DOM node survives, no remount. The `Transaction.remote`
  // annotation keeps the adoption OUT of the undo history: ⌘Z after an agent
  // write must not resurrect the pre-adoption draft text and silently
  // diverge from disk (the user's own undo stack starts at the adopted doc).
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (view.state.doc.toString() !== value) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
        annotations: Transaction.remote.of(true),
      })
      // External adoption (reload / agent write) is also when indentation
      // evidence can change; local typing never enters this branch.
      setDetectedIndent(detectIndentation(value))
    }
  }, [value])

  // Editor settings flip (2027-01-02 刀三): reconfigure the three compartments
  // in place the moment settings change — never remounts, draft/undo survive.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: [
        editorIndentComp.reconfigure(indentUnit.of(indentUnitFor({ tabSize: editorTabSize, insertSpaces: editorInsertSpaces }))),
        editorWrapComp.reconfigure(editorWordWrap ? EditorView.lineWrapping : []),
        editorFontComp.reconfigure(editorFontTheme(editorFontSize)),
      ],
    })
  }, [editorTabSize, editorInsertSpaces, editorWordWrap, editorFontSize])

  // Mode flip: reconfigure the whole group in place — no remount, scroll
  // position and undo history survive (the point of the unification). The
  // ⋯ menu's 替换 parks an intent before flipping view→source; consuming it
  // HERE (after the reconfigure commit) means the panel is opened against
  // the already-editable state and carries the replace row. close-then-open:
  // a panel already on screen was built under view mode (search-only) and
  // must be rebuilt.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: modeComp.reconfigure(modeGroup(!!readOnly, () => liveCallbacks.onSave?.())),
    })
    if (!readOnly && takePreviewPanelOpen()) {
      closeSearchPanel(view)
      openSearchPanel(view)
    }
  }, [readOnly])

  // Agent-change review diff (2026-11-01 pivot; 2027-01-02 审阅/编辑解耦):
  // the lightweight variant is presentation-only and never disturbs editing.
  // `reviewDiffStyle` chooses full diff vs. light gutter/line markers; the
  // original is always the fixed baseline. The TWO-STEP
  // reconfigure (drop, then add) forces the state field to re-init against the
  // NEW baseline/style whenever either changes.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    if (viewDiffBase == null) {
      view.dispatch({ effects: mergeComp.reconfigure([]) })
      return
    }
    view.dispatch({ effects: mergeComp.reconfigure([]) })
    view.dispatch({ effects: mergeComp.reconfigure(buildMergeExt(viewDiffBase, reviewDiffStyle)) })
  }, [viewDiffBase, reviewDiffStyle])

  // Reveal: scroll the target line to pane center + flash the warn
  // decoration; null drops it (PreviewContent consumes after REVEAL_FLASH_MS).
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    applyReveal(view, revealLine ?? null)
  }, [revealLine])

  // Theme flip: reconfigure only the token-color compartment.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: highlightComp.reconfigure(syntaxHighlighting(mode === 'dark' ? HIGHLIGHT_DARK : HIGHLIGHT_LIGHT)),
    })
  }, [mode])

  // Locale flip: reconfigure the search-panel phrase table in place. The
  // panel re-derives its DOM from state.phrase() each time it OPENS, so an
  // already-open panel keeps its old language until closed and reopened
  // (locale changes mid-panel are a corner of a corner — not worth a forced
  // panel rebuild).
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({ effects: localeComp.reconfigure(EditorState.phrases.of(searchPhrases(t))) })
  }, [locale, t])

  return (
    <div
      ref={hostRef}
      data-pm-cm-editor
      data-pm-cm-lang={langId ?? ''}
      data-pm-cm-mode={readOnly ? 'view' : 'edit'}
      style={{ height: '100%', overflow: 'hidden' }}
    />
  )
}
