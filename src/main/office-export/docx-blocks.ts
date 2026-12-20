// ── Structured docx input → renderer tokens ──
// `office_export` accepts `blocks` + optional `design` (no Markdown syntax to
// write). This module validates that object model and translates it into the
// SAME marked-token shapes md-to-docx's renderer already understands, so both
// generation routes share one style system, one table/list/quote renderer and
// one design table. No marked/docx imports here — pure validation + mapping.

import { parseLineSpacing } from '../../shared/office/line-spacing'
import { parseLengthTwips, parseMargin, type DocxPageSize } from '../../shared/office/page-geometry'
import { parseFontSet } from '../../shared/office/font-family'
import { parseTableWidths } from '../../shared/office/table-widths'
import type { DocxFrontmatter } from './md-to-docx'
import type { DocxBlockAlign } from '../../shared/office/docx-blocks'

const ALIGN_KEYS: readonly DocxBlockAlign[] = ['left', 'center', 'right', 'justify']
const PAGE_SIZE_KEYS: readonly DocxPageSize[] = ['a4', 'a5', 'letter', 'legal']
const FOOTER_LEVELS = ['page', 'total', 'off'] as const

export interface NormalizedStructuredDocx {
  design: DocxFrontmatter
  /** Token stream in the shape blockChildren/inlineRuns consume. */
  tokens: unknown[]
  issues: string[]
  footnotes: Map<string, number>
  footnoteTexts: Map<string, string>
  imageSources: string[]
  chartSpecs: unknown[]
}

interface ParseState {
  errors: string[]
  footnotes: Map<string, number>
  footnoteTexts: Map<string, string>
  imageSources: string[]
  chartSpecs: unknown[]
}

type Plain = Record<string, unknown>
const isPlain = (v: unknown): v is Plain => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Split a literal string into text runs with explicit line-break tokens —
 *  no Markdown parsing: `#`, `---`, `**` stay literal characters. */
function stringTokens(s: string): Plain[] {
  const parts = s.split('\n')
  const out: Plain[] = []
  parts.forEach((part, i) => {
    if (i > 0) out.push({ type: 'br' })
    if (part !== '') out.push({ type: 'text', text: part })
  })
  return out
}

function wrapStyle(tokens: Plain[], style: { bold: boolean; italics: boolean; strike: boolean }): Plain[] {
  let out = tokens
  if (style.strike) out = [{ type: 'del', tokens: out }]
  if (style.italics) out = [{ type: 'em', tokens: out }]
  if (style.bold) out = [{ type: 'strong', tokens: out }]
  return out
}

function parseRich(raw: unknown, path: string, state: ParseState): Plain[] {
  if (raw === undefined || raw === null) return []
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    return stringTokens(String(raw))
  }
  if (!Array.isArray(raw)) {
    state.errors.push(`${path}: 需是字符串或行内 span 数组`)
    return []
  }
  const out: Plain[] = []
  raw.forEach((span, i) => {
    const sp = `${path}[${i}]`
    if (!isPlain(span)) {
      state.errors.push(`${sp}: 需是对象（{ text, bold?, italic?, code?, link?, footnote? }）`)
      return
    }
    let text = ''
    if (span.text !== undefined && span.text !== null) {
      if (typeof span.text !== 'string' && typeof span.text !== 'number') {
        state.errors.push(`${sp}.text: 需是字符串`)
      } else text = String(span.text)
    }
    if (span.bold !== undefined && typeof span.bold !== 'boolean') state.errors.push(`${sp}.bold: 需是布尔值`)
    if (span.italic !== undefined && typeof span.italic !== 'boolean') state.errors.push(`${sp}.italic: 需是布尔值`)
    if (span.italics !== undefined && typeof span.italics !== 'boolean') state.errors.push(`${sp}.italics: 需是布尔值`)
    if (span.strike !== undefined && typeof span.strike !== 'boolean') state.errors.push(`${sp}.strike: 需是布尔值`)
    if (span.code !== undefined && typeof span.code !== 'boolean') state.errors.push(`${sp}.code: 需是布尔值`)
    let link: string | undefined
    if (span.link !== undefined && span.link !== null) {
      if (typeof span.link !== 'string' || span.link.trim() === '') state.errors.push(`${sp}.link: 需是非空字符串`)
      else link = span.link.trim()
    }
    const style = {
      bold: span.bold === true,
      italics: span.italics === true || span.italic === true,
      strike: span.strike === true,
    }
    let base: Plain[]
    if (span.code === true) {
      base = stringTokens(text).map((t) => (t.type === 'text' ? { type: 'codespan', text: t.text } : t))
    } else {
      base = stringTokens(text)
    }
    if (link) base = [{ type: 'link', href: link, raw: `[${text}](${link})`, tokens: base }]
    out.push(...wrapStyle(base, style))
    if (span.footnote !== undefined && span.footnote !== null) {
      if (typeof span.footnote !== 'string' || span.footnote.trim() === '') {
        state.errors.push(`${sp}.footnote: 需是非空字符串`)
      } else {
        const id = `sf${state.footnoteTexts.size + 1}`
        state.footnoteTexts.set(id, span.footnote)
        state.footnotes.set(id, state.footnotes.size + 1)
        out.push({ type: 'footnoteRef', id })
      }
    }
  })
  return out
}

function parseAlign(raw: unknown, path: string, state: ParseState): DocxBlockAlign | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || !(ALIGN_KEYS as readonly string[]).includes(raw)) {
    state.errors.push(`${path}: 需是 ${ALIGN_KEYS.join(' / ')} 之一`)
    return undefined
  }
  return raw as DocxBlockAlign
}

function parsePositiveNumber(raw: unknown, path: string, state: ParseState): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    state.errors.push(`${path}: 需是正数`)
    return undefined
  }
  return raw
}

function parseBlocks(rawBlocks: unknown, path: string, state: ParseState): Plain[] {
  if (!Array.isArray(rawBlocks)) {
    state.errors.push(`${path}: 需是块数组`)
    return []
  }
  const out: Plain[] = []
  rawBlocks.forEach((block, i) => {
    const bp = `${path}[${i}]`
    if (!isPlain(block)) {
      state.errors.push(`${bp}: 需是对象（至少带 type 字段）`)
      return
    }
    const type = block.type
    if (typeof type !== 'string') {
      state.errors.push(`${bp}.type: 必须是字符串块类型`)
      return
    }
    switch (type) {
      case 'title': {
        if (block.text === undefined) state.errors.push(`${bp}: title 缺少 text`)
        const align = parseAlign(block.align, `${bp}.align`, state)
        out.push({
          type: 'title',
          tokens: parseRich(block.text, `${bp}.text`, state),
          ...(align ? { align } : {}),
        })
        break
      }
      case 'heading': {
        const level = block.level
        if (typeof level !== 'number' || !Number.isInteger(level) || level < 1 || level > 6) {
          state.errors.push(`${bp}.level: 需是 1–6 的整数`)
        }
        if (block.text === undefined) state.errors.push(`${bp}: heading 缺少 text`)
        const align = parseAlign(block.align, `${bp}.align`, state)
        out.push({
          type: 'heading',
          depth: typeof level === 'number' && level >= 1 && level <= 6 ? level : 1,
          tokens: parseRich(block.text, `${bp}.text`, state),
          ...(align ? { align } : {}),
        })
        break
      }
      case 'paragraph': {
        if (block.text === undefined) state.errors.push(`${bp}: paragraph 缺少 text`)
        const align = parseAlign(block.align, `${bp}.align`, state)
        out.push({
          type: 'paragraph',
          tokens: parseRich(block.text, `${bp}.text`, state),
          ...(align ? { align } : {}),
        })
        break
      }
      case 'list': {
        if (block.ordered !== undefined && typeof block.ordered !== 'boolean') {
          state.errors.push(`${bp}.ordered: 需是布尔值`)
        }
        if (!Array.isArray(block.items)) {
          state.errors.push(`${bp}.items: 需是数组（每项是文本或 { text, children? }）`)
          break
        }
        const items: Plain[] = []
        block.items.forEach((item, j) => {
          const ip = `${bp}.items[${j}]`
          if (isPlain(item)) {
            const textTokens = item.text !== undefined ? parseRich(item.text, `${ip}.text`, state) : []
            let childTokens: Plain[] = []
            if (item.children !== undefined) {
              if (!Array.isArray(item.children)) state.errors.push(`${ip}.children: 需是块数组`)
              else childTokens = parseBlocks(item.children, `${ip}.children`, state)
            }
            items.push({ tokens: [...textTokens, ...childTokens] })
          } else {
            items.push({ tokens: parseRich(item, ip, state) })
          }
        })
        out.push({ type: 'list', ordered: block.ordered === true, items })
        break
      }
      case 'table': {
        if (!Array.isArray(block.rows)) {
          state.errors.push(`${bp}.rows: 需是二维数组（每行是单元格数组）`)
          break
        }
        const rawRows: Array<{ cells: unknown[]; index: number }> = []
        block.rows.forEach((row, r) => {
          const rp = `${bp}.rows[${r}]`
          if (!Array.isArray(row)) {
            state.errors.push(`${rp}: 需是单元格数组`)
            return
          }
          rawRows.push({ cells: row, index: r })
        })
        let headerRaw: unknown[] | undefined
        let bodyRows = rawRows
        if (block.header !== undefined) {
          if (!Array.isArray(block.header)) {
            state.errors.push(`${bp}.header: 需是单元格数组`)
            break
          }
          headerRaw = block.header
        } else if (rawRows.length > 0) {
          headerRaw = rawRows[0].cells
          bodyRows = rawRows.slice(1)
        }
        if (!headerRaw || headerRaw.length === 0) {
          state.errors.push(`${bp}: 表格需要 header 或至少一行 rows，且列数 ≥ 1`)
          break
        }
        const header = headerRaw.map((cell, c) => ({ tokens: parseRich(cell, `${bp}.header[${c}]`, state) }))
        const rows = bodyRows.map(({ cells, index }) => {
          if (cells.length !== header.length) {
            state.errors.push(`${bp}.rows[${index}]: 列数 ${cells.length} 与表头 ${header.length} 不一致`)
          }
          return cells.map((cell, c) => ({ tokens: parseRich(cell, `${bp}.rows[${index}][${c}]`, state) }))
        })
        out.push({ type: 'table', header, rows })
        break
      }
      case 'blockquote': {
        const hasBlocks = block.blocks !== undefined
        const hasText = block.text !== undefined
        if (hasBlocks && hasText) {
          state.errors.push(`${bp}: blockquote 的 blocks 与 text 二选一`)
          break
        }
        if (!hasBlocks && !hasText) {
          state.errors.push(`${bp}: blockquote 需要 blocks 或 text`)
          break
        }
        const tokens = hasBlocks
          ? parseBlocks(block.blocks, `${bp}.blocks`, state)
          : [{ type: 'paragraph', tokens: parseRich(block.text, `${bp}.text`, state) }]
        out.push({ type: 'blockquote', tokens })
        break
      }
      case 'code': {
        if (typeof block.text !== 'string') {
          state.errors.push(`${bp}.text: code 需要字符串 text`)
          break
        }
        if (block.language !== undefined && typeof block.language !== 'string') {
          state.errors.push(`${bp}.language: 需是字符串`)
        }
        out.push({ type: 'code', text: block.text, lang: typeof block.language === 'string' ? block.language : '' })
        break
      }
      case 'chart': {
        if (!isPlain(block.data)) {
          state.errors.push(`${bp}.data: chart 需要 JSON 对象（type/categories/series，同 data-chart 方言）`)
          break
        }
        let text: string
        try {
          text = JSON.stringify(block.data)
        } catch (err) {
          state.errors.push(`${bp}.data: 无法序列化为 JSON（${err instanceof Error ? err.message : String(err)}）`)
          break
        }
        state.chartSpecs.push(block.data)
        out.push({ type: 'code', lang: 'chart', text, chartIndex: state.chartSpecs.length - 1 })
        break
      }
      case 'image':
      case 'imageBlock': {
        if (typeof block.src !== 'string' || block.src.trim() === '') {
          state.errors.push(`${bp}.src: image 需要非空工作区图片路径`)
          break
        }
        if (block.alt !== undefined && typeof block.alt !== 'string') state.errors.push(`${bp}.alt: 需是字符串`)
        const width = parsePositiveNumber(block.width, `${bp}.width`, state)
        const height = parsePositiveNumber(block.height, `${bp}.height`, state)
        const align = parseAlign(block.align, `${bp}.align`, state)
        state.imageSources.push(block.src.trim())
        out.push({
          type: 'imageBlock',
          src: block.src.trim(),
          ...(typeof block.alt === 'string' ? { alt: block.alt } : {}),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(align ? { align } : {}),
        })
        break
      }
      case 'divider':
      case 'hr':
        out.push({ type: 'hr' })
        break
      case 'pageBreak':
        out.push({ type: 'pageBreak' })
        break
      default:
        state.errors.push(
          `${bp}.type: 未知的块类型「${type}」（支持 title / heading / paragraph / list / table / blockquote / code / chart / image / divider / pageBreak）`,
        )
    }
  })
  return out
}

/** camelCase first, kebab-case alias second. */
function pick(raw: Plain, camel: string, kebab?: string): unknown {
  if (raw[camel] !== undefined) return raw[camel]
  if (kebab && raw[kebab] !== undefined) return raw[kebab]
  return undefined
}

const DESIGN_KEYS = new Set([
  'title', 'subtitle', 'author', 'date', 'toc', 'tocDepth', 'toc-depth', 'header', 'footer',
  'indent', 'hangingIndent', 'hanging-indent', 'leftIndent', 'left-indent', 'rightIndent', 'right-indent',
  'accent', 'lineSpacing', 'line-spacing', 'spacingBefore', 'spacing-before', 'spacingAfter', 'spacing-after',
  'align', 'titleAlign', 'title-align', 'page', 'orientation', 'margin', 'columns', 'font', 'headingFont', 'heading-font',
  'tableWidths', 'table-widths',
])

function normalizeDesignObject(raw: unknown, errors: string[]): DocxFrontmatter {
  const design: DocxFrontmatter = {}
  if (raw === undefined || raw === null) return design
  if (!isPlain(raw)) {
    errors.push('design: 需是对象（文档级设计，键同 frontmatter）')
    return design
  }
  for (const key of Object.keys(raw)) {
    if (!DESIGN_KEYS.has(key)) errors.push(`design.${key}: 未识别的键`)
  }
  const strField = (camel: string, kebab?: string): string | undefined => {
    const v = pick(raw, camel, kebab)
    if (v === undefined) return undefined
    if (typeof v !== 'string') {
      errors.push(`design.${camel}: 需是字符串`)
      return undefined
    }
    const trimmed = v.trim()
    return trimmed === '' ? undefined : trimmed
  }
  for (const [camel, kebab] of [
    ['title', undefined], ['subtitle', undefined], ['author', undefined], ['date', undefined], ['header', undefined],
  ] as const) {
    const v = strField(camel, kebab)
    if (v !== undefined) (design as Record<string, unknown>)[camel] = v
  }
  const toc = pick(raw, 'toc')
  if (toc !== undefined) {
    if (typeof toc !== 'boolean') errors.push('design.toc: 需是 true/false')
    else design.toc = toc
  }
  const tocDepth = pick(raw, 'tocDepth', 'toc-depth')
  if (tocDepth !== undefined) {
    if (typeof tocDepth !== 'number' || !Number.isInteger(tocDepth) || tocDepth < 1 || tocDepth > 3) {
      errors.push('design.tocDepth: 需是 1–3 的整数')
    } else design.tocDepth = tocDepth
  }
  const footer = pick(raw, 'footer')
  if (footer !== undefined) {
    if (typeof footer !== 'string' || !(FOOTER_LEVELS as readonly string[]).includes(footer)) {
      errors.push(`design.footer: 需是 ${FOOTER_LEVELS.join(' / ')} 之一`)
    } else design.footer = footer as DocxFrontmatter['footer']
  }
  const hangingRaw = pick(raw, 'hangingIndent', 'hanging-indent')
  let hanging: number | undefined
  if (hangingRaw !== undefined) {
    if (typeof hangingRaw !== 'number' || !Number.isFinite(hangingRaw) || hangingRaw < 0 || hangingRaw > 8) {
      errors.push('design.hangingIndent: 需是 0–8 的字符数')
    } else if (hangingRaw > 0) hanging = hangingRaw
  }
  const indentRaw = pick(raw, 'indent')
  if (indentRaw !== undefined) {
    if (typeof indentRaw === 'boolean') {
      if (indentRaw && hanging !== undefined) errors.push('design.indent 与 design.hangingIndent 只能二选一')
      else design.indent = indentRaw
    } else if (typeof indentRaw === 'number' && Number.isFinite(indentRaw) && indentRaw >= 0 && indentRaw <= 8) {
      if (indentRaw > 0 && hanging !== undefined) errors.push('design.indent 与 design.hangingIndent 只能二选一')
      else design.indent = indentRaw
    } else {
      errors.push('design.indent: 需是 true/false 或 0–8 的字符数')
    }
  }
  if (hanging !== undefined && design.indent === undefined) design.hangingIndent = hanging
  for (const [camel, kebab, field] of [
    ['leftIndent', 'left-indent', 'leftIndent'],
    ['rightIndent', 'right-indent', 'rightIndent'],
  ] as const) {
    const v = pick(raw, camel, kebab)
    if (v === undefined) continue
    if (typeof v !== 'string' && typeof v !== 'number') {
      errors.push(`design.${camel}: 需是尺寸（如 2cm / 28pt / 0.3in）`)
      continue
    }
    const twips = parseLengthTwips(v)
    if (twips === null) errors.push(`design.${camel}: 需是尺寸（如 2cm / 28pt / 0.3in），收到「${v}」`)
    else (design as Record<string, unknown>)[field] = twips
  }
  const accent = pick(raw, 'accent')
  if (accent !== undefined) {
    if (typeof accent !== 'string' || !/^#?[0-9a-fA-F]{6}$/.test(accent.trim())) {
      errors.push(`design.accent: 需是 #RRGGBB，收到「${accent}」`)
    } else design.accent = accent.trim().replace('#', '').toUpperCase()
  }
  const lineSpacing = pick(raw, 'lineSpacing', 'line-spacing')
  if (lineSpacing !== undefined) {
    const spec = parseLineSpacing(lineSpacing)
    if (!spec) errors.push(`design.lineSpacing: 需是 0.5–5 的倍数、或带单位的固定值（如 28pt / >=20pt），收到「${lineSpacing}」`)
    else design.lineSpacing = spec
  }
  for (const [camel, kebab, field] of [
    ['spacingBefore', 'spacing-before', 'spacingBefore'],
    ['spacingAfter', 'spacing-after', 'spacingAfter'],
  ] as const) {
    const v = pick(raw, camel, kebab)
    if (v === undefined) continue
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 200) {
      errors.push(`design.${camel}: 需是 0–200 的磅值`)
    } else (design as Record<string, unknown>)[field] = v
  }
  const align = parseAlign(pick(raw, 'align'), 'design.align', { errors } as ParseState)
  if (align) design.align = align
  const titleAlign = parseAlign(pick(raw, 'titleAlign', 'title-align'), 'design.titleAlign', { errors } as ParseState)
  if (titleAlign) design.titleAlign = titleAlign
  const page = pick(raw, 'page')
  if (page !== undefined) {
    if (typeof page !== 'string' || !(PAGE_SIZE_KEYS as readonly string[]).includes(page.toLowerCase())) {
      errors.push(`design.page: 需是 ${PAGE_SIZE_KEYS.join(' / ')} 之一`)
    } else design.page = page.toLowerCase() as DocxPageSize
  }
  const orientation = pick(raw, 'orientation')
  if (orientation !== undefined) {
    if (orientation !== 'portrait' && orientation !== 'landscape') errors.push('design.orientation: 需是 portrait / landscape')
    else design.orientation = orientation
  }
  const margin = pick(raw, 'margin')
  if (margin !== undefined) {
    if (typeof margin !== 'string' && typeof margin !== 'number') errors.push('design.margin: 需是尺寸字符串（如 2.5cm 或 2.5cm, 2cm, 2.5cm, 2cm）')
    else {
      const parsed = parseMargin(String(margin))
      if (!parsed) errors.push(`design.margin: 需是 1 或 4 个尺寸（如 2.5cm 或 2.5cm, 2cm, 2.5cm, 2cm），收到「${margin}」`)
      else design.margin = parsed
    }
  }
  const columns = pick(raw, 'columns')
  if (columns !== undefined) {
    if (typeof columns !== 'number' || !Number.isInteger(columns) || columns < 1 || columns > 3) {
      errors.push('design.columns: 需是 1–3 的整数')
    } else if (columns > 1) design.columns = columns
  }
  for (const [camel, kebab, field] of [
    ['font', undefined, 'font'],
    ['headingFont', 'heading-font', 'headingFont'],
  ] as const) {
    const v = pick(raw, camel, kebab)
    if (v === undefined) continue
    if (typeof v !== 'string') {
      errors.push(`design.${camel}: 需是字体名或「西文 | 中文」两段写法`)
      continue
    }
    const set = parseFontSet(v)
    if (!set) errors.push(`design.${camel}: 需是字体名或「西文 | 中文」两段写法，收到「${v}」`)
    else (design as Record<string, unknown>)[field] = set
  }
  const tableWidths = pick(raw, 'tableWidths', 'table-widths')
  if (tableWidths !== undefined) {
    if (typeof tableWidths !== 'string') errors.push('design.tableWidths: 需是列宽字符串（如 20%, 30%, 50% 或 2cm, 4cm, 3cm）')
    else {
      const spec = parseTableWidths(tableWidths)
      if (!spec) errors.push(`design.tableWidths: 需是 1–6 个列宽（如 20%, 30%, 50% 或 2cm, 4cm, 3cm），收到「${tableWidths}」`)
      else design.tableWidths = spec
    }
  }
  return design
}

/** Validate + normalize `{ blocks, design }`. Throws an Error whose message
 *  lists EVERY validation problem (model-readable; service refuses the call
 *  before any bytes are built/written). */
export function normalizeStructuredDocx(input: unknown): NormalizedStructuredDocx {
  const errors: string[] = []
  if (!isPlain(input)) throw new Error('结构化文档需是对象：{ blocks: [...], design?: {...} }')
  if (!Array.isArray(input.blocks)) throw new Error('blocks: 需是块数组')
  if (input.blocks.length === 0) errors.push('blocks: 不能为空数组')
  const design = normalizeDesignObject(input.design, errors)
  const state: ParseState = {
    errors,
    footnotes: new Map(),
    footnoteTexts: new Map(),
    imageSources: [],
    chartSpecs: [],
  }
  const tokens = parseBlocks(input.blocks, 'blocks', state)
  if (errors.length > 0) throw new Error(`结构化文档校验未通过：\n${errors.join('\n')}`)
  return {
    design,
    tokens,
    issues: [],
    footnotes: state.footnotes,
    footnoteTexts: state.footnoteTexts,
    imageSources: state.imageSources,
    chartSpecs: state.chartSpecs,
  }
}
