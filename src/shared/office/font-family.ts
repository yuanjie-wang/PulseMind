// ── docx 字体族（生成端与编辑端同一事实源）──
// 生成端 frontmatter 的 `font`/`heading-font` 与编辑端 format_text 的 `font`
// 必须把同一份写法换算成同一组 `w:rFonts` 槽位，否则「导出时宋体、改一次
// 变 Calibri」这类漂移只有用户能发现。放 shared 的理由与 page-geometry /
// table-widths 相同：docx/ops 是字节保真编辑路径，不能反向 import 生成栈
// （那会把 docx + marked 整条链拖进来）。

/** 字体族四槽位 = OOXML `w:rFonts` 的 ascii / hAnsi / eastAsia / cs。 */
export interface DocxFontSet {
  ascii: string
  hAnsi: string
  eastAsia: string
  cs: string
}

/** `SimSun` / `Times New Roman | 宋体` → 四槽字体集。单个名字四槽同用；
 *  两段写法 = 西文槽（ascii/hAnsi/cs）与东亚槽（eastAsia）各一。空名、
 *  超过两段或过长的名字整体 null（不产出半个字体集）。 */
export function parseFontSet(raw: string): DocxFontSet | null {
  const parts = raw
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0 || parts.length > 2) return null
  if (parts.some((p) => p.length > 64)) return null
  const latin = parts[0]
  const cjk = parts.length === 2 ? parts[1] : parts[0]
  return { ascii: latin, hAnsi: latin, eastAsia: cjk, cs: latin }
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 四槽字体集 → `<w:rFonts>` 元素（编辑端 buildRpr 的插入形态）。 */
export function rFontsXml(set: DocxFontSet): string {
  return `<w:rFonts w:ascii="${escapeAttr(set.ascii)}" w:hAnsi="${escapeAttr(set.hAnsi)}" w:eastAsia="${escapeAttr(set.eastAsia)}" w:cs="${escapeAttr(set.cs)}"/>`
}