// ── styles.xml editors (P3: set_default_font / set_style) ──
// The document.xml ops cannot reach style definitions: `set_paragraph_style`
// only references an existing styleId, and the default font lives in
// docDefaults. These two ops edit the styles part itself, which makes
// styles.xml an EDITED part in package.ts — gate① skips it and gate②
// re-tokenizes it, same contract as document.xml.
//
// All arithmetic (font grammar, line spacing, indents) is shared with the
// document-side editors through ops.ts, so a style and a directly formatted
// paragraph cannot drift apart.

import { escapeXmlText, parseXml, splice, type XmlElementNode } from './xml-splice'
import {
  buildParagraphFormatWanted,
  buildRpr,
  buildRunWants,
  directChild,
  rebuildChildren,
  PPR_ORDER,
  type DocxOp,
  type OpResult,
  type WantedEl,
} from './ops'

/** CT_Style child order (OOXML 17.7.4.17). */
const STYLE_ORDER = [
  'w:name', 'w:aliases', 'w:basedOn', 'w:next', 'w:link', 'w:autoRedefine', 'w:hidden',
  'w:uiPriority', 'w:semiHidden', 'w:unhideWhenUsed', 'w:qFormat', 'w:locked', 'w:personal',
  'w:personalCompose', 'w:personalReply', 'w:rsid', 'w:pPr', 'w:rPr', 'w:tblPr', 'w:trPr',
  'w:tcPr', 'w:tblStylePr',
]

export type StyleOp = Extract<DocxOp, { op: 'set_default_font' | 'set_style' }>

export const STYLE_OP_NAMES: ReadonlySet<string> = new Set(['set_default_font', 'set_style'])

export function isStyleOp(op: { op: string }): op is StyleOp {
  return STYLE_OP_NAMES.has(op.op)
}

/** Attribute-safe escaping (escapeXmlText leaves quotes alone). */
function attr(value: string): string {
  return escapeXmlText(value).replace(/"/g, '&quot;')
}

function stylesRoot(xml: string): XmlElementNode {
  const { root } = parseXml(xml)
  const styles = root.children.find((c) => c.kind === 'element' && c.name === 'w:styles') as
    | XmlElementNode
    | undefined
  if (!styles) throw new Error('包内缺少 word/styles.xml 的 w:styles 根——无法修改样式表')
  return styles
}

function innerOf(xml: string, el: XmlElementNode | undefined): string | null {
  if (!el || !el.endTag) return null
  return xml.slice(el.startTagEnd, el.endTag.start)
}

/** Run formatting for a style-facing op. `buildRunWants` writes `w:sz`; the
 *  complex-script size must move with it or a style mixes 12pt latin with the
 *  inherited 11pt east-asian/complex size. */
function runWantsFor(op: { font?: string; font_size?: number; bold?: boolean; italic?: boolean; underline?: boolean; color?: string }, label: string) {
  const wants = buildRunWants(op, label)
  if (op.font_size !== undefined) {
    wants.push({ name: 'w:szCs', xml: `<w:szCs w:val="${Math.round(op.font_size * 2)}"/>` })
  }
  return wants
}

/** docDefaults/rPrDefault/rPr — create whichever level is missing. */
function applyDefaultFont(xml: string, op: Extract<DocxOp, { op: 'set_default_font' }>): { xml: string; detail: string } {
  const styles = stylesRoot(xml)
  const docDefaults = directChild(styles, 'w:docDefaults')
  const rPrDefault = docDefaults ? directChild(docDefaults, 'w:rPrDefault') : undefined
  const rPr = rPrDefault ? directChild(rPrDefault, 'w:rPr') : undefined
  const wants = runWantsFor({ font: op.font, font_size: op.font_size }, 'set_default_font')
  const built = buildRpr(innerOf(xml, rPr), wants)
  let next: string
  if (rPr) {
    next = splice(xml, [{ start: rPr.start, end: rPr.end, text: built }])
  } else if (rPrDefault) {
    next = splice(xml, [{ start: rPrDefault.startTagEnd, end: rPrDefault.startTagEnd, text: built }])
  } else if (docDefaults) {
    next = splice(xml, [
      { start: docDefaults.startTagEnd, end: docDefaults.startTagEnd, text: `<w:rPrDefault>${built}</w:rPrDefault>` },
    ])
  } else {
    next = splice(xml, [
      {
        start: styles.startTagEnd,
        end: styles.startTagEnd,
        text: `<w:docDefaults><w:rPrDefault>${built}</w:rPrDefault></w:docDefaults>`,
      },
    ])
  }
  return { xml: next, detail: `文档默认字体 → ${op.font}${op.font_size !== undefined ? `、字号 ${op.font_size}磅` : ''}` }
}

function runBits(op: Extract<DocxOp, { op: 'set_style' }>): string[] {
  const bits: string[] = []
  if (op.font !== undefined) bits.push(`字体 ${op.font}`)
  if (op.font_size !== undefined) bits.push(`字号 ${op.font_size}磅`)
  if (op.bold === true) bits.push('加粗')
  if (op.italic === true) bits.push('斜体')
  if (op.underline === true) bits.push('下划线')
  if (op.color !== undefined) bits.push(`颜色 ${op.color}`)
  return bits
}

function applyStyle(xml: string, op: Extract<DocxOp, { op: 'set_style' }>): { xml: string; detail: string } {
  const styles = stylesRoot(xml)
  const id = op.style_id.trim()
  if (!id) throw new Error('set_style: style_id 不能为空')
  if (id.length > 64) throw new Error('set_style: style_id 最长 64 字符')
  const name = op.name?.trim() || id
  if (name.length > 128) throw new Error('set_style: name 最长 128 字符')

  const runWants = runWantsFor(op, 'set_style')
  const basePt = op.font_size ?? 11
  const existing = styles.children.find(
    (c) => c.kind === 'element' && c.name === 'w:style' && c.attrs.get('w:styleId')?.rawValue === id,
  ) as XmlElementNode | undefined
  const pPr = existing ? directChild(existing, 'w:pPr') : undefined
  const para = buildParagraphFormatWanted(op, pPr, basePt, 'set_style')
  const bits = [...runBits(op), ...para.bits]
  if (runWants.length === 0 && para.wanted.length === 0 && !op.name && !op.based_on) {
    throw new Error(
      'set_style: 没有给出任何样式属性（name / based_on / font / font_size / bold / italic / underline / color / line_spacing / spacing_before / spacing_after / align / first_line_chars / hanging_chars / left_indent / right_indent）',
    )
  }

  const rPrEl = existing ? directChild(existing, 'w:rPr') : undefined
  const rPrXml = runWants.length > 0 ? buildRpr(innerOf(xml, rPrEl), runWants) : null
  const pPrXml =
    para.wanted.length > 0
      ? `<w:pPr>${pPr ? rebuildChildren(xml.slice(pPr.start, pPr.end), para.wanted, PPR_ORDER) : para.wanted.map((w) => w.xml).join('')}</w:pPr>`
      : null

  if (existing) {
    const wanted: WantedEl[] = []
    // Only write w:name/w:basedOn when the caller asked — an update of a
    // built-in style must not rename it implicitly.
    if (op.name !== undefined) wanted.push({ name: 'w:name', xml: `<w:name w:val="${attr(name)}"/>` })
    if (op.based_on !== undefined) wanted.push({ name: 'w:basedOn', xml: `<w:basedOn w:val="${attr(op.based_on)}"/>` })
    if (pPrXml) wanted.push({ name: 'w:pPr', xml: pPrXml })
    if (rPrXml) wanted.push({ name: 'w:rPr', xml: rPrXml })
    const rebuilt = rebuildChildren(xml.slice(existing.start, existing.end), wanted, STYLE_ORDER)
    // rebuildChildren returns the INNER markup — keep the existing start/end
    // tags (and their attributes) by splicing inside them.
    let next: string
    if (existing.endTag) {
      next = splice(xml, [{ start: existing.startTagEnd, end: existing.endTag.start, text: rebuilt }])
    } else {
      const openTag = xml.slice(existing.start, existing.startTagEnd)
      const reopened = openTag.endsWith('/>') ? `${openTag.slice(0, -2)}>` : openTag
      next = splice(xml, [{ start: existing.start, end: existing.end, text: `${reopened}${rebuilt}</w:style>` }])
    }
    return {
      xml: next,
      detail: `样式 ${id} 已更新${bits.length > 0 ? `（${bits.join('、')}）` : ''}`,
    }
  }

  const created = [
    `<w:style w:type="paragraph" w:customStyle="1" w:styleId="${attr(id)}">`,
    `<w:name w:val="${attr(name)}"/>`,
    ...(op.based_on !== undefined ? [`<w:basedOn w:val="${attr(op.based_on)}"/>`] : []),
    ...(pPrXml ? [pPrXml] : []),
    ...(rPrXml ? [rPrXml] : []),
    '</w:style>',
  ].join('')
  const at = styles.endTag ? styles.endTag.start : styles.end
  return {
    xml: splice(xml, [{ start: at, end: at, text: created }]),
    detail: `样式 ${id} 已新建${bits.length > 0 ? `（${bits.join('、')}）` : ''}`,
  }
}

export interface StyleOpEntry {
  op: StyleOp
  /** Original position in the submitted batch — results carry it back. */
  index: number
}

/** Apply style ops in order. On the first failure the remaining ops are
 *  reported as skipped (the batch is refused anyway; see package.ts). */
export function applyStyleOps(xml: string, entries: StyleOpEntry[]): { xml: string; results: OpResult[] } {
  let current = xml
  const results: OpResult[] = []
  let failed = false
  for (const { op, index } of entries) {
    if (failed) {
      results.push({ index, op: op.op, ok: false, preflight: 'skip', detail: '前一个 op 失败，已跳过' })
      continue
    }
    try {
      const applied = op.op === 'set_default_font' ? applyDefaultFont(current, op) : applyStyle(current, op)
      current = applied.xml
      results.push({ index, op: op.op, ok: true, detail: applied.detail })
    } catch (err) {
      failed = true
      results.push({ index, op: op.op, ok: false, detail: err instanceof Error ? err.message : String(err) })
    }
  }
  return { xml: current, results }
}
