// ── Markdown → .docx generation (PLAN-office-export, 附录 A) ──
// marked.lexer locates structure; the docx package writes the bytes. The
// engine is fully in memory (async but IO-free — Packer serializes a zip in
// RAM), so any failure here means zero bytes on disk.
//
// Fidelity contract (v1): supported markdown maps per 附录 A; anything else
// degrades to its raw text PLUS a closing note line naming the degradation —
// never silent loss. Inline styling takes the OUTERMOST token only (no
// bold-italic composition); nesting flattens to plain text inside.

import { marked } from 'marked'
import { imageDims, displaySize } from '../../shared/office/image-dims'
import { PAGE_SIZES, parseLengthTwips, parseMargin, textWidthTwips, type DocxPageSize } from '../../shared/office/page-geometry'
import { parseLineSpacing, type LineSpacingSpec } from '../../shared/office/line-spacing'
import { columnWidthsTwips, parseTableWidths, TABLE_WIDTHS_MAX_COLS, type TableWidthsSpec } from '../../shared/office/table-widths'
import { parseFontSet, type DocxFontSet } from '../../shared/office/font-family'
import {
  DOCX_QUOTE_GAP_PT,
  DOCX_QUOTE_LIST_HANG_PT,
  DOCX_QUOTE_LIST_STYLE,
  DOCX_QUOTE_PAD_X_PT,
  DOCX_QUOTE_PAD_Y_PT,
  DOCX_QUOTE_STYLE,
} from '../../shared/preview/docx-quote'
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  FootnoteReferenceRun,
  Header,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  LineRuleType,
  PageBreak,
  PageNumber,
  PageOrientation,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TableOfContents,
  TabStopType,
  TextRun,
  WidthType,
  type IBordersOptions,
  type IIndentAttributesProperties,
  type ISectionPropertiesOptions,
  type IShadingAttributesProperties,
} from 'docx'
import { highlightToLines } from './docx-highlight'
import { normalizeStructuredDocx } from './docx-blocks'

const NUMBERING_REFERENCE = 'pm-export-ordered'
const BULLET_REFERENCE = 'pm-export-bullet'
const CODE_FONT = 'Courier New'
// ── 文档样式系统（2026-10-01 样式移植，取代 docx 库的出厂默认观感）──
// 视觉语言对齐 markdowner 的导出 CSS（墨色标题/浅灰细线表格/蓝边浅底引用/
// 1.5 倍行距），全部走 OOXML 表达——预览、PDF、Word 三端同一份字节。
// 字体：Word 端 Calibri + 微软雅黑；PDF 端 docx-preview 映射 font-family，
// Chromium 对缺失字体回退到系统苹方，CJK 不会开天窗。
const BODY_FONT = { ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: '微软雅黑', cs: 'Calibri' }
const HEADING_INK = '1F2329' // 墨色标题（GitHub ink；不再是 docx 库默认蓝）
const HEADING_HALF_BASE = [44, 32, 28, 24, 22, 22] // Heading1–6 半磅 @ 基准正文：22/16/14/12/11/11pt
// ── fontSize（office_export, 磅）── BODY_BASE_PT 是标题/代码比例的基准：
// 调用方传 fontSize 时全部按 fontSize / BODY_BASE_PT 缩放，四号（14pt）正文
// 不会大于自己的 Heading2。
const BODY_BASE_PT = 11
const CODE_HALF_BASE = 18 // code block + degradation note at the base body
// 行距：正文 1.5 倍，代码/表格 1.15 倍（markdowner 的 1.8 在打印件里太飘）。
// 正文行距/段距显式写在每个段落上（docx-preview 对 docDefaults 的段落部分
// 支持不完整），字号/颜色走 styles——两条渲染路径都确定。
const LINE_BODY = { line: 360, lineRule: LineRuleType.AUTO }
const LINE_TIGHT = { line: 276, lineRule: LineRuleType.AUTO }
// 列表阶梯：左缩进 480/960/1440、悬挂 240。替换掉两个出厂默认——有序编号
// 原本没有任何缩进定义（编号顶格、无悬挂），无序子弹是库默认 720/1440/2160
// 阶梯（嵌套子弹跳到一英寸外，视觉孤儿）。
const LIST_INDENTS = [480, 960, 1440]
const LIST_HANGING = 240
const BULLET_GLYPHS = ['•', '◦', '▪']
// 引用块：应用链接蓝（palette.ts LINK #1677ff）+ --pm-link-bg（8% 蓝）落白底的实色。
// accent 主题（PLAN-docx-native-styles M1）只重着三处：引用块边框/底色、表头
// 底纹——墨色标题与灰阶代码底是排版正确性，不属于主题。
const QUOTE_INDENT = 240 // 引用块左缩进（twips，≈12pt）
// 竖线 1.5pt、70% 主题色：3pt 纯 accent 在打印件里是色标，不是引文（用户
// 2026-11-04 裁定「引用块的样式还有点丑」）。粗竖线压住正文，细而柔和的线
// 才是引文的语汇——柔和靠 alpha 叠白，不引入第二种颜色。
const QUOTE_BAR_HALF = 12
const QUOTE_BAR_ALPHA = 0.7
interface DocxTheme {
  quoteBorder: string
  quoteFill: string
  headerFill: string
}
const DEFAULT_THEME: DocxTheme = { quoteBorder: '1677FF', quoteFill: 'ECF4FF', headerFill: 'F2F3F5' }
/** 色值按 alpha 叠白底：mixOverWhite('1677FF', 0.08) === 'ECF4FF'（--pm-link-bg 的合成式）。 */
function mixOverWhite(hex: string, alpha: number): string {
  const n = parseInt(hex, 16)
  const channel = (v: number): string =>
    Math.round(255 - (255 - v) * alpha)
      .toString(16)
      .padStart(2, '0')
      .toUpperCase()
  return channel((n >> 16) & 0xff) + channel((n >> 8) & 0xff) + channel(n & 0xff)
}
function accentTheme(accent: string): DocxTheme {
  return {
    quoteBorder: accent,
    quoteFill: mixOverWhite(accent, 0.08),
    headerFill: mixOverWhite(accent, 0.06),
  }
}
const CODE_FILL = 'F5F5F5'
// 表格：0.5pt 浅灰细线（docx 库默认是 color=auto 的黑框）。
const TABLE_BORDER = { style: BorderStyle.SINGLE, size: 4, color: 'C9CBD1' } as const
const CELL_MARGIN = { top: 80, bottom: 80, left: 120, right: 120 }
const HEADING_LEVELS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
]

type MarkedToken = {
  type: string
  depth?: number
  raw?: string
  text?: string
  tokens?: MarkedToken[]
  ordered?: boolean
  items?: Array<{ tokens?: MarkedToken[] }>
  header?: MarkedCell[]
  rows?: MarkedCell[][]
  lang?: string
  /** Structured-input extras (docx-blocks.ts): explicit tokens instead of
   *  parsing `raw`. Markdown tokens leave these undefined. */
  href?: string
  align?: DocxAlign
  id?: string
  /** Structured image block. */
  src?: string
  alt?: string
  width?: number
  height?: number
  /** Structured chart block: global document-order index into charts map. */
  chartIndex?: number
}
type MarkedCell = { text?: string; tokens?: MarkedToken[] }
type DocxChild = Paragraph | Table | TableOfContents
type InlineChild = TextRun | ImageRun | ExternalHyperlink

/** Everything that got downgraded, for the closing honesty note.
 *  `noteSize` (half-points) rides the document's fontSize like the code block does. */
class Degradations {
  private readonly kinds = new Set<string>()
  constructor(private readonly noteSize: number = CODE_HALF_BASE) {}
  add(kind: string): void {
    this.kinds.add(kind)
  }
  note(): Paragraph | null {
    if (this.kinds.size === 0) return null
    const names = [...this.kinds].join('、')
    return new Paragraph({
      children: [new TextRun({ text: `注：${names}在 Word 导出中不支持，已以原文本呈现。`, italics: true, color: '808080', size: this.noteSize })],
      spacing: { before: 240 },
    })
  }
}

/** Flatten an inline token tree to its plain text (styles dropped). */
function plainText(tokens?: MarkedToken[]): string {
  if (!tokens) return ''
  return tokens.map((t) => (t.tokens && t.tokens.length > 0 ? plainText(t.tokens) : (t.text ?? ''))).join('')
}

// ── frontmatter 文档级设计（PLAN-docx-native-styles M1）── markdown 头部的
// `---` 块承载封面/页眉页脚/目录/缩进/主题，键位表是 references/docx.md §一
// 的唯一权威。未知键与解析不了的值不静默忽略——进 issues，文末注点名（typo
// 静默失效比拒绝更糟，与降级注同一 honesty 纪律）。
// 纸张几何（DocxPageSize / PAGE_SIZES / parseMargin）放在 shared/office/
// page-geometry：编辑端 set_page_setup 必须与生成端算出同一组 twips，而
// docx/ops 不能反向 import 本模块（会把 docx + marked 拖进字节保真路径）。
export type { DocxPageSize }
export { PAGE_SIZES, parseMargin }
export type DocxAlign = 'left' | 'center' | 'right' | 'justify'

export interface DocxFrontmatter {
  title?: string
  subtitle?: string
  author?: string
  date?: string
  toc?: boolean
  /** 1–3，默认 3（headingStyleRange 的深度）。 */
  tocDepth?: number
  header?: string
  footer?: 'page' | 'total' | 'off'
  /** true = 首行缩进 2 字符（沿用旧行为）；数字 = 字符数（0 关闭）。 */
  indent?: boolean | number
  /** 悬挂缩进（字符，0–8）：与 indent 互斥；参考文献条目/条款续行对齐用。 */
  hangingIndent?: number
  /** 正文左/右缩进（twips，解析时已换算；裸数字按厘米）。 */
  leftIndent?: number
  rightIndent?: number
  /** 6 位 RRGGBB 不带 #。 */
  accent?: string
  /** 正文行距：倍数（0.5–5）或带单位的固定值（`28pt` / `>=20pt`）。
   *  表格/代码/脚注保持紧凑不跟。 */
  lineSpacing?: LineSpacingSpec
  /** 正文段前/段后间距（磅，0–200）。列表项的段后默认 4pt，同样被覆盖。 */
  spacingBefore?: number
  spacingAfter?: number
  /** 正文/列表/标题段落的对齐（标题跟随——居中的公文标题是常态）。 */
  align?: DocxAlign
  /** 文档标题（封面标题与正文 title 块）的对齐，缺省 center；不受 align 影响。 */
  titleAlign?: DocxAlign
  /** 纸张大小，缺省 a4。 */
  page?: DocxPageSize
  /** 纸张方向，缺省 portrait（landscape 时宽高互换）。 */
  orientation?: 'portrait' | 'landscape'
  /** 四边页边距（twips，解析时已换算）。 */
  margin?: { top: number; right: number; bottom: number; left: number }
  /** 分栏数 1–3；1 = 不分栏（缺省形状不变）。 */
  columns?: number
  /** 正文字体族：单个名字（四槽同用）或 `Latin | 中文`（西文槽与东亚槽分开）。
   *  缺省 Calibri + 微软雅黑。标题缺省跟随正文。 */
  font?: DocxFontSet
  /** 标题（Heading1–6）字体族，写法同 font；缺省不另声明（继承正文）。 */
  headingFont?: DocxFontSet
  /** 表格列宽：`20%, 30%, 50%`（或裸数字 = 百分比）或 `3cm, 5cm, 2cm`。
   *  只作用于列数与之相符的表格；列数不符的表格保持等宽并进 issues。 */
  tableWidths?: TableWidthsSpec
}

export interface ParsedDocxFrontmatter {
  design: DocxFrontmatter
  /** 剥掉 frontmatter 与脚注定义行后的正文——lexer 只看它。 */
  body: string
  issues: string[]
}

const FOOTER_LEVELS = ['page', 'total', 'off'] as const
const PAGE_SIZE_KEYS = ['a4', 'a5', 'letter', 'legal'] as const
const ALIGN_KEYS = ['left', 'center', 'right', 'justify'] as const

/** 解析 markdown 头部的 frontmatter 块。开闭栏都是行首 `---`，闭栏取**第一
 *  个**后续 `---` 行（lazy 匹配）——正文里更晚的分隔线不会被吞。 */
export function parseDocxFrontmatter(md: string): ParsedDocxFrontmatter {
  const open = /^\uFEFF?[ \t]*---[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*---[ \t]*(?:\r?\n|$)/.exec(md)
  if (!open) return { design: {}, body: md, issues: [] }
  const design: DocxFrontmatter = {}
  const issues: string[] = []
  const unknown = new Set<string>()
  const parseBool = (raw: string): boolean | undefined => (raw === 'true' ? true : raw === 'false' ? false : undefined)
  for (const rawLine of open[1].split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*:\s*(.*)$/.exec(line)
    if (!kv) {
      issues.push(`无法解析的行「${line}」`)
      continue
    }
    const key = kv[1].toLowerCase()
    const value = kv[2].trim().replace(/^["'](.*)["']$/, '$1')
    switch (key) {
      case 'title':
      case 'subtitle':
      case 'author':
      case 'date':
      case 'header':
        if (value) (design as Record<string, unknown>)[key] = value
        break
      case 'toc': {
        const b = parseBool(value)
        if (b === undefined) issues.push(`${key} 的值需是 true/false，收到「${value}」`)
        else design.toc = b
        break
      }
      case 'indent': {
        const b = parseBool(value)
        if (b !== undefined) {
          design.indent = b
          break
        }
        const n = Number(value)
        if (Number.isFinite(n) && n >= 0 && n <= 8) {
          if (design.hangingIndent) issues.push('indent 与 hanging-indent 只能二选一——已忽略 hanging-indent')
          design.indent = n
        } else issues.push(`indent 需是 true/false 或 0–8 的字符数，收到「${value}」`)
        break
      }
      case 'hanging-indent': {
        const n = Number(value)
        if (!Number.isFinite(n) || n < 0 || n > 8) issues.push(`hanging-indent 需是 0–8 的字符数，收到「${value}」`)
        else if (design.indent) issues.push('indent 与 hanging-indent 只能二选一——已忽略 hanging-indent')
        else if (n > 0) design.hangingIndent = n
        break
      }
      case 'left-indent':
      case 'right-indent': {
        const twips = parseLengthTwips(value)
        if (twips === null) issues.push(`${key} 需是一个尺寸（如 0.74cm / 28pt / 0.3in），收到「${value}」`)
        else if (key === 'left-indent') design.leftIndent = twips
        else design.rightIndent = twips
        break
      }
      case 'toc-depth': {
        const n = Number(value)
        if (!Number.isInteger(n) || n < 1 || n > 3) issues.push(`toc-depth 需是 1–3 的整数，收到「${value}」`)
        else design.tocDepth = n
        break
      }
      case 'line-spacing': {
        const spec = parseLineSpacing(value)
        if (!spec) issues.push(`line-spacing 需是 0.5–5 的倍数、或带单位的固定值（如 28pt / >=20pt），收到「${value}」`)
        else design.lineSpacing = spec
        break
      }
      case 'spacing-before':
      case 'spacing-after': {
        const n = Number(value)
        if (!Number.isFinite(n) || n < 0 || n > 200) issues.push(`${key} 需是 0–200 的磅值，收到「${value}」`)
        else if (key === 'spacing-before') design.spacingBefore = n
        else design.spacingAfter = n
        break
      }
      case 'align':
        if ((ALIGN_KEYS as readonly string[]).includes(value)) design.align = value as DocxAlign
        else issues.push(`align 需是 ${ALIGN_KEYS.join(' / ')} 之一，收到「${value}」`)
        break
      case 'title-align':
        if ((ALIGN_KEYS as readonly string[]).includes(value)) design.titleAlign = value as DocxAlign
        else issues.push(`title-align 需是 ${ALIGN_KEYS.join(' / ')} 之一，收到「${value}」`)
        break
      case 'page':
        if ((PAGE_SIZE_KEYS as readonly string[]).includes(value.toLowerCase())) design.page = value.toLowerCase() as DocxPageSize
        else issues.push(`page 需是 ${PAGE_SIZE_KEYS.join(' / ')} 之一，收到「${value}」`)
        break
      case 'orientation':
        if (value === 'portrait' || value === 'landscape') design.orientation = value
        else issues.push(`orientation 需是 portrait / landscape，收到「${value}」`)
        break
      case 'margin': {
        const margin = parseMargin(value)
        if (margin) design.margin = margin
        else issues.push(`margin 需是 1 或 4 个尺寸（如 2.5cm 或 2.5cm, 2cm, 2.5cm, 2cm），收到「${value}」`)
        break
      }
      case 'columns': {
        const n = Number(value)
        if (!Number.isInteger(n) || n < 1 || n > 3) issues.push(`columns 需是 1–3 的整数，收到「${value}」`)
        else if (n > 1) design.columns = n
        break
      }
      case 'footer':
        if ((FOOTER_LEVELS as readonly string[]).includes(value)) design.footer = value as DocxFrontmatter['footer']
        else issues.push(`footer 需是 ${FOOTER_LEVELS.join(' / ')} 之一，收到「${value}」`)
        break
      case 'accent':
        if (/^#?[0-9a-fA-F]{6}$/.test(value)) design.accent = value.replace('#', '').toUpperCase()
        else issues.push(`accent 需是 #RRGGBB，收到「${value}」`)
        break
      case 'font':
      case 'heading-font': {
        const set = parseFontSet(value)
        if (!set) issues.push(`${key} 需是字体名或「西文 | 中文」两段写法，收到「${value}」`)
        else if (key === 'font') design.font = set
        else design.headingFont = set
        break
      }
      case 'table-widths': {
        const spec = parseTableWidths(value)
        if (spec) design.tableWidths = spec
        else
          issues.push(
            `table-widths 需是 1–${TABLE_WIDTHS_MAX_COLS} 个列宽（如 20%, 30%, 50% 或 2cm, 4cm, 3cm），收到「${value}」`,
          )
        break
      }
      default:
        unknown.add(kv[1])
    }
  }
  if (unknown.size > 0) issues.push(`未识别的键 ${[...unknown].join('、')}`)
  return { design, body: md.slice(open[0].length), issues }
}

// ── 脚注（M8）── marked 没有脚注扩展：定义行（行首 `[^id]: 文字`）在 lexer
// 之前剥掉，行内引用 `[^id]` 留在 text token 里原样到达 inlineRuns，在那里
// 按这张表切分成 FootnoteReferenceRun。数字 id 按定义顺序分配——Word 的脚注
// 编号按引用在文中的位置自动排序，与 id 数值无关。
function scanFootnotes(body: string): { body: string; footnotes: Map<string, number>; texts: Map<string, string> } {
  const footnotes = new Map<string, number>()
  const texts = new Map<string, string>()
  if (!body.includes('[^')) return { body, footnotes, texts }
  const defRe = /^ {0,3}\[\^([^\]\s]+)\]:[ \t]*(.*)$/
  // Fence state walks the body the way CommonMark does: a ```/~~~ line (≤3
  // leading spaces) opens, the same char at ≥ the same length closes. A
  // `[^id]:` line INSIDE a fence is code text — keep it verbatim, never strip
  // it and never register it as a definition (review_20261008 中1: a
  // ```markdown sample's documented footnote line was silently eaten, and
  // worse, registered — an unrelated `[^1]` in the body then resolved to a
  // live footnote sourced from inside a code block). Indented code blocks
  // need no state: their lines carry ≥4 leading spaces, which defRe (≤3)
  // never matches.
  const openRe = /^ {0,3}(`{3,}|~{3,})(.*)$/
  let fence: { ch: string; len: number } | null = null
  const kept: string[] = []
  for (const line of body.split('\n')) {
    if (fence) {
      if (new RegExp(`^ {0,3}\\${fence.ch}{${fence.len},}[ \t]*$`).test(line)) fence = null
      kept.push(line)
      continue
    }
    const open = openRe.exec(line)
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = { ch: open[1][0], len: open[1].length }
      kept.push(line)
      continue
    }
    const m = defRe.exec(line)
    if (m) {
      if (!texts.has(m[1])) texts.set(m[1], m[2])
      continue
    }
    kept.push(line)
  }
  let n = 1
  for (const [id] of texts) {
    footnotes.set(id, n)
    n++
  }
  return { body: kept.join('\n'), footnotes, texts }
}

/** decodeURI that keeps the raw href when it is not valid percent-encoding —
 *  a bare "%" ("img/50%.png") throws URIError, which must degrade the image
 *  to its placeholder, never crash the whole export. */
function decodeHref(href: string): string {
  try {
    return decodeURI(href)
  } catch {
    return href
  }
}

// ── 生成上下文：一次导出的全部环境，替代逐参数穿透 ──
interface GenCtx {
  degrade: Degradations
  images?: Map<string, Buffer>
  codeSize: number
  /** 文档级缩放（fontSize / BODY_BASE_PT）——引用块内的标题直接落 run 字号，
   *  需要与 styles 里的 HeadingN 同一把尺子。 */
  scale: number
  theme: DocxTheme
  /** 已定义脚注 id → 数字 id（M8）；缺省 = 全文无脚注。 */
  footnotes?: Map<string, number>
  /** 正文缩进（M6/P2）：firstLineChars 按百分之一字符计（200 = 2 字符），
   *  firstLine 是同长度的 twips 回退（某些渲染器只认后者）；hanging 与
   *  firstLine 互斥；left/right 是左右缩进的 twips。 */
  indent?: {
    firstLineTwips?: number
    firstLineChars?: number
    hangingTwips?: number
    leftTwips?: number
    rightTwips?: number
  }
  /** frontmatter 的段落格式覆盖（P0/P2）：缺项 = 模板默认。line 是 twips，
   *  lineRule 决定它是倍数（auto）还是固定/最小值（exact / atLeast）。 */
  para?: { line?: number; lineRule?: LineRule; before?: number; after?: number; align?: ParaAlign }
  /** 文档标题对齐（design.titleAlign）；缺省由标题渲染处回落 center。 */
  titleAlign?: ParaAlign
  /** 文本区宽度（twips）：table-widths 的百分比按它归一（P1）。 */
  textWidth: number
  /** frontmatter 的表格列宽（P1）；只作用于列数相符的表格。 */
  tableWidths?: TableWidthsSpec
  /** 列数不匹配 table-widths 的表格列数（去重），由 tableChild 收集。 */
  tableWidthMismatch?: Set<number>
  /** M9：```chart 围栏（文档序 index）→ 栅格化 PNG。缺项 = 服务层降级（无
   *  Chromium），围栏回落普通代码块 + 降级注。 */
  charts?: Map<number, Buffer>
}

type ParaAlign = (typeof AlignmentType)[keyof typeof AlignmentType]
type LineRule = (typeof LineRuleType)[keyof typeof LineRuleType]

const ALIGN_OF: Record<DocxAlign, ParaAlign> = {
  left: AlignmentType.LEFT,
  center: AlignmentType.CENTER,
  right: AlignmentType.RIGHT,
  justify: AlignmentType.JUSTIFIED,
}

/** 行距规则：只有正文这一族跟随 frontmatter，表格/代码/脚注保持紧凑。overrides
 *  携带 lineRule——固定/最小值行距不是倍数，不能一律写 auto。 */
function lineOf(ctx: GenCtx): { line: number; lineRule: LineRule } {
  return { line: ctx.para?.line ?? LINE_BODY.line, lineRule: ctx.para?.lineRule ?? LineRuleType.AUTO }
}

/** 段落格式（P0）：frontmatter 的 line-spacing / spacing-before / spacing-after /
 *  align 覆盖 `base` 给出的模板段前段后。标题的阶梯间距属于标题样式，不在此列。 */
function paraFormat(ctx: GenCtx, base: { before?: number; after?: number } = {}): {
  spacing: { before?: number; after?: number; line: number; lineRule: LineRule }
  alignment?: ParaAlign
} {
  const before = ctx.para?.before ?? base.before
  const after = ctx.para?.after ?? base.after
  return {
    spacing: {
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      ...lineOf(ctx),
    },
    ...(ctx.para?.align ? { alignment: ctx.para.align } : {}),
  }
}

/** 正文缩进（M6/P2）：只作用于正文段落；left/right 不碰列表（编号缩进由
 *  列表自身的 w:ind 管理），hanging 与 firstLine 互斥。 */
function indentOf(ctx: GenCtx): { indent?: IIndentAttributesProperties } {
  const ind = ctx.indent
  if (!ind) return {}
  const props: IIndentAttributesProperties = {
    ...(ind.firstLineTwips !== undefined ? { firstLine: ind.firstLineTwips } : {}),
    ...(ind.firstLineChars !== undefined ? { firstLineChars: ind.firstLineChars } : {}),
    ...(ind.hangingTwips !== undefined ? { hanging: ind.hangingTwips } : {}),
    ...(ind.leftTwips !== undefined ? { left: ind.leftTwips } : {}),
    ...(ind.rightTwips !== undefined ? { right: ind.rightTwips } : {}),
  }
  return Object.keys(props).length > 0 ? { indent: props } : {}
}

/** 引用块里的正文：段前段后恒为 0（竖直内边距由定高空段给出），只有行距与
 *  对齐跟随 frontmatter。 */
function quoteTextFormat(ctx: GenCtx): {
  spacing: { before: number; after: number; line: number; lineRule: LineRule }
  alignment?: ParaAlign
} {
  return {
    spacing: { before: 0, after: 0, ...lineOf(ctx) },
    ...(ctx.para?.align ? { alignment: ctx.para.align } : {}),
  }
}

/** frontmatter 的 page / orientation / margin / columns → section.properties。
 *  每一项缺席都保持库默认（A4 纵向、2.54cm 页边距），无这些键的输入逐字节
 *  仍是旧形状——只有显式提出要求才写。 */
export function buildPageSetup(design: DocxFrontmatter): ISectionPropertiesOptions {
  const landscape = design.orientation === 'landscape'
  // 传入纸张的**名义（纵向）**宽高，横排交换由库完成：docx 的 createPageSize
  // 在 orientation === landscape 时自己把 w:w/w:h 对调（node_modules/docx/dist/
  // index.cjs 的 createPageSize），传交换后的值会被它再交换一次、产出
  // 「11906×16838 + orient=landscape」这种纵向尺寸配横排标记的错页。
  const base = PAGE_SIZES[design.page ?? 'a4']
  const size =
    design.page !== undefined || landscape
      ? {
          width: base.width,
          height: base.height,
          orientation: landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT,
        }
      : undefined
  const margin = design.margin ? { ...design.margin, header: 708, footer: 708 } : undefined
  const column = design.columns !== undefined && design.columns > 1 ? { count: design.columns } : undefined
  // ISectionPropertiesOptions 的属性是只读的——一次装配成形，不做属性赋值。
  return {
    ...(size || margin ? { page: { ...(size ? { size } : {}), ...(margin ? { margin } : {}) } } : {}),
    ...(column ? { column } : {}),
  }
}

/** 行内样式累积（M2 粗斜体组合）：strong/em/del 递归携带，叶子 run 落全部
 *  标志——取代旧的「只取最外层」拍平口径。仅在 true 时写键，无组合时序列化
 *  字节与旧实现一致。 */
interface InlineStyle {
  bold?: boolean
  italics?: boolean
  strike?: boolean
}

const styledRun = (text: string, style: InlineStyle): TextRun =>
  new TextRun({
    text,
    ...(style.bold ? { bold: true } : {}),
    ...(style.italics ? { italics: true } : {}),
    ...(style.strike ? { strike: true } : {}),
  })

/** 行内文本按脚注引用切分（M8）：`[^id]` 命中已定义脚注 → 引用 run；未定义 →
 *  原文照旧 + 降级注（与图片占位同款 honesty）。无脚注文档零正则命中，序列化
 *  字节与旧实现一致。 */
function footnoteAwareRuns(text: string, ctx: GenCtx, style: InlineStyle): InlineChild[] {
  const out: InlineChild[] = []
  if (!ctx.footnotes) return [styledRun(text, style)]
  const re = /\[\^([^\]\s]+)\]/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const id = ctx.footnotes.get(m[1])
    if (m.index > last) out.push(styledRun(text.slice(last, m.index), style))
    if (id !== undefined) out.push(new FootnoteReferenceRun(id))
    else {
      ctx.degrade.add('未定义的脚注引用')
      out.push(styledRun(m[0], style))
    }
    last = m.index + m[0].length
  }
  if (last < text.length || out.length === 0) out.push(styledRun(text.slice(last), style))
  return out
}

/** Resolve + embed one workspace image. Returns null when unresolved — the
 *  caller decides the honest degradation (never fetched over the network). */
function imageRunFor(
  href: string,
  ctx: GenCtx,
  opts?: { width?: number; height?: number },
): ImageRun | null {
  const buf = ctx.images?.get(href)
  if (!buf) return null
  const dims = imageDims(buf)
  if (!dims) return null
  const ext = href.split('.').pop()?.toLowerCase() ?? ''
  const type = ext === 'png' ? 'png' : ext === 'gif' ? 'gif' : 'jpg'
  const size = displaySize(dims, { widthPx: opts?.width, heightPx: opts?.height })
  return new ImageRun({ type, data: buf, transformation: { width: size.width, height: size.height } })
}

function inlineRuns(tokens: MarkedToken[] | undefined, ctx: GenCtx, style: InlineStyle = {}): InlineChild[] {
  if (!tokens) return []
  const out: InlineChild[] = []
  for (const token of tokens) {
    switch (token.type) {
      case 'text':
        if (token.tokens && token.tokens.length > 0) out.push(...inlineRuns(token.tokens, ctx, style))
        else out.push(...footnoteAwareRuns(token.text ?? '', ctx, style))
        break
      case 'escape':
        out.push(...footnoteAwareRuns(token.text ?? '', ctx, style))
        break
      case 'br':
        out.push(new TextRun({ text: '', break: 1 }))
        break
      case 'strong':
        out.push(...inlineRuns(token.tokens, ctx, { ...style, bold: true }))
        break
      case 'em':
        out.push(...inlineRuns(token.tokens, ctx, { ...style, italics: true }))
        break
      case 'del':
        out.push(...inlineRuns(token.tokens, ctx, { ...style, strike: true }))
        break
      case 'codespan':
        out.push(
          new TextRun({
            text: token.text ?? '',
            font: CODE_FONT,
            shading: { type: ShadingType.CLEAR, fill: 'F0F0F0' },
            ...(style.bold ? { bold: true } : {}),
            ...(style.italics ? { italics: true } : {}),
            ...(style.strike ? { strike: true } : {}),
          }),
        )
        break
      case 'footnoteRef': {
        // Structured footnote marker (already allocated by docx-blocks.ts).
        const num = token.id !== undefined ? ctx.footnotes?.get(token.id) : undefined
        if (num !== undefined) out.push(new FootnoteReferenceRun(num))
        else {
          ctx.degrade.add('未定义的脚注引用')
          out.push(styledRun(`[^${token.id ?? ''}]`, style))
        }
        break
      }
      case 'link': {
        const href = token.href !== undefined ? token.href : decodeHref(String(token.raw ?? '').match(/\]\(\s*([^)\s]+)/)?.[1] ?? '')
        out.push(
          new ExternalHyperlink({
            link: href,
            children: [
              new TextRun({
                text: plainText(token.tokens),
                style: 'Hyperlink',
                ...(style.bold ? { bold: true } : {}),
                ...(style.italics ? { italics: true } : {}),
                ...(style.strike ? { strike: true } : {}),
              }),
            ],
          }),
        )
        break
      }
      case 'image': {
        // M2 (PLAN-office-expressiveness): a resolvable WORKSPACE href embeds
        // the real image; http(s)/data:/unreadable keeps today's degradation —
        // never silent, never fetched over the network.
        const href = decodeHref(String(token.raw ?? '').match(/!\[.*?\]\(\s*([^)\s]+)/)?.[1] ?? '').replace(/^['"]|['"]$/g, '')
        const run = imageRunFor(href, ctx)
        if (run) {
          out.push(run)
          break
        }
        ctx.degrade.add('图片')
        const alt = token.text || plainText(token.tokens) || '图片'
        out.push(new TextRun({ text: `[图片:${alt}，正文不支持]`, color: '808080' }))
        break
      }
      case 'imageBlock': {
        const href = token.src ?? ''
        const run = imageRunFor(href, ctx, { width: token.width, height: token.height })
        if (run) {
          out.push(run)
          break
        }
        ctx.degrade.add('图片')
        const alt = token.alt || '图片'
        out.push(new TextRun({ text: `[图片:${alt}，正文不支持]`, color: '808080' }))
        break
      }
      case 'html':
        ctx.degrade.add('HTML 片段')
        out.push(new TextRun({ text: token.raw ?? token.text ?? '' }))
        break
      default:
        out.push(new TextRun({ text: token.text ?? token.raw ?? '' }))
    }
  }
  return out
}

function blockChildren(tokens: MarkedToken[], ctx: GenCtx): DocxChild[] {
  const out: DocxChild[] = []
  let chartFenceIndex = 0
  for (const token of tokens) {
    switch (token.type) {
      case 'title': {
        const alignment = token.align ? ALIGN_OF[token.align] : (ctx.titleAlign ?? AlignmentType.CENTER)
        out.push(
          new Paragraph({
            heading: HeadingLevel.TITLE,
            alignment,
            children: inlineRuns(token.tokens, ctx),
          }),
        )
        break
      }
      case 'heading': {
        const level = Math.min(Math.max(token.depth ?? 1, 1), 6)
        out.push(
          new Paragraph({
            heading: HEADING_LEVELS[level - 1],
            ...(token.align ? { alignment: ALIGN_OF[token.align] } : {}),
            children: inlineRuns(token.tokens, ctx),
          }),
        )
        break
      }
      case 'paragraph':
        out.push(
          new Paragraph({
            ...paraFormat(ctx, { after: 120 }),
            ...(token.align ? { alignment: ALIGN_OF[token.align] } : {}),
            ...indentOf(ctx),
            children: inlineRuns(token.tokens, ctx),
          }),
        )
        break
      case 'blockquote':
        out.push(...quoteChildren(token, ctx, QUOTE_INDENT))
        break
      case 'code': {
        const text = String(token.text ?? '')
        const lines = text.split('\n')
        if (lines[lines.length - 1] === '') lines.pop()
        const lang = (token.lang ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? ''
        // M9：chart 围栏 → 服务层栅格化的 PNG（按文档序 index 对齐）。命中落
        // 居中图片；缺项（无 Chromium 降级）回落普通代码块 + 降级注——图表是
        // 增强，不是承重墙。
        if (lang === 'chart') {
          const chartIndex = token.chartIndex !== undefined ? token.chartIndex : chartFenceIndex++
          const png = ctx.charts?.get(chartIndex)
          if (png) {
            const dims = imageDims(png)
            const size = dims ? displaySize(dims) : { width: 600, height: 360 }
            out.push(
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 120, after: 120, ...LINE_BODY },
                children: [new ImageRun({ type: 'png', data: png, transformation: { width: size.width, height: size.height } })],
              }),
            )
            break
          }
          ctx.degrade.add('图表（浏览器内核缺席，已按原数据呈现）')
        }
        // M7：声明了已注册语言 → 逐行着色段；行数与源行严格对齐才可用（高亮
        // 管线任何意外宁回纯文本，不出错版），未注册语言回落纯文本（与旧一致）。
        const highlighted = lang && lang !== 'chart' ? highlightToLines(text, lang) : null
        const colored = highlighted !== null && highlighted.length === lines.length ? highlighted : null
        for (const [i, line] of lines.entries()) {
          // 灰底色块没有内边距概念——文字会贴着底色边缘。经典 OOXML 手法：
          // 每行画与底色同色的边框，w:space 撑出 padding（Word 会把底色填到
          // 边框为止，docx-preview 把 space 映射为 padding），行间边框同色
          // 相接不可见。首行补 top、末行补 bottom，四边 padding 就齐了。
          const pad = (space: number) => ({ style: BorderStyle.SINGLE, size: 8, color: CODE_FILL, space })
          const runs: InlineChild[] = colored
            ? (colored[i].length > 0 ? colored[i] : [{ text: ' ' }]).map(
                (seg) =>
                  new TextRun({
                    text: seg.text === '' ? ' ' : seg.text,
                    font: CODE_FONT,
                    size: ctx.codeSize,
                    ...(seg.color ? { color: seg.color } : {}),
                  }),
              )
            : [new TextRun({ text: line === '' ? ' ' : line, font: CODE_FONT, size: ctx.codeSize })]
          out.push(
            new Paragraph({
              shading: { type: ShadingType.CLEAR, fill: CODE_FILL },
              border: {
                left: pad(8),
                right: pad(8),
                ...(i === 0 ? { top: pad(4) } : {}),
                ...(i === lines.length - 1 ? { bottom: pad(4) } : {}),
              },
              spacing: { before: i === 0 ? 120 : 0, after: i === lines.length - 1 ? 120 : 0, ...LINE_TIGHT },
              children: runs,
            }),
          )
        }
        break
      }
      case 'hr':
        out.push(new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: 'C9CBD1', space: 1 } }, spacing: { before: 200, after: 200 } }))
        break
      case 'imageBlock': {
        const run = imageRunFor(token.src ?? '', ctx, { width: token.width, height: token.height })
        const alignment = token.align ? ALIGN_OF[token.align] : AlignmentType.CENTER
        if (run) {
          out.push(
            new Paragraph({
              alignment,
              spacing: { before: 120, after: 120, ...LINE_BODY },
              children: [run],
            }),
          )
          break
        }
        ctx.degrade.add('图片')
        out.push(
          new Paragraph({
            alignment,
            spacing: { before: 120, after: 120, ...LINE_BODY },
            children: [new TextRun({ text: `[图片:${token.alt || '图片'}，正文不支持]`, color: '808080' })],
          }),
        )
        break
      }
      case 'pageBreak':
        out.push(new Paragraph({ children: [new PageBreak()] }))
        break
      case 'list':
        out.push(...listChildren(token, 0, ctx))
        break
      case 'table':
        out.push(tableChild(token, ctx))
        break
      case 'space':
        break
      default:
        ctx.degrade.add('数学公式等元素')
        out.push(new Paragraph({ children: [new TextRun({ text: token.raw ?? token.text ?? '' })] }))
    }
  }
  return out
}

function listChildren(token: MarkedToken, level: number, ctx: GenCtx): DocxChild[] {
  const capped = Math.min(level, 2) // 嵌套 ≤3 层（0..2），更深拍平到第三层
  const out: DocxChild[] = []
  for (const item of token.items ?? []) {
    const runs: InlineChild[] = []
    // 嵌套子表缓存在自己的缓冲里：父项自己的段落必须先于它落地，否则
    // 子项全部渲染到父项之前（文档顺序倒置）。
    const nested: DocxChild[] = []
    for (const child of item.tokens ?? []) {
      if (child.type === 'list') {
        nested.push(...listChildren(child, level + 1, ctx))
        continue
      }
      // 列表项内的块级结构（full_20261011 M11-P1-1）：code/table/blockquote
      // 曾掉进 inlineRuns 的 default 分支被拍平成正文文本——围栏、行列结构
      // 全部丢失且无降级注记。它们与 list 同等对待，走顶层同一套渲染
      // （代码块灰底、真表格），其余不可渲染的 token 由 blockChildren 的
      // default 分支记降级注记。
      if (child.type === 'paragraph') {
        runs.push(...inlineRuns(child.tokens, ctx))
        continue
      }
      if (
        child.type === 'code' ||
        child.type === 'table' ||
        child.type === 'blockquote' ||
        child.type === 'heading' ||
        child.type === 'title' ||
        child.type === 'imageBlock' ||
        child.type === 'hr' ||
        child.type === 'pageBreak'
      ) {
        nested.push(...blockChildren([child], ctx))
        continue
      }
      runs.push(...inlineRuns([child], ctx))
    }
    out.push(
      new Paragraph({
        // 缩进直接挂在段落上（Word 与 docx-preview 都以段落级 ind 为准），
        // 编号/子弹落在 left - hanging 处，正文对齐 left。
        indent: { left: LIST_INDENTS[capped], hanging: LIST_HANGING },
        ...paraFormat(ctx, { after: 80 }),
        ...(token.ordered ? { numbering: { reference: NUMBERING_REFERENCE, level: capped } } : { numbering: { reference: BULLET_REFERENCE, level: capped } }),
        children: runs,
      }),
    )
    out.push(...nested)
  }
  return out
}

// ── 引用块（2026-11-04 重做）──
// 旧实现给每个引用段落套「缩进 + 3pt 纯色竖线 + 浅底 + 段间 spacing」，三条
// 观感缺陷在 PDF 里同时现形：
//   ① marked 把 `>` 后的空行吐成 space token，每个都渲染成一整条 ~24pt 的
//      空色带——引用里一有空行就撕出一段空白；
//   ② 段落的 spacing 在底纹之外，段间 spacing 会把色带切成白条，而 docx-preview
//      又把 `w:pBdr/@w:space` 整个丢掉——于是文字贴着竖线、上下毫无内边距；
//   ③ 引用里的列表/标题掉进 inlineRuns 的 default 分支，`- 第一条` 原样当正文
//      印出来，没有任何列表形状。
// 现在：竖线收到 1.5pt 并揉进主题色（70% 叠白），横向内边距 Word 侧走
// `w:space`、HTML 侧走 docxQuoteCss；竖直内边距与段间间隙由**带同一套底纹的
// 定高空段落**给出，两条渲染引擎对它的渲染完全一致，色带因此是连续一整块。
function quoteBox(
  ctx: GenCtx,
  indent: number,
): { style: string; indent: IIndentAttributesProperties; shading: IShadingAttributesProperties; border: IBordersOptions } {
  return {
    // 段落样式 id 的用途只有一个：给 HTML 侧一个选择器锚点（docx-preview 落成
    // `.<class>_PulseMindQuote`），让 CSS 补上它丢掉的内边距。
    style: DOCX_QUOTE_STYLE,
    indent: { left: indent },
    shading: { type: ShadingType.CLEAR, fill: ctx.theme.quoteFill },
    border: {
      left: { style: BorderStyle.SINGLE, size: QUOTE_BAR_HALF, color: mixOverWhite(ctx.theme.quoteBorder, QUOTE_BAR_ALPHA), space: DOCX_QUOTE_PAD_X_PT },
      // 右侧补一条与底色同色的「边框」：w:space 只对自己那条边生效，右边没有
      // 边框时文字会顶到色块右缘（HTML 侧由 CSS padding 对称补齐）。
      right: { style: BorderStyle.SINGLE, size: 8, color: ctx.theme.quoteFill, space: DOCX_QUOTE_PAD_X_PT },
    },
  }
}

/** 引用块里的列表项盒子：与 `quoteBox` 逐字段相同，只有段落样式 id 换成列表
 *  锚点（HTML 侧靠它加悬挂缩进）。**`w:ind` 必须与引用正文一致**——段落边框/
 *  底纹画在段落盒子上，缩进一多整块右移，引用块左缘就断了。 */
function quoteListBox(ctx: GenCtx, indent: number): ReturnType<typeof quoteBox> {
  return { ...quoteBox(ctx, indent), style: DOCX_QUOTE_LIST_STYLE }
}

/** 引用块里的定高空段落（`lineRule: EXACT`）：竖直内边距与段间间隙都靠它。
 *  `keepNext` 用在顶部/间隙段上——色带的一小截不该孤零零留在页底。 */
function quoteSpacer(ctx: GenCtx, indent: number, pt: number, keepNext = false): Paragraph {
  return new Paragraph({
    ...quoteBox(ctx, indent),
    spacing: { before: 0, after: 0, line: Math.round(pt * 20), lineRule: LineRuleType.EXACT },
    ...(keepNext ? { keepNext: true } : {}),
  })
}

function quoteChildren(token: MarkedToken, ctx: GenCtx, indent: number): DocxChild[] {
  const children = (token.tokens ?? []).filter((child) => child.type !== 'space')
  if (children.length === 0) return []
  const out: DocxChild[] = [quoteSpacer(ctx, indent, DOCX_QUOTE_PAD_Y_PT, true)]
  children.forEach((child, i) => {
    if (i > 0) out.push(quoteSpacer(ctx, indent, DOCX_QUOTE_GAP_PT, true))
    out.push(...quoteChild(child, ctx, indent))
  })
  out.push(quoteSpacer(ctx, indent, DOCX_QUOTE_PAD_Y_PT))
  return out
}

function quoteChild(child: MarkedToken, ctx: GenCtx, indent: number): DocxChild[] {
  switch (child.type) {
    case 'paragraph':
      return [new Paragraph({ ...quoteBox(ctx, indent), ...quoteTextFormat(ctx), children: inlineRuns(child.tokens ?? [child], ctx) })]
    case 'title': {
      const alignment = child.align ? ALIGN_OF[child.align] : (ctx.titleAlign ?? AlignmentType.CENTER)
      return [
        new Paragraph({
          ...quoteBox(ctx, indent),
          ...quoteTextFormat(ctx),
          alignment,
          keepNext: true,
          children: [new TextRun({ text: plainText(child.tokens), bold: true, color: HEADING_INK, size: Math.round(HEADING_HALF_BASE[0] * ctx.scale) })],
        }),
      ]
    }
    case 'heading': {
      const level = Math.min(Math.max(child.depth ?? 1, 1), 6)
      // 引用里的标题不挂 HeadingN 样式：w:pStyle 只有一个槽位，挂了标题就丢掉
      // 引用块的锚点；字号/字重/墨色直接落 run，尺寸与 styles 里的标题同一把尺子。
      return [
        new Paragraph({
          ...quoteBox(ctx, indent),
          ...quoteTextFormat(ctx),
          keepNext: true,
          children: [new TextRun({ text: plainText(child.tokens), bold: true, color: HEADING_INK, size: Math.round(HEADING_HALF_BASE[level - 1] * ctx.scale) })],
        }),
      ]
    }
    case 'list':
      return quoteListChildren(child, 0, ctx, indent)
    // 引用里的表格按表格本身渲染——引用一个网格不是 Word 的概念；代码块/分隔线
    // 同理走顶层渲染，它们自带底纹与边框，不套引用块的外框。
    case 'table':
      return [tableChild(child, ctx)]
    case 'blockquote':
      return quoteChildren(child, ctx, indent + QUOTE_INDENT)
    default:
      return blockChildren([child], ctx)
  }
}

/** 引用块里的列表：真子弹/编号（旧实现把 `- 第一条` 当正文印出来）。
 *  缩进台阶**不写进 `w:ind`**——那会把列表行的盒子（竖线 + 底纹）整体推右，
 *  引用块左缘当场断成两截。盒内缩进在 Word 侧靠制表位（编号后缀的 tab 停在
 *  文字边 + 一阶处），HTML 侧靠 docxQuoteCss 的 padding + text-indent。 */
function quoteListChildren(token: MarkedToken, level: number, ctx: GenCtx, quoteIndent: number): DocxChild[] {
  const capped = Math.min(level, 2)
  const out: DocxChild[] = []
  for (const item of token.items ?? []) {
    const runs: InlineChild[] = []
    const nested: DocxChild[] = []
    for (const child of item.tokens ?? []) {
      if (child.type === 'space') continue
      if (child.type === 'paragraph') {
        runs.push(...inlineRuns(child.tokens, ctx))
        continue
      }
      if (child.type === 'list') {
        nested.push(...quoteListChildren(child, level + 1, ctx, quoteIndent))
        continue
      }
      if (
        child.type === 'code' ||
        child.type === 'table' ||
        child.type === 'blockquote' ||
        child.type === 'heading' ||
        child.type === 'title' ||
        child.type === 'imageBlock' ||
        child.type === 'hr' ||
        child.type === 'pageBreak'
      ) {
        nested.push(...quoteChild(child, ctx, quoteIndent))
        continue
      }
      runs.push(...inlineRuns([child], ctx))
    }
    out.push(
      new Paragraph({
        ...quoteListBox(ctx, quoteIndent),
        // 编号后缀的 tab 停在一阶处：文字落在引用正文边 + 12pt，编号留在正文边。
        tabStops: [{ type: TabStopType.LEFT, position: quoteIndent + DOCX_QUOTE_LIST_HANG_PT * 20 }],
        ...quoteTextFormat(ctx),
        ...(token.ordered ? { numbering: { reference: NUMBERING_REFERENCE, level: capped } } : { numbering: { reference: BULLET_REFERENCE, level: capped } }),
        children: runs,
      }),
    )
    out.push(...nested)
  }
  return out
}

function tableChild(token: MarkedToken, ctx: GenCtx): Table {
  const colCount = (token.header ?? []).length
  // P1：frontmatter 的 table-widths 只作用于列数相符的表格；不符的保持等宽
  // 并把列数记进 mismatch（blockChildren 之后汇成一条 issue，不静默）。
  let columnWidths: number[] | undefined
  let tableWidth: { size: number; type: (typeof WidthType)[keyof typeof WidthType] } = {
    size: 100,
    type: WidthType.PERCENTAGE,
  }
  if (ctx.tableWidths) {
    if (ctx.tableWidths.values.length === colCount) {
      columnWidths = columnWidthsTwips(ctx.tableWidths, ctx.textWidth)
      // 绝对宽度模式下合计就是表格总宽（不再 100%）；百分比模式保持 100%，
      // 列宽已按文本区宽度归一。
      if (ctx.tableWidths.mode === 'dxa') {
        tableWidth = { size: columnWidths.reduce((a, b) => a + b, 0), type: WidthType.DXA }
      }
    } else {
      ctx.tableWidthMismatch?.add(colCount)
    }
  }
  const headerRow = new TableRow({
    tableHeader: true,
    children: (token.header ?? []).map(
      (cell) =>
        new TableCell({
          shading: { type: ShadingType.CLEAR, fill: ctx.theme.headerFill },
          margins: CELL_MARGIN,
          children: [
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { before: 0, after: 0, ...LINE_TIGHT },
              children: inlineRuns(cell.tokens, ctx, { bold: true }),
            }),
          ],
        }),
    ),
  })
  const bodyRows = (token.rows ?? []).map(
    (row) =>
      new TableRow({
        children: row.map(
          (cell) =>
            new TableCell({
              margins: CELL_MARGIN,
              children: [
                new Paragraph({
                  spacing: { before: 0, after: 0, ...LINE_TIGHT },
                  children: inlineRuns(cell.tokens, ctx),
                }),
              ],
            }),
        ),
      }),
  )
  return new Table({
    width: tableWidth,
    ...(columnWidths ? { columnWidths } : {}),
    borders: {
      top: TABLE_BORDER,
      bottom: TABLE_BORDER,
      left: TABLE_BORDER,
      right: TABLE_BORDER,
      insideHorizontal: TABLE_BORDER,
      insideVertical: TABLE_BORDER,
    },
    rows: [headerRow, ...bodyRows],
  })
}

/** href paths referenced by ![...](href) — workspace-relative or absolute,
 *  in document order (the service resolves + reads them, same discipline as the pptx generators). */
export function mdImagePaths(md: string): Array<{ href: string }> {
  const out: Array<{ href: string }> = []
  const seen = new Set<string>()
  const tokens = marked.lexer(md) as unknown as MarkedToken[]
  const visit = (list: MarkedToken[]): void => {
    for (const t of list) {
      if (t.type === 'image') {
        const href = decodeHref(String(t.raw ?? '').match(/!\[.*?\]\(\s*([^)\s]+)/)?.[1] ?? '').replace(/^['"]|['"]$/g, '')
        if (href && !seen.has(href)) {
          seen.add(href)
          out.push({ href })
        }
      }
      if (t.tokens) visit(t.tokens as unknown as MarkedToken[])
    }
  }
  visit(tokens)
  return out
}

/** 封面页（M3）：固定高度空段做顶部留白（EXACT 行高在 Word 与 docx-preview
 *  都是确定值；Word 对页首段落的 space-before 会吞掉，不能靠 spacing.before），
 *  标题居中 + 副标题 + 作者/日期。物料缺哪个就少哪段。 */
function coverParagraphs(design: DocxFrontmatter, scale: number): Paragraph[] {
  const out: Paragraph[] = []
  out.push(new Paragraph({ spacing: { before: 0, after: 0, line: 3200, lineRule: LineRuleType.EXACT }, children: [] }))
  out.push(
    new Paragraph({
      alignment: design.titleAlign ? ALIGN_OF[design.titleAlign] : AlignmentType.CENTER,
      spacing: { after: design.subtitle ? 240 : 160, ...LINE_TIGHT },
      children: [new TextRun({ text: design.title ?? '', bold: true, color: HEADING_INK, size: Math.round(72 * scale) })],
    }),
  )
  if (design.subtitle) {
    out.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 0, ...LINE_TIGHT },
        children: [new TextRun({ text: design.subtitle, color: '595959', size: Math.round(28 * scale) })],
      }),
    )
  }
  if (design.author) {
    out.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 2000, after: design.date ? 80 : 0, ...LINE_BODY },
        children: [new TextRun({ text: design.author, color: '595959', size: Math.round(24 * scale) })],
      }),
    )
  }
  if (design.date) {
    out.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: design.author ? 0 : 2000, after: 0, ...LINE_BODY },
        children: [new TextRun({ text: design.date, color: '595959', size: Math.round(24 * scale) })],
      }),
    )
  }
  return out
}

interface RenderDocxInput {
  design: DocxFrontmatter
  tokens: MarkedToken[]
  issues: string[]
  footnotes: Map<string, number>
  footnoteTexts: Map<string, string>
}

/** Shared renderer behind BOTH input routes (Markdown + structured blocks).
 *  `images` maps workspace hrefs to resolved bytes; a hit embeds the real
 *  image, a miss keeps the degradation placeholder — the resolver decides,
 *  never the network. `options.fontSize` (磅) sets the document-wide body size;
 *  headings and the code block scale with it (BODY_BASE_PT). */
async function renderDocxBuffer(
  input: RenderDocxInput,
  images?: Map<string, Buffer>,
  options?: { fontSize?: number; charts?: Map<number, Buffer> },
): Promise<Buffer> {
  const fontSize = options?.fontSize
  const scale = fontSize !== undefined ? fontSize / BODY_BASE_PT : 1
  const codeSize = Math.round(CODE_HALF_BASE * scale)
  const { design, tokens, issues, footnotes, footnoteTexts } = input
  const degrade = new Degradations(codeSize)
  // 封面承载 title 后，正文第一个同文 H1 不再重复渲染（双标题去重）。正文
  // 允许以空行开头——首个非 space token 才是候选。
  let bodyTokens = tokens
  const firstContent = tokens.findIndex((t) => t.type !== 'space')
  const first = firstContent >= 0 ? tokens[firstContent] : undefined
  if (
    design.title &&
    first &&
    plainText(first.tokens) === design.title &&
    ((first.type === 'heading' && (first.depth ?? 1) === 1) || first.type === 'title')
  ) {
    bodyTokens = tokens.filter((_, i) => i !== firstContent)
  }
  // 首行/悬挂缩进（P0/P2）：true = 2 字符（旧行为，逐字节不变）；数字 = 字符数；
  // 0/false = 关闭。hanging 与 firstLine 互斥（解析期已保证）。firstLineChars
  // 按百分之一字符计（200 = 2 字符）。
  const indentChars = typeof design.indent === 'number' ? design.indent : design.indent ? 2 : 0
  const hangingChars = design.hangingIndent ?? 0
  const basePt = fontSize ?? BODY_BASE_PT
  const hasIndent = indentChars > 0 || hangingChars > 0 || design.leftIndent !== undefined || design.rightIndent !== undefined
  const paraLine = design.lineSpacing?.twips
  const paraLineRule = design.lineSpacing
    ? design.lineSpacing.rule === 'exact'
      ? LineRuleType.EXACT
      : design.lineSpacing.rule === 'atLeast'
        ? LineRuleType.AT_LEAST
        : LineRuleType.AUTO
    : undefined
  const paraBefore = design.spacingBefore === undefined ? undefined : Math.round(design.spacingBefore * 20)
  const paraAfter = design.spacingAfter === undefined ? undefined : Math.round(design.spacingAfter * 20)
  const paraAlign = design.align ? ALIGN_OF[design.align] : undefined
  // 文本区宽度（P1）：table-widths 的百分比按它归一，与 set_page_setup 的
  // 编辑侧校验共用 shared/office/page-geometry。
  const textWidth = textWidthTwips(
    design.page ?? 'a4',
    design.orientation ?? 'portrait',
    design.margin ? { left: design.margin.left, right: design.margin.right } : undefined,
  )
  const ctx: GenCtx = {
    degrade,
    images,
    codeSize,
    scale,
    textWidth,
    theme: design.accent ? accentTheme(design.accent) : DEFAULT_THEME,
    ...(footnotes.size > 0 ? { footnotes } : {}),
    ...(hasIndent
      ? {
          indent: {
            ...(indentChars > 0
              ? { firstLineTwips: Math.round(indentChars * basePt * 20), firstLineChars: Math.round(indentChars * 100) }
              : {}),
            ...(hangingChars > 0 ? { hangingTwips: Math.round(hangingChars * basePt * 20) } : {}),
            ...(design.leftIndent !== undefined ? { leftTwips: design.leftIndent } : {}),
            ...(design.rightIndent !== undefined ? { rightTwips: design.rightIndent } : {}),
          },
        }
      : {}),
    ...(paraLine !== undefined || paraBefore !== undefined || paraAfter !== undefined || paraAlign !== undefined
      ? {
          para: {
            ...(paraLine !== undefined ? { line: paraLine } : {}),
            ...(paraLineRule !== undefined ? { lineRule: paraLineRule } : {}),
            ...(paraBefore !== undefined ? { before: paraBefore } : {}),
            ...(paraAfter !== undefined ? { after: paraAfter } : {}),
            ...(paraAlign !== undefined ? { align: paraAlign } : {}),
          },
        }
      : {}),
    ...(design.titleAlign ? { titleAlign: ALIGN_OF[design.titleAlign] } : {}),
    ...(options?.charts && options.charts.size > 0 ? { charts: options.charts } : {}),
    ...(design.tableWidths ? { tableWidths: design.tableWidths, tableWidthMismatch: new Set<number>() } : {}),
  }
  const children = blockChildren(bodyTokens, ctx)
  const note = degrade.note()
  if (note) children.push(note)
  // 列数不符的表格保持等宽——逐列说清楚，不静默（P1）。
  if (ctx.tableWidthMismatch && ctx.tableWidthMismatch.size > 0 && design.tableWidths) {
    const cols = [...ctx.tableWidthMismatch].sort((a, b) => a - b)
    issues.push(
      `table-widths 有 ${design.tableWidths.values.length} 个值，与 ${cols.map((n) => `${n} 列`).join(' / ')}的表格不符——该表保持等宽`,
    )
  }
  if (issues.length > 0) {
    children.push(
      new Paragraph({
        spacing: { before: 120 },
        children: [new TextRun({ text: `注：frontmatter ${issues.join('；')}——已忽略对应项。`, italics: true, color: '808080', size: codeSize })],
      }),
    )
  }
  const headingRun = (halfBase: number) => ({
    bold: true,
    color: HEADING_INK,
    size: Math.round(halfBase * scale),
    // P1：标题字体族另声明时只作用于 Heading1–6；缺省（含只给了 font）不写，
    // 字体会沿 docDefaults 继承正文——只改正文时标题自然跟随。
    ...(design.headingFont ? { font: design.headingFont } : {}),
  })
  // keepNext 让标题不会孤悬在页底。标题样式不带下边框（user 2026-12-20 裁定：
  // 导出件里那个浅色「分割线」其实是 H1/H2 样式自带的 w:pBdr 底线，不是正文的
  // markdown hr）。样式对象是整体替换语义——run 必须把 bold/color/size 写全。
  const headingPara = (before: number, after: number) => ({
    keepNext: true,
    keepLines: true,
    spacing: { before, after, ...lineOf(ctx) },
    ...(ctx.para?.align ? { alignment: ctx.para.align } : {}),
  })
  // 文档标题（title 块 / 封面标题）默认居中，仅受 design.titleAlign 与块级
  // align 控制，不跟随 design.align——否则只改正文对齐会把标题一起挪走。
  const titlePara = (before: number, after: number) => ({
    keepNext: true,
    keepLines: true,
    spacing: { before, after, ...lineOf(ctx) },
    alignment: ctx.titleAlign ?? AlignmentType.CENTER,
  })
  // ── 目录（M5）──「目录」标签不用 Heading 样式（否则出现在自己的目录里）；
  // cachedEntries 用自产标题构建，docx-preview（预览与 PDF 同引擎）对空域不
  // 渲染内容，静态条目让预览立即可见；updateFields 让 Word/WPS 打开时刷新页
  // 码——缓存条目没有页码，页码以打开端更新域后为准（双源契约，references 有载）。
  const tocChildren: DocxChild[] = []
  if (design.toc) {
    const depth = Math.min(Math.max(design.tocDepth ?? 3, 1), 3)
    const cachedEntries = bodyTokens
      .filter((t) => t.type === 'heading' && (t.depth ?? 1) <= depth)
      .map((t) => ({ title: plainText(t.tokens), level: Math.min(Math.max(t.depth ?? 1, 1), 6) }))
    tocChildren.push(
      new Paragraph({
        spacing: { after: 240, ...LINE_BODY },
        children: [new TextRun({ text: '目录', bold: true, color: HEADING_INK, size: Math.round(32 * scale) })],
      }),
      new TableOfContents('目录', {
        hyperlink: true,
        headingStyleRange: `1-${depth}`,
        ...(cachedEntries.length > 0 ? { cachedEntries } : {}),
      }),
      new Paragraph({ children: [new PageBreak()] }),
    )
  }
  const bodyChildren: DocxChild[] = [...tocChildren, ...children]
  // ── 封面与分节（M3/M4）──单 section + titlePg（首页不同）+ 封面尾显式分页
  // 符，刻意不用双 section：docx-preview 只在页宽高/方向变化或显式分页符处翻
  // 页，同尺寸 section 边界是连续流（probe 实测封面与目录同页），而「双
  // section + 显式分页符」又会在 Word 里多出一页空白——两条渲染引擎只有这套
  // 组合都对齐。titlePg 让封面页不吃 default 页眉页脚（无 first 引用即空白），
  // 代价是页码从封面起计（正文从第 2 页起），即 Word 内置封面页的标准行为。
  const cover = design.title ? coverParagraphs(design, scale) : null
  const frontChildren: DocxChild[] = cover ? [...cover, new Paragraph({ children: [new PageBreak()] })] : []
  // ── 页眉/页脚/页码（M4）──页码域挂 default 部件，封面页由 titlePg 豁免。
  const headers = design.header
    ? {
        default: new Header({
          children: [
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { after: 0 },
              children: [new TextRun({ text: design.header, color: '808080', size: 18 })],
            }),
          ],
        }),
      }
    : undefined
  const footers =
    design.footer === 'page' || design.footer === 'total'
      ? {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                spacing: { before: 0, after: 0 },
                children: [
                  new TextRun({ text: '第 ', color: '808080', size: 18 }),
                  new TextRun({ children: [PageNumber.CURRENT], color: '808080', size: 18 }),
                  ...(design.footer === 'total'
                    ? [
                        new TextRun({ text: ' 页 共 ', color: '808080', size: 18 }),
                        new TextRun({ children: [PageNumber.TOTAL_PAGES_IN_SECTION], color: '808080', size: 18 }),
                        new TextRun({ text: ' 页', color: '808080', size: 18 }),
                      ]
                    : [new TextRun({ text: ' 页', color: '808080', size: 18 })]),
                ],
              }),
            ],
          }),
        }
      : undefined
  const section: {
    children: DocxChild[]
    headers?: { default: Header; first?: Header }
    footers?: { default: Footer; first?: Footer }
    properties?: ISectionPropertiesOptions
  } = { children: [...frontChildren, ...bodyChildren] }
  // titlePg 的双引擎对齐：真 Word 对「titlePg + 只有 default 引用」让首页空白，
  // docx-preview 却回落到 default（封面照挂页眉页脚）。显式给一个空的 first 部
  // 件后两侧一致——Word 用它（空白），docx-preview 命中 first 不再回落。
  if (headers) section.headers = cover ? { default: headers.default, first: new Header({ children: [new Paragraph({ children: [] })] }) } : headers
  if (footers) section.footers = cover ? { default: footers.default, first: new Footer({ children: [new Paragraph({ children: [] })] }) } : footers
  // 页面设置（P0）：frontmatter 全缺席时 buildPageSetup 返回空对象，section
  // properties 的字节形状与旧版一致（无 page/column 元素）。
  const pageSetup = buildPageSetup(design)
  if (cover || Object.keys(pageSetup).length > 0) section.properties = { ...pageSetup, ...(cover ? { titlePage: true } : {}) }
  const doc = new Document({
    ...(design.toc ? { features: { updateFields: true } } : {}),
    ...(footnotes.size > 0
      ? {
          footnotes: Object.fromEntries(
            [...footnotes.entries()].map(([id, num]) => [
              String(num),
              {
                children: [
                  new Paragraph({
                    spacing: { after: 60, ...LINE_TIGHT },
                    children: [new TextRun({ text: footnoteTexts.get(id) ?? '' })],
                  }),
                ],
              },
            ]),
          ),
        }
      : {}),
    styles: {
      // 引用块的段落样式：不声明任何属性，只提供 HTML 侧的选择器锚点
      // （docx-preview 把 w:pStyle 落成 `.<class>_PulseMindQuote`，CSS 用它补
      // 内边距，见 shared/preview/docx-quote.ts 的文件头）。刻意不写 basedOn：
      // docx 库的出厂样式表里没有 Normal，指向它会悬空。
      paragraphStyles: [
        { id: DOCX_QUOTE_STYLE, name: 'PulseMind Quote', quickFormat: true },
        // 引用块内的列表项：同样只当 HTML 侧锚点（挂悬挂缩进的那条 CSS）。
        { id: DOCX_QUOTE_LIST_STYLE, name: 'PulseMind Quote List', quickFormat: true },
      ],
      default: {
        document: { run: { font: design.font ?? BODY_FONT, size: Math.round((fontSize ?? BODY_BASE_PT) * 2) } },
        title: { run: headingRun(HEADING_HALF_BASE[0]), paragraph: titlePara(400, 160) },
        heading1: { run: headingRun(HEADING_HALF_BASE[0]), paragraph: headingPara(400, 160) },
        heading2: { run: headingRun(HEADING_HALF_BASE[1]), paragraph: headingPara(360, 120) },
        heading3: { run: headingRun(HEADING_HALF_BASE[2]), paragraph: headingPara(280, 100) },
        heading4: { run: headingRun(HEADING_HALF_BASE[3]), paragraph: headingPara(240, 80) },
        heading5: { run: headingRun(HEADING_HALF_BASE[4]), paragraph: headingPara(240, 80) },
        heading6: { run: headingRun(HEADING_HALF_BASE[5]), paragraph: headingPara(240, 80) },
      },
    },
    numbering: {
      config: [
        {
          reference: NUMBERING_REFERENCE,
          levels: [0, 1, 2].map((level) => ({
            level,
            format: LevelFormat.DECIMAL,
            text: `%${level + 1}.`,
            alignment: AlignmentType.START,
          })),
        },
        {
          reference: BULLET_REFERENCE,
          levels: [0, 1, 2].map((level) => ({
            level,
            format: LevelFormat.BULLET,
            text: BULLET_GLYPHS[level],
            alignment: AlignmentType.START,
          })),
        },
      ],
    },
    sections: [section],
  })
  return Buffer.from(await Packer.toBuffer(doc))
}

/** Markdown string → a real .docx buffer. frontmatter（PLAN-docx-native-styles）
 *  在 lexer 之前剥出文档级设计；无 frontmatter 的输入逐字节走旧形状（单一
 *  section、无页眉页脚部件、无 updateFields）。 */
export async function markdownToDocxBuffer(
  md: string,
  images?: Map<string, Buffer>,
  options?: { fontSize?: number; charts?: Map<number, Buffer> },
): Promise<Buffer> {
  const { design, body, issues } = parseDocxFrontmatter(md)
  const scanned = scanFootnotes(body)
  const tokens = marked.lexer(scanned.body) as unknown as MarkedToken[]
  return renderDocxBuffer(
    {
      design,
      tokens,
      issues,
      footnotes: scanned.footnotes,
      footnoteTexts: scanned.texts,
    },
    images,
    options,
  )
}

/** Structured `{ blocks, design }` input → .docx buffer. Validates first (a
 *  bad object throws before any rendering), then runs the exact same renderer
 *  as Markdown — same styles, page setup, TOC, cover, footnotes, charts. */
export async function structuredToDocxBuffer(
  input: unknown,
  images?: Map<string, Buffer>,
  options?: { fontSize?: number; charts?: Map<number, Buffer> },
): Promise<Buffer> {
  const parsed = normalizeStructuredDocx(input)
  return renderDocxBuffer(
    {
      design: parsed.design,
      tokens: parsed.tokens as unknown as MarkedToken[],
      issues: parsed.issues,
      footnotes: parsed.footnotes,
      footnoteTexts: parsed.footnoteTexts,
    },
    images,
    options,
  )
}
