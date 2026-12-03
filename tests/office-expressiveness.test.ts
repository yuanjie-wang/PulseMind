import { describe, expect, it } from 'vitest'
import AdmZip from 'adm-zip'
import { imageDims, displaySize, EMU_PER_PX } from '../src/shared/office/image-dims'
import { markdownToDocxBuffer, mdImagePaths, parseDocxFrontmatter } from '../src/main/office-export/md-to-docx'
import { PAGE_SIZES, parseMargin, pageSizeTwips } from '../src/shared/office/page-geometry'
import { editDocx } from '../src/main/docx/package'
import { editXlsx } from '../src/main/xlsx/engine'
import { editXlsxOOXML } from '../src/main/xlsx/ooxml-edit'

// ── Minimal hand-built header corpora (no image library) ──
function png(w: number, h: number): Buffer {
  const buf = Buffer.alloc(24)
  buf[0] = 0x89; buf.write('PNG', 1, 'ascii'); buf[4] = 0x0d; buf[5] = 0x0a; buf[6] = 0x1a; buf[7] = 0x0a
  buf.writeUInt32BE(w, 16); buf.writeUInt32BE(h, 20)
  return buf
}
function gif(w: number, h: number): Buffer {
  const buf = Buffer.alloc(10)
  buf.write('GIF', 0, 'ascii')
  buf.writeUInt16LE(w, 6); buf.writeUInt8(h & 0xff, 8); buf.writeUInt8((h >> 8) & 0xff, 9)
  return buf
}
function jpeg(w: number, h: number): Buffer {
  const buf = Buffer.alloc(14)
  buf[0] = 0xff; buf[1] = 0xd8
  buf.writeUInt16BE(0xffc0, 2)
  buf.writeUInt16BE(11, 4) // segment length
  buf[6] = 8 // precision
  buf.writeUInt16BE(h, 7)
  buf.writeUInt16BE(w, 9)
  return buf
}

describe('imageDims (M1) — hand-built header corpora', () => {
  it('PNG IHDR at bytes 16–24 big-endian', () => {
    expect(imageDims(png(640, 480))).toEqual({ width: 640, height: 480 })
  })
  it('GIF little-endian at bytes 6–10', () => {
    expect(imageDims(gif(320, 200))).toEqual({ width: 320, height: 200 })
  })
  it('JPEG SOF0 scan', () => {
    expect(imageDims(jpeg(800, 600))).toEqual({ width: 800, height: 600 })
  })
  it('garbage/empty → null (never guesses)', () => {
    expect(imageDims(Buffer.from('not an image'))).toBeNull()
    expect(imageDims(Buffer.alloc(0))).toBeNull()
  })
  it('displaySize caps at 600 and honors an explicit side', () => {
    expect(displaySize({ width: 1200, height: 600 })).toEqual({ width: 600, height: 300 })
    expect(displaySize({ width: 300, height: 150 })).toEqual({ width: 300, height: 150 })
    expect(displaySize({ width: 300, height: 150 }, { widthPx: 150 })).toEqual({ width: 150, height: 75 })
    expect(displaySize({ width: 300, height: 150 }, { heightPx: 300 })).toEqual({ width: 600, height: 300 })
  })
  it('EMU conversion constant', () => {
    expect(EMU_PER_PX).toBe(9525)
  })
})

describe('mdImagePaths (M2)', () => {
  it('collects image hrefs in order, deduped', () => {
    const paths = mdImagePaths('![a](shot.png)\n\n![b](shot.png)\n\n![c](./diagrams/arch.png)')
    expect(paths).toEqual([{ href: 'shot.png' }, { href: './diagrams/arch.png' }])
  })
})

describe('docx generation embeds images (M2)', () => {
  it('a resolvable href embeds the real image into word/media', async () => {
    const md = '# 报告\n\n![现场](shot.png)\n\n正文。'
    const buf = await markdownToDocxBuffer(md, new Map([['shot.png', png(400, 300)]]))
    const zip = new AdmZip(buf)
    const media = zip.getEntries().filter((e) => e.entryName.startsWith('word/media/') && !e.isDirectory)
    expect(media.length).toBe(1)
    expect(zip.getEntry('word/_rels/document.xml.rels')!.getData().toString('utf8')).toContain('relationships/image')
    expect(zip.getEntry('[Content_Types].xml')!.getData().toString('utf8')).toContain('Extension="png"')
    expect(zip.getEntry('word/document.xml')!.getData().toString('utf8')).toContain('<wp:inline')
  })

  it('an unresolvable href keeps the degradation note (不静默变好也不静默变坏)', async () => {
    const md = '![现场](missing.png)'
    const buf = await markdownToDocxBuffer(md) // no images map
    const zip = new AdmZip(buf)
    expect(zip.getEntries().some((e) => e.entryName.startsWith('word/media/'))).toBe(false)
    expect(zip.getEntry('word/document.xml')!.getData().toString('utf8')).toContain('正文不支持')
  })
})

describe('docx_edit insert_image (M3)', () => {
  async function baseDoc(): Promise<Buffer> {
    return markdownToDocxBuffer('# 标题\n\n第一段。\n\n第二段。\n')
  }
  it('insert_image writes media/rels/CT and the anchored drawing paragraph', async () => {
    const doc = await baseDoc()
    const result = editDocx(doc, [{ op: 'insert_image', paragraph: 1, position: 'after', image: 'shot.png' }], {
      resolveImageBytes: (p) => (p === 'shot.png' ? { ext: 'png', bytes: png(320, 240) } : null),
    })
    const zip = new AdmZip(result.buffer)
    expect(zip.getEntries().some((e) => e.entryName === 'word/media/pmimg-1.png')).toBe(true)
    const rels = zip.getEntry('word/_rels/document.xml.rels')!.getData().toString('utf8')
    expect(rels).toContain('pmimg-1.png')
    const docXml = zip.getEntry('word/document.xml')!.getData().toString('utf8')
    expect(docXml).toContain('<wp:inline')
    // Every prefix the fragment uses must be declared INLINE — a minimal root
    // without xmlns:r would make the drawing ill-formed (Word: 内容有问题).
    expect(docXml).toMatch(/<wp:inline[^>]*xmlns:wp=/)
    expect(docXml).toMatch(/<wp:inline[^>]*xmlns:r=/)
    expect(result.editedParts).toContain('word/media/pmimg-1.png')
    expect(result.editedParts).toContain('word/_rels/document.xml.rels')
  })

  it('two images get unique media numbers AND unique docPr ids', async () => {
    const doc = await baseDoc()
    const result = editDocx(doc, [
      { op: 'insert_image', paragraph: 1, position: 'after', image: 'a.png' },
      { op: 'insert_image', paragraph: 3, position: 'before', image: 'b.png' },
    ], {
      resolveImageBytes: (p) => ({ ext: 'png', bytes: png(100, 100 + (p === 'b.png' ? 1 : 0)) }),
    })
    const zip = new AdmZip(result.buffer)
    expect(zip.getEntry('word/media/pmimg-1.png')).toBeTruthy()
    expect(zip.getEntry('word/media/pmimg-2.png')).toBeTruthy()
    const docXml = zip.getEntry('word/document.xml')!.getData().toString('utf8')
    const ids = [...docXml.matchAll(/wp:docPr id="(\d+)"/g)].map((m) => m[1])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('a missing image refuses the batch with no write', async () => {
    const doc = await baseDoc()
    expect(() => editDocx(doc, [{ op: 'insert_image', paragraph: 1, position: 'after', image: 'nope.png' }], {
      resolveImageBytes: () => null,
    })).toThrow(/读取失败/)
  })
})

describe('docx_edit table rows (M4)', () => {
  async function tableDoc(): Promise<Buffer> {
    return markdownToDocxBuffer('| 名次 | 姓名 | 得分 |\n|---|---|---|\n| 1 | 张三 | 95 |\n| 2 | 李四 | 88 |\n')
  }
  it('insert_table_row clones the anchor row formatting and sets cell texts', async () => {
    const doc = await tableDoc()
    const result = editDocx(doc, [{ op: 'insert_table_row', table: 0, after_row: 2, cells: ['3', '王五', '76'] }])
    expect(result.tables?.[0]).toEqual({ index: 0, rows: 4, cols: 3 }) // 3 + the inserted row
    const xml = new AdmZip(result.buffer).getEntry('word/document.xml')!.getData().toString('utf8')
    expect(xml).toContain('王五')
  })

  it('delete_table_row removes the row; the last remaining row is refused', async () => {
    const doc = await tableDoc()
    const result = editDocx(doc, [
      { op: 'delete_table_row', table: 0, row: 2 },
      { op: 'delete_table_row', table: 0, row: 1 },
    ])
    expect(result.tables?.[0].rows).toBe(1)
    expect(() => editDocx(result.buffer, [{ op: 'delete_table_row', table: 0, row: 0 }])).toThrow(/只剩一行/)
  })

  it('insert_table_row refuses a row carrying vertical merges (vMerge)', async () => {
    const doc = await tableDoc()
    // Hand-plant a vMerge into the LAST row (2) as Word writes it: a tcPr child.
    const zip = new AdmZip(doc)
    let xml = zip.getEntry('word/document.xml')!.getData().toString('utf8')
    const idx = xml.lastIndexOf('<w:tcPr>')
    xml = xml.slice(0, idx) + '<w:tcPr><w:vMerge w:val="restart"/>' + xml.slice(idx + '<w:tcPr>'.length)
    const merged = new AdmZip()
    for (const e of zip.getEntries()) {
      if (e.isDirectory) continue
      merged.addFile(e.entryName, e.entryName === 'word/document.xml' ? Buffer.from(xml) : e.getData())
    }
    const mergedBuf = merged.toBuffer()
    // The planted row now contains vMerge — the clone must refuse.
    expect(() => editDocx(mergedBuf, [{ op: 'insert_table_row', table: 0, after_row: 2, cells: ['x'] }])).toThrow(/vMerge/)
    expect(() => editDocx(mergedBuf, [{ op: 'delete_table_row', table: 0, row: 2 }])).toThrow(/vMerge/)
  })

  it('a bad table index refuses', () => {
    return markdownToDocxBuffer('无表格。').then(async (doc) => {
      expect(() => editDocx(doc, [{ op: 'insert_table_row', table: 0, after_row: 0 }])).toThrow(/不存在/)
    })
  })
})

describe('docx frontmatter paragraph/page keys (P0)', () => {
  const STYLED = `---
line-spacing: 2
spacing-before: 6
spacing-after: 12
align: justify
indent: 2
page: a5
orientation: landscape
margin: 2cm, 2.5cm, 2cm, 2.5cm
columns: 2
---

正文第一段。
`

  it('the nine keys land in design (margin already in twips)', () => {
    const parsed = parseDocxFrontmatter(STYLED)
    expect(parsed.issues).toEqual([])
    expect(parsed.design).toEqual({
      lineSpacing: { rule: 'auto', twips: 480 },
      spacingBefore: 6,
      spacingAfter: 12,
      align: 'justify',
      indent: 2,
      page: 'a5',
      orientation: 'landscape',
      margin: { top: 1134, right: 1417, bottom: 1134, left: 1417 },
      columns: 2,
    })
    expect(parsed.body.trim()).toBe('正文第一段。')
  })

  it('page is case-insensitive; invalid values report the key and the raw value', () => {
    expect(parseDocxFrontmatter('---\npage: A5\n---\n\nx\n').design.page).toBe('a5')
    const issues = parseDocxFrontmatter(
      '---\nline-spacing: 9\nspacing-before: -3\npage: b5\norientation: sideways\ncolumns: 7\nmargin: 2cm, 3cm\nalign: middle\n---\n\nx\n',
    ).issues
    expect(issues).toEqual([
      'line-spacing 需是 0.5–5 的倍数、或带单位的固定值（如 28pt / >=20pt），收到「9」',
      'spacing-before 需是 0–200 的磅值，收到「-3」',
      'page 需是 a4 / a5 / letter / legal 之一，收到「b5」',
      'orientation 需是 portrait / landscape，收到「sideways」',
      'columns 需是 1–3 的整数，收到「7」',
      'margin 需是 1 或 4 个尺寸（如 2.5cm 或 2.5cm, 2cm, 2.5cm, 2cm），收到「2cm, 3cm」',
      'align 需是 left / center / right / justify 之一，收到「middle」',
    ])
    // Nothing half-applied: a doc with all-invalid keys is the default doc.
    expect(parseDocxFrontmatter('---\npage: b5\n---\n\nx\n').design).toEqual({})
  })

  it('unknown keys aggregate into one issue (never silently dropped)', () => {
    const parsed = parseDocxFrontmatter('---\nbogus-key: 1\nalso-bogus: 2\n---\n\nx\n')
    expect(parsed.issues).toEqual(['未识别的键 bogus-key、also-bogus'])
  })

  it('columns: 1 is accepted but not stored (single column = today\'s shape)', () => {
    expect(parseDocxFrontmatter('---\ncolumns: 1\n---\n\nx\n')).toMatchObject({ design: {}, issues: [] })
  })

  it('line-spacing accepts the 0.5 boundary; no frontmatter returns the input body verbatim', () => {
    expect(parseDocxFrontmatter('---\nline-spacing: 0.5\n---\n\nx\n').design.lineSpacing).toEqual({ rule: 'auto', twips: 120 })
    const md = '# hi\n\nbody\n'
    expect(parseDocxFrontmatter(md)).toEqual({ design: {}, body: md, issues: [] })
  })
})

describe('docx generation paragraph/page setup (P0)', () => {
  async function docXml(md: string): Promise<string> {
    const zip = new AdmZip(await markdownToDocxBuffer(md))
    return zip.getEntry('word/document.xml')!.getData().toString('utf8')
  }
  async function stylesXml(md: string): Promise<string> {
    const zip = new AdmZip(await markdownToDocxBuffer(md))
    return zip.getEntry('word/styles.xml')!.getData().toString('utf8')
  }
  /** The <w:style> body for one styleId (pPr + rPr), not the whole file. */
  function styleOf(styles: string, styleId: string): string {
    const start = styles.indexOf(`w:styleId="${styleId}"`)
    expect(start).toBeGreaterThan(-1)
    return styles.slice(start, styles.indexOf('</w:style>', start))
  }

  it('default document keeps the library A4 page and no <w:cols>', async () => {
    const doc = await docXml('# T\n\npara\n')
    expect(doc).toContain('<w:pgSz w:w="11906" w:h="16838" w:orient="portrait"/>')
    expect(doc).toContain('<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>')
    expect(doc).not.toContain('<w:cols')
  })

  it('body paragraph carries spacing (before/after/line/lineRule), indent and jc', async () => {
    const doc = await docXml(
      '---\nline-spacing: 2\nspacing-before: 6\nspacing-after: 12\nalign: justify\nindent: 2\n---\n\n正文第一段。\n',
    )
    // 2 × 240 = 480 twips; 6pt/12pt → 120/240; 2 chars × 11pt × 20 = 440.
    expect(doc).toContain(
      '<w:spacing w:after="240" w:before="120" w:line="480" w:lineRule="auto"/><w:ind w:firstLine="440" w:firstLineChars="200"/><w:jc w:val="both"/>',
    )
  })

  it('spacing-after: 0 is honored (falsy override, not "absent")', async () => {
    const doc = await docXml('---\nspacing-after: 0\n---\n\npara\n')
    expect(doc).toContain('<w:spacing w:after="0" w:line="360" w:lineRule="auto"/>')
    expect(doc).not.toMatch(/<w:spacing[^>]*w:after="120"/)
  })

  it('list items keep their own left/hanging indent while taking spacing + jc', async () => {
    const doc = await docXml('---\nline-spacing: 2\nalign: justify\n---\n\n- 列表项一\n')
    // List base spacing (after 80) stays; only line/jc follow the frontmatter.
    expect(doc).toMatch(
      /<w:pStyle w:val="ListParagraph"\/><w:numPr>.*<\/w:numPr><w:spacing w:after="80" w:line="480" w:lineRule="auto"\/><w:ind w:left="480" w:hanging="240"\/><w:jc w:val="both"\/>/,
    )
  })

  it('headings take line spacing + alignment through styles.xml (doc stays style-only)', async () => {
    const md = '---\nline-spacing: 2\nalign: center\n---\n\n# 标题一\n\n正文\n'
    const heading1 = styleOf(await stylesXml(md), 'Heading1')
    // The ladder (400/160) survives; only line + jc follow the frontmatter.
    expect(heading1).toContain('<w:spacing w:after="160" w:before="400" w:line="480" w:lineRule="auto"/>')
    expect(heading1).toContain('<w:jc w:val="center"/>')
    const doc = await docXml(md)
    expect(doc).toContain('<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>')
  })

  it('tables and code keep their compact spacing; quotes follow line spacing', async () => {
    const md = '---\nline-spacing: 2\nalign: right\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> 引用一段\n\n```\ncode line\n```\n'
    const doc = await docXml(md)
    // Table cells: 276 fixed line, header centered by the table itself — no 480, no jc=right.
    expect(doc).toContain('<w:spacing w:after="0" w:before="0" w:line="276" w:lineRule="auto"/>')
    expect(doc).not.toMatch(/<w:spacing[^>]*w:line="480"[^>]*\/><w:jc w:val="right"\/>/)
    // Code block: 276 + 120/120, untouched by the body line spacing.
    expect(doc).toContain('<w:spacing w:after="120" w:before="120" w:line="276" w:lineRule="auto"/>')
    // Blockquote IS body text and follows both.
    expect(doc).toContain('<w:spacing w:after="0" w:before="0" w:line="480" w:lineRule="auto"/><w:ind w:left="240"/><w:jc w:val="right"/>')
  })

  it('A5 landscape swaps the pgSz dimensions; margins and columns land in sectPr', async () => {
    const doc = await docXml(
      '---\npage: a5\norientation: landscape\nmargin: 2cm, 2.5cm, 2cm, 2.5cm\ncolumns: 2\n---\n\nx\n',
    )
    // buildPageSetup passes the nominal PORTRAIT dims and lets the docx library
    // swap on orient=landscape — bottom line is 11906×8391 on the page.
    expect(doc).toContain('<w:pgSz w:w="11906" w:h="8391" w:orient="landscape"/>')
    expect(doc).toContain('<w:pgMar w:top="1134" w:right="1417" w:bottom="1134" w:left="1417" w:header="708" w:footer="708" w:gutter="0"/>')
    expect(doc).toContain('<w:cols w:num="2"/>')
  })

  it('frontmatter issues become one italic note paragraph, and the doc still builds', async () => {
    const doc = await docXml('---\nline-spacing: 9\npage: b5\n---\n\n正文\n')
    expect(doc).toContain('注：frontmatter line-spacing 需是 0.5–5 的倍数、或带单位的固定值（如 28pt / &gt;=20pt），收到「9」；page 需是 a4 / a5 / letter / legal 之一，收到「b5」——已忽略对应项。')
    expect(doc).toContain('<w:pgSz w:w="11906" w:h="16838" w:orient="portrait"/>')
  })
})

describe('docx page geometry units (P0)', () => {
  it('bare numbers are centimetres; explicit units convert to twips', () => {
    expect(parseMargin('2')).toEqual({ top: 1134, right: 1134, bottom: 1134, left: 1134 })
    expect(parseMargin('2cm')).toEqual({ top: 1134, right: 1134, bottom: 1134, left: 1134 })
    expect(parseMargin('2.54cm')).toEqual({ top: 1440, right: 1440, bottom: 1440, left: 1440 })
    expect(parseMargin('1in')).toEqual({ top: 1440, right: 1440, bottom: 1440, left: 1440 })
    expect(parseMargin('72pt')).toEqual({ top: 1440, right: 1440, bottom: 1440, left: 1440 })
    expect(parseMargin('25.4mm')).toEqual({ top: 1440, right: 1440, bottom: 1440, left: 1440 })
  })

  it('four parts are top/right/bottom/left, in order', () => {
    expect(parseMargin('1cm, 2cm, 3cm, 4cm')).toEqual({ top: 567, right: 1134, bottom: 1701, left: 2268 })
  })

  it('two parts / junk / out-of-range values all return null (no partial margins)', () => {
    expect(parseMargin('2cm, 3cm')).toBeNull()
    expect(parseMargin('')).toBeNull()
    expect(parseMargin('abc')).toBeNull()
    expect(parseMargin('-1cm')).toBeNull()
    expect(parseMargin('2px')).toBeNull()
    expect(parseMargin('13cm')).toBeNull() // 7370 > 7200
    expect(parseMargin('12.7cm')).toEqual({ top: 7200, right: 7200, bottom: 7200, left: 7200 })
  })

  it('pageSizeTwips returns portrait dims and swaps them for landscape', () => {
    for (const page of ['a4', 'a5', 'letter', 'legal'] as const) {
      expect(pageSizeTwips(page, 'portrait')).toEqual(PAGE_SIZES[page])
      expect(pageSizeTwips(page, 'landscape')).toEqual({
        width: PAGE_SIZES[page].height,
        height: PAGE_SIZES[page].width,
      })
    }
  })
})

describe('docx frontmatter font / table-widths (P1)', () => {
  const TABLE_MD = '| a | b | c |\n|---|---|---|\n| 1 | 2 | 3 |\n'
  async function docXml(md: string): Promise<string> {
    const zip = new AdmZip(await markdownToDocxBuffer(md))
    return zip.getEntry('word/document.xml')!.getData().toString('utf8')
  }
  async function stylesXml(md: string): Promise<string> {
    const zip = new AdmZip(await markdownToDocxBuffer(md))
    return zip.getEntry('word/styles.xml')!.getData().toString('utf8')
  }
  /** The <w:style> body for one styleId (pPr + rPr), not the whole file. */
  function styleOf(styles: string, styleId: string): string {
    const start = styles.indexOf(`w:styleId="${styleId}"`)
    expect(start).toBeGreaterThan(-1)
    return styles.slice(start, styles.indexOf('</w:style>', start))
  }
  const gridCols = (xml: string): string[] => xml.match(/<w:gridCol w:w="\d+"\/>/g) ?? []

  it('font fills all four rFonts slots on the default run; a bare name reuses it', async () => {
    const styles = await stylesXml('---\nfont: Times New Roman | 宋体\n---\n\n正文\n')
    const rFonts = (styles.match(/<w:rFonts[^>]*\/>/g) ?? []).find((tag) => tag.includes('w:eastAsia="宋体"')) ?? ''
    expect(rFonts).toContain('w:ascii="Times New Roman"')
    expect(rFonts).toContain('w:hAnsi="Times New Roman"')
    expect(rFonts).toContain('w:cs="Times New Roman"')
    const single = await stylesXml('---\nfont: DejaVu Sans\n---\n\n正文\n')
    const one = (single.match(/<w:rFonts[^>]*\/>/g) ?? []).find((tag) => tag.includes('DejaVu Sans')) ?? ''
    for (const slot of ['ascii', 'hAnsi', 'eastAsia', 'cs']) expect(one).toContain(`w:${slot}="DejaVu Sans"`)
  })

  it('heading-font reaches the Heading styles only; font alone leaves them inheriting', async () => {
    const withHeadingFont = styleOf(
      await stylesXml('---\nfont: DejaVu Sans\nheading-font: Arial\n---\n\n# 标题\n\n正文\n'),
      'Heading1',
    )
    expect(withHeadingFont).toMatch(/<w:rFonts[^>]*w:ascii="Arial"/)
    const bodyOnly = styleOf(await stylesXml('---\nfont: DejaVu Sans\n---\n\n# 标题\n\n正文\n'), 'Heading1')
    expect(bodyOnly).not.toContain('<w:rFonts')
  })

  it('invalid font / table-widths values each report the key and the raw input', () => {
    expect(
      parseDocxFrontmatter('---\nfont: a|b|c\nheading-font: x|y|z\ntable-widths: 1cm, 20%\n---\n\nx\n').issues,
    ).toEqual([
      'font 需是字体名或「西文 | 中文」两段写法，收到「a|b|c」',
      'heading-font 需是字体名或「西文 | 中文」两段写法，收到「x|y|z」',
      'table-widths 需是 1–32 个列宽（如 20%, 30%, 50% 或 2cm, 4cm, 3cm），收到「1cm, 20%」',
    ])
  })

  it('percent table-widths are normalised to the text area and the table stays 100% wide', async () => {
    const xml = await docXml(`---\ntable-widths: 2, 3, 5\n---\n\n${TABLE_MD}`)
    expect(gridCols(xml)).toEqual([
      '<w:gridCol w:w="1805"/>',
      '<w:gridCol w:w="2708"/>',
      '<w:gridCol w:w="4513"/>',
    ])
    const tblW = /<w:tblW[^>]*\/>/.exec(xml)?.[0] ?? ''
    expect(tblW).toContain('w:type="pct"')
    expect(tblW).toContain('w:w="5000"')
  })

  it('absolute table-widths make tblW the DXA sum of the columns', async () => {
    const xml = await docXml(`---\ntable-widths: 2cm, 3cm, 4cm\n---\n\n${TABLE_MD}`)
    expect(gridCols(xml)).toEqual([
      '<w:gridCol w:w="1134"/>',
      '<w:gridCol w:w="1701"/>',
      '<w:gridCol w:w="2268"/>',
    ])
    const tblW = /<w:tblW[^>]*\/>/.exec(xml)?.[0] ?? ''
    expect(tblW).toContain('w:type="dxa"')
    expect(tblW).toContain('w:w="5103"')
  })

  it('a column-count mismatch keeps the table equal-width and says so in the note', async () => {
    const xml = await docXml(`---\ntable-widths: 2, 3\n---\n\n${TABLE_MD}`)
    expect(xml).toContain(
      '注：frontmatter table-widths 有 2 个值，与 3 列的表格不符——该表保持等宽——已忽略对应项。',
    )
    const widths = gridCols(xml).map((tag) => Number(/w:w="(\d+)"/.exec(tag)?.[1] ?? 0))
    expect(widths).toHaveLength(3)
    expect(new Set(widths).size).toBe(1)
  })
})

describe('docx generation fixed/min line spacing + indents (P2)', () => {
  async function docXml(md: string): Promise<string> {
    const zip = new AdmZip(await markdownToDocxBuffer(md))
    return zip.getEntry('word/document.xml')!.getData().toString('utf8')
  }
  const indOf = (xml: string): string => /<w:ind[^>]*\/>/.exec(xml)?.[0] ?? ''

  it('a numeric line-spacing stays a multiple; unit strings become fixed/minimum heights', async () => {
    expect(await docXml('---\nline-spacing: 1.5\n---\n\n正文\n')).toContain(
      '<w:spacing w:after="120" w:line="360" w:lineRule="auto"/>',
    )
    expect(await docXml('---\nline-spacing: 28pt\n---\n\n正文\n')).toContain(
      '<w:spacing w:after="120" w:line="560" w:lineRule="exact"/>',
    )
    expect(await docXml('---\nline-spacing: >=20pt\n---\n\n正文\n')).toContain(
      '<w:spacing w:after="120" w:line="400" w:lineRule="atLeast"/>',
    )
  })

  it('hanging / left / right indents land on the body paragraphs together', async () => {
    const ind = indOf(await docXml('---\nhanging-indent: 2\nleft-indent: 1cm\nright-indent: 0.5cm\n---\n\n正文\n'))
    // 2 chars × 11pt × 20 = 440; 1cm = 567; 0.5cm = 283. The docx library's
    // createIndent has no hangingChars slot (only firstLineChars), so the
    // generated file carries the resolved twips — the requested character
    // count is fully expressed at the document base size.
    expect(ind).toContain('w:hanging="440"')
    expect(ind).toContain('w:left="567"')
    expect(ind).toContain('w:right="283"')
    expect(ind).not.toContain('w:firstLine')
  })

  it('indent and hanging-indent are mutually exclusive; the later key loses with an issue', () => {
    expect(parseDocxFrontmatter('---\nindent: 2\nhanging-indent: 2\n---\n\nx\n')).toMatchObject({
      design: { indent: 2 },
      issues: ['indent 与 hanging-indent 只能二选一——已忽略 hanging-indent'],
    })
  })

  it('invalid indent/line-spacing values each report the key and the raw input', () => {
    expect(
      parseDocxFrontmatter('---\nhanging-indent: 9\nleft-indent: abc\nright-indent: 40cm\nline-spacing: 12\n---\n\nx\n')
        .issues,
    ).toEqual([
      'hanging-indent 需是 0–8 的字符数，收到「9」',
      'left-indent 需是一个尺寸（如 0.74cm / 28pt / 0.3in），收到「abc」',
      'right-indent 需是一个尺寸（如 0.74cm / 28pt / 0.3in），收到「40cm」',
      'line-spacing 需是 0.5–5 的倍数、或带单位的固定值（如 28pt / >=20pt），收到「12」',
    ])
  })

  it('parseLineSpacing accepts both JS numbers and numeric strings, and refuses bad pt values', async () => {
    const { parseLineSpacing } = await import('../src/shared/office/line-spacing')
    expect(parseLineSpacing(1.5)).toEqual({ rule: 'auto', twips: 360 })
    expect(parseLineSpacing('1.5')).toEqual({ rule: 'auto', twips: 360 })
    expect(parseLineSpacing('28pt')).toEqual({ rule: 'exact', twips: 560 })
    expect(parseLineSpacing('≥20pt')).toEqual({ rule: 'atLeast', twips: 400 })
    expect(parseLineSpacing('atleast 20 pt')).toEqual({ rule: 'atLeast', twips: 400 })
    expect(parseLineSpacing('0.25pt')).toBeNull()
    expect(parseLineSpacing('201pt')).toBeNull()
    expect(parseLineSpacing('28cm')).toBeNull()
    expect(parseLineSpacing(6)).toBeNull()
    expect(parseLineSpacing(null)).toBeNull()
  })
})

describe('xlsx style ops (M5)', () => {
  async function sheetBuf(): Promise<Buffer> {
    const { sheetsToXlsxBuffer } = await import('../src/main/office-export/md-tables')
    return sheetsToXlsxBuffer([{ name: '数据', rows: [['项目', '数量'], ['苹果', 3], ['香蕉', 5]] }])
  }

  it('set_style / set_column_width / freeze_panes pass their read-backs', async () => {
    const buf = await sheetBuf()
    const out = await editXlsx(buf, [
      { op: 'set_style', cells: 'A1:B1', bold: true, fill: 'F0F0F0', align: 'center' },
      { op: 'set_column_width', columns: 'A:C', width: 18 },
      { op: 'freeze_panes', cell: 'A2' },
    ] as never)
    expect(out.results.every((r) => r.ok)).toBe(true)
    expect(out.warnings).toEqual([])
    // The splits ARE the freeze: a pane without xSplit/ySplit freezes nothing
    // in Excel/WPS, and the exceljs round-trip cannot see the gap. Assert the
    // pane XML the client will actually open ('A2' ⇒ ySplit=1, xSplit absent=0).
    const sheetXml = new AdmZip(out.buffer).getEntry('xl/worksheets/sheet1.xml')!.getData().toString('utf8')
    const pane = /<pane[^>]*\/?>/.exec(sheetXml)?.[0] ?? ''
    expect(pane).toContain('state="frozen"')
    expect(pane).toContain('ySplit="1"')
    expect(pane).not.toContain('xSplit="0"')
  })

  it('freeze_panes B2 writes BOTH splits (the bug the round-trip gate missed)', async () => {
    const buf = await sheetBuf()
    const out = await editXlsx(buf, [{ op: 'freeze_panes', cell: 'B2' }] as never)
    const sheetXml = new AdmZip(out.buffer).getEntry('xl/worksheets/sheet1.xml')!.getData().toString('utf8')
    const pane = /<pane[^>]*\/?>/.exec(sheetXml)?.[0] ?? ''
    expect(pane).toContain('xSplit="1"')
    expect(pane).toContain('ySplit="1"')
    expect(pane).toContain('topLeftCell="B2"')
  })

  it('an illegal color refuses loudly', async () => {
    const buf = await sheetBuf()
    await expect(editXlsx(buf, [{ op: 'set_style', cells: 'A1', color: 'zzz' }] as never)).rejects.toThrow(/RRGGBB/)
  })

  it('a runaway range (>50k cells) refuses', async () => {
    const buf = await sheetBuf()
    await expect(editXlsx(buf, [{ op: 'set_style', cells: 'A1:XFD1048576' }] as never)).rejects.toThrow(/50,000/)
  })

  it('the generation rider bolds the header and sizes columns', async () => {
    const buf = await sheetBuf()
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as unknown as ArrayBuffer)
    const ws = wb.getWorksheet('数据')!
    expect(ws.getRow(1).font?.bold).toBe(true)
    expect((ws.getColumn(1).width ?? 0)).toBeGreaterThan(2)
  })

  it('the OOXML path refuses the style ops', async () => {
    // Build a workbook that carries a chart part → needsOOXMLPath hits.
    const buf = await sheetBuf()
    const zip = new AdmZip(buf)
    zip.addFile('xl/charts/chart1.xml', Buffer.from('<chart/>'))
    const withChart = zip.toBuffer()
    await expect(editXlsxOOXML(withChart, [{ op: 'set_style', cells: 'A1:B1', bold: true }])).rejects.toThrow(/暂不支持/)
  })
})
