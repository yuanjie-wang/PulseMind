// ── docx 纸张几何（生成端与编辑端同一事实源）──
// 生成端（office-export/md-to-docx 的 frontmatter page/margin/columns）与编辑端
// （docx/ops 的 set_page_setup）必须算出同一组 twips，否则「生成时 2.54cm、
// 改一次页面变 2.5cm」这类漂移只有用户能发现。放 shared 而不是留在
// md-to-docx：docx/ops 是字节保真编辑路径，不能反向 import 生成栈（那会把
// docx + marked 整条链拖进来）。

export type DocxPageSize = 'a4' | 'a5' | 'letter' | 'legal'

export interface DocxPageMargins {
  top: number
  right: number
  bottom: number
  left: number
}

/** 纸张尺寸（twips，纵向）。landscape 由消费方交换宽高。 */
export const PAGE_SIZES: Record<DocxPageSize, { width: number; height: number }> = {
  a4: { width: 11906, height: 16838 }, // 210 × 297mm —— docx 库默认值
  a5: { width: 8391, height: 11906 }, // 148 × 210mm
  letter: { width: 12240, height: 15840 }, // 8.5 × 11in
  legal: { width: 12240, height: 20160 }, // 8.5 × 14in
}

// 页边距单位 → twips。裸数字按厘米（中文文档的默认心智单位）。
const MARGIN_UNIT_TWIPS: Record<string, number> = { cm: 1440 / 2.54, mm: 1440 / 25.4, pt: 20, in: 1440 }
export const MARGIN_MAX_TWIPS = 7200 // 5in：再大就不是页边距了

/** `2` / `2cm` / `2.5cm, 2cm, 2.5cm, 2cm` → 四边 twips；任何一段解析不了
 *  整体返回 null（部分生效的页边距比拒绝更糟）。 */
export function parseMargin(raw: string): DocxPageMargins | null {
  const parts = raw
    .split(/[,，\s]+/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length !== 1 && parts.length !== 4) return null
  const twips: number[] = []
  for (const part of parts) {
    const m = /^(\d+(?:\.\d+)?)\s*(cm|mm|pt|in)?$/i.exec(part)
    if (!m) return null
    const n = Math.round(Number(m[1]) * MARGIN_UNIT_TWIPS[(m[2] ?? 'cm').toLowerCase()])
    if (!(n >= 0 && n <= MARGIN_MAX_TWIPS)) return null
    twips.push(n)
  }
  const [top, right, bottom, left] = twips.length === 4 ? twips : [twips[0], twips[0], twips[0], twips[0]]
  return { top, right, bottom, left }
}

export const LENGTH_MAX_TWIPS = 20000 // 35cm：缩进再大就不是缩进了

/** 单个长度（缩进等）→ twips。`2` / `2cm` / `28pt` / `1in`；裸数字按厘米，
 *  与 margin 同一心智单位。非法或越界返回 null。 */
export function parseLengthTwips(raw: string | number): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(cm|mm|pt|in)?$/i.exec(String(raw).trim())
  if (!m) return null
  const n = Math.round(Number(m[1]) * MARGIN_UNIT_TWIPS[(m[2] ?? 'cm').toLowerCase()])
  return n >= 0 && n <= LENGTH_MAX_TWIPS ? n : null
}

/** 纸张 + 方向 → `w:pgSz` 的物理宽高（twips）。landscape 交换宽高。 */
export function pageSizeTwips(
  page: DocxPageSize,
  orientation: 'portrait' | 'landscape',
): { width: number; height: number } {
  const base = PAGE_SIZES[page]
  return orientation === 'landscape' ? { width: base.height, height: base.width } : { width: base.width, height: base.height }
}

/** docx 库缺省页边距 1 英寸（左右各 1440 twips）。 */
export const DOCX_DEFAULT_MARGIN_TWIPS = 1440

/** 文本区宽度（twips）= 纸张宽 − 左右页边距。生成端（frontmatter 的
 *  table-widths 百分比换算）与编辑端（set_table_column_width 的百分比与
 *  版心校验）共用——默认值取 docx 库的 A4 纵向 + 1 英寸边距 = 9026。 */
export function textWidthTwips(
  page: DocxPageSize = 'a4',
  orientation: 'portrait' | 'landscape' = 'portrait',
  margin: { left: number; right: number } = { left: DOCX_DEFAULT_MARGIN_TWIPS, right: DOCX_DEFAULT_MARGIN_TWIPS },
): number {
  const dims = pageSizeTwips(page, orientation)
  const width = dims.width - margin.left - margin.right
  return width > 0 ? width : dims.width
}