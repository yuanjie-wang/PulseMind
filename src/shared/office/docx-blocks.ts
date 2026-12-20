// ── Structured .docx document model (office_export `blocks` input) ──
// The model writes structure, not Markdown syntax: no `#`/`---`/`**` parsing,
// no inline-HTML/math degradation, every literal character stays literal.
// The types mirror what src/main/office-export/docx-blocks.ts validates and
// src/main/office-export/md-to-docx.ts renders through its existing style
// system. Kept free of node/docx imports so the renderer schema/UI layer can
// reference them safely.

import type { DeckChart } from '../deck/spec'

export type DocxRichText = string | number | DocxInlineSpan[]

export interface DocxInlineSpan {
  text?: string
  bold?: boolean
  italics?: boolean
  /** Alias of `italics` (accept both — models flip the spelling). */
  italic?: boolean
  strike?: boolean
  code?: boolean
  /** External hyperlink target for this span's text. */
  link?: string
  /** Footnote body; the span's text (if any) renders first, then the marker. */
  footnote?: string
}

export type DocxListBlockItem =
  | DocxRichText
  | {
      text?: DocxRichText
      children?: DocxBlock[]
    }

export type DocxBlock =
  | { type: 'title'; text: DocxRichText; align?: DocxBlockAlign }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: DocxRichText; align?: DocxBlockAlign }
  | { type: 'paragraph'; text: DocxRichText; align?: DocxBlockAlign }
  | { type: 'list'; ordered?: boolean; items: DocxListBlockItem[] }
  | { type: 'table'; header?: DocxRichText[]; rows: DocxRichText[][] }
  | { type: 'blockquote'; text?: DocxRichText; blocks?: DocxBlock[] }
  | { type: 'code'; text: string; language?: string }
  | { type: 'chart'; data: DeckChart }
  | { type: 'image'; src: string; alt?: string; width?: number; height?: number; align?: DocxBlockAlign }
  | { type: 'imageBlock'; src: string; alt?: string; width?: number; height?: number; align?: DocxBlockAlign }
  | { type: 'divider' }
  | { type: 'hr' }
  | { type: 'pageBreak' }

export type DocxBlockAlign = 'left' | 'center' | 'right' | 'justify'

/** Document-level design — the structured equivalent of docx frontmatter.
 *  Keys accept camelCase or the frontmatter kebab-case spelling. Strings reuse
 *  the frontmatter grammar (`2.5cm`, `28pt`, `Times New Roman | 宋体`, …). */
export interface DocxStructuredDesign {
  title?: string
  subtitle?: string
  author?: string
  date?: string
  toc?: boolean
  tocDepth?: number
  'toc-depth'?: number
  header?: string
  footer?: 'page' | 'total' | 'off'
  indent?: boolean | number
  hangingIndent?: number
  'hanging-indent'?: number
  leftIndent?: string | number
  'left-indent'?: string | number
  rightIndent?: string | number
  'right-indent'?: string | number
  accent?: string
  lineSpacing?: number | string
  'line-spacing'?: number | string
  spacingBefore?: number
  'spacing-before'?: number
  spacingAfter?: number
  'spacing-after'?: number
  align?: DocxBlockAlign
  /** 文档标题对齐（封面标题与正文 title 块），缺省 center。 */
  titleAlign?: DocxBlockAlign
  'title-align'?: DocxBlockAlign
  page?: 'a4' | 'a5' | 'letter' | 'legal'
  orientation?: 'portrait' | 'landscape'
  margin?: string
  columns?: number
  font?: string
  headingFont?: string
  'heading-font'?: string
  tableWidths?: string
  'table-widths'?: string
}

export interface DocxStructuredInput {
  blocks: DocxBlock[]
  design?: DocxStructuredDesign
}
