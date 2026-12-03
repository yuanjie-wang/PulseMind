// ── docx 表格列宽（生成端与编辑端同一事实源）──
// 生成端 frontmatter 的 `table-widths` 与编辑端 set_table_column_width 必须把
// 同一份写法换算成同一组 twips，否则「导出时 3:5:2、改一次变等宽」这类漂移
// 只有用户能发现。放 shared 的理由与 page-geometry 相同：docx/ops 是字节保真
// 编辑路径，不能反向 import 生成栈（那会把 docx + marked 整条链拖进来）。
//
// 写法两种，不许混用：
//   - 百分比：`20%, 30%, 50%` 或裸数字 `2, 3, 5`（裸数字 = 百分比）。合计不必
//     100——换算时按各自占比归一到文本区宽度，`1,2,1` 与 `25%,50%,25%` 等价。
//   - 绝对宽度：`2cm, 4cm, 3.5cm` / `1in, 2in` / `72pt` / `20mm`。合计即表格
//     总宽，生成端把 w:tblW 写成 DXA 合计（不再 100%），编辑端写同一组
//     gridCol/tcW。

export type TableWidthsSpec =
  | { mode: 'percent'; values: number[] }
  | { mode: 'dxa'; values: number[] }

export const TABLE_WIDTHS_MAX_COLS = 32
/** 单列绝对宽度上限 20000 twips（约 35cm），防手滑量级错误。 */
const MAX_COL_TWIPS = 20000
const UNIT_TWIPS: Record<string, number> = { cm: 1440 / 2.54, mm: 1440 / 25.4, pt: 20, in: 1440 }

/** `20%, 30%, 50%` / `2, 3, 5` / `2cm, 4cm, 3.5cm` → 规格；任何一段解析不了
 *  或两种单位混用即整体 null（部分生效的列宽比拒绝更糟）。 */
export function parseTableWidths(raw: string): TableWidthsSpec | null {
  const parts = raw
    .split(/[,，]+/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0 || parts.length > TABLE_WIDTHS_MAX_COLS) return null
  const percents: number[] = []
  const twips: number[] = []
  for (const part of parts) {
    const m = /^(\d+(?:\.\d+)?)\s*(%|cm|mm|pt|in)?$/i.exec(part)
    if (!m) return null
    const value = Number(m[1])
    if (!Number.isFinite(value) || value <= 0) return null
    const unit = (m[2] ?? '%').toLowerCase()
    if (unit === '%') {
      if (value > 100) return null
      percents.push(value)
    } else {
      const n = Math.round(value * UNIT_TWIPS[unit])
      if (!(n > 0 && n <= MAX_COL_TWIPS)) return null
      twips.push(n)
    }
  }
  if (percents.length > 0 && twips.length > 0) return null
  return percents.length > 0 ? { mode: 'percent', values: percents } : { mode: 'dxa', values: twips }
}

/** 规格 + 文本区宽度（twips）→ `w:tblGrid` 的列宽数组。percent 按占比归一，
 *  dxa 原样。文本区宽度只影响 percent——绝对宽度就是绝对宽度。 */
export function columnWidthsTwips(spec: TableWidthsSpec, textWidth: number): number[] {
  if (spec.mode === 'dxa') return spec.values.slice()
  const sum = spec.values.reduce((a, b) => a + b, 0)
  const width = Math.max(1, Math.round(textWidth))
  if (!(sum > 0)) return spec.values.map(() => Math.round(width / spec.values.length))
  return spec.values.map((v) => Math.max(1, Math.round((v / sum) * width)))
}