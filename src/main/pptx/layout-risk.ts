// ── pptx layout-risk estimator (2026-12-19) ──
// Text boxes do not reflow: a much longer replacement can silently overflow
// its shape in edit context where nobody looks at the rendered slide. This is
// a purely geometric ESTIMATE (box xfrm + a:bodyPr insets + run a:rPr@sz),
// deliberately conservative: shapes with autofit (normAutofit/spAutoFit) are
// skipped (PowerPoint resolves those itself), shapes whose text size is
// inherited from the layout/master (no explicit sz anywhere) are skipped
// (guessing 18pt would flag template titles), and group transforms are
// ignored. Warnings only, never a refusal — the model/human decides.

import { GAP_CHAR, type ShapeInfo, type SlideModel } from './model'
import type { XmlElementNode } from '../docx/xml-splice'

const EMU_PER_PT = 12700
const DEFAULT_INSET_LR = 91440 // 0.1in — OOXML bodyPr defaults
const DEFAULT_INSET_TB = 45720 // 0.05in
const LINE_HEIGHT_FACTOR = 1.2
const LATIN_WIDTH_FACTOR = 0.55
const FALLBACK_FONT_PT = 18
/** 2% slack so rounding never flags a paragraph that exactly fits. */
const OVERFLOW_TOLERANCE = 1.02

export interface PptxLayoutRisk {
  shapeId: string
  name: string
  neededPt: number
  availablePt: number
}

const isElement = (n: { kind?: string }): n is XmlElementNode => n.kind === 'element'
const childEl = (el: XmlElementNode | undefined, name: string): XmlElementNode | undefined =>
  el?.children.find((c): c is XmlElementNode => isElement(c) && c.name === name)
const attrInt = (el: XmlElementNode | undefined, name: string): number | null => {
  const raw = el?.attrs.get(name)?.rawValue
  if (raw === undefined) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}
const szOf = (el: XmlElementNode | undefined): number | null => {
  const sz = attrInt(el, 'sz')
  return sz !== null && sz > 0 ? sz / 100 : null
}

/** a:rPr@sz on a run, or pPr/a:defRPr@sz on its paragraph. */
function runSize(runEl: XmlElementNode, paragraphEl: XmlElementNode): number | null {
  return szOf(childEl(runEl, 'a:rPr')) ?? szOf(childEl(childEl(paragraphEl, 'a:pPr'), 'a:defRPr'))
}

/** Shape-level default from p:txBody/a:lstStyle/a:lvl1pPr/a:defRPr@sz. */
function shapeDefaultSize(shape: ShapeInfo): number | null {
  const txBody = childEl(shape.element, 'p:txBody')
  const lst = childEl(txBody, 'a:lstStyle')
  const lvl1 = childEl(lst, 'a:lvl1pPr') ?? childEl(lst, 'a:lvl2pPr')
  return szOf(childEl(lvl1, 'a:defRPr'))
}

/** Box geometry in EMU, or null when the shape has no explicit xfrm/ext. */
function geometryOf(shape: ShapeInfo): { cx: number; cy: number } | null {
  const spPr = childEl(shape.element, 'p:spPr')
  const xfrm = childEl(spPr, 'a:xfrm')
  const ext = childEl(xfrm, 'a:ext')
  const cx = attrInt(ext, 'cx')
  const cy = attrInt(ext, 'cy')
  if (cx === null || cy === null || cx <= 0 || cy <= 0) return null
  // Group-shape coordinate spaces and missing xfrm (placeholders inherit the
  // layout's geometry): never estimate what we cannot measure.
  if (childEl(xfrm, 'a:chExt') || childEl(xfrm, 'a:chOff')) return null
  return { cx, cy }
}

interface BodyMetrics {
  widthPt: number
  heightPt: number
  lineSpacingFactor: number
}

function bodyMetrics(shape: ShapeInfo, geom: { cx: number; cy: number }): BodyMetrics | null {
  const txBody = childEl(shape.element, 'p:txBody')
  const bodyPr = childEl(txBody, 'a:bodyPr')
  // Autofit shapes are PowerPoint's own overflow defence; wrap="none" grows
  // horizontally by design. Neither is an overflow risk we can estimate.
  if (!bodyPr) return null
  if (childEl(bodyPr, 'a:normAutofit') || childEl(bodyPr, 'a:spAutoFit')) return null
  if (bodyPr.attrs.get('wrap')?.rawValue === 'none') return null
  const lIns = attrInt(bodyPr, 'lIns') ?? DEFAULT_INSET_LR
  const rIns = attrInt(bodyPr, 'rIns') ?? DEFAULT_INSET_LR
  const tIns = attrInt(bodyPr, 'tIns') ?? DEFAULT_INSET_TB
  const bIns = attrInt(bodyPr, 'bIns') ?? DEFAULT_INSET_TB
  const widthPt = (geom.cx - lIns - rIns) / EMU_PER_PT
  const heightPt = (geom.cy - tIns - bIns) / EMU_PER_PT
  if (widthPt < 10 || heightPt < 5) return null
  // a:lstStyle/a:lvl1pPr/a:lnSpc/a:spcPct val (100000 = 100%)
  const lnSpc = childEl(childEl(childEl(txBody, 'a:lstStyle'), 'a:lvl1pPr'), 'a:lnSpc')
  const spcPct = attrInt(childEl(lnSpc, 'a:spcPct'), 'val')
  const lineSpacingFactor = spcPct !== null && spcPct > 0 ? spcPct / 100000 : 1
  return { widthPt, heightPt, lineSpacingFactor }
}

/** Estimate the text-only height (pt) of one shape; null = not estimable. */
function estimateShape(shape: ShapeInfo, metrics: BodyMetrics): { neededPt: number; availablePt: number } | null {
  const shapeDefault = shapeDefaultSize(shape)
  let totalPt = 0
  let sawText = false
  for (const paragraph of shape.paragraphs) {
    const paraDefault = szOf(childEl(childEl(paragraph.element, 'a:pPr'), 'a:defRPr'))
    const runSizes: Array<number | null> = paragraph.runs.map((r) => runSize(r.element, paragraph.element))
    // Width of each forced line (GAP_CHAR = a:br, a hard line break).
    const segments: Array<{ widthPt: number; maxSize: number }> = []
    let width = 0
    let maxSize = 0
    const pushSegment = (): void => {
      segments.push({ widthPt: width, maxSize: maxSize || paraDefault || shapeDefault || FALLBACK_FONT_PT })
      width = 0
      maxSize = 0
    }
    const text = paragraph.text
    if (text.length === 0) {
      pushSegment()
    } else {
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        if (ch === GAP_CHAR) { pushSegment(); continue }
        const loc = paragraph.charMap[i]
        const runSize = loc && loc.run >= 0 ? runSizes[loc.run] ?? null : null
        const size = runSize ?? paraDefault ?? shapeDefault
        if (size === null) return null // inherited font size — do not guess
        sawText = true
        const cp = text.codePointAt(i) ?? 0
        // Full-width CJK/fullwidth forms ≈ 1em; Latin/digits ≈ 0.55em.
        const wide = cp >= 0x2e80
        width += wide ? size : size * LATIN_WIDTH_FACTOR
        if (size > maxSize) maxSize = size
      }
      pushSegment()
    }
    for (const seg of segments) {
      const lines = metrics.widthPt > 0 ? Math.max(1, Math.ceil(seg.widthPt / metrics.widthPt)) : 1
      const lineHeight = seg.maxSize * LINE_HEIGHT_FACTOR * metrics.lineSpacingFactor
      totalPt += lines * lineHeight
    }
  }
  // A shape with no explicit sizes anywhere was skipped above (every non-empty
  // run returned null); an empty box has nothing to overflow.
  if (!sawText) return null
  return { neededPt: totalPt, availablePt: metrics.heightPt }
}

/** Overflow estimates for every estimable shape of one slide model. */
export function layoutRisksOf(model: SlideModel): Map<string, PptxLayoutRisk> {
  const out = new Map<string, PptxLayoutRisk>()
  for (const shape of model.shapes) {
    const geom = geometryOf(shape)
    if (!geom) continue
    const metrics = bodyMetrics(shape, geom)
    if (!metrics) continue
    const est = estimateShape(shape, metrics)
    if (!est) continue
    if (est.neededPt > est.availablePt * OVERFLOW_TOLERANCE) {
      out.set(shape.id, { shapeId: shape.id, name: shape.name, neededPt: est.neededPt, availablePt: est.availablePt })
    }
  }
  return out
}

const shapeText = (shape: ShapeInfo): string => shape.paragraphs.map((p) => p.text).join('\n')
const geomSig = (shape: ShapeInfo): string => {
  const spPr = childEl(shape.element, 'p:spPr')
  const xfrm = childEl(spPr, 'a:xfrm')
  const off = childEl(xfrm, 'a:off')
  const ext = childEl(xfrm, 'a:ext')
  return `${attrInt(off, 'x') ?? ''},${attrInt(off, 'y') ?? ''},${attrInt(ext, 'cx') ?? ''},${attrInt(ext, 'cy') ?? ''}`
}

/** Warnings for shapes that overflow AFTER the edit and either did not
 *  overflow before or whose text/geometry this batch touched — untouched
 *  pre-existing overflows are not re-reported on every edit. */
export function layoutRiskWarnings(before: SlideModel, after: SlideModel, slide: number): string[] {
  const afterRisks = layoutRisksOf(after)
  if (afterRisks.size === 0) return []
  const beforeById = new Map(before.shapes.map((s) => [s.id, s]))
  const warnings: string[] = []
  for (const shape of after.shapes) {
    const risk = afterRisks.get(shape.id)
    if (!risk) continue
    const prev = beforeById.get(shape.id)
    const changed = !prev || shapeText(prev) !== shapeText(shape) || geomSig(prev) !== geomSig(shape)
    if (!changed) continue
    warnings.push(
      `版式风险：第 ${slide} 页形状 [${shape.id}]「${shape.name || shape.id}」文本预计溢出（约需 ${Math.ceil(risk.neededPt)}pt 高，框内可用 ${Math.floor(risk.availablePt)}pt）——文本框不自动缩放，请缩短文案或调整形状高度`,
    )
  }
  if (warnings.length > 5) {
    return [...warnings.slice(0, 5), `版式风险：第 ${slide} 页另有 ${warnings.length - 5} 个形状预计溢出（省略）`]
  }
  return warnings
}
