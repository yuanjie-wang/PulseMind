// ── L2 operation compiler (PLAN-office-editing §3.3, T5) ──
// Ops compile to span replacements against the ORIGINAL string; every op
// re-parses (documents are small — correctness first). Text edits replace the
// inner span of the covered `w:t` (partial run coverage keeps its untouched
// head/tail); format edits that cover only part of a run SPLIT the run so the
// covered part carries new `rPr` without re-styling the rest. Any failed op
// throws → the whole batch refuses to write (L5).

import { parseXml, splice, escapeXmlText, type SpliceReplacement, type XmlElementNode } from './xml-splice'
import { buildDocumentModel, outlineOf, GAP_CHAR, type RunInfo, type TableInfo } from './model'
import {
  DOCX_DEFAULT_MARGIN_TWIPS,
  PAGE_SIZES,
  parseLengthTwips,
  parseMargin,
  pageSizeTwips,
  textWidthTwips,
  type DocxPageMargins,
  type DocxPageSize,
} from '../../shared/office/page-geometry'
import { parseLineSpacing } from '../../shared/office/line-spacing'
import type { DocxTableBorderSide, DocxTableBorderSpec, DocxTableBorderStyle, DocxTableBorders } from '../../shared/office/ops'
import { parseFontSet, rFontsXml } from '../../shared/office/font-family'
import { TABLE_WIDTHS_MAX_COLS, columnWidthsTwips, parseTableWidths } from '../../shared/office/table-widths'

export type DocxOp =
  | { op: 'outline' }
  | { op: 'replace_text'; find: string; replace: string; expected_count?: number; paragraph?: number; track_changes?: boolean }
  | { op: 'insert_paragraph'; paragraph: number; position: 'before' | 'after'; text: string; style?: string }
  | { op: 'delete_paragraph'; paragraph?: number; find?: string; expected_count?: number }
  | { op: 'set_paragraph_style'; paragraph: number; style: string }
  | { op: 'format_text'; find: string; paragraph?: number; expected_count?: number; bold?: boolean; italic?: boolean; underline?: boolean; color?: string; font_size?: number; font?: string }
  | { op: 'insert_image'; paragraph: number; position: 'before' | 'after'; image: string; width_px?: number; height_px?: number }
  | { op: 'insert_table_row'; table: number; after_row: number; position?: 'before' | 'after'; cells?: string[] }
  | { op: 'delete_table_row'; table: number; row: number }
  | { op: 'set_table_column_width'; table: number; widths: string }
  | { op: 'merge_table_cells'; table: number; row: number; col: number; rows?: number; cols?: number }
  | { op: 'unmerge_table_cells'; table: number; row: number; col: number }
  | { op: 'set_table_borders'; table: number; preset?: 'three-line' | 'grid' | 'none'; header_row?: number; borders?: DocxTableBorders }
  | { op: 'set_cell_shading'; table: number; row: number; col: number; fill: string }
  | { op: 'set_table_header_row'; table: number; row?: number; enabled?: boolean }
  | { op: 'set_default_font'; font: string; font_size?: number }
  | {
      op: 'set_style'
      style_id: string
      name?: string
      based_on?: string
      font?: string
      font_size?: number
      bold?: boolean
      italic?: boolean
      underline?: boolean
      color?: string
      line_spacing?: number | string
      spacing_before?: number
      spacing_after?: number
      align?: 'left' | 'center' | 'right' | 'justify'
      first_line_chars?: number
      hanging_chars?: number
      left_indent?: string
      right_indent?: string
    }
  | {
      op: 'set_paragraph_format'
      paragraph: number
      /** 倍数（0.5–5）或固定/最小值字符串（`28pt` / `>=20pt`）。 */
      line_spacing?: number | string
      spacing_before?: number
      spacing_after?: number
      align?: 'left' | 'center' | 'right' | 'justify'
      first_line_chars?: number
      hanging_chars?: number
      left_indent?: string
      right_indent?: string
    }
  | {
      op: 'set_page_setup'
      page?: DocxPageSize
      orientation?: 'portrait' | 'landscape'
      margin?: string
      column_count?: number
    }

export interface OpResult {
  index: number
  op: string
  ok: boolean
  detail: string
  /** Set on entries the batch never attempted for real: after one op fails,
   *  the remaining ops are dry-run so the refusal can carry every verdict
   *  (PLAN-tool-issues #4). `pass` = would have applied, `fail` = its own
   *  error, `skip` = not dry-runnable (insert_image). `ok` mirrors pass. */
  preflight?: 'pass' | 'fail' | 'skip'
}

export interface PreparedImageInsert {
  /** The full <w:p> carrying the inline drawing (package layer built it). */
  paragraphXml: string
  mediaName: string
}

export interface ApplyOutcome {
  xml: string
  results: OpResult[]
  outline: Array<{ index: number; style: string | null; text: string }>
  tables: Array<{ index: number; rows: number; cols: number }>
  /** `states[i]` is document.xml BEFORE op i; `states[n]` is the final state.
   *  Gate ③ uses it for the structural table ops, whose paragraph arithmetic
   *  cannot be predicted without replaying the rectangle. */
  states: string[]
  /** insert_image side-effects: the package layer writes media/rels/CT and
   *  the anchored paragraph XML lands in `xml` via the splice below. */
  imageInserts: Array<{ paragraphIndex: number; insert: PreparedImageInsert }>
}

const MAX_OPS_CHARS = 120_000

export function validateOpsPayload(ops: unknown): { ok: true; ops: DocxOp[] } | { ok: false; reason: string } {
  if (!Array.isArray(ops)) return { ok: false, reason: 'ops must be an array' }
  if (ops.length === 0) return { ok: false, reason: 'ops is empty' }
  if (JSON.stringify(ops).length > MAX_OPS_CHARS) {
    return { ok: false, reason: `ops payload too large (limit ${MAX_OPS_CHARS} chars)` }
  }
  for (const op of ops as DocxOp[]) {
    if (typeof op !== 'object' || op === null || typeof (op as { op?: unknown }).op !== 'string') {
      return { ok: false, reason: 'each entry needs an op field' }
    }
  }
  return { ok: true, ops: ops as DocxOp[] }
}

// ── matching over the concatenated paragraph text ──

interface Segment { run: RunInfo; from: number; to: number }

function segmentsFor(paragraph: { runs: RunInfo[]; charMap: Array<{ run: number; offset: number }> }, start: number, end: number): Segment[] {
  const map = new Map<number, Segment>()
  for (let i = start; i < end; i++) {
    const loc = paragraph.charMap[i]
    if (loc.run < 0 || loc.offset < 0) continue // gap char — never matchable
    const run = paragraph.runs[loc.run]
    const existing = map.get(loc.run)
    if (existing) existing.to = loc.offset + 1
    else map.set(loc.run, { run, from: loc.offset, to: loc.offset + 1 })
  }
  // Align segment ends to entity boundaries: consecutive decoded characters
  // of one entity share the same raw offset — a cut between them would
  // duplicate the entity.
  const segments = [...map.values()]
  for (const seg of segments) {
    while (seg.to < seg.run.text.length && seg.run.charMap[seg.to] === seg.run.charMap[seg.to - 1]) seg.to += 1
    while (seg.from > 0 && seg.run.charMap[seg.from] === seg.run.charMap[seg.from - 1]) seg.from -= 1
  }
  return segments.sort((a, b) => a.run.charMap[0] - b.run.charMap[0])
}

function innerSpanOf(run: RunInfo): { start: number; end: number; raw: string } {
  const textNode = run.textElement.children.find((c) => c.kind !== 'element')
  if (!textNode) return { start: run.textElement.startTagEnd, end: run.textElement.startTagEnd, raw: '' }
  return { start: textNode.start, end: textNode.end, raw: textNode.raw }
}

/** True when the run carries a SECOND direct `w:t` besides its modelled text
 *  element — text the model cannot match but an in-place rPr rewrite would
 *  still style. Only direct children count: deeper `w:t` (a drawing's textbox)
 *  is not run content and a run-level rPr never reaches it. */
function hasDirectTextSibling(runEl: XmlElementNode, textEl: XmlElementNode): boolean {
  return runEl.children.some((c) => c.kind === 'element' && c.name === 'w:t' && c !== textEl)
}

function findMatches(model: ReturnType<typeof buildDocumentModel>, find: string, paragraphIndex?: number) {
  const matches: Array<{ paragraph: ReturnType<typeof buildDocumentModel>['paragraphs'][number]; start: number; end: number }> = []
  const paragraphs = paragraphIndex !== undefined ? [model.paragraphs[paragraphIndex]].filter(Boolean) : model.paragraphs
  for (const paragraph of paragraphs) {
    let from = 0
    for (;;) {
      const at = paragraph.text.indexOf(find, from)
      if (at < 0) break
      matches.push({ paragraph, start: at, end: at + find.length })
      from = at + find.length
    }
  }
  return matches
}

/** Hit locations for a receipt (dry_run preview / post-edit feedback): the
 *  unique paragraph indexes a match set touched, capped so a document-wide
 *  replace doesn't flood the detail line. */
function describeParagraphHits(matches: Array<{ paragraph: { index: number } }>): string {
  const unique = [...new Set(matches.map((m) => m.paragraph.index))]
  const shown = unique.slice(0, 8).join('、')
  return unique.length > 8 ? `（段落 ${shown}…等 ${unique.length} 段）` : `（段落 ${shown}）`
}

function requireParagraph(model: ReturnType<typeof buildDocumentModel>, index: number) {
  const paragraph = model.paragraphs[index]
  if (!paragraph) throw new Error(`段落 ${index} 不存在（文档共 ${model.paragraphs.length} 段）`)
  return paragraph
}

/** Guards shared by both delete_paragraph anchors: a paragraph carrying the
 *  section break and a cell's only block element must refuse (an empty cell
 *  is illegal OOXML). */
function assertDeletableParagraph(paragraph: ReturnType<typeof buildDocumentModel>['paragraphs'][number]): void {
  if (paragraph.hasSectPr) {
    throw new Error('delete_paragraph: 该段落的 pPr 含分节符（w:sectPr），删除会破坏文档分节——请改用 set_paragraph_style 或手工处理')
  }
  if (paragraph.soleBlockOfCell) {
    throw new Error('delete_paragraph: 该段落是表格单元格内唯一的块级元素，删除会产生非法的空单元格（Word 报「内容有问题」）——请清空文本或删除整行/表格')
  }
}

// ── rPr surgery (format_text) ──

const RPR_ORDER = ['w:rStyle', 'w:rFonts', 'w:b', 'w:bCs', 'w:i', 'w:iCs', 'w:color', 'w:sz', 'w:szCs', 'w:u']

interface RprWant { name: string; xml: string }

/** Build a new `<w:rPr>` from the original inner markup: keep every existing
 *  child except the ones being written, then slot the new elements in at
 *  their canonical positions. Deactivation writes w:val="0"/"none" — never
 *  deletes an existing element (the schema keeps literal forms valid). */
export function buildRpr(originalInnerRaw: string | null, wanted: RprWant[]): string {
  const kept: Array<{ order: number; raw: string }> = []
  if (originalInnerRaw) {
    const fragment = parseXml(`<w:rPr>${originalInnerRaw}</w:rPr>`)
    // The fragment's root is #document wrapping the w:rPr — descend into it;
    // its children are the rPr's property elements.
    const rPrNode = fragment.root.children.find((c) => c.kind === 'element' && c.name === 'w:rPr') as XmlElementNode | undefined
    for (const child of (rPrNode ?? fragment.root).children) {
      if (child.kind !== 'element') { kept.push({ order: -1, raw: (child as { raw: string }).raw }); continue }
      if (wanted.some((w) => w.name === child.name)) continue
      const raw = originalInnerRaw.slice(child.start - '<w:rPr>'.length, child.end - '<w:rPr>'.length)
      kept.push({ order: RPR_ORDER.indexOf(child.name) < 0 ? 999 : RPR_ORDER.indexOf(child.name), raw })
    }
  }
  for (const w of wanted) {
    const order = RPR_ORDER.indexOf(w.name)
    let inserted = false
    for (let i = 0; i < kept.length; i++) {
      if (kept[i].order > order) { kept.splice(i, 0, { order, raw: w.xml }); inserted = true; break }
    }
    if (!inserted) kept.push({ order, raw: w.xml })
  }
  return `<w:rPr>${kept.map((k) => k.raw).join('')}</w:rPr>`
}

export interface RunFormatFields {
  font?: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
  color?: string
  font_size?: number
}

/** rPr children for the requested run formatting. Shared by format_text and
 *  the styles.xml editors (`set_style`), so both accept the same grammar. */
export function buildRunWants(op: RunFormatFields, label: string): RprWant[] {
  const wanted: RprWant[] = []
  if (op.font !== undefined) {
    const set = parseFontSet(op.font)
    if (!set) throw new Error(`${label}: font 需是单一字体名或「西文字体 | 中文字体」（每段 ≤64 字符），收到「${op.font}」`)
    wanted.push({ name: 'w:rFonts', xml: rFontsXml(set) })
  }
  if (op.bold !== undefined) wanted.push({ name: 'w:b', xml: op.bold ? '<w:b/>' : '<w:b w:val="0"/>' })
  if (op.italic !== undefined) wanted.push({ name: 'w:i', xml: op.italic ? '<w:i/>' : '<w:i w:val="0"/>' })
  if (op.color !== undefined) wanted.push({ name: 'w:color', xml: `<w:color w:val="${escapeXmlText(op.color)}"/>` })
  if (op.font_size !== undefined) {
    if (!(typeof op.font_size === 'number' && op.font_size >= 4 && op.font_size <= 96)) {
      throw new Error(`${label}: font_size 需是 4–96 的磅值，收到「${String(op.font_size)}」`)
    }
    wanted.push({ name: 'w:sz', xml: `<w:sz w:val="${Math.round(op.font_size * 2)}"/>` })
  }
  if (op.underline !== undefined) wanted.push({ name: 'w:u', xml: op.underline ? '<w:u w:val="single"/>' : '<w:u w:val="none"/>' })
  return wanted
}

// ── pPr / sectPr surgery (set_paragraph_format, set_page_setup) ──

/** CT_PPr child order (OOXML 17.3.1.26). Anything unknown sorts last so a
 *  spec addition we haven't seen still gets written, just at the tail. */
export const PPR_ORDER = [
  'w:pStyle', 'w:keepNext', 'w:keepLines', 'w:pageBreakBefore', 'w:framePr', 'w:widowControl',
  'w:numPr', 'w:suppressLineNumbers', 'w:pBdr', 'w:shd', 'w:tabs', 'w:suppressAutoHyphens',
  'w:kinsoku', 'w:wordWrap', 'w:overflowPunct', 'w:topLinePunct', 'w:autoSpaceDE', 'w:autoSpaceDN',
  'w:bidi', 'w:adjustRightInd', 'w:snapToGrid', 'w:spacing', 'w:ind', 'w:contextualSpacing',
  'w:mirrorIndents', 'w:suppressOverlap', 'w:jc', 'w:textDirection', 'w:textAlignment',
  'w:textboxTightWrap', 'w:outlineLvl', 'w:divId', 'w:cnfStyle', 'w:rPr', 'w:sectPr', 'w:pPrChange',
]

/** CT_SectPr child order (OOXML 17.6.17). `w:cols` precedes `w:docGrid`; the
 *  header/footer references both repeat and must survive untouched. */
const SECTPR_ORDER = [
  'w:headerReference', 'w:footerReference', 'w:footnotePr', 'w:endnotePr', 'w:type',
  'w:pgSz', 'w:pgMar', 'w:paperSrc', 'w:pgBorders', 'w:lnNumType', 'w:pgNumType', 'w:cols',
  'w:formProt', 'w:vAlign', 'w:noEndnote', 'w:titlePg', 'w:textDirection', 'w:bidi',
  'w:rtlGutter', 'w:docGrid', 'w:printerSettings', 'w:sectPrChange',
]

/** CT_TblPr child order (OOXML 17.4.60) — table-width surgery rewrites
 *  `w:tblGrid`/`w:tblW` and must not reorder borders/looks around them. */
const TBLPR_ORDER = [
  'w:tblStyle', 'w:tblpPr', 'w:tblOverlap', 'w:bidiVisual', 'w:tblStyleRowBandSize',
  'w:tblStyleColBandSize', 'w:tblW', 'w:jc', 'w:tblCellSpacing', 'w:tblInd', 'w:tblBorders',
  'w:shd', 'w:tblLayout', 'w:tblCellMar', 'w:tblLook', 'w:tblCaption', 'w:tblDescription',
  'w:tblPrChange',
]

/** CT_TcPr child order (OOXML 17.4.69) — merge/unmerge rewrite `w:tcW`,
 *  `w:gridSpan` and `w:vMerge` in place; `w:tcW` must precede `w:gridSpan`. */
const TCPR_ORDER = [
  'w:cnfStyle', 'w:tcW', 'w:gridSpan', 'w:hMerge', 'w:vMerge', 'w:tcBorders', 'w:shd',
  'w:noWrap', 'w:tcMar', 'w:textDirection', 'w:tcFitText', 'w:vAlign', 'w:hideMark',
  'w:headers', 'w:cellIns', 'w:cellDel', 'w:cellMerge', 'w:tcPrChange',
]

/** CT_TrPr child order (OOXML 17.4.81) — `w:tblHeader` rides between
 *  `w:trHeight` and `w:tblCellSpacing`. */
const TRPR_ORDER = [
  'w:cnfStyle', 'w:divId', 'w:gridBefore', 'w:gridAfter', 'w:wBefore', 'w:wAfter',
  'w:cantSplit', 'w:trHeight', 'w:tblHeader', 'w:tblCellSpacing', 'w:jc', 'w:hidden',
  'w:ins', 'w:del', 'w:trPrChange',
]

export interface WantedEl { name: string; xml: string }

function orderOf(order: string[], name: string): number {
  const at = order.indexOf(name)
  return at < 0 ? 999 : at
}

/** Rebuild an element's inner markup: keep every existing child except the
 *  ones being rewritten (or explicitly dropped), then slot the new elements in
 *  at their canonical positions. `rawElement` is the element's own source, so
 *  child offsets are already relative to it — no fragment correction needed
 *  (unlike buildRpr, which wraps the inner markup in a synthetic `<w:rPr>`). */
export function rebuildChildren(rawElement: string, wanted: WantedEl[], order: string[], drop: string[] = []): string {
  const fragment = parseXml(rawElement)
  const node = fragment.root.children.find((c) => c.kind === 'element') as XmlElementNode | undefined
  const kept: Array<{ order: number; raw: string }> = []
  if (node) {
    for (const child of node.children) {
      if (child.kind !== 'element') { kept.push({ order: -1, raw: child.raw }); continue }
      if (wanted.some((w) => w.name === child.name)) continue
      if (drop.includes(child.name)) continue
      kept.push({ order: orderOf(order, child.name), raw: rawElement.slice(child.start, child.end) })
    }
  }
  for (const want of wanted) {
    const at = orderOf(order, want.name)
    let inserted = false
    for (let i = 0; i < kept.length; i++) {
      if (kept[i].order > at) { kept.splice(i, 0, { order: at, raw: want.xml }); inserted = true; break }
    }
    if (!inserted) kept.push({ order: at, raw: want.xml })
  }
  return kept.map((k) => k.raw).join('')
}

/** Re-render an element's attribute list with `overrides` applied and `drop`
 *  removed, in original order (new attributes appended). The parse tree keeps
 *  no raw attribute text, so this has to be assembled by hand. */
function mergeAttrs(
  existing: XmlElementNode | undefined,
  overrides: Array<{ name: string; value: string }>,
  drop: string[] = [],
): string {
  const seen = new Set<string>()
  const parts: string[] = []
  if (existing) {
    for (const [name, attr] of existing.attrs) {
      const override = overrides.find((o) => o.name === name)
      if (!override && drop.includes(name)) continue
      parts.push(` ${name}=${attr.quote}${override ? override.value : attr.rawValue}${attr.quote}`)
      seen.add(name)
    }
  }
  for (const o of overrides) {
    if (seen.has(o.name)) continue
    parts.push(` ${o.name}="${o.value}"`)
  }
  return parts.join('')
}

export function directChild(el: XmlElementNode, name: string): XmlElementNode | undefined {
  return el.children.find((c) => c.kind === 'element' && c.name === name) as XmlElementNode | undefined
}

/** Swap an element's content for `inner`, keeping its open tag and attributes
 *  (w:sectPr carries rsids we must not lose). A self-closing element has no
 *  inner span — rewrite the whole element from re-rendered attributes. */
function replaceInner(xml: string, el: XmlElementNode, inner: string): SpliceReplacement {
  void xml
  if (el.endTag) return { start: el.startTagEnd, end: el.endTag.start, text: inner }
  return { start: el.start, end: el.end, text: `<${el.name}${mergeAttrs(el, [])}>${inner}</${el.name}>` }
}

function numericAttr(el: XmlElementNode | undefined, name: string): number | null {
  const raw = el?.attrs.get(name)?.rawValue
  if (raw === undefined) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

/** Recover which named paper a `w:pgSz` describes, so a request that only sets
 *  `orientation` keeps the current paper. Matches both orientations — a
 *  landscape A4 is 16838×11906, not 11906×16838. Unknown (custom) paper → null. */
function matchPageSize(width: number | null, height: number | null): DocxPageSize | null {
  if (width === null || height === null) return null
  for (const [name, size] of Object.entries(PAGE_SIZES) as Array<[DocxPageSize, { width: number; height: number }]>) {
    if ((width === size.width && height === size.height) || (width === size.height && height === size.width)) {
      return name
    }
  }
  return null
}

// ── table surgery (set_table_column_width, merge/unmerge_table_cells) ──

interface GridCell {
  el: XmlElementNode
  startCol: number
  span: number
  vMerge: 'restart' | 'continue' | null
}

interface GridRow {
  el: XmlElementNode
  cells: GridCell[]
}

interface TableGrid {
  gridEl: XmlElementNode | undefined
  gridCols: number[]
  rows: GridRow[]
}

/** Locate `w:tblGrid` and lay every cell out on grid columns. `startCol`
 *  accumulates `w:gridSpan`; a row whose spans overrun the declared grid is
 *  refused — addressing columns on an inconsistent grid is guesswork. */
function readTableGrid(xml: string, table: TableInfo, label: string): TableGrid {
  void xml
  const gridEl = directChild(table.element, 'w:tblGrid')
  const gridCols = gridEl
    ? (gridEl.children.filter((c) => c.kind === 'element' && c.name === 'w:gridCol') as XmlElementNode[]).map(
        (col) => numericAttr(col, 'w:w') ?? 0,
      )
    : []
  const rows: GridRow[] = table.rows.map((row) => {
    let col = 0
    const cells: GridCell[] = []
    for (const cell of row.cells) {
      const tcPr = directChild(cell, 'w:tcPr')
      const spanRaw = numericAttr(tcPr ? directChild(tcPr, 'w:gridSpan') : undefined, 'w:val')
      const span = spanRaw !== null && spanRaw > 0 ? spanRaw : 1
      const vMergeEl = tcPr ? directChild(tcPr, 'w:vMerge') : undefined
      const vMerge: GridCell['vMerge'] = !vMergeEl
        ? null
        : vMergeEl.attrs.get('w:val')?.rawValue === 'restart'
          ? 'restart'
          : 'continue'
      cells.push({ el: cell, startCol: col, span, vMerge })
      col += span
    }
    if (gridCols.length > 0 && col > gridCols.length) {
      throw new Error(
        `${label}: 表 ${table.index} 某行的 gridSpan 合计 ${col} 超过 w:tblGrid 的 ${gridCols.length} 列——表格网格不一致，请先在 Word 里修复`,
      )
    }
    return { el: row.element, cells }
  })
  return { gridEl, gridCols, rows }
}

function gridWidthOf(grid: TableGrid): number {
  if (grid.gridCols.length > 0) return grid.gridCols.length
  return grid.rows.reduce((max, row) => row.cells.reduce((m, c) => Math.max(m, c.startCol + c.span), max), 0)
}

/** Column widths in twips: the declared `w:tblGrid` values, falling back to an
 *  equal split of the text area when the grid is missing/zeroed. */
function gridColumnWidths(grid: TableGrid, xml: string): number[] {
  const cols = gridWidthOf(grid)
  if (grid.gridCols.length === cols && grid.gridCols.every((w) => w > 0)) return grid.gridCols.slice()
  const each = Math.max(1, Math.round(documentTextWidth(xml) / Math.max(1, cols)))
  return Array.from({ length: cols }, () => each)
}

/** Address a grid column; throws when the row leaves the column uncovered. */
function coveringCell(grid: TableGrid, row: number, col: number, label: string): GridCell {
  const hit = grid.rows[row]?.cells.find((c) => col >= c.startCol && col < c.startCol + c.span)
  if (!hit) throw new Error(`${label}: 表第 ${row} 行在网格第 ${col} 列没有单元格——表格网格不一致，请先在 Word 里修复`)
  return hit
}

/** Re-emit a `<w:tc>`: `w:tcPr` rebuilt (created when absent — CT_Tc requires it
 *  first) and every other child copied verbatim, unless `contentXml` replaces
 *  the content wholesale (merge continuation cells). */
function rebuildCellXml(
  xml: string,
  cell: XmlElementNode,
  wanted: WantedEl[],
  drop: string[] = [],
  contentXml?: string,
): string {
  const tcPr = directChild(cell, 'w:tcPr')
  const parts: string[] = []
  if (tcPr) {
    parts.push(`<w:tcPr>${rebuildChildren(xml.slice(tcPr.start, tcPr.end), wanted, TCPR_ORDER, drop)}</w:tcPr>`)
  } else if (wanted.length > 0) {
    parts.push(`<w:tcPr>${rebuildChildren('<w:tcPr/>', wanted, TCPR_ORDER, drop)}</w:tcPr>`)
  }
  if (contentXml !== undefined) {
    parts.push(contentXml)
  } else {
    for (const child of cell.children) {
      if (child.kind !== 'element') { parts.push(child.raw); continue }
      if (child.name === 'w:tcPr') continue
      parts.push(xml.slice(child.start, child.end))
    }
  }
  return `<w:tc${mergeAttrs(cell, [])}>${parts.join('')}</w:tc>`
}

/** One `w:tblBorders`/`w:tcBorders` side element. `sz` is eighths of a point. */
function borderXml(side: DocxTableBorderSide, spec: DocxTableBorderSpec): string {
  const style = spec.style ?? 'single'
  if (!(style in BORDER_STYLE_VALUES)) {
    throw new Error(`set_table_borders: 边框样式需是 single / double / dashed / dotted / none，收到「${String(style)}」`)
  }
  if (style === 'none') return `<w:${side} w:val="none" w:sz="0" w:space="0" w:color="auto"/>`
  const pt = spec.size_pt ?? 0.5
  if (!(typeof pt === 'number' && pt >= 0.25 && pt <= 6)) {
    throw new Error(`set_table_borders: 边框宽度需是 0.25–6 磅，收到「${String(pt)}」`)
  }
  const rawColor = spec.color ?? 'auto'
  const color =
    rawColor === 'auto' ? 'auto' : /^#?[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.replace('#', '').toUpperCase() : null
  if (color === null) throw new Error(`set_table_borders: 边框颜色需是 6 位 RRGGBB 或 auto，收到「${rawColor}」`)
  return `<w:${side} w:val="${BORDER_STYLE_VALUES[style]}" w:sz="${Math.round(pt * 8)}" w:space="0" w:color="${color}"/>`
}

const BORDER_STYLE_VALUES: Record<DocxTableBorderStyle, string> = {
  single: 'single',
  double: 'double',
  dashed: 'dashed',
  dotted: 'dotted',
  none: 'none',
}

/** Replace (or create) the table's `w:tblPr` with `wanted` merged in. */
function tablePropsReplacement(xml: string, table: TableInfo, wanted: WantedEl[], drop: string[] = []): SpliceReplacement {
  const tblPr = directChild(table.element, 'w:tblPr')
  if (tblPr) return replaceInner(xml, tblPr, rebuildChildren(xml.slice(tblPr.start, tblPr.end), wanted, TBLPR_ORDER, drop))
  const inner = wanted.map((w) => w.xml).join('')
  return { start: table.element.startTagEnd, end: table.element.startTagEnd, text: `<w:tblPr>${inner}</w:tblPr>` }
}


/** Concatenated text of a cell's `w:t` nodes (report of discarded content). */
function cellTextOf(cell: XmlElementNode): string {
  const parts: string[] = []
  const walk = (el: XmlElementNode): void => {
    for (const child of el.children) {
      if (child.kind !== 'element') continue
      if (child.name === 'w:t') {
        for (const t of child.children) if (t.kind === 'text') parts.push(t.decoded)
      } else {
        walk(child)
      }
    }
  }
  walk(cell)
  return parts.join('')
}

/** Text-area width of the document: the LAST `w:sectPr` governs the body.
 *  Unknown paper/margins fall back to the docx-library default (A4, 1in). */
function documentTextWidth(xml: string): number {
  const { sectPrs } = locateSectPrs(xml)
  const sectPr = sectPrs[sectPrs.length - 1]
  if (sectPr) {
    const width = numericAttr(directChild(sectPr, 'w:pgSz'), 'w:w')
    const pgMar = directChild(sectPr, 'w:pgMar')
    const left = numericAttr(pgMar, 'w:left') ?? DOCX_DEFAULT_MARGIN_TWIPS
    const right = numericAttr(pgMar, 'w:right') ?? DOCX_DEFAULT_MARGIN_TWIPS
    if (width !== null && width - left - right > 0) return width - left - right
  }
  return textWidthTwips()
}

/** Sum of the grid columns a cell spans. */
function cellWidthTwips(widths: number[], startCol: number, span: number): number {
  let sum = 0
  for (let i = 0; i < span; i++) sum += widths[startCol + i] ?? 0
  return sum
}

const BODY_BASE_PT = 11

/** Half-point size (`w:sz w:val="21"` = 10.5pt) → points, or null. */
function halfPointSizeOf(el: XmlElementNode | undefined): number | null {
  const rPr = el ? directChild(el, 'w:rPr') : undefined
  const sz = rPr ? directChild(rPr, 'w:sz') : undefined
  const n = Number(sz?.attrs.get('w:val')?.rawValue ?? NaN)
  return Number.isFinite(n) && n > 0 ? n / 2 : null
}

/** The paragraph's effective size for the twips side of a character-based
 *  first-line indent: paragraph-mark rPr wins, then the first sized run, then
 *  the body default the generation side uses. */
function basePointSizeOf(paragraph: { runs: RunInfo[] }, pPr: XmlElementNode | undefined): number {
  const fromPPr = halfPointSizeOf(pPr)
  if (fromPPr !== null) return fromPPr
  for (const run of paragraph.runs) {
    const fromRun = halfPointSizeOf(run.element)
    if (fromRun !== null) return fromRun
  }
  return BODY_BASE_PT
}

/** Every `w:sectPr` in document order — the body-level trailing one and any
 *  paragraph-level section break (`w:p/w:pPr/w:sectPr`). `w:sectPrChange` and
 *  `w:pPrChange` hold old properties and are excluded by the parent test. */
function locateSectPrs(xml: string): { bodyEndAt: number | null; sectPrs: XmlElementNode[] } {
  const doc = parseXml(xml)
  const documentEl = doc.root.children.find((c) => c.kind === 'element' && c.name === 'w:document') as
    | XmlElementNode
    | undefined
  const body = documentEl ? directChild(documentEl, 'w:body') : undefined
  const sectPrs = doc.allElements.filter((el) => {
    if (el.name !== 'w:sectPr') return false
    const parent = el.parent
    if (!parent) return false
    if (parent.name === 'w:body') return true
    return parent.name === 'w:pPr' && parent.parent !== null && parent.parent.name === 'w:p'
  })
  return { bodyEndAt: body?.endTag ? body.endTag.start : null, sectPrs }
}

// ── the batch ──

export interface ParagraphFormatFields {
  line_spacing?: number | string
  spacing_before?: number
  spacing_after?: number
  align?: 'left' | 'center' | 'right' | 'justify'
  first_line_chars?: number
  hanging_chars?: number
  left_indent?: string
  right_indent?: string
}

/** Paragraph-format pieces shared by `set_paragraph_format` (document.xml) and
 *  `set_style` (styles.xml): the same acceptance grammar and the same
 *  (twips, rule) arithmetic, otherwise a style and a directly formatted
 *  paragraph drift apart. `basePt` resolves character-based indents when the
 *  target carries no explicit run size. */
export function buildParagraphFormatWanted(
  op: ParagraphFormatFields,
  pPr: XmlElementNode | undefined,
  basePt: number,
  label: string,
): { wanted: WantedEl[]; bits: string[] } {
  const wanted: WantedEl[] = []
  const bits: string[] = []

  const existingSpacing = pPr ? directChild(pPr, 'w:spacing') : undefined
  const spacingOverrides: Array<{ name: string; value: string }> = []
  const spacingDrop: string[] = []
  if (op.line_spacing !== undefined) {
    const spec = parseLineSpacing(op.line_spacing)
    if (!spec) {
      throw new Error(
        `${label}: line_spacing 需是 0.5–5 的倍数、或带单位的固定值（如 28pt / >=20pt），收到「${String(op.line_spacing)}」`,
      )
    }
    spacingOverrides.push({ name: 'w:line', value: String(spec.twips) })
    spacingOverrides.push({ name: 'w:lineRule', value: spec.rule })
    bits.push(
      spec.rule === 'auto'
        ? `行距 ${String(op.line_spacing)}`
        : `行距 ${spec.rule === 'atLeast' ? '≥' : '固定'}${spec.twips / 20}磅`,
    )
  }
  for (const [key, attr] of [['spacing_before', 'w:before'], ['spacing_after', 'w:after']] as const) {
    const pt = op[key]
    if (pt === undefined) continue
    if (!(typeof pt === 'number' && pt >= 0 && pt <= 200)) {
      throw new Error(`${label}: ${key} 需是 0–200 的磅值，收到「${String(pt)}」`)
    }
    spacingOverrides.push({ name: attr, value: String(Math.round(pt * 20)) })
    // Word prefers the *Lines / autospacing forms when both are present —
    // drop them so the requested point value actually takes effect.
    spacingDrop.push(attr === 'w:before' ? 'w:beforeLines' : 'w:afterLines')
    spacingDrop.push(attr === 'w:before' ? 'w:beforeAutospacing' : 'w:afterAutospacing')
    bits.push(`${key === 'spacing_before' ? '段前' : '段后'} ${pt}磅`)
  }
  if (spacingOverrides.length > 0) {
    wanted.push({ name: 'w:spacing', xml: `<w:spacing${mergeAttrs(existingSpacing, spacingOverrides, spacingDrop)}/>` })
  }
  // ── 缩进（P2）：firstLine / hanging 互斥；left/right 可与任一组合 ──
  if (op.first_line_chars !== undefined && op.hanging_chars !== undefined) {
    throw new Error(`${label}: first_line_chars 与 hanging_chars 只能二选一`)
  }
  const indentOverrides: Array<{ name: string; value: string }> = []
  const indentDrop: string[] = []
  if (op.first_line_chars !== undefined) {
    const chars = op.first_line_chars
    if (!(typeof chars === 'number' && chars >= 0 && chars <= 8)) {
      throw new Error(`${label}: first_line_chars 需是 0–8 的字符数，收到「${String(chars)}」`)
    }
    indentOverrides.push({ name: 'w:firstLine', value: String(Math.round(chars * basePt * 20)) })
    indentOverrides.push({ name: 'w:firstLineChars', value: String(Math.round(chars * 100)) })
    indentDrop.push('w:hanging', 'w:hangingChars')
    bits.push(`首行缩进 ${chars}字符`)
  }
  if (op.hanging_chars !== undefined) {
    const chars = op.hanging_chars
    if (!(typeof chars === 'number' && chars >= 0 && chars <= 8)) {
      throw new Error(`${label}: hanging_chars 需是 0–8 的字符数，收到「${String(chars)}」`)
    }
    indentOverrides.push({ name: 'w:hanging', value: String(Math.round(chars * basePt * 20)) })
    indentOverrides.push({ name: 'w:hangingChars', value: String(Math.round(chars * 100)) })
    indentDrop.push('w:firstLine', 'w:firstLineChars')
    bits.push(`悬挂缩进 ${chars}字符`)
  }
  for (const [key, attr, labelText] of [
    ['left_indent', 'w:left', '左缩进'],
    ['right_indent', 'w:right', '右缩进'],
  ] as const) {
    const raw = op[key]
    if (raw === undefined) continue
    const twips = parseLengthTwips(raw)
    if (twips === null) {
      throw new Error(`${label}: ${key} 需是一个尺寸（如 0.74cm / 28pt / 0.3in），收到「${String(raw)}」`)
    }
    indentOverrides.push({ name: attr, value: String(twips) })
    bits.push(`${labelText} ${raw}`)
  }
  if (indentOverrides.length > 0) {
    const existingInd = pPr ? directChild(pPr, 'w:ind') : undefined
    wanted.push({ name: 'w:ind', xml: `<w:ind${mergeAttrs(existingInd, indentOverrides, indentDrop)}/>` })
  }
  if (op.align !== undefined) {
    if (!['left', 'center', 'right', 'justify'].includes(op.align)) {
      throw new Error(`${label}: align 需是 left / center / right / justify，收到「${String(op.align)}」`)
    }
    wanted.push({ name: 'w:jc', xml: `<w:jc w:val="${op.align === 'justify' ? 'both' : op.align}"/>` })
    bits.push(`对齐 ${op.align}`)
  }
  return { wanted, bits }
}

export function applyOps(
  xml: string,
  ops: DocxOp[],
  prepareImage?: (path: string, currentXml: string) => PreparedImageInsert,
): ApplyOutcome {
  let current = xml
  const results: OpResult[] = []
  const states: string[] = []
  const imageInserts: ApplyOutcome['imageInserts'] = []
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]
    states.push(current)
    try {
      const detail = applyOne(current, op, { prepareImage, imageInserts })
      current = detail.xml
      results.push({ index, op: op.op, ok: true, detail: detail.message })
    } catch (err) {
      results.push({ index, op: op.op, ok: false, detail: err instanceof Error ? err.message : String(err) })
      // L5: a failed op refuses the whole batch — partial application is how
      // the rejected external design corrupted documents silently.
      // PLAN-tool-issues #4 (2026-10-28): the refusal used to name only the
      // failed op, so the model learned each remaining op's verdict by another
      // failed round (a translation-proofing session ran 15.2% tool errors,
      // nearly all this loop). The unattempted ops are dry-run below — the
      // same applyOne, result discarded, chained so each sees the state it
      // would have — and ride the refusal as `preflight` entries.
      results.push(...preflightRemaining(current, ops, index + 1))
      return { xml, results, outline: [], tables: [], states, imageInserts: [] }
    }
  }
  states.push(current)
  const model = buildDocumentModel(current)
  return {
    xml: current,
    results,
    outline: outlineOf(model),
    tables: model.tables.map((t) => ({ index: t.index, rows: t.rows.length, cols: t.rows[0]?.cells.length ?? 0 })),
    states,
    imageInserts,
  }
}

/** Dry-run the ops a failed batch never reached. insert_image is skipped, not
 *  simulated: its prepareImage callback mutates the package's image state
 *  (media parts, rels), which a run that will be thrown away must not touch.
 *  Everything else goes through the real applyOne against a scratch string. */
function preflightRemaining(xml: string, ops: DocxOp[], from: number): OpResult[] {
  const out: OpResult[] = []
  let dry = xml
  for (let index = from; index < ops.length; index++) {
    const op = ops[index]
    if (op.op === 'insert_image') {
      out.push({ index, op: op.op, ok: false, preflight: 'skip', detail: 'insert_image: 未预检（写入型，前序 op 修正后按序执行）' })
      continue
    }
    try {
      const detail = applyOne(dry, op, { imageInserts: [] })
      dry = detail.xml
      out.push({ index, op: op.op, ok: true, preflight: 'pass', detail: detail.message })
    } catch (err) {
      out.push({ index, op: op.op, ok: false, preflight: 'fail', detail: err instanceof Error ? err.message : String(err) })
    }
  }
  return out
}

function applyOne(
  xml: string,
  op: DocxOp,
  ctx?: { prepareImage?: (path: string, currentXml: string) => PreparedImageInsert; imageInserts?: ApplyOutcome['imageInserts'] },
): { xml: string; message: string } {
  const model = buildDocumentModel(xml)
  const replacements: SpliceReplacement[] = []
  let message = ''

  switch (op.op) {
    case 'outline': {
      message = `${model.paragraphs.length} 段`
      break
    }
    case 'replace_text': {
      if (!op.find) throw new Error('replace_text: find 不能为空')
      const matches = findMatches(model, op.find, op.paragraph)
      const expected = op.expected_count ?? 1
      if (matches.length !== expected) {
        throw new Error(`replace_text: 「${op.find.slice(0, 40)}」命中 ${matches.length} 处（expected_count=${expected}）— 用 paragraph 或 expected_count 明确范围`)
      }
      if (op.track_changes) {
        // Tracked changes mode: wrap each matched slice in <w:del>, add the
        // replacement text in <w:ins> — once per match, on its FIRST segment
        // (the non-track path below has the same rule). The rewrite is PER
        // RUN with all of that run's matched ranges merged in: one full-run
        // replacement per segment used to overlap when a single run held two
        // matches (whole batch refused), and per-segment inserts of the full
        // replacement duplicated the text on cross-run matches (H6).
        const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
        let revId = 1
        interface TrackedRange { from: number; to: number; withReplace: boolean }
        const perRun = new Map<RunInfo, TrackedRange[]>()
        for (const match of matches) {
          const segments = segmentsFor(match.paragraph, match.start, match.end)
          segments.forEach((seg, segIndex) => {
            let ranges = perRun.get(seg.run)
            if (!ranges) perRun.set(seg.run, ranges = [])
            ranges.push({ from: seg.from, to: seg.to, withReplace: segIndex === 0 })
          })
        }
        for (const [run, ranges] of perRun) {
          ranges.sort((a, b) => a.from - b.from)
          const runEl = run.element
          const runOpenTag = xml.slice(runEl.startTagStart, runEl.startTagEnd)
          const rPrEl = runEl.children.find((c) => c.kind === 'element' && c.name === 'w:rPr') as XmlElementNode | undefined
          const rPrXml = rPrEl ? xml.slice(rPrEl.start, rPrEl.end) : ''
          const untouchedRun = (content: string) => `${runOpenTag}${rPrXml}<w:t xml:space="preserve">${escapeXmlText(content)}</w:t></w:r>`
          const parts: string[] = []
          let cursor = 0
          for (const range of ranges) {
            if (range.from > cursor) parts.push(untouchedRun(run.text.slice(cursor, range.from)))
            // The delText carries ONLY the matched slice — the whole run text
            // made the revision unreadable and doubled it on accept.
            const matched = run.text.slice(range.from, range.to)
            const spaceAttr = matched !== matched.trim() ? ' xml:space="preserve"' : ''
            const delRun = `${runOpenTag}${rPrXml}<w:delText${spaceAttr}>${escapeXmlText(matched)}</w:delText></w:r>`
            parts.push(`<w:del w:id="${revId++}" w:author="PulseMind" w:date="${ts}">${delRun}</w:del>`)
            if (range.withReplace && op.replace) {
              const insSpace = op.replace !== op.replace.trim() ? ' xml:space="preserve"' : ''
              const insRun = `<w:r>${rPrXml}<w:t${insSpace}>${escapeXmlText(op.replace)}</w:t></w:r>`
              parts.push(`<w:ins w:id="${revId++}" w:author="PulseMind" w:date="${ts}">${insRun}</w:ins>`)
            }
            cursor = range.to
          }
          if (cursor < run.text.length) parts.push(untouchedRun(run.text.slice(cursor)))
          replacements.push({ start: runEl.start, end: runEl.end, text: parts.join('') })
        }
        message = `修订替换 ${matches.length} 处${describeParagraphHits(matches)}`
      } else {
        for (const match of matches) {
          const segments = segmentsFor(match.paragraph, match.start, match.end)
          segments.forEach((seg, segIndex) => {
            const inner = innerSpanOf(seg.run)
            const rawStart = seg.from < seg.run.text.length ? seg.run.charMap[seg.from] : inner.end
            let rawEnd = seg.to < seg.run.text.length ? seg.run.charMap[seg.to] : inner.end
            if (rawEnd < rawStart) rawEnd = rawStart
            // 范围 [rawStart, rawEnd) 只覆盖匹配区，周边原文原地保留——拼接
            // pre/post 会把它们复制一份（「Hello world」换 Hello 出
            // 「X world world」，full_20261011 M11-P0-1；修订分支按整 run
            // 重建没有此问题）。实体边界扩张后范围已含整个实体，替换掉整个
            // 实体即语义正确。
            const middle = segIndex === 0 ? escapeXmlText(op.replace) : ''
            replacements.push({ start: rawStart, end: rawEnd, text: middle })
          })
        }
        message = `替换 ${matches.length} 处${describeParagraphHits(matches)}`
      }
      break
    }
    case 'insert_paragraph': {
      const anchor = requireParagraph(model, op.paragraph)
      const pPr = anchor.element.children.find((c) => c.kind === 'element' && c.name === 'w:pPr') as XmlElementNode | undefined
      let pPrXml = ''
      if (op.style) {
        pPrXml = `<w:pPr><w:pStyle w:val="${escapeXmlText(op.style)}"/></w:pPr>`
      } else if (pPr) {
        pPrXml = xml.slice(pPr.start, pPr.end)
      }
      const space = op.text !== op.text.trim() ? ' xml:space="preserve"' : ''
      const paragraphXml = `<w:p>${pPrXml}<w:r><w:t${space}>${escapeXmlText(op.text)}</w:t></w:r></w:p>`
      const at = op.position === 'before' ? anchor.element.start : anchor.element.end
      replacements.push({ start: at, end: at, text: paragraphXml })
      message = `在段落 ${op.paragraph} ${op.position === 'before' ? '前' : '后'}插入`
      break
    }
    case 'delete_paragraph': {
      // Two anchors, exactly one. The text anchor exists because index-anchored
      // ops drift: an insert/delete EARLIER in the batch renumbers everything
      // after it (each op re-parses the current state), and a stale index that
      // stays in range deletes the WRONG paragraph silently. `find` matches
      // paragraph text the same space replace_text/office_search use.
      const byText = op.find !== undefined
      if (byText === (op.paragraph !== undefined)) {
        throw new Error('delete_paragraph: paragraph（0-based 索引）与 find（文本锚）必须二选一')
      }
      if (byText) {
        if (op.find === '') throw new Error('delete_paragraph: find 不能为空')
        // Each matching PARAGRAPH counts once — occurrences inside one
        // paragraph are one target (unlike replace_text, the unit is the
        // block, not the hit).
        const expected = op.expected_count ?? 1
        const matched = model.paragraphs.filter((p) => p.text.includes(op.find!))
        if (matched.length !== expected) {
          throw new Error(`delete_paragraph: 「${op.find!.slice(0, 40)}」命中 ${matched.length} 段（expected_count=${expected}）— 用 expected_count 或更长的原文片段明确范围`)
        }
        for (const paragraph of matched) {
          assertDeletableParagraph(paragraph)
          replacements.push({ start: paragraph.element.start, end: paragraph.element.end, text: '' })
        }
        message = `按「${op.find!.slice(0, 24)}」删除 ${matched.length} 段（原索引 ${matched.map((p) => p.index).join('、')}）`
      } else {
        const paragraph = requireParagraph(model, op.paragraph!)
        assertDeletableParagraph(paragraph)
        replacements.push({ start: paragraph.element.start, end: paragraph.element.end, text: '' })
        message = `删除段落 ${op.paragraph}`
      }
      break
    }
    case 'set_paragraph_style': {
      const paragraph = requireParagraph(model, op.paragraph)
      const pPr = paragraph.element.children.find((c) => c.kind === 'element' && c.name === 'w:pPr') as XmlElementNode | undefined
      const escaped = escapeXmlText(op.style)
      if (pPr) {
        const pStyle = pPr.children.find((c) => c.kind === 'element' && c.name === 'w:pStyle') as XmlElementNode | undefined
        if (pStyle) {
          const val = pStyle.attrs.get('w:val')
          if (val) {
            replacements.push({ start: val.valueStart, end: val.valueEnd, text: escaped })
          } else {
            const selfClosed = xml.slice(pStyle.start, pStyle.startTagEnd).endsWith('/>')
            const insertAt = selfClosed ? pStyle.startTagEnd - 2 : pStyle.startTagEnd - 2
            replacements.push({ start: insertAt, end: insertAt, text: ` w:val="${escaped}"` })
          }
        } else {
          replacements.push({ start: pPr.startTagEnd, end: pPr.startTagEnd, text: `<w:pStyle w:val="${escaped}"/>` })
        }
      } else {
        replacements.push({ start: paragraph.element.startTagEnd, end: paragraph.element.startTagEnd, text: `<w:pPr><w:pStyle w:val="${escaped}"/></w:pPr>` })
      }
      message = `段落 ${op.paragraph} 样式 → ${op.style}`
      break
    }
    case 'format_text': {
      const wants = buildRunWants(op, 'format_text')
      if (wants.length === 0) throw new Error('format_text: 没有给出任何格式属性')
      // Twin of the pptx H1 guard: an empty find loops findMatches forever.
      if (!op.find) throw new Error('format_text: find 不能为空')
      const matches = findMatches(model, op.find, op.paragraph)
      const expected = op.expected_count ?? 1
      if (matches.length !== expected) {
        throw new Error(`format_text: 「${op.find.slice(0, 40)}」命中 ${matches.length} 处（expected_count=${expected}）`)
      }
      for (const match of matches) {
        const segments = segmentsFor(match.paragraph, match.start, match.end)
        for (const seg of segments) {
          const inner = innerSpanOf(seg.run)
          // "Whole run covered" must mean the covered text IS the run's whole
          // text: a second direct `w:t` sibling holds text outside run.text
          // (the model reads only the first w:t), and an in-place rPr rewrite
          // would style text the op never matched.
          const coversAll = seg.from === 0 && seg.to >= seg.run.text.length && !hasDirectTextSibling(seg.run.element, seg.run.textElement)
          if (coversAll) {
            // Whole run covered — rewrite its rPr in place.
            const rPr = seg.run.element.children.find((c) => c.kind === 'element' && c.name === 'w:rPr') as XmlElementNode | undefined
            if (rPr && rPr.endTag) {
              replacements.push({ start: rPr.startTagEnd, end: rPr.endTag.start, text: buildRpr(xml.slice(rPr.startTagEnd, rPr.endTag.start), wants) })
            } else if (!rPr) {
              replacements.push({ start: seg.run.element.startTagEnd, end: seg.run.element.startTagEnd, text: buildRpr(null, wants) })
            }
          } else {
            // Partial coverage — SPLIT the run: pre(original rPr) + covered(new rPr) + post(original rPr).
            // The siblings around the covered `w:t` (w:br / w:tab / further
            // w:t) ride along in the pre/post runs — rebuilding from the text
            // node alone deleted them from the document (H7).
            const rawStart = seg.run.charMap[seg.from]
            const rawEnd = seg.to < seg.run.text.length ? seg.run.charMap[seg.to] : inner.end
            const rPrEl = seg.run.element.children.find((c) => c.kind === 'element' && c.name === 'w:rPr') as XmlElementNode | undefined
            const rPrInner = rPrEl && rPrEl.endTag ? xml.slice(rPrEl.startTagEnd, rPrEl.endTag.start) : null
            // The open tag is ONLY `<w:r …>` — any rPr child is rebuilt below
            // (rPrOriginal / rPrModified); including it here would double it.
            const openTag = xml.slice(seg.run.element.startTagStart, seg.run.element.startTagEnd)
            const rPrOriginal = rPrInner !== null ? `<w:rPr>${rPrInner}</w:rPr>` : ''
            const rPrModified = buildRpr(rPrInner, wants)
            const pre = inner.raw.slice(0, rawStart - inner.start)
            const covered = inner.raw.slice(rawStart - inner.start, rawEnd - inner.start)
            const post = inner.raw.slice(rawEnd - inner.start)
            const sibRaw = (c: { start?: number; end?: number }): string => (c.start !== undefined && c.end !== undefined ? xml.slice(c.start, c.end) : '')
            const isSkippedChild = (c: { kind?: string; name?: string }) => c.kind === 'element' && (c.name === 'w:rPr' || c === seg.run.textElement)
            const textIdx = seg.run.element.children.indexOf(seg.run.textElement)
            const beforeSiblings = seg.run.element.children.slice(0, textIdx).filter((c) => !isSkippedChild(c)).map(sibRaw).join('')
            const afterSiblings = seg.run.element.children.slice(textIdx + 1).filter((c) => !isSkippedChild(c)).map(sibRaw).join('')
            const split =
              (pre || beforeSiblings ? `${openTag}${rPrOriginal}${beforeSiblings}<w:t xml:space="preserve">${pre}</w:t></w:r>` : '') +
              `${openTag}${rPrModified}<w:t xml:space="preserve">${covered}</w:t></w:r>` +
              (post || afterSiblings ? `${openTag}${rPrOriginal}<w:t xml:space="preserve">${post}</w:t>${afterSiblings}</w:r>` : '')
            replacements.push({ start: seg.run.element.start, end: seg.run.element.end, text: split })
          }
        }
      }
      message = `格式化 ${matches.length} 处${describeParagraphHits(matches)}`
      break
    }
    case 'insert_image': {
      // M3 (PLAN-office-expressiveness): the paragraph splice happens HERE
      // (the model owns the anchor positions); the package half (media/rels/
      // CT working copies) lives in the package layer's prepare callback.
      const anchor = requireParagraph(model, op.paragraph)
      if (!ctx?.prepareImage) throw new Error('insert_image: 图片解析器不可用')
      const prepared = ctx.prepareImage(op.image, xml)
      ctx.imageInserts!.push({ paragraphIndex: op.paragraph, insert: prepared })
      const at = op.position === 'before' ? anchor.element.start : anchor.element.end
      replacements.push({ start: at, end: at, text: prepared.paragraphXml })
      message = `在段落 ${op.paragraph} ${op.position === 'before' ? '前' : '后'}插入图片`
      break
    }
    case 'insert_table_row': {
      const table = requireTable(model, op.table)
      const anchorRow = table.rows[op.after_row]
      if (!anchorRow) throw new Error(`insert_table_row: 行 ${op.after_row} 不存在（表 ${op.table} 共 ${table.rows.length} 行）`)
      const position = op.position ?? 'after'
      // vMerge guard BEFORE any building (the clone would corrupt the grid).
      for (const cell of anchorRow.cells) {
        if (xml.slice(cell.start, cell.end).includes('<w:vMerge')) {
          throw new Error(`insert_table_row: 锚点行含纵向合并单元格（w:vMerge），克隆会破坏合并关系——本表不支持行克隆`)
        }
        if (xml.slice(cell.start, cell.end).includes('<w:tbl')) {
          throw new Error('insert_table_row: 锚点行含嵌套表格，克隆会静默丢掉它——本表不支持行克隆')
        }
      }
      const cells = op.cells ?? []
      if (cells.length > anchorRow.cells.length) {
        throw new Error(`insert_table_row: cells 给了 ${cells.length} 个（锚点行只有 ${anchorRow.cells.length} 个单元格）`)
      }
      // Clone the anchor row's <w:tr> as the template: tcPr (borders/width/
      // gridSpan) survives verbatim; cell CONTENT is rebuilt to one paragraph.
      const rowTemplate = xml.slice(anchorRow.element.start, anchorRow.element.end)
      const built = anchorRow.cells.map((cell, i) => {
        const tcPr = cell.children.find((c) => c.kind === 'element' && c.name === 'w:tcPr') as XmlElementNode | undefined
        const tcPrXml = tcPr ? xml.slice(tcPr.start, tcPr.end) : ''
        const text = cells[i] ?? ''
        const space = text !== text.trim() ? ' xml:space="preserve"' : ''
        return `<w:tc>${tcPrXml}<w:p><w:r><w:t${space}>${escapeXmlText(text)}</w:t></w:r></w:p></w:tc>`
      }).join('')
      const newRow = rowTemplate.replace(/^(<w:tr[^>]*>)[\s\S]*(<\/w:tr>)$/, `$1${built}$2`)
      const at = position === 'before' ? anchorRow.element.start : anchorRow.element.end
      replacements.push({ start: at, end: at, text: newRow })
      message = `在表 ${op.table} 第 ${op.after_row} 行${position === 'before' ? '前' : '后'}插入 1 行`
      break
    }
    case 'delete_table_row': {
      const table = requireTable(model, op.table)
      const row = table.rows[op.row]
      if (!row) throw new Error(`delete_table_row: 行 ${op.row} 不存在（表 ${op.table} 共 ${table.rows.length} 行）`)
      if (table.rows.length <= 1) {
        throw new Error('delete_table_row: 表格只剩一行，删除会产生空 w:tbl（非法）——请用 delete_paragraph 删除整表内容')
      }
      // A vMerge SPANNING the deleted row leaves its restart orphaned — refuse.
      if (xml.slice(row.element.start, row.element.end).includes('<w:vMerge')) {
        throw new Error('delete_table_row: 目标行含纵向合并单元格（w:vMerge），删除会破坏合并关系')
      }
      replacements.push({ start: row.element.start, end: row.element.end, text: '' })
      message = `删除表 ${op.table} 第 ${op.row} 行`
      break
    }
    case 'set_table_column_width': {
      const spec = parseTableWidths(op.widths)
      if (!spec) {
        throw new Error(
          `set_table_column_width: widths 需是逗号分隔的百分比（如「20%, 30%, 50%」或「2, 3, 5」）或带单位的绝对宽度（如「2cm, 4cm, 3.5cm」），两种不可混用，最多 ${TABLE_WIDTHS_MAX_COLS} 列，收到「${op.widths}」`,
        )
      }
      const table = requireTable(model, op.table)
      const grid = readTableGrid(xml, table, 'set_table_column_width')
      if (!grid.gridEl) {
        throw new Error(`set_table_column_width: 表 ${op.table} 没有 w:tblGrid（列宽无处落盘）——请先在 Word 里重建表格网格`)
      }
      const cols = grid.gridCols.length
      if (spec.values.length !== cols) {
        throw new Error(`set_table_column_width: widths 给了 ${spec.values.length} 列，表 ${op.table} 是 ${cols} 列`)
      }
      const widths = columnWidthsTwips(spec, documentTextWidth(xml))
      const total = widths.reduce((a, b) => a + b, 0)
      replacements.push(replaceInner(xml, grid.gridEl, widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')))
      const tblW = spec.mode === 'percent' ? '<w:tblW w:w="5000" w:type="pct"/>' : `<w:tblW w:w="${total}" w:type="dxa"/>`
      const tblPr = directChild(table.element, 'w:tblPr')
      if (tblPr) {
        replacements.push(
          replaceInner(
            xml,
            tblPr,
            rebuildChildren(xml.slice(tblPr.start, tblPr.end), [{ name: 'w:tblW', xml: tblW }], TBLPR_ORDER),
          ),
        )
      } else {
        replacements.push({
          start: table.element.startTagEnd,
          end: table.element.startTagEnd,
          text: `<w:tblPr>${tblW}</w:tblPr>`,
        })
      }
      // Every cell's tcW follows its gridSpan so Word's own re-layout matches
      // the grid on first paint (merged cells = sum of their columns).
      for (const row of grid.rows) {
        for (const cell of row.cells) {
          const sum = cellWidthTwips(widths, cell.startCol, cell.span)
          if (!(sum > 0)) continue
          replacements.push({
            start: cell.el.start,
            end: cell.el.end,
            text: rebuildCellXml(xml, cell.el, [{ name: 'w:tcW', xml: `<w:tcW w:w="${sum}" w:type="dxa"/>` }]),
          })
        }
      }
      message = `表 ${op.table} 列宽改为 ${widths.join(' / ')} twips（${spec.mode === 'percent' ? '按版心百分比换算' : '绝对宽度'}，合计 ${total}）`
      break
    }
    case 'merge_table_cells': {
      const table = requireTable(model, op.table)
      const grid = readTableGrid(xml, table, 'merge_table_cells')
      const rowCount = op.rows ?? 1
      const colCount = op.cols ?? 1
      if (!Number.isInteger(rowCount) || rowCount < 1 || !Number.isInteger(colCount) || colCount < 1) {
        throw new Error(`merge_table_cells: rows/cols 需是 ≥1 的整数，收到 rows=${String(op.rows)} cols=${String(op.cols)}`)
      }
      if (rowCount === 1 && colCount === 1) throw new Error('merge_table_cells: rows/cols 至少一项需大于 1')
      const gridWidth = gridWidthOf(grid)
      if (!Number.isInteger(op.row) || op.row < 0 || op.row >= grid.rows.length) {
        throw new Error(`merge_table_cells: 行 ${op.row} 不存在（表 ${op.table} 共 ${grid.rows.length} 行）`)
      }
      if (!Number.isInteger(op.col) || op.col < 0 || op.col >= gridWidth) {
        throw new Error(`merge_table_cells: 列 ${op.col} 不存在（表 ${op.table} 共 ${gridWidth} 列）`)
      }
      const rowEnd = op.row + rowCount - 1
      const colEnd = op.col + colCount - 1
      if (rowEnd >= grid.rows.length || colEnd >= gridWidth) {
        throw new Error(
          `merge_table_cells: 合并范围（${rowCount} 行 × ${colCount} 列，从第 ${op.row} 行第 ${op.col} 列起）超出表格（表 ${op.table} 共 ${grid.rows.length} 行 ${gridWidth} 列）`,
        )
      }
      // Refuse to cut through an existing merge or to nest merges: a partial
      // split corrupts vMerge bookkeeping, and Word shows only a repair prompt.
      for (let r = op.row; r <= rowEnd; r++) {
        for (const cell of grid.rows[r].cells) {
          const cellEnd = cell.startCol + cell.span - 1
          if (cell.startCol > colEnd || cellEnd < op.col) continue
          if (cell.startCol < op.col || cellEnd > colEnd) {
            throw new Error(
              `merge_table_cells: 表 ${op.table} 第 ${r} 行的单元格（第 ${cell.startCol}–${cellEnd} 列）只有一部分落在合并范围里——不支持切断已有合并`,
            )
          }
          if (cell.span > 1 || cell.vMerge !== null) {
            throw new Error(
              `merge_table_cells: 表 ${op.table} 第 ${r} 行第 ${cell.startCol} 列已是合并单元格——不支持在已有合并上再合并（请先 unmerge_table_cells）`,
            )
          }
        }
      }
      const widths = gridColumnWidths(grid, xml)
      const mergedW = cellWidthTwips(widths, op.col, colCount)
      // A vertical merge's ANCHOR must say `w:val="restart"`; only the rows
      // below carry a bare `<w:vMerge/>` (continue). Without the anchor Word
      // ignores the continuations and shows every row as separate cells — and
      // unmerge_table_cells would have no restart to walk up to.
      const anchorWants: WantedEl[] = [
        { name: 'w:tcW', xml: `<w:tcW w:w="${mergedW}" w:type="dxa"/>` },
        ...(colCount > 1 ? [{ name: 'w:gridSpan', xml: `<w:gridSpan w:val="${colCount}"/>` }] : []),
        ...(rowCount > 1 ? [{ name: 'w:vMerge', xml: '<w:vMerge w:val="restart"/>' }] : []),
      ]
      const contWants: WantedEl[] = [
        { name: 'w:tcW', xml: `<w:tcW w:w="${mergedW}" w:type="dxa"/>` },
        ...(colCount > 1 ? [{ name: 'w:gridSpan', xml: `<w:gridSpan w:val="${colCount}"/>` }] : []),
        { name: 'w:vMerge', xml: '<w:vMerge/>' },
      ]
      // Throws when the top-left column is not covered by any cell in that row
      // (grid inconsistencies the rectangle checks above cannot see).
      void coveringCell(grid, op.row, op.col, 'merge_table_cells')
      const dropped: XmlElementNode[] = []
      for (let r = op.row; r <= rowEnd; r++) {
        let first = true
        for (const cell of grid.rows[r].cells) {
          if (cell.startCol > colEnd || cell.startCol + cell.span - 1 < op.col) continue
          if (first) {
            first = false
            const text =
              r === op.row
                ? rebuildCellXml(xml, cell.el, anchorWants, ['w:gridSpan', 'w:vMerge'])
                : rebuildCellXml(
                    xml,
                    cell.el,
                    contWants,
                    ['w:gridSpan', 'w:vMerge', 'w:hMerge'],
                    '<w:p/>',
                  )
            // A continuation row's first cell keeps its SHELL but loses its
            // content (replaced by <w:p/>) — report that text as discarded too,
            // or a vertical merge silently eats it.
            if (r !== op.row) dropped.push(cell.el)
            replacements.push({ start: cell.el.start, end: cell.el.end, text })
          } else {
            if (xml.slice(cell.el.start, cell.el.end).includes('<w:tbl')) {
              throw new Error(`merge_table_cells: 表 ${op.table} 第 ${r} 行第 ${cell.startCol} 列含嵌套表格，合并会整块丢弃它——请先手工调整`)
            }
            dropped.push(cell.el)
            replacements.push({ start: cell.el.start, end: cell.el.end, text: '' })
          }
        }
      }
      const droppedText = dropped.map(cellTextOf).filter((t) => t.trim() !== '')
      const joined = droppedText.join(' / ')
      const shown = joined.length > 80 ? `${joined.slice(0, 80)}…` : joined
      message = `合并表 ${op.table} 第 ${op.row} 行第 ${op.col} 列起的 ${rowCount}×${colCount} 区域${droppedText.length > 0 ? `；已丢弃 ${droppedText.length} 个单元格的文字「${shown}」` : ''}`
      break
    }
    case 'unmerge_table_cells': {
      const table = requireTable(model, op.table)
      const grid = readTableGrid(xml, table, 'unmerge_table_cells')
      const gridWidth = gridWidthOf(grid)
      if (!Number.isInteger(op.row) || op.row < 0 || op.row >= grid.rows.length) {
        throw new Error(`unmerge_table_cells: 行 ${op.row} 不存在（表 ${op.table} 共 ${grid.rows.length} 行）`)
      }
      if (!Number.isInteger(op.col) || op.col < 0 || op.col >= gridWidth) {
        throw new Error(`unmerge_table_cells: 列 ${op.col} 不存在（表 ${op.table} 共 ${gridWidth} 列）`)
      }
      let target = coveringCell(grid, op.row, op.col, 'unmerge_table_cells')
      let anchorRow = op.row
      if (target.vMerge === 'continue') {
        // Any cell of the merge unmerges the whole thing — walk up to the
        // restart anchor so the caller need not know which row started it.
        let found = false
        for (let r = op.row - 1; r >= 0; r--) {
          const up = coveringCell(grid, r, op.col, 'unmerge_table_cells')
          if (up.vMerge === 'restart') {
            target = up
            anchorRow = r
            found = true
            break
          }
          if (up.vMerge !== 'continue') break
        }
        if (!found) {
          throw new Error('unmerge_table_cells: 纵向合并结构不完整（向上找不到 vMerge restart 锚点）——请先在 Word 里修复')
        }
      }
      if (target.vMerge !== 'restart' && target.span <= 1) {
        throw new Error(`unmerge_table_cells: 表 ${op.table} 第 ${anchorRow} 行第 ${target.startCol} 列没有合并`)
      }
      const widths = gridColumnWidths(grid, xml)
      let vRows = 0
      if (target.vMerge === 'restart') {
        for (let r = anchorRow + 1; r < grid.rows.length; r++) {
          const below = coveringCell(grid, r, target.startCol, 'unmerge_table_cells')
          if (below.vMerge !== 'continue') break
          if (below.span !== target.span) {
            throw new Error('unmerge_table_cells: 纵向合并各区间的列跨度不一致——请先在 Word 里修复')
          }
          vRows++
        }
        if (vRows === 0) throw new Error('unmerge_table_cells: vMerge restart 下方没有继续单元格，合并结构不完整')
      }
      // Split one merged cell back into per-column cells; only the top-left
      // keeps the original content, the rest get an empty paragraph.
      const splitCells = (cell: GridCell, keepContent: boolean): string => {
        const parts: string[] = []
        for (let i = 0; i < cell.span; i++) {
          const w = widths[cell.startCol + i] ?? 1
          parts.push(
            rebuildCellXml(
              xml,
              cell.el,
              [{ name: 'w:tcW', xml: `<w:tcW w:w="${w}" w:type="dxa"/>` }],
              ['w:gridSpan', 'w:vMerge', 'w:hMerge'],
              keepContent && i === 0 ? undefined : '<w:p/>',
            ),
          )
        }
        return parts.join('')
      }
      replacements.push({ start: target.el.start, end: target.el.end, text: splitCells(target, true) })
      for (let r = anchorRow + 1; r <= anchorRow + vRows; r++) {
        const below = coveringCell(grid, r, target.startCol, 'unmerge_table_cells')
        replacements.push({ start: below.el.start, end: below.el.end, text: splitCells(below, false) })
      }
      message = `取消表 ${op.table} 第 ${anchorRow} 行第 ${target.startCol} 列的合并（${vRows + 1} 行 × ${target.span} 列），内容保留在左上单元格`
      break
    }
    case 'set_table_borders': {
      const table = requireTable(model, op.table)
      if (op.preset && op.borders) throw new Error('set_table_borders: preset 与 borders 只能二选一')
      if (!op.preset && !op.borders) throw new Error('set_table_borders: 需要 preset（three-line / grid / none）或 borders')
      const sides: DocxTableBorderSide[] = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
      let bordersWanted: WantedEl
      let headerRow: number | null = null
      if (op.preset === 'three-line') {
        // 中文三线表：表体上下两条 1.5pt 粗线，表头行下一条 0.75pt 细线，
        // 其余（左右/内横/内竖）全部 none——线由表级两条 + 表头单元格底边组成。
        const bodyRule = (side: 'top' | 'bottom') =>
          `<w:${side} w:val="single" w:sz="12" w:space="0" w:color="auto"/>`
        bordersWanted = {
          name: 'w:tblBorders',
          xml: `<w:tblBorders>${bodyRule('top')}${sides
            .filter((s) => s !== 'top' && s !== 'bottom')
            .map((s) => `<w:${s} w:val="none" w:sz="0" w:space="0" w:color="auto"/>`)
            .join('')}${bodyRule('bottom')}</w:tblBorders>`,
        }
        headerRow = op.header_row ?? 0
        if (!table.rows[headerRow]) {
          throw new Error(`set_table_borders: 表头行 ${headerRow} 不存在（表 ${op.table} 共 ${table.rows.length} 行）`)
        }
      } else if (op.preset === 'grid' || op.preset === 'none') {
        const spec: DocxTableBorderSpec =
          op.preset === 'grid' ? { style: 'single', size_pt: 0.5, color: 'auto' } : { style: 'none' }
        bordersWanted = {
          name: 'w:tblBorders',
          xml: `<w:tblBorders>${sides.map((s) => borderXml(s, spec)).join('')}</w:tblBorders>`,
        }
      } else {
        const requested = op.borders!
        const unknown = Object.keys(requested).filter((k) => !(sides as string[]).includes(k))
        if (unknown.length > 0) {
          throw new Error(`set_table_borders: 未知的边框边「${unknown.join('、')}」（可用 ${sides.join(' / ')}）`)
        }
        const inner = sides.filter((s) => requested[s]).map((s) => borderXml(s, requested[s]!)).join('')
        if (!inner) throw new Error('set_table_borders: borders 里没有任何一条边')
        bordersWanted = { name: 'w:tblBorders', xml: `<w:tblBorders>${inner}</w:tblBorders>` }
      }
      replacements.push(tablePropsReplacement(xml, table, [bordersWanted]))
      if (headerRow !== null) {
        // 表级 insideH=none 管不到单元格自己的旧 tcBorders——三线表必须
        // 清掉全表单元格边框，再只给表头行加底边，否则旧横线会穿出来。
        table.rows.forEach((row, r) => {
          for (const cell of row.cells) {
            if (r === headerRow) {
              replacements.push({
                start: cell.start,
                end: cell.end,
                text: rebuildCellXml(xml, cell, [
                  {
                    name: 'w:tcBorders',
                    xml: `<w:tcBorders>${borderXml('bottom', { style: 'single', size_pt: 0.75, color: 'auto' })}</w:tcBorders>`,
                  },
                ]),
              })
            } else {
              replacements.push({ start: cell.start, end: cell.end, text: rebuildCellXml(xml, cell, [], ['w:tcBorders']) })
            }
          }
        })
      }
      message =
        op.preset === 'three-line'
          ? `表 ${op.table} 边框 → 三线表（表头行 ${headerRow}）`
          : `表 ${op.table} 边框 → ${op.preset ?? '自定义'}`
      break
    }
    case 'set_cell_shading': {
      const table = requireTable(model, op.table)
      const grid = readTableGrid(xml, table, 'set_cell_shading')
      const cell = coveringCell(grid, op.row, op.col, 'set_cell_shading')
      const raw = op.fill.trim()
      if (raw === 'none') {
        replacements.push({ start: cell.el.start, end: cell.el.end, text: rebuildCellXml(xml, cell.el, [], ['w:shd']) })
        message = `清除表 ${op.table} 第 ${op.row} 行第 ${op.col} 列底纹`
        break
      }
      const fill = /^#?[0-9a-fA-F]{6}$/.test(raw) ? raw.replace('#', '').toUpperCase() : null
      if (fill === null) throw new Error(`set_cell_shading: fill 需是 6 位 RRGGBB 或 none，收到「${op.fill}」`)
      replacements.push({
        start: cell.el.start,
        end: cell.el.end,
        text: rebuildCellXml(xml, cell.el, [
          { name: 'w:shd', xml: `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` },
        ]),
      })
      message = `表 ${op.table} 第 ${op.row} 行第 ${op.col} 列底纹 → ${fill}`
      break
    }
    case 'set_table_header_row': {
      const table = requireTable(model, op.table)
      const rowIdx = op.row ?? 0
      const row = table.rows[rowIdx]
      if (!row) throw new Error(`set_table_header_row: 行 ${rowIdx} 不存在（表 ${op.table} 共 ${table.rows.length} 行）`)
      const enabled = op.enabled ?? true
      const trPr = directChild(row.element, 'w:trPr')
      if (trPr) {
        replacements.push(
          replaceInner(
            xml,
            trPr,
            rebuildChildren(
              xml.slice(trPr.start, trPr.end),
              enabled ? [{ name: 'w:tblHeader', xml: '<w:tblHeader/>' }] : [],
              TRPR_ORDER,
              enabled ? [] : ['w:tblHeader'],
            ),
          ),
        )
      } else if (enabled) {
        replacements.push({
          start: row.element.startTagEnd,
          end: row.element.startTagEnd,
          text: '<w:trPr><w:tblHeader/></w:trPr>',
        })
      }
      message = `表 ${op.table} 第 ${rowIdx} 行${enabled ? '设为跨页重复表头' : '取消跨页重复表头'}`
      break
    }
    case 'set_paragraph_format': {
      const paragraph = requireParagraph(model, op.paragraph)
      const pPr = paragraph.element.children.find((c) => c.kind === 'element' && c.name === 'w:pPr') as
        | XmlElementNode
        | undefined
      const { wanted, bits } = buildParagraphFormatWanted(op, pPr, basePointSizeOf(paragraph, pPr), 'set_paragraph_format')
      if (wanted.length === 0) {
        throw new Error(
          'set_paragraph_format: 没有给出任何格式属性（line_spacing / spacing_before / spacing_after / align / first_line_chars / hanging_chars / left_indent / right_indent）',
        )
      }
      if (pPr) {
        replacements.push(replaceInner(xml, pPr, rebuildChildren(xml.slice(pPr.start, pPr.end), wanted, PPR_ORDER)))
      } else {
        replacements.push({
          start: paragraph.element.startTagEnd,
          end: paragraph.element.startTagEnd,
          text: `<w:pPr>${wanted.map((w) => w.xml).join('')}</w:pPr>`,
        })
      }
      message = `段落 ${op.paragraph} 格式 → ${bits.join('、')}`
      break
    }
    case 'set_page_setup': {
      if (op.page === undefined && op.orientation === undefined && op.margin === undefined && op.column_count === undefined) {
        throw new Error('set_page_setup: 没有给出任何页面属性（page / orientation / margin / column_count）')
      }
      if (op.page !== undefined && !(op.page in PAGE_SIZES)) {
        throw new Error(`set_page_setup: page 需是 ${Object.keys(PAGE_SIZES).join(' / ')}，收到「${String(op.page)}」`)
      }
      if (op.orientation !== undefined && op.orientation !== 'portrait' && op.orientation !== 'landscape') {
        throw new Error(`set_page_setup: orientation 需是 portrait / landscape，收到「${String(op.orientation)}」`)
      }
      let margins: DocxPageMargins | null = null
      if (op.margin !== undefined) {
        margins = parseMargin(op.margin)
        if (!margins) {
          throw new Error(
            `set_page_setup: margin 需是 1 或 4 个尺寸（如 2.5cm 或 2.5cm, 2cm, 2.5cm, 2cm），收到「${op.margin}」`,
          )
        }
      }
      const columnCount = op.column_count
      if (columnCount !== undefined && (!Number.isInteger(columnCount) || columnCount < 1 || columnCount > 3)) {
        throw new Error(`set_page_setup: column_count 需是 1–3 的整数，收到「${String(columnCount)}」`)
      }
      const bits: string[] = []
      if (op.page !== undefined) bits.push(`纸张 ${op.page}`)
      if (op.orientation !== undefined) bits.push(op.orientation === 'portrait' ? '纵向' : '横向')
      if (margins) bits.push(`页边距 ${op.margin}`)
      if (columnCount !== undefined) bits.push(columnCount > 1 ? `${columnCount} 栏` : '不分栏')

      const wantedFor = (sectPr: XmlElementNode | null): WantedEl[] => {
        const wanted: WantedEl[] = []
        if (op.page !== undefined || op.orientation !== undefined) {
          const existingPgSz = sectPr ? directChild(sectPr, 'w:pgSz') : undefined
          const curW = numericAttr(existingPgSz, 'w:w')
          const curH = numericAttr(existingPgSz, 'w:h')
          const curOrientRaw = existingPgSz?.attrs.get('w:orient')?.rawValue
          const curOrientation =
            curOrientRaw === 'landscape' ||
            (curOrientRaw === undefined && curW !== null && curH !== null && curW > curH)
              ? 'landscape'
              : 'portrait'
          const orientation = op.orientation ?? curOrientation
          // Recover the current paper by matching the existing dims in both
          // orientations; an unknown size (custom paper) falls back to A4.
          const page = op.page ?? matchPageSize(curW, curH) ?? 'a4'
          const dims = pageSizeTwips(page, orientation)
          wanted.push({
            name: 'w:pgSz',
            xml: `<w:pgSz${mergeAttrs(existingPgSz, [
              { name: 'w:w', value: String(dims.width) },
              { name: 'w:h', value: String(dims.height) },
              { name: 'w:orient', value: orientation },
            ])}/>`,
          })
        }
        if (margins) {
          const existingPgMar = sectPr ? directChild(sectPr, 'w:pgMar') : undefined
          const overrides: Array<{ name: string; value: string }> = [
            { name: 'w:top', value: String(margins.top) },
            { name: 'w:right', value: String(margins.right) },
            { name: 'w:bottom', value: String(margins.bottom) },
            { name: 'w:left', value: String(margins.left) },
          ]
          // Header/footer distances ride their own attributes; only fill them
          // when creating the element from scratch (generation writes 708).
          if (!existingPgMar) {
            overrides.push({ name: 'w:header', value: '708' }, { name: 'w:footer', value: '708' })
          }
          wanted.push({ name: 'w:pgMar', xml: `<w:pgMar${mergeAttrs(existingPgMar, overrides)}/>` })
        }
        if (columnCount !== undefined) {
          const existingCols = sectPr ? directChild(sectPr, 'w:cols') : undefined
          if (columnCount > 1 || existingCols) {
            wanted.push({
              name: 'w:cols',
              xml:
                columnCount > 1
                  ? `<w:cols${mergeAttrs(existingCols, [{ name: 'w:num', value: String(columnCount) }], ['w:num', 'w:equalWidth'])}/>`
                  : `<w:cols${mergeAttrs(existingCols, [], ['w:num', 'w:equalWidth'])}/>`,
            })
          }
        }
        return wanted
      }

      const { bodyEndAt, sectPrs } = locateSectPrs(xml)
      if (sectPrs.length === 0) {
        if (bodyEndAt === null) throw new Error('set_page_setup: 文档既没有分节属性，也定位不到 w:body 的结束标签')
        const inner = rebuildChildren('<w:sectPr></w:sectPr>', wantedFor(null), SECTPR_ORDER)
        replacements.push({ start: bodyEndAt, end: bodyEndAt, text: `<w:sectPr>${inner}</w:sectPr>` })
        message = `${bits.join('、')}（新建分节属性）`
      } else {
        for (const sectPr of sectPrs) {
          replacements.push(
            replaceInner(xml, sectPr, rebuildChildren(xml.slice(sectPr.start, sectPr.end), wantedFor(sectPr), SECTPR_ORDER)),
          )
        }
        message = `${bits.join('、')}（文档共 ${sectPrs.length} 个分节，全部更新）`
      }
      break
    }
    default:
      throw new Error(`未知 op: ${(op as { op: string }).op}`)
  }
  return { xml: replacements.length > 0 ? splice(xml, replacements) : xml, message }
}

function requireTable(model: ReturnType<typeof buildDocumentModel>, index: number) {
  const table = model.tables[index]
  if (!table) throw new Error(`表 ${index} 不存在（文档共 ${model.tables.length} 个正文级表格）`)
  return table
}

export { GAP_CHAR }
