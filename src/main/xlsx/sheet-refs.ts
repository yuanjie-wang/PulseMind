// ── Sheet-level helpers shared by both xlsx engines (2026-12-03) ──
// One source of truth for the name rules Excel enforces and for rewriting a
// sheet reference inside a formula. The two engines keep different state
// (exceljs model vs raw XML) but must agree on both, or a rename would mean
// two different things depending on whether the workbook carries a chart.

const MAX_SHEET_NAME = 31
const ILLEGAL = /[[\]:*?/\\]/

/** Excel's own rules: 1–31 chars, none of [ ] : * ? / \, not the reserved
 *  "History". Case-insensitive uniqueness is the caller's job — it owns the
 *  sheet list. Returns null when the name is fine. */
export function validateSheetName(name: string): string | null {
  if (!name) return '工作表名不能为空'
  if (name.length > MAX_SHEET_NAME) return `工作表名「${name}」超过 ${MAX_SHEET_NAME} 个字符`
  if (ILLEGAL.test(name)) return `工作表名「${name}」含 Excel 不允许的字符（[ ] : * ? / \\）`
  if (name.toLowerCase() === 'history') return '工作表名不能是保留的「History」'
  return null
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Sheet refs appear unquoted (`Sales!A1`) when the name is simple and
 *  quoted (`'Sales Data'!A1`, inner quotes doubled) otherwise. Match both
 *  case-insensitively; the boundary keeps `MySales!` from matching `Sales!`. */
function refPatterns(oldName: string): RegExp[] {
  const quoted = `'${oldName.replace(/'/g, "''")}'!`
  return [
    new RegExp(escapeRegExp(quoted), 'gi'),
    new RegExp(`(?<![\\w.'$])${escapeRegExp(oldName)}!`, 'gi'),
  ]
}

export function referencesSheet(text: string, oldName: string): boolean {
  return refPatterns(oldName).some((re) => re.test(text))
}

/** Rewrite every reference to `oldName` as a reference to `newName` (always
 *  emitted quoted — Excel accepts `'Simple'!` unchanged). `hits` counts the
 *  replaced occurrences for the op's receipt. */
export function rewriteSheetRefs(text: string, oldName: string, newName: string): { text: string; hits: number } {
  const target = `'${newName.replace(/'/g, "''")}'!`
  let out = text
  let hits = 0
  for (const re of refPatterns(oldName)) {
    out = out.replace(re, () => { hits++; return target })
  }
  return { text: out, hits }
}
