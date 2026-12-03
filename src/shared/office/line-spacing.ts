// ── docx 行距语法（生成端与编辑端同一事实源）──
// 生成端 frontmatter 的 line-spacing 与编辑端 set_paragraph_format.line_spacing
// 必须解析出同一组 (twips, rule)：生成时 28pt 固定行距、编辑一次变成 1.5 倍，
// 这类漂移只有用户能发现。放 shared 而不是留在 md-to-docx：docx/ops 是字节
// 保真路径，不能反向 import 生成栈。
//
// 语法（刻意保持一条字符串）：
//   1.2        → 倍数行距（0.5–5），w:line = round(1.2 × 240) = 288, rule=auto
//   28pt       → 固定行距（exact），w:line = 28 × 20 = 560
//   >=20pt     → 最小值行距（atLeast），w:line = 20 × 20 = 400
//   也接受 `≥20pt` 与 `atleast 20pt` 两种写法。
// 固定/最小值的单位只认 pt：行距是排版磅值，cm/mm 在这里没有语义。

export type LineSpacingRule = 'auto' | 'exact' | 'atLeast'

export interface LineSpacingSpec {
  /** auto = 倍数；exact = 固定磅值；atLeast = 最小值。 */
  rule: LineSpacingRule
  /** w:line 的 twips 值（auto 模式是 倍数 × 240）。 */
  twips: number
}

export const LINE_SPACING_MIN_MULTIPLE = 0.5
export const LINE_SPACING_MAX_MULTIPLE = 5
export const LINE_SPACING_MIN_PT = 1
export const LINE_SPACING_MAX_PT = 200

/** 解析行距值；任何不合法输入整体返回 null（不产出半个规格）。 */
export function parseLineSpacing(value: unknown): LineSpacingSpec | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < LINE_SPACING_MIN_MULTIPLE || value > LINE_SPACING_MAX_MULTIPLE) return null
    return { rule: 'auto', twips: Math.round(value * 240) }
  }
  if (typeof value !== 'string') return null
  const s = value.trim().toLowerCase()
  // Frontmatter values arrive as strings (`line-spacing: 1.5`) and script /
  // facade callers may pass the same form — a bare decimal is the multiple
  // form, never a fixed height (fixed heights always carry `pt`).
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const multiple = Number(s)
    if (multiple < LINE_SPACING_MIN_MULTIPLE || multiple > LINE_SPACING_MAX_MULTIPLE) return null
    return { rule: 'auto', twips: Math.round(multiple * 240) }
  }
  const atLeast = /^(?:>=|≥|at\s*least\s+)(\d+(?:\.\d+)?)\s*pt$/.exec(s)
  const exact = /^(\d+(?:\.\d+)?)\s*pt$/.exec(s)
  const m = atLeast ?? exact
  if (!m) return null
  const pt = Number(m[1])
  if (!Number.isFinite(pt) || pt < LINE_SPACING_MIN_PT || pt > LINE_SPACING_MAX_PT) return null
  return { rule: atLeast ? 'atLeast' : 'exact', twips: Math.round(pt * 20) }
}
