// PLAN-office-editing T14 — the xlsx engine over a synthetic workbook:
// set_cell (value / formula / number format) with read-back, find_replace
// touching values but never formulas by default, sheet inventory invariance,
// and the scan refusals (charts, legacy OLE). exceljs is pure JS so this runs
// in plain vitest.

import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import AdmZip from 'adm-zip'
import { editXlsx, scanXlsx, xlsxOutline } from '../src/main/xlsx/engine'
import { needsOOXMLPath, editXlsxOOXML } from '../src/main/xlsx/ooxml-edit'
import { referencesSheet, rewriteSheetRefs, validateSheetName } from '../src/main/xlsx/sheet-refs'
import { withFullCalcOnLoad, markFullCalcOnLoad } from '../src/main/xlsx/calc-pr'

async function buildWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  ws.getCell('A1').value = 'name'
  ws.getCell('B1').value = 10
  ws.getCell('B2').value = { formula: 'B1*3' }
  const cfg = wb.addWorksheet('Config')
  cfg.getCell('A1').value = 'alpha=1'
  return Buffer.from(await wb.xlsx.writeBuffer())
}

const zipEntry = (buffer: Buffer, name: string): string => new AdmZip(buffer).readFile(name)!.toString('utf8')

describe('scanXlsx (L6 precheck)', () => {
  it('accepts a plain workbook', async () => {
    expect(scanXlsx(await buildWorkbook()).ok).toBe(true)
  })

  it('refuses an OLE blob (.xls / encrypted) with the save-as hint', () => {
    const result = scanXlsx(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), Buffer.alloc(32)]))
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('另存为')
  })

  it('refuses a workbook carrying charts (exceljs would drop them)', () => {
    const zip = new (require('adm-zip') as typeof import('adm-zip'))()
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook/>'))
    zip.addFile('xl/charts/chart1.xml', Buffer.from('<chart/>'))
    const result = scanXlsx(zip.toBuffer())
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('图表')
  })

  // review 2026-09-26 中7: conditionalFormatting is an element INSIDE the
  // sheet XML, never a zip entry name — the rule used to sit in the
  // entry-name scan where it could never fire, and a dxf-carrying workbook
  // sailed past the friendly refusal into the measured exceljs crash.
  it('refuses a workbook whose sheet XML carries conditional formatting', () => {
    const zip = new (require('adm-zip') as typeof import('adm-zip'))()
    zip.addFile('xl/workbook.xml', Buffer.from('<workbook/>'))
    zip.addFile('xl/worksheets/sheet1.xml', Buffer.from(
      '<worksheet><conditionalFormatting sqref="A1:A2"><cfRule type="cellIs" dxfId="0" priority="1"/></conditionalFormatting></worksheet>'
    ))
    const result = scanXlsx(zip.toBuffer())
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('条件格式')
  })
})

describe('editXlsx', () => {
  it('set_cell writes value and number format, verified by read-back', async () => {
    const outcome = await editXlsx(await buildWorkbook(), [
      { op: 'set_cell', sheet: 'Data', cell: 'B1', value: 99, number_format: '0.00' },
    ])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    const cell = wb.getWorksheet('Data').getCell('B1')
    expect(cell.value).toBe(99)
    expect(cell.numFmt).toBe('0.00')
  })

  it('set_cell with a formula reads back the formula string', async () => {
    const outcome = await editXlsx(await buildWorkbook(), [
      { op: 'set_cell', sheet: 'Data', cell: 'C1', formula: 'SUM(B1:B2)' },
    ])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(wb.getWorksheet('Data').getCell('C1').formula).toBe('SUM(B1:B2)')
  })

  it('find_replace rewrites values and leaves formulas alone by default (L7)', async () => {
    const outcome = await editXlsx(await buildWorkbook(), [
      { op: 'find_replace', sheet: 'Config', find: 'alpha', replace: 'beta' },
    ])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(wb.getWorksheet('Config').getCell('A1').value).toBe('beta=1')
    expect(wb.getWorksheet('Data').getCell('B2').formula).toBe('B1*3')
  })

  it('the sheet inventory is invariant (gate)', async () => {
    const outcome = await editXlsx(await buildWorkbook(), [{ op: 'inspect' }])
    expect(outcome.outline.map((o) => o.sheet)).toEqual(['Data', 'Config'])
    expect(xlsxOutline).toBeInstanceOf(Function)
  })

  it('a failed op aborts the batch (all-or-nothing)', async () => {
    const before = await buildWorkbook()
    await expect(
      editXlsx(before, [
        { op: 'set_cell', sheet: 'Data', cell: 'B1', value: 5 },
        { op: 'set_cell', sheet: 'Nope', cell: 'A1', value: 1 },
      ]),
    ).rejects.toThrow(/整批未应用/)
  })

  it('marks fullCalcOnLoad and writes no fake cached value when a formula is written', async () => {
    const outcome = await editXlsx(await buildWorkbook(), [
      { op: 'set_cell', sheet: 'Data', cell: 'C1', formula: 'SUM(B1:B2)' },
    ])
    expect(zipEntry(outcome.buffer, 'xl/workbook.xml')).toContain('fullCalcOnLoad="1"')
    expect(zipEntry(outcome.buffer, 'xl/worksheets/sheet1.xml')).toMatch(/<c r="C1"[^>]*><f>SUM\(B1:B2\)<\/f><\/c>/)
  })

  it('leaves <calcPr> alone when the batch writes no formula', async () => {
    const outcome = await editXlsx(await buildWorkbook(), [
      { op: 'set_cell', sheet: 'Data', cell: 'B1', value: 5 },
    ])
    expect(zipEntry(outcome.buffer, 'xl/workbook.xml')).not.toContain('fullCalcOnLoad')
  })
})

describe('editXlsx — delete_row / sheet ops', () => {
  it('delete_row shifts rows up and keeps merges aligned', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Data')
    ws.addRow(['h1', 'h2'])
    ws.addRow(['a', 1])
    ws.addRow(['b', 2])
    ws.addRow(['c', 3])
    ws.mergeCells('A5:B5')
    ws.getCell('A5').value = 'merged'
    const buffer = Buffer.from(await wb.xlsx.writeBuffer())

    const outcome = await editXlsx(buffer, [{ op: 'delete_row', sheet: 'Data', row: 2 }])
    const reloaded = new ExcelJS.Workbook()
    await reloaded.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    const out = reloaded.getWorksheet('Data')!
    expect(out.getCell('A2').value).toBe('b')
    expect(out.getCell('B2').value).toBe(2)
    expect(out.getCell('A2').value).not.toBe('a')
    expect(out.getCell('A4').value).toBe('merged') // the merge moved up with its row
    expect(out.model.merges).toEqual(['A4:B4'])
  })

  it('delete_row refuses a row that intersects a merge', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Data')
    ws.addRow(['a'])
    ws.addRow(['b'])
    ws.mergeCells('A1:A2')
    const buffer = Buffer.from(await wb.xlsx.writeBuffer())
    await expect(editXlsx(buffer, [{ op: 'delete_row', sheet: 'Data', row: 2 }])).rejects.toThrow(/合并单元格/)
  })

  it('add_sheet inserts at index and rejects bad / duplicate names', async () => {
    const outcome = await editXlsx(await buildWorkbook(), [{ op: 'add_sheet', name: '报告', index: 1 }])
    expect(outcome.outline.map((o) => o.sheet)).toEqual(['Data', '报告', 'Config'])
    await expect(editXlsx(await buildWorkbook(), [{ op: 'add_sheet', name: 'Bad/Name' }])).rejects.toThrow(/不允许的字符/)
    await expect(editXlsx(await buildWorkbook(), [{ op: 'add_sheet', name: 'data' }])).rejects.toThrow(/已存在/)
  })

  it('rename_sheet rewrites cross-sheet formulas', async () => {
    const wb = new ExcelJS.Workbook()
    const data = wb.addWorksheet('Data')
    data.getCell('A1').value = 5
    const calc = wb.addWorksheet('Calc')
    calc.getCell('A1').value = { formula: 'Data!A1*2' }
    const buffer = Buffer.from(await wb.xlsx.writeBuffer())

    const outcome = await editXlsx(buffer, [{ op: 'rename_sheet', sheet: 'Data', name: 'Sales' }])
    const reloaded = new ExcelJS.Workbook()
    await reloaded.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(reloaded.getWorksheet('Sales')).toBeTruthy()
    expect(reloaded.getWorksheet('Data')).toBeUndefined()
    expect(reloaded.getWorksheet('Calc')!.getCell('A1').formula).toBe("'Sales'!A1*2")
  })

  it('delete_sheet refuses while referenced, then deletes an unreferenced one', async () => {
    const wb = new ExcelJS.Workbook()
    const data = wb.addWorksheet('Data')
    data.getCell('A1').value = 5
    const calc = wb.addWorksheet('Calc')
    calc.getCell('A1').value = { formula: 'Data!A1*2' }
    const buffer = Buffer.from(await wb.xlsx.writeBuffer())

    await expect(editXlsx(buffer, [{ op: 'delete_sheet', sheet: 'Data' }])).rejects.toThrow(/#REF|引用/)
    const outcome = await editXlsx(buffer, [{ op: 'delete_sheet', sheet: 'Calc' }])
    expect(outcome.outline.map((o) => o.sheet)).toEqual(['Data'])
  })

  it('move_sheet reorders the sheet list', async () => {
    const wb = new ExcelJS.Workbook()
    wb.addWorksheet('A').getCell('A1').value = 1
    wb.addWorksheet('B').getCell('A1').value = 2
    wb.addWorksheet('C').getCell('A1').value = 3
    const buffer = Buffer.from(await wb.xlsx.writeBuffer())
    const outcome = await editXlsx(buffer, [{ op: 'move_sheet', sheet: 'C', index: 0 }])
    expect(outcome.outline.map((o) => o.sheet)).toEqual(['C', 'A', 'B'])
  })
})

describe('calc-pr', () => {
  it('adds the attribute, creates a missing <calcPr>, and is idempotent', () => {
    expect(withFullCalcOnLoad('<workbook><calcPr calcId="171027"/></workbook>'))
      .toContain('<calcPr calcId="171027" fullCalcOnLoad="1"/>')
    expect(withFullCalcOnLoad('<workbook><calcPr/></workbook>'))
      .toContain('<calcPr fullCalcOnLoad="1"/>')
    expect(withFullCalcOnLoad('<workbook><sheets/></workbook>'))
      .toContain('<calcPr fullCalcOnLoad="1"/></workbook>')
    expect(withFullCalcOnLoad('<workbook><calcPr calcId="1"></calcPr></workbook>'))
      .toContain('<calcPr calcId="1" fullCalcOnLoad="1">')
    const once = withFullCalcOnLoad('<workbook><calcPr fullCalcOnLoad="1"/></workbook>')
    expect(withFullCalcOnLoad(once)).toBe(once)
  })

  it('returns an unreadable package unchanged (the hint never breaks an edit)', () => {
    const junk = Buffer.from('not a zip')
    expect(markFullCalcOnLoad(junk)).toBe(junk)
  })
})

// ── OOXML direct-edit path (P2.4) ──

/** Build a workbook with a chart entry to trigger OOXML path. */
async function buildWorkbookWithChart(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sales')
  ws.getCell('A1').value = 'Product'
  ws.getCell('B1').value = 'Revenue'
  ws.getCell('A2').value = 'Widget'
  ws.getCell('B2').value = 100
  ws.getCell('A3').value = 'Gadget'
  ws.getCell('B3').value = 200
  const base = Buffer.from(await wb.xlsx.writeBuffer())
  // Inject a chart entry to make scanXlsx refuse but needsOOXMLPath detect
  const zip = new AdmZip(base)
  zip.addFile('xl/charts/chart1.xml', Buffer.from('<?xml version="1.0"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart/></c:chartSpace>'))
  return zip.toBuffer()
}

/** Same, plus a formatted cell (numFmt + bold) to prove a rewrite keeps s="…". */
async function buildStyledChartWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sales')
  ws.getCell('A1').value = 'Product'
  ws.getCell('B1').value = 'Revenue'
  ws.getCell('A2').value = 'Widget'
  ws.getCell('B2').value = 100
  ws.getCell('B2').numFmt = '0.00%'
  ws.getCell('B2').font = { bold: true }
  const base = Buffer.from(await wb.xlsx.writeBuffer())
  const zip = new AdmZip(base)
  zip.addFile('xl/charts/chart1.xml', Buffer.from('<?xml version="1.0"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart/></c:chartSpace>'))
  return zip.toBuffer()
}

describe('needsOOXLPath', () => {
  it('returns true for workbook with charts', async () => {
    expect(needsOOXMLPath(await buildWorkbookWithChart())).toBe(true)
  })

  it('returns false for plain workbook', async () => {
    expect(needsOOXMLPath(await buildWorkbook())).toBe(false)
  })

  it('returns false for non-ZIP buffer', () => {
    expect(needsOOXMLPath(Buffer.from('not a zip'))).toBe(false)
  })
})

describe('editXlsxOOXML', () => {
  it('set_cell modifies cell value in chart-containing workbook', async () => {
    const buffer = await buildWorkbookWithChart()
    const outcome = await editXlsxOOXML(buffer, [
      { op: 'set_cell', sheet: 'Sales', cell: 'B2', value: 999 },
    ])
    expect(outcome.results).toHaveLength(1)
    expect(outcome.results[0].ok).toBe(true)
    // Verify via ExcelJS (reading, not writing — safe for charts)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(wb.getWorksheet('Sales').getCell('B2').value).toBe(999)
  })

  it('set_cell with formula sets formula in OOXML path', async () => {
    const buffer = await buildWorkbookWithChart()
    const outcome = await editXlsxOOXML(buffer, [
      { op: 'set_cell', sheet: 'Sales', cell: 'C2', formula: 'B2*2' },
    ])
    expect(outcome.results[0].ok).toBe(true)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(wb.getWorksheet('Sales').getCell('C2').formula).toBe('B2*2')
  })

  it('inspect returns sheet inventory in OOXML path', async () => {
    const buffer = await buildWorkbookWithChart()
    const outcome = await editXlsxOOXML(buffer, [{ op: 'inspect' }])
    expect(outcome.results).toHaveLength(1)
    expect(outcome.results[0].ok).toBe(true)
    expect(outcome.results[0].detail).toContain('OOXML 直改模式')
  })

  it('unknown op throws in OOXML path', async () => {
    const buffer = await buildWorkbookWithChart()
    await expect(
      editXlsxOOXML(buffer, [{ op: 'add_row', after_row: 1, values: ['x'] }]),
    ).rejects.toThrow(/不支持/)
  })

  it('invalid cell address throws', async () => {
    const buffer = await buildWorkbookWithChart()
    await expect(
      editXlsxOOXML(buffer, [{ op: 'set_cell', cell: '123', value: 1 }]),
    ).rejects.toThrow(/非法/)
  })

  it('keeps the cell style index when rewriting a value', async () => {
    const outcome = await editXlsxOOXML(await buildStyledChartWorkbook(), [
      { op: 'set_cell', sheet: 'Sales', cell: 'B2', value: 0.5 },
    ])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    const cell = wb.getWorksheet('Sales').getCell('B2')
    expect(cell.value).toBe(0.5)
    expect(cell.numFmt).toBe('0.00%') // the old code rebuilt <c> without s="…"
    expect(cell.font?.bold).toBe(true)
  })

  it('writes a formula without a fake cached value and marks fullCalcOnLoad', async () => {
    const outcome = await editXlsxOOXML(await buildWorkbookWithChart(), [
      { op: 'set_cell', sheet: 'Sales', cell: 'C2', formula: 'B2*2' },
    ])
    const sheet = zipEntry(outcome.buffer, 'xl/worksheets/sheet1.xml')
    expect(sheet).toMatch(/<c r="C2"[^>]*><f>B2\*2<\/f><\/c>/) // no <v>0</v>
    expect(zipEntry(outcome.buffer, 'xl/workbook.xml')).toContain('fullCalcOnLoad="1"')
    // The calc hint re-zips the package — the chart part must survive it.
    expect(zipEntry(outcome.buffer, 'xl/charts/chart1.xml')).toContain('<c:chartSpace')
  })

  it('refuses number_format instead of silently ignoring it', async () => {
    await expect(
      editXlsxOOXML(await buildWorkbookWithChart(), [
        { op: 'set_cell', sheet: 'Sales', cell: 'B2', value: 1, number_format: '0.00' },
      ]),
    ).rejects.toThrow(/number_format/)
  })

  it('find_replace rewrites shared-string cells (real files keep strings there)', async () => {
    const outcome = await editXlsxOOXML(await buildWorkbookWithChart(), [
      { op: 'find_replace', sheet: 'Sales', find: 'Widget', replace: 'Gizmo' },
    ])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(wb.getWorksheet('Sales').getCell('A2').value).toBe('Gizmo')
    expect(wb.getWorksheet('Sales').getCell('B2').value).toBe(100)
  })

  it('refuses a rich-text shared string (whole-cell rewrite would lose formatting)', async () => {
    const zip = new AdmZip()
    zip.addFile('xl/workbook.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`))
    zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`))
    zip.addFile('xl/worksheets/sheet1.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>`))
    zip.addFile('xl/sharedStrings.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><r><rPr><b/></rPr><t>Hello</t></r></si></sst>`))
    zip.addFile('xl/charts/chart1.xml', Buffer.from('<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart/></c:chartSpace>'))
    await expect(
      editXlsxOOXML(zip.toBuffer(), [{ op: 'find_replace', sheet: 'S', find: 'Hello', replace: 'Bye' }]),
    ).rejects.toThrow(/富文本/)
  })
})

// ── OOXML path: delete_row + sheet-level ops ──

const CHART_XML = '<?xml version="1.0"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart/></c:chartSpace>'

/** Two sheets, a cross-sheet formula, and a chart part → OOXML path. */
async function buildMultiSheetWithChart(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const data = wb.addWorksheet('Data')
  data.getCell('A1').value = 5
  data.getCell('A2').value = 6
  const calc = wb.addWorksheet('Calc')
  calc.getCell('A1').value = { formula: 'Data!A1*2' }
  const zip = new AdmZip(Buffer.from(await wb.xlsx.writeBuffer() as ArrayBuffer))
  zip.addFile('xl/charts/chart1.xml', Buffer.from(CHART_XML))
  return zip.toBuffer()
}

describe('editXlsxOOXML — delete_row / sheet ops', () => {
  it('delete_row shifts rows up in a chart workbook', async () => {
    const outcome = await editXlsxOOXML(await buildWorkbookWithChart(), [{ op: 'delete_row', sheet: 'Sales', row: 2 }])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    const ws = wb.getWorksheet('Sales')!
    expect(ws.getCell('A2').value).toBe('Gadget')
    expect(ws.getCell('B2').value).toBe(200)
    expect(ws.getCell('A3').value).toBeNull()
    expect(outcome.outline[0].usedRange).toBe('2 行 × 2 列')
  })

  it('delete_row shifts merges below and rewrites their refs', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('S')
    ws.getCell('A1').value = 'h'
    ws.getCell('A2').value = 'drop'
    ws.getCell('A3').value = 'keep'
    ws.mergeCells('A5:B5')
    ws.getCell('A5').value = 'merged'
    const zip = new AdmZip(Buffer.from(await wb.xlsx.writeBuffer() as ArrayBuffer))
    zip.addFile('xl/charts/chart1.xml', Buffer.from(CHART_XML))
    const outcome = await editXlsxOOXML(zip.toBuffer(), [{ op: 'delete_row', sheet: 'S', row: 2 }])
    const reloaded = new ExcelJS.Workbook()
    await reloaded.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    const out = reloaded.getWorksheet('S')!
    expect(out.getCell('A2').value).toBe('keep')
    expect(out.getCell('A4').value).toBe('merged')
    expect(out.model.merges).toEqual(['A4:B4'])
  })

  it('delete_row refuses a row intersecting a merge', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('S')
    ws.getCell('A1').value = 'a'
    ws.getCell('A2').value = 'b'
    ws.mergeCells('A1:A2')
    const zip = new AdmZip(Buffer.from(await wb.xlsx.writeBuffer() as ArrayBuffer))
    zip.addFile('xl/charts/chart1.xml', Buffer.from(CHART_XML))
    await expect(
      editXlsxOOXML(zip.toBuffer(), [{ op: 'delete_row', sheet: 'S', row: 2 }]),
    ).rejects.toThrow(/合并单元格/)
  })

  it('add_sheet creates a real worksheet part and honours index', async () => {
    const outcome = await editXlsxOOXML(await buildWorkbookWithChart(), [{ op: 'add_sheet', name: '报告', index: 0 }])
    expect(outcome.outline.map((o) => o.sheet)).toEqual(['报告', 'Sales'])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(wb.worksheets.map((w) => w.name)).toEqual(['报告', 'Sales'])
    expect(zipEntry(outcome.buffer, '[Content_Types].xml')).toContain('/xl/worksheets/sheet2.xml')
    expect(zipEntry(outcome.buffer, 'xl/_rels/workbook.xml.rels')).toContain('worksheets/sheet2.xml')
  })

  it('add_sheet refuses invalid and duplicate names', async () => {
    await expect(
      editXlsxOOXML(await buildWorkbookWithChart(), [{ op: 'add_sheet', name: 'Bad/Name' }]),
    ).rejects.toThrow(/不允许的字符/)
    await expect(
      editXlsxOOXML(await buildWorkbookWithChart(), [{ op: 'add_sheet', name: 'sales' }]),
    ).rejects.toThrow(/已存在/)
  })

  it('rename_sheet rewrites cross-sheet formulas and chart refs', async () => {
    const zip = new AdmZip(await buildMultiSheetWithChart())
    zip.updateFile('xl/charts/chart1.xml', Buffer.from('<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:ser><c:val><c:numRef><c:f>Data!$A$1:$A$2</c:f></c:numRef></c:val></c:ser></c:plotArea></c:chart></c:chartSpace>'))
    const outcome = await editXlsxOOXML(zip.toBuffer(), [{ op: 'rename_sheet', sheet: 'Data', name: 'Sales' }])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(wb.getWorksheet('Sales')).toBeTruthy()
    expect(wb.getWorksheet('Calc')!.getCell('A1').formula).toBe("'Sales'!A1*2")
    expect(zipEntry(outcome.buffer, 'xl/charts/chart1.xml')).toContain("'Sales'!$A$1:$A$2")
  })

  it('rename_sheet refuses duplicate and pivot workbooks', async () => {
    await expect(
      editXlsxOOXML(await buildMultiSheetWithChart(), [{ op: 'rename_sheet', sheet: 'Data', name: 'calc' }]),
    ).rejects.toThrow(/已存在/)
    const zip = new AdmZip(await buildMultiSheetWithChart())
    zip.addFile('xl/pivotCache/pivotCacheDefinition1.xml', Buffer.from('<pivotCacheDefinition/>'))
    await expect(
      editXlsxOOXML(zip.toBuffer(), [{ op: 'rename_sheet', sheet: 'Data', name: 'Sales' }]),
    ).rejects.toThrow(/数据透视表/)
  })

  it('delete_sheet refuses while referenced, then removes the part', async () => {
    const base = await buildMultiSheetWithChart()
    await expect(editXlsxOOXML(base, [{ op: 'delete_sheet', sheet: 'Data' }])).rejects.toThrow(/引用/)
    const outcome = await editXlsxOOXML(base, [{ op: 'delete_sheet', sheet: 'Calc' }])
    expect(outcome.outline.map((o) => o.sheet)).toEqual(['Data'])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Data'])
    // The removed part is gone, not merely unlinked.
    expect(new AdmZip(outcome.buffer).getEntry('xl/worksheets/sheet2.xml')).toBeNull()
  })

  it('delete_sheet refuses the last remaining sheet', async () => {
    await expect(
      editXlsxOOXML(await buildWorkbookWithChart(), [{ op: 'delete_sheet', sheet: 'Sales' }]),
    ).rejects.toThrow(/至少/)
  })

  it('move_sheet reorders the workbook sheet list', async () => {
    const outcome = await editXlsxOOXML(await buildMultiSheetWithChart(), [{ op: 'move_sheet', sheet: 'Calc', index: 0 }])
    expect(outcome.outline.map((o) => o.sheet)).toEqual(['Calc', 'Data'])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(outcome.buffer as unknown as ArrayBuffer)
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Calc', 'Data'])
  })
})

describe('sheet-refs', () => {
  it('validateSheetName enforces Excel rules', () => {
    expect(validateSheetName('Sales')).toBeNull()
    expect(validateSheetName('')).toContain('不能为空')
    expect(validateSheetName('x'.repeat(32))).toContain('31')
    expect(validateSheetName('a/b')).toContain('不允许的字符')
    expect(validateSheetName('history')).toContain('History')
  })

  it('rewriteSheetRefs rewrites quoted and unquoted refs, never a substring name', () => {
    expect(rewriteSheetRefs('Sales!A1+B2', 'Sales', 'Data 2024')).toEqual({ text: "'Data 2024'!A1+B2", hits: 1 })
    expect(rewriteSheetRefs("'Sales Data'!A1", 'Sales Data', 'X')).toEqual({ text: "'X'!A1", hits: 1 })
    expect(rewriteSheetRefs('MySales!A1', 'Sales', 'X')).toEqual({ text: 'MySales!A1', hits: 0 })
    expect(referencesSheet('SUM(sales!A1:A3)', 'Sales')).toBe(true)
    expect(referencesSheet('SUM(MySales!A1:A3)', 'Sales')).toBe(false)
  })
})
