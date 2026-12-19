// ── xlsx delivery checks (2026-12-19) ──
// Deterministic assertions appended to a successful office_edit receipt:
// sheet inventory, formula conservation, placeholder hygiene, and an honest
// fidelity statement. The exceljs path re-serializes the whole workbook, so
// its fidelity check is an `info` admitting that; only the OOXML direct path
// can prove untouched parts byte-identical (and this helper proves it from
// the two zips instead of trusting a claim).

import { createAdmZip } from '../utils/adm-zip'
import type { OfficeEditCheck } from '../../shared/office/ops'
import { findPlaceholders } from '../../shared/office/hygiene'

export function countFormulasInXlsx(buffer: Buffer): number {
  let count = 0
  const zip = createAdmZip(buffer)
  for (const entry of zip.getEntries()) {
    if (!/^xl\/worksheets\/.*\.xml$/.test(entry.entryName)) continue
    const text = zip.readFile(entry.entryName)?.toString('utf8') ?? ''
    count += (text.match(/<f[\s/>]/g) ?? []).length
  }
  return count
}

/** Visible string pieces (`<t>…</t>`) — sharedStrings + inline sheets. */
function xlsxTextPieces(buffer: Buffer): string[] {
  const out: string[] = []
  const zip = createAdmZip(buffer)
  for (const entry of zip.getEntries()) {
    if (entry.entryName !== 'xl/sharedStrings.xml' && !/^xl\/worksheets\/.*\.xml$/.test(entry.entryName)) continue
    const text = zip.readFile(entry.entryName)?.toString('utf8') ?? ''
    for (const m of text.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out.push(m[1])
  }
  return out
}

export function findXlsxPlaceholders(buffer: Buffer): string[] {
  return findPlaceholders(xlsxTextPieces(buffer))
}

/** Count zip entries whose decompressed bytes are identical between two buffers. */
function fidelityCounts(before: Buffer, after: Buffer): { total: number; same: number } {
  const b = createAdmZip(before)
  const a = createAdmZip(after)
  const beforeBytes = new Map<string, Buffer>()
  for (const entry of b.getEntries()) {
    const data = b.readFile(entry.entryName)
    if (data) beforeBytes.set(entry.entryName, data)
  }
  const afterEntries = a.getEntries()
  let same = 0
  for (const entry of afterEntries) {
    const data = a.readFile(entry.entryName)
    const prev = beforeBytes.get(entry.entryName)
    if (data && prev && prev.equals(data)) same++
  }
  return { total: afterEntries.length, same }
}

export function buildXlsxChecks(args: {
  beforeBuffer: Buffer
  afterBuffer: Buffer
  beforeSheets: string[]
  afterSheets: string[]
  path: 'exceljs' | 'ooxml'
}): OfficeEditCheck[] {
  const checks: OfficeEditCheck[] = []
  const { beforeBuffer, afterBuffer, beforeSheets, afterSheets, path } = args

  checks.push({
    id: 'sheets',
    status: 'pass',
    detail: `工作表 ${beforeSheets.length} → ${afterSheets.length}：${afterSheets.join('、') || '(无)'}`,
  })

  const beforeFormulas = countFormulasInXlsx(beforeBuffer)
  const afterFormulas = countFormulasInXlsx(afterBuffer)
  if (afterFormulas < beforeFormulas) {
    checks.push({
      id: 'formulas',
      status: 'warn',
      detail: `公式数 ${beforeFormulas} → ${afterFormulas}（减少 ${beforeFormulas - afterFormulas} 个——核对被覆盖或删除的公式）`,
    })
  } else {
    checks.push({ id: 'formulas', status: 'pass', detail: `公式数 ${beforeFormulas} → ${afterFormulas}` })
  }

  const placeholders = findXlsxPlaceholders(afterBuffer)
  if (placeholders.length > 0) {
    checks.push({
      id: 'placeholder',
      status: 'warn',
      detail: `疑似占位符残留 ${placeholders.length} 处：${placeholders.join('、')}`,
    })
  } else {
    checks.push({ id: 'placeholder', status: 'pass', detail: '未发现占位符残留（{{…}} / 待补充）' })
  }

  if (path === 'ooxml') {
    const { total, same } = fidelityCounts(beforeBuffer, afterBuffer)
    checks.push({
      id: 'fidelity',
      status: 'pass',
      detail: `保真：OOXML 直改路径 ${total} 个部件中 ${same} 个与原件字节一致（${total - same} 个变化）`,
    })
  } else {
    checks.push({
      id: 'fidelity',
      status: 'info',
      detail: '保真：exceljs 路径整本重序列化——值/公式/样式已过写盘回读门禁，非字节保真',
    })
  }
  return checks
}
