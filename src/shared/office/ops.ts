// ── Shared office-edit op types (PLAN-office-editing §四.3) ──
// One source of truth for the tool input schema (renderer) and the engines
// (main). Pure types + validation — both processes import this.

export type DocxTableBorderStyle = 'single' | 'double' | 'dashed' | 'dotted' | 'none'
export type DocxTableBorderSide = 'top' | 'left' | 'bottom' | 'right' | 'insideH' | 'insideV'

export interface DocxTableBorderSpec {
  style?: DocxTableBorderStyle
  /** 0.25–6 pt（Word 的 eighths-of-a-point 存储）；缺省 0.5pt。 */
  size_pt?: number
  /** 6 位 RRGGBB、`auto`，或 `none` 样式的忽略值；缺省 auto。 */
  color?: string
}

export type DocxTableBorders = Partial<Record<DocxTableBorderSide, DocxTableBorderSpec>>

export type DocxToolOp =
  | { op: 'outline' }
  | { op: 'replace_text'; find: string; replace: string; expected_count?: number; paragraph?: number; track_changes?: boolean }
  | { op: 'insert_paragraph'; paragraph: number; position: 'before' | 'after'; text: string; style?: string }
  | { op: 'delete_paragraph'; paragraph?: number; find?: string; expected_count?: number }
  | { op: 'set_paragraph_style'; paragraph: number; style: string }
  | {
      op: 'format_text'
      find: string
      paragraph?: number
      expected_count?: number
      bold?: boolean
      italic?: boolean
      underline?: boolean
      color?: string
      font_size?: number
      /** 字体族：单一名字四槽同用，或「西文字体 | 中文字体」两段写法
       *  （与生成端 frontmatter 的 font 同一语法）。 */
      font?: string
    }
  | { op: 'insert_image'; paragraph: number; position: 'before' | 'after'; image: string; width_px?: number; height_px?: number }
  | { op: 'insert_table_row'; table: number; after_row: number; position?: 'before' | 'after'; cells?: string[] }
  | { op: 'delete_table_row'; table: number; row: number }
  | {
      op: 'set_table_column_width'
      /** 0-based, body-level table index (office_read's 表 N). */
      table: number
      /** Same grammar as the generation frontmatter: percents (`20%,30%,50%`
       *  or bare `2,3,5`) or units (`2cm,4cm`), never mixed. One per column. */
      widths: string
    }
  | {
      op: 'merge_table_cells'
      table: number
      /** 0-based row / 0-based grid column of the merge's top-left cell. */
      row: number
      col: number
      /** Rectangle size, default 1. Refused if it is not fully contained or
       *  touches an existing merge. */
      rows?: number
      cols?: number
    }
  | {
      op: 'unmerge_table_cells'
      table: number
      /** Any cell of the merge (0-based); the whole merge is unmerged. */
      row: number
      col: number
    }
  | {
      op: 'set_table_borders'
      table: number
      /** `three-line` = 上下 1.5pt + 表头行下 0.75pt（中文论文/公文三线表）；
       *  `grid` = 全网格 0.5pt；`none` = 去掉所有边框。 */
      preset?: 'three-line' | 'grid' | 'none'
      /** three-line 的表头行（0-based，默认 0）。 */
      header_row?: number
      /** 自定义各边边框；与 preset 二选一。 */
      borders?: DocxTableBorders
    }
  | {
      op: 'set_cell_shading'
      table: number
      /** 0-based row / grid column; a merged cell is addressed by any covered cell. */
      row: number
      col: number
      /** 6 位 RRGGBB（可带 #）或 `none` 清除底纹。 */
      fill: string
    }
  | {
      op: 'set_table_header_row'
      table: number
      /** 0-based row, default 0. */
      row?: number
      /** Default true = repeat on every page; false removes the repeat flag. */
      enabled?: boolean
    }
  | {
      op: 'set_default_font'
      /** Font family for the document defaults (docDefaults/rPrDefault/rPr).
       *  Same grammar as format_text.font: one name or `Latin | 中文`. */
      font: string
      /** Optional default size in points (4–96). */
      font_size?: number
    }
  | {
      op: 'set_style'
      /** Existing styleId to update, or the id of the style to create. */
      style_id: string
      /** Display name; defaults to style_id. */
      name?: string
      /** w:basedOn styleId (existing style only). */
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
      /** 0-based paragraph index — same space office_read pages. */
      paragraph: number
      /** Multiple of a single line (0.5–5), or a fixed/minimum height with a
       *  unit: `28pt` = exactly 28pt, `>=20pt` = at least 20pt. */
      line_spacing?: number | string
      /** Points, 0–200. */
      spacing_before?: number
      /** Points, 0–200. */
      spacing_after?: number
      align?: 'left' | 'center' | 'right' | 'justify'
      /** 0–8 characters of first-line indent (clears hanging indent). */
      first_line_chars?: number
      /** 0–8 characters of hanging indent (clears first-line indent). */
      hanging_chars?: number
      /** Left/right indent as a length: `2cm` / `28pt` / `0.3in`; bare number = cm. */
      left_indent?: string
      right_indent?: string
    }
  | {
      op: 'set_page_setup'
      page?: 'a4' | 'a5' | 'letter' | 'legal'
      orientation?: 'portrait' | 'landscape'
      /** Same grammar as the generation frontmatter: `2.5cm` or four values. */
      margin?: string
      /** 1–3 equal-width columns; 1 clears an existing multi-column layout. */
      column_count?: number
    }

export type XlsxToolOp =
  | { op: 'inspect'; sheet?: string }
  | { op: 'set_cell'; sheet?: string; cell: string; value?: string | number | boolean | null; formula?: string; number_format?: string }
  | { op: 'find_replace'; find: string; replace: string; sheet?: string; include_formulas?: boolean; expected_count?: number }
  | { op: 'add_row'; sheet?: string; after_row: number; values?: Array<string | number | boolean | null> }
  | {
      op: 'set_style'
      sheet?: string
      cells: string
      bold?: boolean
      italic?: boolean
      font_size?: number
      color?: string
      fill?: string
      font?: string
      align?: 'left' | 'center' | 'right'
      wrap_text?: boolean
    }
  | { op: 'set_column_width'; sheet?: string; columns: string; width: number }
  | { op: 'freeze_panes'; sheet?: string; cell: string }
  | {
      op: 'delete_row'
      sheet?: string
      /** 1-based row to drop. */
      row: number
      /** Rows to drop, default 1. Rows below shift up; formulas elsewhere are
       *  NOT re-aimed (same caveat as add_row). */
      count?: number
    }
  | {
      op: 'add_sheet'
      name: string
      /** 0-based insertion position; default = append. */
      index?: number
    }
  | { op: 'rename_sheet'; sheet: string; name: string }
  | { op: 'delete_sheet'; sheet: string }
  | {
      op: 'move_sheet'
      sheet: string
      /** 0-based destination position in the sheet list. */
      index: number
    }

export type PptxToolOp =
  | { op: 'outline' }
  | { op: 'replace_text'; find: string; replace: string; expected_count?: number; slide?: number }
  | { op: 'set_shape_text'; slide: number; shape_id: string; text: string }
  | {
      op: 'format_text'
      find: string
      slide?: number
      shape_id?: string
      expected_count?: number
      bold?: boolean
      italic?: boolean
      underline?: boolean
      strike?: boolean
      color?: string
      font_size?: number
      font?: string
    }
  | { op: 'set_shape_fill'; slide: number; shape_id: string; color: string; line_color?: string }
  | { op: 'set_slide_background'; slide: number; color: string }
  | { op: 'set_shape_geometry'; slide: number; shape_id: string; x?: number; y?: number; w?: number; h?: number }

export type OfficeToolOp = DocxToolOp | XlsxToolOp | PptxToolOp

export interface OfficeOpResult {
  index: number
  op: string
  ok: boolean
  detail: string
}

/** Deterministic delivery assertion appended to a successful office_edit
 *  (2026-12-19). Not a gate (the gates already refused a broken write) — the
 *  receipt is SELF-REPORTING proof of what held: conservation (counts before
 *  → after), hygiene (placeholder residue, emptied shapes / paragraphs), and
 *  fidelity (untouched OOXML parts kept byte-identical). `warn` marks
 *  something worth a human look, never a failed edit. */
export interface OfficeEditCheck {
  id: string
  status: 'pass' | 'info' | 'warn'
  detail: string
}

/** Engine-shaped outcome; the services wrap it in a success/error envelope. */
export interface DocxEditOutcome {
  results: OfficeOpResult[]
  outline: Array<{ index: number; style: string | null; text: string }>
  /** Body-level tables (M4): the executor prints 表 N：R 行 × C 列. */
  tables?: Array<{ index: number; rows: number; cols: number }>
  warnings: string[]
  checks?: OfficeEditCheck[]
  /** True on a dry_run preview — nothing was written or backed up. */
  dryRun?: boolean
}

export interface PptxEditOutcome {
  results: OfficeOpResult[]
  outline: Array<{ slide: number; shapes: Array<{ shapeId: string; name: string; phType?: string; text: string }> }>
  warnings: string[]
  checks?: OfficeEditCheck[]
  dryRun?: boolean
}

export interface XlsxEditOutcome {
  buffer: Buffer
  results: OfficeOpResult[]
  outline: Array<{ sheet: string; usedRange: string }>
  warnings: string[]
  checks?: OfficeEditCheck[]
  dryRun?: boolean
}

// ── office_read (PLAN-office-read) ── paged, structure-faithful reads in the
// file's own address space. One input shape, three format views: the fields a
// format ignores stay absent. Coordinates (paragraph index / cell address /
// shape id) are the SAME ones the edit tools consume — that consistency is
// the tool's reason to exist; `read` (markitdown) serves the human view.

export interface OfficeReadInput {
  filePath: string
  /** docx: 1-based first paragraph of the page; xlsx: 1-based first row. */
  offset?: number
  /** docx: paragraphs per page; xlsx: rows per page. */
  limit?: number
  /** docx only: also return body-level tables with per-cell text. */
  tables?: boolean
  /** xlsx only: sheet name; absent → the sheet inventory is returned. */
  sheet?: string
  /** xlsx only: explicit range "A1:J50" or single cell "B3" (overrides
   *  offset/limit). */
  range?: string
  /** pptx only: 1-based slide (presentation order); absent → every slide. */
  slide?: number
  /** docx/pptx only: heading outline instead of content — docx returns only
   *  heading paragraphs (styles.xml name or a direct outlineLvl) in the SAME
   *  flat index space `paragraphs` uses; pptx returns per-slide titles.
   *  The way to see a large document's structure before paging into it. */
  outline?: boolean
}

export interface OfficeReadResult {
  success: boolean
  format: 'docx' | 'xlsx' | 'pptx' | 'unknown'
  summary: string
  details: {
    /** docx — FULL paragraph text in the replace/format match space (gap
     *  chars rendered as spaces), paged. `nextOffset` is present when more
     *  paragraphs remain. */
    paragraphs?: Array<{ index: number; style: string | null; text: string }>
    paragraphCount?: number
    nextOffset?: number
    /** docx outline=true — heading paragraphs only (styles.xml heading name
     *  or a direct w:outlineLvl), same flat index space as `paragraphs`:
     *  office_read offset=<index> reads the section it opens. */
    headings?: Array<{ index: number; style: string | null; level: number | null; text: string }>
    /** pptx outline=true — the title (title/ctrTitle placeholder) of every
     *  slide, presentation order; `title` is '' when a slide has none. */
    slideTitles?: Array<{ index: number; title: string; shapeId: string | null }>
    /** docx — body-level tables; `cells` (present when the call asked for
     *  tables) holds per-cell text, row-major. */
    tables?: Array<{ index: number; rows: number; cols: number; cells?: string[][] }>
    /** xlsx — the inventory returned when `sheet` was omitted. */
    sheets?: Array<{ name: string; rowCount: number; columnCount: number }>
    /** xlsx — a cell window: the sheet it came from, the 1-based first row,
     *  the rendered cells, and the column span actually read. */
    sheet?: string
    startRow?: number
    startColumn?: number
    endRow?: number
    totalRows?: number
    totalColumns?: number
    cells?: string[][]
    columnCount?: number
    /** pptx — shapes with FULL text (paragraphs joined by \n), presentation
     *  order (sldIdLst — the same order the edit tool's `slide` counts). */
    slides?: Array<{ index: number; shapes: Array<{ shapeId: string; name: string; phType?: string; text: string }> }>
    /** pptx — total slides in the deck (so a partial `slides` list can be
     *  recognized as partial without guessing). */
    slideCount?: number
    error?: string
  }
  error?: string
}

// ── office_search (2026-10-12) ── coordinate-anchored content search: find
// WHERE content lives (paragraph index / cell address / shape id) without
// reading the file — the read-side counterpart of office_edit's find_replace.
// The large-file tool: search first, then office_read only the hit
// neighborhoods. `hits` element fields are per-format (the result's `format`
// discriminates which subset is present), the same coordinate spaces
// office_read pages and office_edit edits against.

export interface OfficeSearchInput {
  filePath: string
  /** Substring by default (case-insensitive); a regular expression when
   *  `regex` is true. */
  query: string
  regex?: boolean
  caseSensitive?: boolean
  /** xlsx only: sheet name; absent → every sheet is scanned. */
  sheet?: string
  /** pptx only: 1-based slide; absent → every slide. */
  slide?: number
}

export interface OfficeSearchResult {
  success: boolean
  format: 'docx' | 'xlsx' | 'pptx' | 'unknown'
  summary: string
  details: {
    /** docx — matching paragraphs; `index` is the flat paragraph index
     *  office_read's offset pages and office_edit edits against (table cell
     *  paragraphs included, same space as office_read's `paragraphs`). */
    /** xlsx — matching cells; `address` is the sheet-absolute cell address,
     *  `rowPreview` the hit row's first non-empty cells (column context). */
    /** pptx — matching shapes; `slide` is the presentation-order page and
     *  `shapeId` the set_shape_text target. */
    hits?: Array<{
      snippet: string
      index?: number
      style?: string | null
      sheet?: string
      address?: string
      rowPreview?: string[]
      slide?: number
      shapeId?: string
      name?: string
    }>
    totalMatches?: number
    /** Present when the scan stopped early (cell cap) — states the bound. */
    scanNote?: string
    error?: string
  }
  error?: string
}

// ── office_inspect outcome (PLAN-office-editing §P1) ──

export interface OfficeInspectResult {
  success: boolean
  format: 'docx' | 'xlsx' | 'pptx' | 'unknown'
  summary: string
  details: {
    /** docx — one entry per outline paragraph (capped). `text` is the
     *  first-80-chars preview (outlineOf's slice); `textLength` is the FULL
     *  paragraph length, consistent with the summary's total.
     *  `paragraphCount` is the REAL document total (outlineOf caps the list
     *  itself at 200) — the formatter reports THIS as 共 N 段. */
    paragraphs?: Array<{ index: number; style: string | null; textLength: number; text?: string }>
    paragraphCount?: number
    textBudget?: number
    /** xlsx — `head` is the leading rows × cols of the sheet as raw cell
     *  text (formula cells report their cached result), absent when empty. */
    sheets?: Array<{ name: string; usedRange: string; rowCount: number; columnCount: number; head?: string[][] }>
    formulas?: string[]
    charts?: number
    slides?: Array<{ index: number; text: string; shapeCount: number }>
    images?: number
  }
  error?: string
}
