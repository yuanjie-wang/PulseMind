// PLAN-office-export M1: the pure-function generation engines. Every assertion
// reads REAL product bytes — the docx is unzipped, the xlsx is read back with
// the same exceljs the service ships, the CSV's first byte is the BOM — so a
// mapper that "runs" but writes wrong cells cannot pass.
import AdmZip from 'adm-zip'
import ExcelJS from 'exceljs'
import { describe, it, expect } from 'vitest'
import { inferCellValue } from '../src/main/office-export/cell-type'
import { markdownToSheets, sheetsToXlsxBuffer, sanitizeSheetName, dedupeSheetNames } from '../src/main/office-export/md-tables'
import { markdownToDocxBuffer, structuredToDocxBuffer, mdImagePaths, parseDocxFrontmatter } from '../src/main/office-export/md-to-docx'
import { normalizeStructuredDocx } from '../src/main/office-export/docx-blocks'
import { chartToSvg, mdChartSpecs } from '../src/main/office-export/docx-charts'
import { csvFromSheet, csvToSheet } from '../src/main/office-export/csv-io'

async function docxDocumentXml(md: string): Promise<string> {
  const buf = await markdownToDocxBuffer(md)
  expect(buf.length).toBeGreaterThan(1000)
  return new AdmZip(buf).readAsText('word/document.xml')
}

/** Paragraph texts in document order — a mapper that emits the right runs in
 *  the wrong <w:p> order still passes a contains() check, so order needs its
 *  own reader. */
async function docxParagraphTexts(md: string): Promise<string[]> {
  const xml = await docxDocumentXml(md)
  return xml
    .split('<w:p>')
    .slice(1)
    .map((chunk) => {
      let text = ''
      const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g
      let m: RegExpExecArray | null
      while ((m = re.exec(chunk))) text += m[1]
      return text
    })
}

async function docxPart(md: string, part: string): Promise<string> {
  const buf = await markdownToDocxBuffer(md)
  return new AdmZip(buf).readAsText(part)
}

const stripTags = (xml: string): string => xml.replace(/<[^>]+>/g, '')

describe('cell-type (D5 whitelist)', () => {
  it('converts strict round-trip numerics only', () => {
    expect(inferCellValue('42')).toBe(42)
    expect(inferCellValue('-3.5')).toBe(-3.5)
    expect(inferCellValue('0.5')).toBe(0.5)
  })
  it('keeps leading zeros (工号), over-long digit strings and date-like text as TEXT', () => {
    expect(inferCellValue('007')).toBe('007')
    expect(inferCellValue('12345678901234567890')).toBe('12345678901234567890')
    expect(inferCellValue('2026-09')).toBe('2026-09')
    expect(inferCellValue('2026/09/18')).toBe('2026/09/18')
  })
  it('accepts well-formed thousand groups via comma-strip round-trip; malformed groups stay text', () => {
    expect(inferCellValue('1,234')).toBe(1234)
    expect(inferCellValue('12,345,678.9')).toBe(12345678.9)
    expect(inferCellValue('1,23')).toBe('1,23')
  })
  it('refuses hex/exponent/empty shapes Number() would accept', () => {
    expect(inferCellValue('0x1A')).toBe('0x1A')
    expect(inferCellValue('1e5')).toBe('1e5')
    expect(inferCellValue('Infinity')).toBe('Infinity')
    expect(inferCellValue('')).toBeNull()
  })
})

describe('sheet names (D4 + sanitize + D6 dedupe)', () => {
  it('sanitizes forbidden chars, caps at 31 chars, empty falls back', () => {
    expect(sanitizeSheetName('Q[1]:*?/\\')).toBe('Q1')
    expect(sanitizeSheetName('x'.repeat(40))).toHaveLength(31)
    expect(sanitizeSheetName('///')).toBe('Sheet1')
  })
  it('dedupes case-insensitively with the -2 suffix (D6, sheet dimension)', () => {
    // 销售与 SALES 不冲突（大小写折叠只在同名内进行）；第二个 销售-2 撞上第一个衍生名
    expect(dedupeSheetNames(['销售', '销售', '销售-2', 'sales', 'SALES'])).toEqual(['销售', '销售-2', '销售-2-2', 'sales', 'SALES-2'])
  })
})

describe('sheet-name dedupe keeps the 31-char budget (full_20261011 M11-P1-2)', () => {
  it('the suffix counts against the cap — a 31-char duplicate stays ≤31 after -2', () => {
    const long = 'x'.repeat(31)
    const out = dedupeSheetNames([long, long])
    expect(out[0]).toHaveLength(31)
    expect(out[1]).toHaveLength(31)
    expect(out[1]).not.toBe(out[0])
    // …and the produced pair is addWorksheet-clean end to end:
    return sheetsToXlsxBuffer([
      { name: out[0], rows: [['a']] },
      { name: out[1], rows: [['b']] },
    ]).then((buf) => expect(buf.length).toBeGreaterThan(0))
  })

  it('a name pushed past 31 chars is refused with a diagnosable error, not exceljs\'s throw', async () => {
    await expect(sheetsToXlsxBuffer([{ name: 'y'.repeat(32), rows: [['a']] }]))
      .rejects.toThrow(/工作表名超过 31 字符/)
    await expect(sheetsToXlsxBuffer([
      { name: 'dup', rows: [['a']] },
      { name: 'DUP', rows: [['b']] },
    ])).rejects.toThrow(/工作表重名/)
  })
})

describe('list-item nested blocks render as blocks (full_20261011 M11-P1-1)', () => {
  it('an indented code fence inside a list item renders as a real code block, not flattened text', async () => {
    const md = [
      '1. 安装依赖',
      '',
      '   ```bash',
      '   npm install foo',
      '   ```',
      '',
      '2. 后续步骤',
    ].join('\n')
    const buf = await markdownToDocxBuffer(md)
    const xml = new AdmZip(buf).readFile('word/document.xml')!.toString('utf8')
    // The real code block carries the grey fill; the flattened version was
    // bare text inside the numbered paragraph.
    expect(xml).toContain('w:shd')
    expect(xml).toContain('npm install foo')
    expect((await docxParagraphTexts(md)).join('\n')).not.toContain('安装依赖npm install foo')
  })

  it('an indented table inside a list item renders as a real table, not raw pipes', async () => {
    const md = [
      '1. 配置表',
      '',
      '   | 键 | 值 |',
      '   |---|---|',
      '   | a | 1 |',
    ].join('\n')
    const buf = await markdownToDocxBuffer(md)
    const xml = new AdmZip(buf).readFile('word/document.xml')!.toString('utf8')
    expect(xml).toContain('<w:tbl>')
    expect(xml).not.toContain('| 键 | 值 |')
  })
})

describe('markdown → sheets (D4: H2 opens a sheet, heading names it)', () => {
  it('splits each H2 section into its own named sheet; pre-heading table lands in Sheet1', () => {
    const md = [
      '| a | b |',
      '|---|---|',
      '| 1 | 2 |',
      '',
      '## 一月',
      '',
      '| 名称 | 数量 |',
      '|---|---|',
      '| 甲 | 12 |',
      '',
      '## 二月',
      '',
      '| 名称 | 数量 |',
      '|---|---|',
      '| 乙 | 34 |',
    ].join('\n')
    const sheets = markdownToSheets(md)
    expect(sheets.map((s) => s.name)).toEqual(['Sheet1', '一月', '二月'])
    expect(sheets[0].rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
    expect(sheets[1].rows).toEqual([
      ['名称', '数量'],
      ['甲', '12'],
    ])
  })

  it('flattens inline markup in cells (bold header cell reads as plain text)', () => {
    const sheets = markdownToSheets('| 名称 | 数量 |\n|---|---|\n| **甲** | 12 |')
    expect(sheets[0].rows).toEqual([
      ['名称', '数量'],
      ['甲', '12'],
    ])
  })

  it('two same-named H2s dedupe to X / X-2', () => {
    const sheets = markdownToSheets('## 销售\n\n| a |\n|---|\n| 1 |\n\n## 销售\n\n| b |\n|---|\n| 2 |')
    expect(sheets.map((s) => s.name)).toEqual(['销售', '销售-2'])
  })
})

describe('sheets → real xlsx buffer', () => {
  it('reads back with exceljs: values typed per D5, numbers are numbers', async () => {
    const buf = await sheetsToXlsxBuffer([
      {
        name: '人员',
        rows: [
          ['姓名', '工号', '数量', '备注'],
          ['张三', '007', '42', '2026-09'],
        ],
      },
    ])
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as unknown as ArrayBuffer)
    expect(wb.worksheets).toHaveLength(1)
    expect(wb.worksheets[0].name).toBe('人员')
    const row = wb.worksheets[0].getRow(2)
    expect(row.getCell(1).value).toBe('张三')
    expect(row.getCell(2).value).toBe('007') // 前导零 → 文本
    expect(row.getCell(3).value).toBe(42) // 纯数字 → 数值
    expect(row.getCell(4).value).toBe('2026-09') // 日期样 → 文本
  })

  it('one sheet per H2 section (D4), both readable', async () => {
    const sheets = markdownToSheets('## 一\n\n| a |\n|---|\n| 1 |\n\n## 二\n\n| b |\n|---|\n| 2 |')
    const buf = await sheetsToXlsxBuffer(sheets)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buf as unknown as ArrayBuffer)
    expect(wb.worksheets.map((w) => w.name)).toEqual(['一', '二'])
  })
})

describe('csv io', () => {
  it('output starts with the UTF-8 BOM (WPS/Excel 中文乱码预防) and quotes properly', () => {
    const csv = csvFromSheet({
      name: 'S',
      rows: [
        ['名称', '备注'],
        ['甲', '含,逗号'],
        ['乙', '含"引号'],
      ],
    })
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv).toContain('含,逗号')
    expect(csv).toContain('"含""引号"')
  })
  it('input parses through exceljs and round-trips', async () => {
    const sheet = await csvToSheet('\uFEFF名称,数量\n甲,12\n,空\n')
    expect(sheet.rows[0]).toEqual(['名称', '数量'])
    expect(sheet.rows[1]).toEqual(['甲', '12'])
    expect(sheet.rows[2]).toEqual(['', '空'])
  })
})

describe('markdown → real docx (附录 A mapping)', () => {
  it('headings 1-6 map to Heading1-6 styles', async () => {
    const xml = await docxDocumentXml('# 一\n\n## 二\n\n### 三\n\n#### 四\n\n##### 五\n\n###### 六')
    for (const level of [1, 2, 3, 4, 5, 6]) {
      expect(xml).toContain(`w:val="Heading${level}"`)
    }
  })

  it('inline styles: bold / italic / strike / codespan, links become hyperlinks', async () => {
    const md = '段落 **加粗** *斜体* ~~删除~~ `代码` [链接文字](https://example.com/a)'
    const xml = await docxDocumentXml(md)
    expect(xml).toContain('加粗')
    expect(xml).toContain('<w:b/>')
    expect(xml).toContain('斜体')
    expect(xml).toContain('<w:i/>')
    expect(xml).toContain('删除')
    expect(xml).toContain('<w:strike/>')
    expect(xml).toContain('代码')
    expect(xml).toContain('Courier New')
    expect(xml).toContain('w:hyperlink')
    expect(xml).toContain('链接文字')
    expect(await docxPart(md, 'word/_rels/document.xml.rels')).toContain('https://example.com/a')
  })

  it('unordered and ordered lists render as real numbering paragraphs', async () => {
    const xml = await docxDocumentXml('- 项目一\n  - 嵌套\n\n1. 第一\n2. 第二')
    expect(xml).toContain('项目一')
    expect(xml).toContain('嵌套')
    expect(xml).toContain('w:numPr')
    expect(xml).toContain('第一')
  })

  it('nested list: every child renders AFTER its own parent item (document order)', async () => {
    const paras = await docxParagraphTexts('# T\n\n- parent one\n  - child A\n  - child B\n- parent two\n')
    const idx = (needle: string) => paras.findIndex((t) => t.includes(needle))
    const [iParent, iChildA, iChildB, iParentTwo] = [idx('parent one'), idx('child A'), idx('child B'), idx('parent two')]
    expect(iParent).toBeGreaterThanOrEqual(0)
    expect(iChildA).toBeGreaterThan(iParent)
    expect(iChildB).toBeGreaterThan(iChildA)
    expect(iParentTwo).toBeGreaterThan(iChildB)
  })

  it('tables: bold header with shading, typed cells keep inline bold', async () => {
    const xml = await docxDocumentXml('| 名称 | 数量 |\n|---|---|\n| **甲** | 12 |')
    expect(xml).toContain('<w:tbl>')
    // header shading
    expect(xml.toUpperCase()).toContain('F2F3F5')
    // header cell text exists; bold count ≥1 (header cells forced bold)
    expect(xml).toContain('名称')
  })

  it('code block: monospace shaded paragraphs; registered languages get oneLight syntax runs', async () => {
    const xml = await docxDocumentXml('```js\nconst a = 1;\n```')
    expect(stripTags(xml)).toContain('const a = 1;')
    expect(xml.toUpperCase()).toContain('F5F5F5')
    expect(xml).toContain('Courier New')
    expect(xml).toContain('A626A4') // keyword 紫色（oneLight，与聊天侧 Prism 同源）
    expect(xml).toContain('986801') // number 橙色
  })

  it('unregistered language falls back to plain monospace (no run colors)', async () => {
    const xml = await docxDocumentXml('```octave\nA = 1\n```')
    expect(stripTags(xml)).toContain('A = 1')
    expect(xml).not.toContain('<w:color') // run 级零着色（边框的 w:color 属性不算）
  })

  it('blockquote: indented bordered paragraph; hr renders a rule', async () => {
    const xml = await docxDocumentXml('> 引用文字\n\n---')
    expect(xml).toContain('引用文字')
    expect(xml).toContain('w:left')
    expect(xml).toContain('single')
  })

  it('image degrades to a visible placeholder plus the closing honesty note — never silent loss', async () => {
    const xml = await docxDocumentXml('前言\n\n![流程图](assets/flow.png)')
    expect(xml).toContain('[图片:流程图，正文不支持]')
    expect(stripTags(xml)).toContain('图片在 Word 导出中不支持')
  })

  it('an image href with a bare "%" is not valid percent-encoding: degrade, never crash', async () => {
    // decodeURI("img/50%.png") throws URIError — the export must degrade the
    // image to its placeholder, not fail the whole document.
    const xml = await docxDocumentXml('![pic](img/50%.png)\n')
    expect(xml).toContain('[图片:pic，正文不支持]')
    expect(mdImagePaths('![pic](img/50%.png)\n')).toEqual([{ href: 'img/50%.png' }])
  })

  it('Chinese and mixed CJK/Latin survive the round trip', async () => {
    const xml = await docxDocumentXml('# 项目报告\n\n中文与 English 混排、以及「标点」和数字 12345。')
    expect(xml).toContain('项目报告')
    expect(xml).toContain('中文与 English 混排、以及「标点」和数字 12345。')
  })
})

describe('docx fontSize (generation-side font control)', () => {
  async function stylesFor(fontSize?: number): Promise<{ styles: string; docDefaults: string }> {
    const buf = await markdownToDocxBuffer('# 标题\n\n正文内容。', undefined, fontSize !== undefined ? { fontSize } : undefined)
    const styles = new AdmZip(buf).readAsText('word/styles.xml')
    return { styles, docDefaults: styles.slice(styles.indexOf('<w:docDefaults>'), styles.indexOf('</w:docDefaults>')) }
  }
  const headingBlock = (styles: string, id: string): string => styles.match(new RegExp(`w:styleId="${id}"[\\s\\S]*?</w:style>`))?.[0] ?? ''

  it('the document defaults always carry the design: font stack + 11pt base body', async () => {
    const { docDefaults } = await stylesFor()
    expect(docDefaults).toContain('Calibri')
    expect(docDefaults).toContain('微软雅黑')
    expect(docDefaults).toContain('<w:sz w:val="22"/>') // BODY_BASE_PT pinned explicitly, not Word's ambient default
  })

  it('fontSize lands as the body default in half-points (10.5pt → 21)', async () => {
    const { docDefaults } = await stylesFor(10.5)
    expect(docDefaults).toContain('<w:sz w:val="21"/>')
    expect(docDefaults).toContain('<w:szCs w:val="21"/>')
  })

  it('Heading1–6 scale off the 11pt baseline in the near-black ink (the lib replaces the whole run)', async () => {
    const { styles } = await stylesFor(14)
    expect(headingBlock(styles, 'Heading1')).toContain('<w:sz w:val="56"/>') // 22pt × 14/11
    expect(headingBlock(styles, 'Heading1')).toContain('w:val="1F2329"')
    expect(headingBlock(styles, 'Heading1')).toContain('<w:b/>')
    expect(headingBlock(styles, 'Heading2')).toContain('<w:sz w:val="41"/>') // 16pt × 14/11
    expect(headingBlock(styles, 'Heading3')).toContain('<w:sz w:val="36"/>') // 14pt × 14/11
    expect(headingBlock(styles, 'Heading4')).toContain('<w:sz w:val="31"/>') // 12pt × 14/11
    // 标题样式不带底线（w:pBdr）——导出件里那条「分割线」曾来自 H1/H2 的
    // 固定下边框，2026-12-20 user 裁定删除
    for (const id of ['Heading1', 'Heading2', 'Heading3', 'Heading4', 'Heading5', 'Heading6']) {
      expect(headingBlock(styles, id)).not.toContain('w:pBdr')
    }
  })

  it('body runs carry NO explicit size — they inherit the document default', async () => {
    const buf = await markdownToDocxBuffer('正文内容。', undefined, { fontSize: 14 })
    const xml = new AdmZip(buf).readAsText('word/document.xml')
    expect(xml).toContain('正文内容。')
    expect(xml).not.toContain('<w:sz')
  })

  it('the code block and the degradation note scale with fontSize', async () => {
    const code = await markdownToDocxBuffer('```js\nconst a = 1\n```', undefined, { fontSize: 14 })
    expect(new AdmZip(code).readAsText('word/document.xml')).toContain('<w:sz w:val="23"/>') // 9pt × 14/11
    const plainCode = await markdownToDocxBuffer('```js\nconst a = 1\n```')
    expect(new AdmZip(plainCode).readAsText('word/document.xml')).toContain('<w:sz w:val="18"/>')
    const note = await markdownToDocxBuffer('![x](a.png)', undefined, { fontSize: 14 })
    expect(new AdmZip(note).readAsText('word/document.xml')).toContain('<w:sz w:val="23"/>')
  })
})

describe('docx style system (2026-10-01: markdowner export-CSS ported into OOXML)', () => {
  it('lists ride the custom ladder — paragraph indents replace the lib defaults (orphan nested bullets)', async () => {
    const md = '- 项目一\n  - 嵌套\n\n1. 第一\n2. 第二'
    const xml = await docxDocumentXml(md)
    // bullet at 240→text 480; the nested level at 720→960 (the old lib default
    // jumped nested bullets to 1440+ with the ordered parent at 0)
    expect(xml).toContain('<w:ind w:left="480" w:hanging="240"/>')
    expect(xml).toContain('<w:ind w:left="960" w:hanging="240"/>')
    const numbering = await docxPart(md, 'word/numbering.xml')
    expect(numbering).toContain('w:val="bullet"')
    expect(numbering).toContain('w:val="•"')
    expect(numbering).toContain('w:val="◦"')
    expect(numbering).toContain('w:val="▪"')
    expect(numbering).toContain('w:val="decimal"')
    expect(numbering).toContain('w:val="%1."')
  })

  it('tables: light-grey hairline grid (no black auto borders), roomier padding, centered header', async () => {
    const xml = await docxDocumentXml('| 名称 | 数量 |\n|---|---|\n| **甲** | 12 |')
    expect(xml.toUpperCase()).toContain('C9CBD1')
    expect(xml).not.toContain('w:color="auto"')
    // cell margins land per-cell (w:tcMar 80/120), not as a table-level default
    expect(xml).toContain('<w:tcMar>')
    expect(xml).toContain('<w:jc w:val="center"/>')
  })

  it('blockquote: app-link-blue left bar over the link-bg wash', async () => {
    const xml = await docxDocumentXml('> 引用文字')
    // 竖线是主题色 70% 叠白的柔化条：mixOverWhite('1677FF', 0.7) → 5CA0FF；
    // 底纹仍是 8% 叠白的 ECF4FF。
    expect(xml).toContain('w:color="5CA0FF"')
    expect(xml.toUpperCase()).toContain('ECF4FF')
  })

  it('code block: fill-coloured border box supplies the padding the shading lacks', async () => {
    const xml = await docxDocumentXml('```js\nconst a = 1;\n```')
    expect(xml.toUpperCase()).toContain('F5F5F5')
    // the padding hack: paragraph borders painted in the fill colour
    expect(xml).toContain('w:pBdr')
    expect(xml.toUpperCase()).toContain('W:COLOR="F5F5F5"')
  })

  it('body paragraphs carry the 1.5× line rhythm and a 6pt after-gap', async () => {
    const xml = await docxDocumentXml('正文内容。')
    expect(xml).toContain('w:line="360"')
    expect(xml).toContain('w:after="120"')
  })
})

describe('docx frontmatter design (PLAN-docx-native-styles)', () => {
  const countOf = (needle: string, hay: string): number => hay.split(needle).length - 1

  it('plain md passes through parseDocxFrontmatter untouched (byte-identity substrate)', () => {
    const md = '# 标题\n\n正文。内容里有 --- 分隔线。\n'
    expect(parseDocxFrontmatter(md)).toEqual({ design: {}, body: md, issues: [] })
  })

  it('frontmatter is parsed and stripped; values keep quotes off and keys are case-stable', () => {
    const parsed = parseDocxFrontmatter('---\ntitle: 年度报告\nindent: true\naccent: "#0F766E"\n---\n\n# 正文')
    expect(parsed.design).toEqual({ title: '年度报告', indent: true, accent: '0F766E' })
    expect(parsed.body).not.toContain('title:')
    expect(parsed.body).toContain('# 正文')
  })

  it('unknown keys and unparsable values are NAMED, never silent', async () => {
    const parsed = parseDocxFrontmatter('---\ntocs: true\ntoc: yes\n---\n正文')
    expect(parsed.issues.join('；')).toContain('未识别的键 tocs')
    expect(parsed.issues.join('；')).toContain('toc 的值需是 true/false')
    const xml = await docxDocumentXml('---\ntocs: true\n---\n\n正文内容')
    expect(stripTags(xml)).toContain('frontmatter 未识别的键 tocs')
  })

  it("no frontmatter → today's shape: single sectPr, no header/footer parts, no updateFields", async () => {
    const md = '# 标题\n\n正文。'
    const buf = await markdownToDocxBuffer(md)
    const zip = new AdmZip(buf)
    expect(countOf('<w:sectPr', zip.readAsText('word/document.xml'))).toBe(1)
    expect(zip.readAsText('word/document.xml')).not.toContain('headerReference')
    expect(zip.readAsText('word/document.xml')).not.toContain('footerReference')
    expect(zip.readAsText('word/settings.xml')).not.toContain('updateFields')
    expect(zip.getEntry('word/header1.xml')).toBeNull()
    expect(zip.getEntry('word/footer1.xml')).toBeNull()
  })

  it('title generates a cover (single section + titlePg + trailing page break); a same-text leading H1 is deduped', async () => {
    const md = '---\ntitle: 年度报告\nauthor: 王元杰\ndate: 2026-10-07\n---\n\n# 年度报告\n\n正文开始。'
    const buf = await markdownToDocxBuffer(md)
    const zip = new AdmZip(buf)
    const xml = zip.readAsText('word/document.xml')
    // 单 section：docx-preview 不在同尺寸 section 边界翻页（probe 实测封面与
    // 目录同页流），封面靠 titlePg + 显式分页符在两条渲染引擎里都独占一页。
    expect(countOf('<w:sectPr', xml)).toBe(1)
    expect(xml).toContain('<w:titlePg/>')
    expect(xml).toContain('年度报告')
    expect(xml).toContain('王元杰')
    expect(xml).toContain('2026-10-07')
    // 正文 H1 已被封面吸收：document.xml 里不再有 Heading1 引用
    expect(xml).not.toContain('w:val="Heading1"')
  })

  it('title-align overrides the cover title only (default center; subtitle and body headings untouched)', async () => {
    const defaultMd = '---\ntitle: 封面标题\nsubtitle: 副标题\n---\n\n# 章节'
    const defaultXml = await docxDocumentXml(defaultMd)
    const titleChunk = defaultXml.split('<w:p>').slice(1).find((c) => c.includes('封面标题')) ?? ''
    expect(titleChunk).toContain('<w:jc w:val="center"/>')

    const md = '---\ntitle: 封面标题\ntitle-align: left\nsubtitle: 副标题\n---\n\n# 章节'
    const parsed = parseDocxFrontmatter(md)
    expect(parsed.design.titleAlign).toBe('left')
    const xml = await docxDocumentXml(md)
    const chunks = xml.split('<w:p>').slice(1)
    const coverTitle = chunks.find((c) => c.includes('封面标题')) ?? ''
    const subtitle = chunks.find((c) => c.includes('副标题')) ?? ''
    const heading = chunks.find((c) => c.includes('章节')) ?? ''
    expect(coverTitle).toContain('<w:jc w:val="left"/>')
    expect(subtitle).toContain('<w:jc w:val="center"/>')
    expect(heading).not.toContain('<w:jc')
    expect(parseDocxFrontmatter('---\ntitle-x: y\n---\n正文').issues.join('；')).toContain('未识别的键 title-x')
  })

  it('header/footer generate real parts with PAGE/SECTIONPAGES fields; the cover page is titlePg-exempt', async () => {
    const md = '---\ntitle: T\nheader: 机密文件\nfooter: total\n---\n\n# 一\n\n正文'
    const buf = await markdownToDocxBuffer(md)
    const zip = new AdmZip(buf)
    const xml = zip.readAsText('word/document.xml')
    expect(zip.readAsText('word/header1.xml')).toContain('机密文件')
    const footer = zip.readAsText('word/footer1.xml')
    expect(footer).toContain('PAGE')
    expect(footer).toContain('SECTIONPAGES')
    expect(xml).toContain('headerReference')
    expect(xml).toContain('footerReference')
    expect(xml).toContain('<w:titlePg/>')
    // 空的 first 部件：真 Word 让首页空白，docx-preview 却会回落 default——
    // 显式 first 引用让两侧一致（docx-preview 命中 first 不回落）。
    expect(xml).toContain('w:type="first"')
  })

  it('footer: off and header-only shapes stay legal; footer off emits no footer part', async () => {
    const md = '---\nheader: 只有页眉\nfooter: off\n---\n\n# 一\n\n正文'
    const buf = await markdownToDocxBuffer(md)
    const zip = new AdmZip(buf)
    expect(zip.getEntry('word/header1.xml')).not.toBeNull()
    expect(zip.getEntry('word/footer1.xml')).toBeNull()
  })

  it('toc generates the field with cached entries and updateFields; depth caps the cache', async () => {
    const md = '---\ntoc: true\ntoc-depth: 2\n---\n\n# 一\n\n## 1.1 小节\n\n### 1.1.1 三级\n\n正文'
    const xml = await docxDocumentXml(md)
    expect(xml).toContain('TOC')
    expect(xml).toContain('1-2') // headingStyleRange
    // 缓存条目 = 正文标题投影：1.1 出现两次（正文 + 缓存），三级只出现一次（正文）
    expect(countOf('1.1 小节', xml)).toBe(2)
    expect(countOf('1.1.1 三级', xml)).toBe(1)
    const settings = await docxPart(md, 'word/settings.xml')
    expect(settings).toContain('updateFields')
    expect(xml).toContain('w:type="page"') // 目录后分页
  })

  it('indent: true puts firstLineChars=200 on body paragraphs only (lists/headings untouched)', async () => {
    const md = '---\nindent: true\n---\n\n正文段落甲。\n\n- 列表项\n\n# 标题\n\n正文段落乙。'
    const xml = await docxDocumentXml(md)
    expect(xml).toContain('w:firstLineChars="200"')
    expect(countOf('w:firstLineChars', xml)).toBe(2) // 两个正文段落，仅此而已
  })

  it('accent re-tints quote bar/wash and table header; default accent = byte-stable constants', async () => {
    // mixOverWhite('0F766E'): quote fill 8% → ECF4F3, header fill 6% → F1F7F6,
    // quote bar 70%（柔化竖线）→ 579F9A
    const xml = await docxDocumentXml('---\naccent: "#0F766E"\n---\n\n> 引用\n\n| 甲 | 乙 |\n|---|---|\n| 1 | 2 |')
    expect(xml).toContain('w:color="579F9A"')
    expect(xml).toContain('ECF4F3')
    expect(xml).toContain('F1F7F6')
    const styles = await docxPart('---\naccent: "#0F766E"\n---\n\n# 标题\n\n正文', 'word/styles.xml')
    expect(styles).not.toContain('C3DDDB') // 标题底线已删，25% 调色不再存在
    const def = await docxDocumentXml('> 引用\n\n| 甲 |\n|---|\n| 1 |')
    expect(def).toContain('w:color="5CA0FF"')
    expect(def.toUpperCase()).toContain('ECF4FF')
    expect(def.toUpperCase()).toContain('F2F3F5')
  })

  it('bold+italic compose on the same run (M2 口径变更：***粗斜*** 兼有两标志)', async () => {
    const xml = await docxDocumentXml('段落 ***重点***')
    const runChunk = xml.slice(xml.lastIndexOf('<w:r>', xml.indexOf('重点')), xml.indexOf('重点'))
    expect(runChunk).toContain('<w:b/>')
    expect(runChunk).toContain('<w:i/>')
  })

  it('footnotes: definitions leave the body, references become footnoteReference runs', async () => {
    const md = '正文有引用[^1]，以及第二个[^note]。\n\n[^1]: 第一条脚注内容\n[^note]: 命名脚注内容\n\n更多正文。'
    const buf = await markdownToDocxBuffer(md)
    const zip = new AdmZip(buf)
    const xml = zip.readAsText('word/document.xml')
    expect(countOf('footnoteReference', xml)).toBe(2)
    expect(xml).not.toContain('[^1]')
    expect(xml).not.toContain('[^note]')
    expect(xml).not.toContain('第一条脚注内容') // 定义行离开正文
    const footnotesXml = zip.readAsText('word/footnotes.xml')
    expect(footnotesXml).toContain('第一条脚注内容')
    expect(footnotesXml).toContain('命名脚注内容')
  })

  it('undefined footnote refs stay literal text and are named in the honesty note (only when the doc HAS footnotes)', async () => {
    // 有定义：真引用落 footnoteReference，未定义引用原文照旧 + 降级注点名
    const md = '已有脚注[^1]，还有一个不存在的[^404]。\n\n[^1]: 真脚注内容'
    const buf = await markdownToDocxBuffer(md)
    const zip = new AdmZip(buf)
    const xml = zip.readAsText('word/document.xml')
    expect(countOf('footnoteReference', xml)).toBe(1)
    expect(xml).toContain('[^404]')
    expect(stripTags(xml)).toContain('未定义的脚注引用')
    // 无定义：[^404] 只是普通文本（可能是集合记号），不吓唬人
    const plain = await docxDocumentXml('引用了一个不存在的[^404]脚注。')
    expect(plain).toContain('[^404]')
    expect(plain).not.toContain('footnoteReference')
    expect(stripTags(plain)).not.toContain('未定义的脚注引用')
  })

  // review_20261008 中1: the scan had no fence state — a ```markdown sample's
  // documented `[^1]: …` line was silently eaten AND registered, so an
  // unrelated `[^1]` in the body resolved to a live footnote whose text came
  // from inside a code block. Fence lines are code: kept verbatim, never
  // definitions.
  it('footnote definition lines inside fenced code blocks are kept verbatim and never registered', async () => {
    const md = [
      '引用正文的[^real]。',
      '',
      '```markdown',
      '脚注语法示例：[^1]',
      '[^1]: 这行在代码块里，是示例不是定义',
      '```',
      '',
      '~~~',
      '[^tilde]: 波浪围栏里同样不算',
      '~~~',
      '',
      '[^real]: 真定义内容',
    ].join('\n')
    const buf = await markdownToDocxBuffer(md)
    const zip = new AdmZip(buf)
    const xml = zip.readAsText('word/document.xml')
    // 围栏内的定义行原样保留在代码块里
    expect(xml).toContain('这行在代码块里，是示例不是定义')
    expect(xml).toContain('波浪围栏里同样不算')
    // 只有围栏外的真定义成为活脚注
    expect(countOf('footnoteReference', xml)).toBe(1)
    const footnotesXml = zip.readAsText('word/footnotes.xml')
    expect(footnotesXml).toContain('真定义内容')
    expect(footnotesXml).not.toContain('是示例不是定义')
    expect(footnotesXml).not.toContain('波浪围栏里同样不算')
  })
})

describe('docx chart fences (PLAN-docx-native-styles M9)', () => {
  const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  const FENCE = "```chart\n{\"type\": \"column\", \"categories\": [\"一月\", \"二月\"], \"series\": [{\"name\": \"营收\", \"values\": [12, 30]}]}\n```"

  it('mdChartSpecs scans top-level chart fences in document order', () => {
    const md = FENCE + '\n\n正文\n\n' + FENCE.replace('营收', '成本')
    expect(mdChartSpecs(md)).toHaveLength(2)
    expect(mdChartSpecs('```js\nconst a = 1\n```')).toEqual([])
    // 列表里的围栏不是文档化能力，两边都不认（对齐生成器的顶层计数）
    expect(mdChartSpecs('- 项\n  ```chart\n  {}\n  ```')).toEqual([])
  })

  it('chartToSvg: accent rides series 0 verbatim; pie slices get their own palette', () => {
    const column = chartToSvg({ type: 'column', categories: ['一', '二'], series: [{ name: 'A', values: [1, 2] }, { name: 'B', values: [2, 1] }] }, '0F766E')
    expect(column).toContain('#0F766E') // 主色原样骑系列 0
    expect(column).toContain('<rect') // 柱
    expect(column).not.toContain('undefined')
    const pie = chartToSvg({ type: 'pie', categories: ['甲', '乙', '丙', '丁'], series: [{ name: 's', values: [4, 3, 2, 1] }] }, '0F766E')
    expect(pie).toContain('<path') // 扇形
    const fills = new Set([...pie.matchAll(/fill="([^"]+)"/g)].map((m) => m[1]))
    expect(fills.size).toBeGreaterThanOrEqual(5) // 白底 + 4 切片各自有色
    expect([...fills].some((f) => f === 'undefined')).toBe(false)
  })

  it('chart fence + charts map → embedded image; missing map → code block + named note', async () => {
    const withChart = await markdownToDocxBuffer('图表如下：\n\n' + FENCE, undefined, { charts: new Map([[0, PNG_1PX]]) })
    const xml = new AdmZip(withChart).readAsText('word/document.xml')
    expect(xml).toContain('<w:drawing>')
    expect(xml).not.toContain('营收') // JSON 不再以代码出现
    const without = await markdownToDocxBuffer('图表如下：\n\n' + FENCE)
    const xml2 = new AdmZip(without).readAsText('word/document.xml')
    expect(xml2).not.toContain('<w:drawing>')
    expect(xml2).toContain('营收')
    expect(stripTags(xml2)).toContain('图表（浏览器内核缺席，已按原数据呈现）')
  })
})


describe('structured docx blocks (office_export blocks/design)', () => {
  const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  const CHART = { type: 'column', categories: ['一月', '二月'], series: [{ name: '营收', values: [12, 30] }] }

  const structuredZip = async (
    input: unknown,
    images?: Map<string, Buffer>,
    options?: { fontSize?: number; charts?: Map<number, Buffer> },
  ): Promise<AdmZip> => {
    const buf = await structuredToDocxBuffer(input, images, options)
    expect(buf.length).toBeGreaterThan(1000)
    return new AdmZip(buf)
  }
  const structuredXml = async (input: unknown, images?: Map<string, Buffer>, options?: { fontSize?: number; charts?: Map<number, Buffer> }): Promise<string> =>
    (await structuredZip(input, images, options)).readAsText('word/document.xml')
  const paragraphChunks = (xml: string): string[] => xml.split('<w:p>').slice(1)
  const textOfChunk = (chunk: string): string => {
    let text = ''
    const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g
    let m: RegExpExecArray | null
    while ((m = re.exec(chunk))) text += m[1]
    return text
  }

  it('literal text: Markdown syntax inside blocks is never parsed', async () => {
    const xml = await structuredXml({
      blocks: [
        { type: 'heading', level: 1, text: '项目说明' },
        { type: 'paragraph', text: '# 不是标题 **不是粗体** --- 与 [链接](x)' },
      ],
    })
    expect(stripTags(xml)).toContain('# 不是标题 **不是粗体** --- 与 [链接](x)')
    expect(xml).not.toContain('<w:hyperlink')
    const literal = paragraphChunks(xml).find((chunk) => textOfChunk(chunk).includes('# 不是标题'))
    expect(literal).toBeDefined()
    expect(literal).not.toContain('Heading1')
    expect(literal).not.toContain('<w:b/>')
    expect(xml).toContain('w:val="Heading1"')
  })

  it('title block: semantic document title defaults to centered Title style; align/titleAlign override; headings stay left', async () => {
    const parsed = normalizeStructuredDocx({
      blocks: [
        { type: 'title', text: '年度报告' },
        { type: 'heading', level: 1, text: '第一章' },
        { type: 'title', text: '左侧标题', align: 'left' },
      ],
    })
    expect((parsed.tokens[0] as { type: string }).type).toBe('title')
    const xml = await structuredXml({
      blocks: [
        { type: 'title', text: '年度报告' },
        { type: 'heading', level: 1, text: '第一章' },
        { type: 'title', text: '左侧标题', align: 'left' },
      ],
    })
    const chunks = paragraphChunks(xml)
    const titleChunk = chunks.find((c) => textOfChunk(c).includes('年度报告')) ?? ''
    const headingChunk = chunks.find((c) => textOfChunk(c).includes('第一章')) ?? ''
    const leftChunk = chunks.find((c) => textOfChunk(c).includes('左侧标题')) ?? ''
    expect(titleChunk).toContain('w:val="Title"')
    expect(titleChunk).toContain('<w:jc w:val="center"/>')
    expect(headingChunk).toContain('w:val="Heading1"')
    expect(headingChunk).not.toContain('<w:jc')
    expect(leftChunk).toContain('<w:jc w:val="left"/>')

    const withDesign = await structuredXml({
      design: { titleAlign: 'right' },
      blocks: [
        { type: 'title', text: '右对齐标题' },
        { type: 'heading', level: 1, text: '章节' },
        { type: 'title', text: '块级覆盖', align: 'left' },
      ],
    })
    const dchunks = paragraphChunks(withDesign)
    expect(dchunks.find((c) => textOfChunk(c).includes('右对齐标题'))).toContain('<w:jc w:val="right"/>')
    expect(dchunks.find((c) => textOfChunk(c).includes('章节'))).not.toContain('<w:jc')
    expect(dchunks.find((c) => textOfChunk(c).includes('块级覆盖'))).toContain('<w:jc w:val="left"/>')
  })

  it('inline rich spans: bold / italic / bold+italic / strike / code / link / footnote', async () => {
    const zip = await structuredZip({
      blocks: [
        {
          type: 'paragraph',
          text: [
            { text: '粗体', bold: true },
            { text: '斜体', italic: true },
            { text: '粗斜', bold: true, italics: true },
            { text: '删除', strike: true },
            { text: '代码', code: true },
            { text: '链接', link: 'https://example.com/a%20b' },
            { text: '注释', footnote: '脚注正文' },
          ],
        },
      ],
    })
    const xml = zip.readAsText('word/document.xml')
    for (const t of ['粗体', '斜体', '粗斜', '删除', '代码', '链接', '注释']) expect(stripTags(xml)).toContain(t)
    expect(xml).toContain('<w:b/>')
    expect(xml).toContain('<w:i/>')
    expect(xml).toContain('<w:strike/>')
    expect(xml).toContain('Courier New')
    expect(xml).toContain('w:hyperlink')
    expect(zip.readAsText('word/_rels/document.xml.rels')).toContain('https://example.com/a%20b')
    expect(xml).toContain('footnoteReference')
    expect(zip.readAsText('word/footnotes.xml')).toContain('脚注正文')
    // bold+italic compose on the same run
    const start = xml.lastIndexOf('<w:r>', xml.indexOf('粗斜'))
    const run = xml.slice(start, xml.indexOf('粗斜'))
    expect(run).toContain('<w:b/>')
    expect(run).toContain('<w:i/>')
  })

  it('all block types render in document order; alignment and syntax highlighting ride the existing styles', async () => {
    const xml = await structuredXml({
      blocks: [
        { type: 'heading', level: 2, text: '二级标题', align: 'center' },
        { type: 'paragraph', text: '正文一', align: 'right' },
        { type: 'list', ordered: true, items: ['一', { text: '二', children: [{ type: 'list', items: ['嵌套'] }] }] },
        { type: 'table', header: ['列A', '列B'], rows: [['甲', '1']] },
        { type: 'blockquote', blocks: [{ type: 'paragraph', text: '引用主体' }, { type: 'list', items: ['引用项'] }] },
        { type: 'code', language: 'js', text: 'const a = 1;' },
        { type: 'divider' },
        { type: 'pageBreak' },
        { type: 'blockquote', text: '纯文本引用' },
      ],
    })
    expect(xml).toContain('w:val="Heading2"')
    expect(xml).toContain('<w:jc w:val="center"/>')
    expect(xml).toContain('<w:jc w:val="right"/>')
    expect(xml).toContain('<w:numPr>')
    expect(xml).toContain('<w:tbl>')
    expect(xml).toContain('A626A4') // registered js language highlight (oneLight)
    expect(xml).toContain('w:type="page"')
    expect(xml).toContain('single') // hr bottom border / blockquote border
    const paras = paragraphChunks(xml).map(textOfChunk)
    const idx = (needle: string): number => paras.findIndex((t) => t.includes(needle))
    expect(idx('二级标题')).toBeGreaterThanOrEqual(0)
    expect(idx('正文一')).toBeGreaterThan(idx('二级标题'))
    expect(idx('嵌套')).toBeGreaterThan(idx('二'))
    expect(idx('引用主体')).toBeGreaterThan(idx('甲'))
    expect(idx('引用项')).toBeGreaterThan(idx('引用主体'))
    expect(idx('纯文本引用')).toBeGreaterThan(idx('引用项'))
    // list item text and nested child remain separate paragraphs in order
    expect(paras[idx('二')]).not.toContain('嵌套')
  })

  it('table: header is optional and defaults to the first row; body rows keep rich cells', async () => {
    const parsed = normalizeStructuredDocx({
      blocks: [
        {
          type: 'table',
          rows: [
            ['名称', '数量'],
            [[{ text: '甲', bold: true }], 12],
          ],
        },
      ],
    })
    const table = parsed.tokens[0] as { type: string; header: { tokens: unknown[] }[]; rows: { tokens: unknown[] }[] }
    expect(table.type).toBe('table')
    expect(table.header).toHaveLength(2)
    expect(table.rows).toHaveLength(1)
    const xml = await structuredXml({
      blocks: [{ type: 'table', rows: [['名称', '数量'], [[{ text: '甲', bold: true }], '12']] }],
    })
    expect(xml).toContain('<w:tbl>')
    expect(xml).toContain('名称')
    expect(xml).toContain('甲')
    expect(xml).toContain('<w:b/>')
  })

  it('image blocks embed workspace bytes (explicit width wins), missing image degrades with placeholder + honest note', async () => {
    const imgs = new Map([['assets/flow.png', PNG_1PX]])
    const embedded = await structuredXml(
      { blocks: [{ type: 'image', src: 'assets/flow.png', alt: '流程图', width: 120, align: 'left' }] },
      imgs,
    )
    expect(embedded).toContain('<w:drawing>')
    expect(embedded).toContain('cx="1143000"') // 120px × 9525 EMU/px
    expect(embedded).toContain('<w:jc w:val="left"/>')

    const missing = await structuredXml({ blocks: [{ type: 'image', src: 'assets/missing.png', alt: '流程图' }] })
    expect(missing).not.toContain('<w:drawing>')
    expect(missing).toContain('[图片:流程图，正文不支持]')
    expect(stripTags(missing)).toContain('图片在 Word 导出中不支持')
  })

  it('chart blocks embed via the charts map in preorder; missing render degrades to raw JSON + note', async () => {
    const withChart = await structuredXml(
      { blocks: [{ type: 'paragraph', text: '前文' }, { type: 'chart', data: CHART }] },
      undefined,
      { charts: new Map([[0, PNG_1PX]]) },
    )
    expect(withChart).toContain('<w:drawing>')
    expect(withChart).not.toContain('营收')

    const without = await structuredXml({ blocks: [{ type: 'chart', data: CHART }] })
    expect(without).not.toContain('<w:drawing>')
    expect(without).toContain('营收')
    expect(stripTags(without)).toContain('图表（浏览器内核缺席，已按原数据呈现）')

    const parsed = normalizeStructuredDocx({
      blocks: [{ type: 'code', text: 'x' }, { type: 'chart', data: CHART }, { type: 'chart', data: { ...CHART, categories: ['三', '四'] } }],
    })
    expect(parsed.chartSpecs).toHaveLength(2)
    expect((parsed.tokens[1] as { chartIndex?: number }).chartIndex).toBe(0)
    expect((parsed.tokens[2] as { chartIndex?: number }).chartIndex).toBe(1)
  })

  it('design object: camelCase + kebab-case aliases normalize onto the frontmatter design and render identically', async () => {
    const designInput = {
      title: '年度报告',
      subtitle: '2026 财年',
      author: '王元杰',
      date: '2026-12-20',
      toc: true,
      'toc-depth': 2,
      header: '内部资料',
      footer: 'total',
      indent: 2,
      'left-indent': '0.5cm',
      accent: '#b23a48',
      'line-spacing': '28pt',
      'spacing-before': 6,
      'spacing-after': 12,
      align: 'justify',
      'title-align': 'left',
      page: 'a5',
      orientation: 'landscape',
      margin: '1.5cm',
      columns: 2,
      font: 'Times New Roman | 宋体',
      'heading-font': 'Arial | 黑体',
      'table-widths': '30%, 70%',
    }
    const blocks = [
        { type: 'heading', level: 1, text: '第一章' },
        { type: 'heading', level: 2, text: '1.1 小节' },
        { type: 'paragraph', text: '正文内容。' },
        { type: 'table', header: ['甲', '乙'], rows: [['1', '2']] },
    ]
    const parsed = normalizeStructuredDocx({ design: designInput, blocks })
    expect(parsed.design.title).toBe('年度报告')
    expect(parsed.design.subtitle).toBe('2026 财年')
    expect(parsed.design.toc).toBe(true)
    expect(parsed.design.tocDepth).toBe(2)
    expect(parsed.design.footer).toBe('total')
    expect(parsed.design.indent).toBe(2)
    expect(parsed.design.leftIndent).toBeTypeOf('number')
    expect(parsed.design.accent).toBe('B23A48')
    expect(parsed.design.titleAlign).toBe('left')
    expect(parsed.design.page).toBe('a5')
    expect(parsed.design.orientation).toBe('landscape')
    expect(parsed.design.columns).toBe(2)
    expect(parsed.design.tableWidths).toBeTruthy()
    expect(parsed.design.font).toBeTruthy()
    expect(parsed.design.headingFont).toBeTruthy()
    expect(parsed.design.lineSpacing).toBeTruthy()

    const zip = await structuredZip({ design: designInput, blocks })
    const xml = zip.readAsText('word/document.xml')
    const styles = zip.readAsText('word/styles.xml')
    const settings = zip.readAsText('word/settings.xml')
    expect(xml).toContain('年度报告')
    expect(xml).toContain('2026 财年')
    expect(xml).toContain('王元杰')
    expect(xml).toContain('2026-12-20')
    expect(zip.readAsText('word/header1.xml')).toContain('内部资料')
    expect(zip.readAsText('word/footer1.xml')).toContain('SECTIONPAGES')
    expect(xml).toContain('w:orient="landscape"')
    expect(xml).toContain('w:cols w:num="2"')
    expect(xml).toContain('w:firstLineChars="200"')
    expect(xml).toContain('w:jc w:val="both"') // justify
    expect(xml.toUpperCase()).toContain('FAF3F4') // accent-derived table header wash
    expect(xml).toContain('TOC')
    expect(settings).toContain('updateFields')
    expect(styles).toContain('Times New Roman')
    expect(styles).toContain('宋体')
    expect(styles).toContain('Arial')
    expect(styles).toContain('黑体')
  })

  it('validation reports every problem with block paths (unknown type, missing fields, table mismatch, blockquote mutex, design errors)', () => {
    const msgOf = (input: unknown): string => {
      try {
        normalizeStructuredDocx(input)
        return ''
      } catch (err) {
        return err instanceof Error ? err.message : String(err)
      }
    }
    expect(msgOf(null)).toContain('结构化文档需是对象')
    expect(msgOf({ blocks: 'x' })).toContain('blocks: 需是块数组')
    expect(msgOf({ blocks: [] })).toContain('blocks: 不能为空数组')

    const collected = msgOf({
      design: { bogus: 1, accent: 'red', columns: 5, indent: 2, hangingIndent: 1 },
      blocks: [
        { type: 'heading', level: 7, text: 'x' },
        { type: 'paragraph' },
        { type: 'nope' },
        { type: 'image', src: '' },
        { type: 'blockquote' },
        { type: 'blockquote', text: 'x', blocks: [] },
        { type: 'list', ordered: 'yes', items: 'x' },
        { type: 'table', header: ['A', 'B'], rows: [['only-one']] },
        { type: 'table', rows: [] },
        { type: 'code', text: 123 },
        { type: 'chart', data: 'not-object' },
        { type: 'paragraph', text: [{ text: 'x', bold: 'yes', link: '' }] },
      ],
    })
    expect(collected).toContain('blocks[0].level: 需是 1–6 的整数')
    expect(collected).toContain('blocks[1]: paragraph 缺少 text')
    expect(collected).toContain('blocks[2].type: 未知的块类型「nope」')
    expect(collected).toContain('blocks[3].src: image 需要非空工作区图片路径')
    expect(collected).toContain('blocks[4]: blockquote 需要 blocks 或 text')
    expect(collected).toContain('blocks[5]: blockquote 的 blocks 与 text 二选一')
    expect(collected).toContain('blocks[6].ordered: 需是布尔值')
    expect(collected).toContain('blocks[6].items: 需是数组')
    expect(collected).toContain('blocks[7].rows[0]: 列数 1 与表头 2 不一致')
    // derived header keeps the caller's original row index in error paths
    const derivedMismatch = msgOf({ blocks: [{ type: 'table', rows: [['A', 'B'], ['only-one']] }] })
    expect(derivedMismatch).toContain('blocks[0].rows[1]: 列数 1 与表头 2 不一致')
    expect(collected).toContain('blocks[8]: 表格需要 header 或至少一行 rows')
    expect(collected).toContain('blocks[9].text: code 需要字符串 text')
    expect(collected).toContain('blocks[10].data: chart 需要 JSON 对象')
    expect(collected).toContain('blocks[11].text[0].bold: 需是布尔值')
    expect(collected).toContain('blocks[11].text[0].link: 需是非空字符串')
    expect(collected).toContain('design.bogus: 未识别的键')
    expect(collected).toContain('design.accent: 需是 #RRGGBB')
    expect(collected).toContain('design.columns: 需是 1–3 的整数')
    expect(collected).toContain('design.indent 与 design.hangingIndent 只能二选一')

    expect(msgOf({ design: [], blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design: 需是对象')
    expect(msgOf({ design: { toc: 'yes', tocDepth: 9, footer: 'x', page: 'b5', orientation: 'x', margin: 'bad', indent: 9, leftIndent: 'bad', lineSpacing: 'bad', spacingBefore: -1, align: 'x', font: 1, tableWidths: 2 }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.toc: 需是 true/false')
    expect(msgOf({ design: { toc: 'yes', tocDepth: 9, footer: 'x', page: 'b5', orientation: 'x', margin: 'bad', indent: 9, leftIndent: 'bad', lineSpacing: 'bad', spacingBefore: -1, align: 'x', font: 1, tableWidths: 2 }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.tocDepth: 需是 1–3 的整数')
    expect(msgOf({ design: { footer: 'x' }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.footer: 需是')
    expect(msgOf({ design: { page: 'b5' }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.page: 需是')
    expect(msgOf({ design: { orientation: 'x' }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.orientation: 需是 portrait / landscape')
    expect(msgOf({ design: { margin: 'bad' }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.margin: 需是')
    expect(msgOf({ design: { leftIndent: 'bad' }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.leftIndent: 需是尺寸')
    expect(msgOf({ design: { lineSpacing: 'bad' }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.lineSpacing: 需是')
    expect(msgOf({ design: { spacingBefore: -1 }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.spacingBefore: 需是 0–200')
    expect(msgOf({ design: { align: 'x' }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.align: 需是 left / center / right / justify')
    expect(msgOf({ design: { font: 1 }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.font: 需是字体名')
    expect(msgOf({ design: { tableWidths: 2 }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.tableWidths: 需是列宽字符串')
    expect(msgOf({ design: { indent: 9 }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.indent: 需是 true/false 或 0–8')
    expect(msgOf({ blocks: [{ type: 'title' }] })).toContain('blocks[0]: title 缺少 text')
    expect(msgOf({ design: { titleAlign: 'x' }, blocks: [{ type: 'paragraph', text: 'x' }] })).toContain('design.titleAlign: 需是 left / center / right / justify')
  })
})
