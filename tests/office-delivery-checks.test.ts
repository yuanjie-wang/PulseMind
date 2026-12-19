// ── office delivery checks / layout-risk warnings / dry-run preview (2026-12-19) ──
// Engine-level tests for the three cheap industry-practice items:
//   1. pptx layout-risk estimate + docx text-budget warning
//   2. deterministic delivery checks (fidelity / conservation / hygiene)
//   3. hit-location details that back the dry_run preview

import { describe, expect, it } from 'vitest'
import AdmZip from 'adm-zip'
import ExcelJS from 'exceljs'
import { editDocx } from '../src/main/docx/package'
import { editPptx } from '../src/main/pptx/package'
import { buildSlideModel } from '../src/main/pptx/model'
import { layoutRiskWarnings, layoutRisksOf } from '../src/main/pptx/layout-risk'
import { editXlsx } from '../src/main/xlsx/engine'
import { editXlsxOOXML } from '../src/main/xlsx/ooxml-edit'
import { CORPUS } from './docx-corpus'

// ── pptx fixtures ──

const NS = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"`

function boxShape(opts: { id?: string; name?: string; cx?: number; cy?: number; sz?: number | null; text?: string; autofit?: string; bodyPr?: string }): string {
  const id = opts.id ?? '2'
  const cx = opts.cx ?? 1828800 // 2in
  const cy = opts.cy ?? 457200 // 0.5in
  const sz = opts.sz === undefined ? 'sz="1800"' : opts.sz === null ? '' : `sz="${opts.sz}"`
  const autofit = opts.autofit ?? ''
  const bodyPr = opts.bodyPr ?? `<a:bodyPr>${autofit}</a:bodyPr>`
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${opts.name ?? 'TextBox ' + id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
    `<p:txBody>${bodyPr}<a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" ${sz}/><a:t>${opts.text ?? 'SHORT'}</a:t></a:r></a:p></p:txBody></p:sp>`
}

function slideOf(shapes: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${NS}><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`
}

function pptxOf(slideXml: string): Buffer {
  const zip = new AdmZip()
  zip.addFile('ppt/presentation.xml', Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation ${NS}><p:sldMasterIdLst/><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`,
  ))
  zip.addFile('ppt/_rels/presentation.xml.rels', Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`,
  ))
  zip.addFile('ppt/slides/slide1.xml', Buffer.from(slideXml))
  zip.addFile('docProps/core.xml', Buffer.from('<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"/>'))
  return zip.toBuffer()
}

// ── xlsx fixture ──

async function buildWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  ws.getCell('A1').value = 'name'
  ws.getCell('B1').value = 10
  ws.getCell('B2').value = { formula: 'B1*3' }
  return Buffer.from(await wb.xlsx.writeBuffer())
}

async function buildChartWorkbook(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Sales')
  ws.getCell('A1').value = 'Product'
  ws.getCell('B2').value = 100
  const base = Buffer.from(await wb.xlsx.writeBuffer())
  const zip = new AdmZip(base)
  zip.addFile('xl/charts/chart1.xml', Buffer.from('<?xml version="1.0"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart/></c:chartSpace>'))
  return zip.toBuffer()
}

describe('pptx layout-risk estimator', () => {
  it('flags an overlong CJK replacement in a fixed-height, non-autofit box (changed shapes only)', () => {
    const before = buildSlideModel(slideOf(boxShape({ text: 'SHORT' })))
    const after = buildSlideModel(slideOf(boxShape({ text: '这是一段明显超过两行宽度的很长很长的中文替换文案内容' })))
    const risks = layoutRisksOf(after)
    expect(risks.get('2')?.neededPt).toBeGreaterThan(risks.get('2')?.availablePt ?? Infinity)
    const warnings = layoutRiskWarnings(before, after, 1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('版式风险：第 1 页形状 [2]')
    expect(warnings[0]).toContain('预计溢出')

    // Untouched overflow (text/geometry identical) is not re-reported.
    expect(layoutRiskWarnings(after, after, 1)).toHaveLength(0)
  })

  it('skips autofit shapes and shapes whose font size is inherited', () => {
    const long = '这是一段明显超过两行宽度的很长很长的中文替换文案内容'
    const autofit = buildSlideModel(slideOf(boxShape({ text: long, autofit: '<a:normAutofit/>' })))
    expect(layoutRisksOf(autofit).size).toBe(0)
    const spAuto = buildSlideModel(slideOf(boxShape({ text: long, autofit: '<a:spAutoFit/>' })))
    expect(layoutRisksOf(spAuto).size).toBe(0)
    const inherited = buildSlideModel(slideOf(boxShape({ text: long, sz: null })))
    expect(layoutRisksOf(inherited).size).toBe(0)
    const noWrap = buildSlideModel(slideOf(boxShape({ text: long, bodyPr: '<a:bodyPr wrap="none"/>' })))
    expect(layoutRisksOf(noWrap).size).toBe(0)
  })

  it('editPptx appends the layout warning and the delivery checks to its result', () => {
    const before = pptxOf(slideOf(boxShape({ text: 'SHORT' })))
    const outcome = editPptx(before, [{ op: 'replace_text', slide: 1, find: 'SHORT', replace: '这是一段明显超过两行宽度的很长很长的中文替换文案内容', expected_count: 1 }])
    expect(outcome.warnings.some((w) => w.includes('版式风险'))).toBe(true)
    const checks = outcome.checks ?? []
    expect(checks.find((c) => c.id === 'fidelity')?.status).toBe('pass')
    expect(checks.find((c) => c.id === 'slides')?.detail).toContain('1')
    expect(checks.find((c) => c.id === 'placeholder')?.status).toBe('pass')
  })
})

describe('docx delivery checks + warnings', () => {
  it('clean edit reports passing checks and no warnings', () => {
    const outcome = editDocx(CORPUS['simple.docx'](), [{ op: 'replace_text', find: 'Hello world', replace: '你好，世界' }])
    expect(outcome.warnings).toEqual([])
    const checks = outcome.checks ?? []
    expect(checks.map((c) => c.id)).toEqual(['fidelity', 'paragraphs', 'hygiene', 'placeholder'])
    expect(checks.every((c) => c.status === 'pass')).toBe(true)
    expect(checks.find((c) => c.id === 'fidelity')?.detail).toContain('未触碰部件字节一致')
  })

  it('text-budget warning fires when body chars grow >10%; placeholder check warns on {{…}}', () => {
    const long = '这是一段很长的替换文本'.repeat(8)
    const outcome = editDocx(CORPUS['simple.docx'](), [{ op: 'replace_text', find: 'Hello world', replace: long }])
    expect(outcome.warnings.some((w) => w.includes('篇幅风险'))).toBe(true)
    const withPlaceholder = editDocx(CORPUS['simple.docx'](), [{ op: 'replace_text', find: 'Hello world', replace: '{{待填}}' }])
    const placeholder = withPlaceholder.checks?.find((c) => c.id === 'placeholder')
    expect(placeholder?.status).toBe('warn')
    expect(placeholder?.detail).toContain('{{待填}}')
  })

  it('hygiene check warns when the batch introduces empty paragraphs', () => {
    const outcome = editDocx(CORPUS['simple.docx'](), [{ op: 'insert_paragraph', paragraph: 0, position: 'after', text: '' }])
    const hygiene = outcome.checks?.find((c) => c.id === 'hygiene')
    expect(hygiene?.status).toBe('warn')
    expect(hygiene?.detail).toContain('空段落')
    expect(outcome.checks?.find((c) => c.id === 'paragraphs')?.detail).toContain('1 → 2')
  })

  it('hit details carry paragraph / shape locations', () => {
    const docx = editDocx(CORPUS['simple.docx'](), [{ op: 'replace_text', find: 'Hello world', replace: 'X' }])
    expect(docx.results[0].detail).toContain('替换 1 处（段落 0）')
    const pptx = editPptx(pptxOf(slideOf(boxShape({ text: 'SHORT' }))), [{ op: 'replace_text', slide: 1, find: 'SHORT', replace: 'LONG', expected_count: 1 }])
    expect(pptx.results[0].detail).toContain('替换 1 处（形状 2）')
  })
})

describe('xlsx delivery checks', () => {
  it('exceljs path: sheets/formulas/placeholder checks + honest fidelity info + hit addresses', async () => {
    const outcome = await editXlsx(await buildWorkbook(), [
      { op: 'set_cell', sheet: 'Data', cell: 'B1', value: 99 },
      { op: 'find_replace', sheet: 'Data', find: 'name', replace: '名称' },
    ])
    const checks = outcome.checks ?? []
    expect(checks.find((c) => c.id === 'sheets')?.detail).toContain('Data')
    expect(checks.find((c) => c.id === 'formulas')?.detail).toContain('公式数 1 → 1')
    expect(checks.find((c) => c.id === 'fidelity')?.status).toBe('info')
    expect(checks.find((c) => c.id === 'fidelity')?.detail).toContain('整本重序列化')
    expect(checks.find((c) => c.id === 'placeholder')?.status).toBe('pass')
    expect(outcome.results[1].detail).toContain('（A1）')
  })

  it('formula loss and placeholder residue surface as warn checks', async () => {
    const lost = await editXlsx(await buildWorkbook(), [
      { op: 'set_cell', sheet: 'Data', cell: 'B2', value: 5 },
      { op: 'set_cell', sheet: 'Data', cell: 'A1', value: '{{待填}}' },
    ])
    const checks = lost.checks ?? []
    expect(checks.find((c) => c.id === 'formulas')?.status).toBe('warn')
    expect(checks.find((c) => c.id === 'formulas')?.detail).toContain('公式数 1 → 0')
    expect(checks.find((c) => c.id === 'placeholder')?.status).toBe('warn')
    expect(checks.find((c) => c.id === 'placeholder')?.detail).toContain('{{待填}}')
  })

  it('OOXML path proves untouched-part fidelity byte-identical', async () => {
    const outcome = await editXlsxOOXML(await buildChartWorkbook(), [
      { op: 'set_cell', sheet: 'Sales', cell: 'B3', value: 7 },
    ])
    const fidelity = (outcome.checks ?? []).find((c) => c.id === 'fidelity')
    expect(fidelity?.status).toBe('pass')
    expect(fidelity?.detail).toContain('OOXML 直改路径')
    expect(fidelity?.detail).toMatch(/\d+ 个部件中 \d+ 个与原件字节一致/)
  })
})
