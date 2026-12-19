// ── fullCalcOnLoad hint for formulas we write (2026-12-03) ──
// set_cell writes formulas WITHOUT a cached <v> (we do not evaluate them, and
// a hardcoded 0 is a lie a read-back would repeat). Excel/WPS only recompute a
// cached-less formula on open when the workbook asks for a full calculation;
// without this attribute the cell can sit blank until the user edits
// something. Both engines call this AFTER a successful write, and only when
// the batch actually wrote a formula.
import type AdmZip from 'adm-zip'
import { createAdmZip } from '../utils/adm-zip'

/** Add fullCalcOnLoad="1" to <calcPr>, creating the element when absent.
 *  Pure string edit so it is testable without a package. */
export function withFullCalcOnLoad(xml: string): string {
  const m = /<calcPr\b([^>]*?)(\/?)>/.exec(xml)
  if (m) {
    if (/\bfullCalcOnLoad\s*=/.test(m[1])) return xml
    return xml.replace(m[0], `<calcPr${m[1]} fullCalcOnLoad="1"${m[2]}>`)
  }
  return xml.replace('</workbook>', '<calcPr fullCalcOnLoad="1"/></workbook>')
}

/** Apply the hint to a workbook buffer. A package we cannot read is returned
 *  unchanged — the hint must never turn a successful edit into a failed one. */
export function markFullCalcOnLoad(buffer: Buffer): Buffer {
  try {
    const zip = createAdmZip(buffer)
    const entry = zip.getEntry('xl/workbook.xml')
    if (!entry) return buffer
    const xml = entry.getData().toString('utf8')
    const next = withFullCalcOnLoad(xml)
    if (next === xml) return buffer
    zip.updateFile('xl/workbook.xml', Buffer.from(next, 'utf8'))
    return zip.toBuffer()
  } catch {
    return buffer
  }
}
