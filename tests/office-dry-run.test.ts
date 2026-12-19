// ── office_edit dry_run preview channel (2026-12-19) ──
// dry_run runs the full engine (gates, hit details, checks, warnings) but
// must leave the filesystem untouched: same bytes, no backup path, no tmp
// sibling, no workspace snapshot.

import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/main/sandbox/guard', async () => {
  const { normalizePathInput } = await import('../src/shared/path-input')
  const { homedir } = await import('node:os')
  const { join } = await import('node:path')
  return {
    normalizeUserPath: (t: string) => {
      const p = normalizePathInput(t)
      return p.startsWith('~') ? join(homedir(), p.slice(1)) : p
    },
    guardFsTarget: async () => ({ ok: true }),
  }
})

import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import AdmZip from 'adm-zip'
import ExcelJS from 'exceljs'
import { CORPUS } from './docx-corpus'
const { svcEditDocx } = await import('../src/main/services/docx-ops')
const { svcEditPptx } = await import('../src/main/services/pptx-ops')
const { svcEditXlsx } = await import('../src/main/services/xlsx-ops')

function tempFile(name: string, buf: Buffer): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'pm-office-dryrun-'))
  const path = join(dir, name)
  writeFileSync(path, buf)
  return { dir, path }
}

const NS = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"`

function minimalPptx(): Buffer {
  const slide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${NS}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="TextBox 2"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1828800" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1800"/><a:t>SHORT</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
  const zip = new AdmZip()
  zip.addFile('ppt/presentation.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation ${NS}><p:sldMasterIdLst/><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`))
  zip.addFile('ppt/_rels/presentation.xml.rels', Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`))
  zip.addFile('ppt/slides/slide1.xml', Buffer.from(slide))
  return zip.toBuffer()
}

async function minimalXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  ws.getCell('A1').value = 'name'
  ws.getCell('B1').value = 10
  return Buffer.from(await wb.xlsx.writeBuffer())
}

async function chartXlsx(): Promise<Buffer> {
  const base = await minimalXlsx()
  const zip = new AdmZip(base)
  zip.addFile('xl/charts/chart1.xml', Buffer.from('<?xml version="1.0"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart/></c:chartSpace>'))
  return zip.toBuffer()
}

describe('office_edit dry_run', () => {
  it('docx: previews results/checks/warnings without writing or backing up', async () => {
    const { dir, path } = tempFile('a.docx', CORPUS['simple.docx']())
    const before = readFileSync(path)
    const result = await svcEditDocx({ filePath: path, ops: [{ op: 'replace_text', find: 'Hello world', replace: '你好，世界' }], dryRun: true })
    expect(result.success).toBe(true)
    expect(result.dryRun).toBe(true)
    expect(result.backup).toBeUndefined()
    expect(result.diff).toBeUndefined()
    expect(result.results?.[0]?.detail).toContain('替换 1 处（段落 0）')
    expect(result.checks?.some((c) => c.id === 'fidelity' && c.status === 'pass')).toBe(true)
    expect(readFileSync(path).equals(before)).toBe(true)
    expect(readdirSync(dir)).toEqual(['a.docx'])
  })

  it('pptx: previews the layout warning without writing', async () => {
    const { dir, path } = tempFile('a.pptx', minimalPptx())
    const before = readFileSync(path)
    const result = await svcEditPptx({
      filePath: path,
      ops: [{ op: 'replace_text', slide: 1, find: 'SHORT', replace: '这是一段明显超过两行宽度的很长很长的中文替换文案内容', expected_count: 1 }],
      dryRun: true,
    })
    expect(result.success).toBe(true)
    expect(result.dryRun).toBe(true)
    expect(result.backup).toBeUndefined()
    expect(result.warnings?.some((w) => w.includes('版式风险'))).toBe(true)
    expect(result.checks?.some((c) => c.id === 'slides')).toBe(true)
    expect(readFileSync(path).equals(before)).toBe(true)
    expect(readdirSync(dir)).toEqual(['a.pptx'])
  })

  it('xlsx (exceljs + OOXML paths): previews checks without writing', async () => {
    const first = tempFile('a.xlsx', await minimalXlsx())
    const before1 = readFileSync(first.path)
    const r1 = await svcEditXlsx({
      filePath: first.path,
      ops: [{ op: 'set_cell', sheet: 'Data', cell: 'B1', value: 99 }],
      dryRun: true,
    })
    expect(r1.success).toBe(true)
    expect(r1.dryRun).toBe(true)
    expect(r1.backup).toBeUndefined()
    expect(r1.checks?.some((c) => c.id === 'fidelity' && c.status === 'info')).toBe(true)
    expect(readFileSync(first.path).equals(before1)).toBe(true)
    expect(readdirSync(first.dir)).toEqual(['a.xlsx'])

    const second = tempFile('chart.xlsx', await chartXlsx())
    const before2 = readFileSync(second.path)
    const r2 = await svcEditXlsx({
      filePath: second.path,
      ops: [{ op: 'set_cell', sheet: 'Data', cell: 'B2', value: 7 }],
      dryRun: true,
    })
    expect(r2.success).toBe(true)
    expect(r2.dryRun).toBe(true)
    expect(r2.checks?.some((c) => c.id === 'fidelity' && c.status === 'pass')).toBe(true)
    expect(readFileSync(second.path).equals(before2)).toBe(true)
    expect(readdirSync(second.dir)).toEqual(['chart.xlsx'])
  })
})
