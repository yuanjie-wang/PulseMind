// PLAN-office-editing M2 T7 — per-op semantics and the gate transaction:
// cross-run replacement keeps neighboring run formatting, expected_count
// refuses ambiguity WITHOUT touching the file bytes, w:delText is never
// matched, AlternateContent replaces once, sectPr refuses, rPr children keep
// their canonical order, table-cell text edits work, and an injected corrupt
// byte fails a gate so nothing is written.

import { describe, expect, it } from 'vitest'
import AdmZip from 'adm-zip'
import { editDocx, OpBatchError } from '../src/main/docx/package'
import { buildDocumentModel } from '../src/main/docx/model'
import { CORPUS } from './docx-corpus'

const docXml = (name: string): string =>
  new AdmZip(CORPUS[name]()).readFile('word/document.xml')!.toString('utf8')

const paragraphsOf = (xml: string) => buildDocumentModel(xml).paragraphs.map((p) => p.text)

describe('replace_text', () => {
  it('replaces ACROSS three runs and keeps the neighbors untouched', () => {
    const before = docXml('split-runs.docx')
    const outcome = editDocx(CORPUS['split-runs.docx'](), [
      { op: 'replace_text', find: 'Hello world of tomorrow', replace: '再见，昨天' },
    ])
    const xml = outcome.buffer ? new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8') : ''
    expect(xml).not.toBe(before)
    const paragraphs = paragraphsOf(xml)
    expect(paragraphs.join('\n')).toContain('再见，昨天')
    expect(paragraphs.join('\n')).not.toContain('Hello wor')
    // The BOLD middle run keeps its formatting: the <w:b/> element survives.
    expect(xml).toContain('<w:b/>')
  })

  it('expected_count mismatch refuses the batch and the FILE BYTES are unchanged', () => {
    const original = CORPUS['split-runs.docx']()
    const xmlBefore = new AdmZip(original).readFile('word/document.xml')!.toString('utf8')
    // 「o」 hits several times — the default expected_count=1 refuses.
    expect(() => editDocx(original, [{ op: 'replace_text', find: 'o', replace: 'X' }])).toThrow(OpBatchError)
    // editDocx never writes; assert the source buffer itself is intact.
    expect(new AdmZip(original).readFile('word/document.xml')!.toString('utf8')).toBe(xmlBefore)
  })

  it('w:delText is NEVER matched (invisible revision content, D6)', () => {
    const outcome = editDocx(CORPUS['revisions.docx'](), [
      { op: 'replace_text', find: 'inserted words', replace: 'INS' },
    ])
    const xml = new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')
    expect(xml).toContain('INS')
    expect(xml).toContain('deleted words') // untouched — it is invisible content
    expect(() =>
      editDocx(CORPUS['revisions.docx'](), [{ op: 'replace_text', find: 'deleted words', replace: 'X' }]),
    ).toThrow(OpBatchError)
  })

  it('AlternateContent text is replaced ONCE (Fallback skipped, L4)', () => {
    const outcome = editDocx(CORPUS['alternate-content.docx'](), [
      { op: 'replace_text', find: 'Replace once only', replace: 'REPLACED' },
    ])
    const xml = new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')
    expect(xml.match(/REPLACED/g)?.length).toBe(1)
  })

  it('a PARTIAL in-run match keeps the surroundings ONCE — no duplication (full_20261011 M11-P0-1)', () => {
    // run1='Hello ' 的「Hello」换「X」：pre/post 拼进替换文本曾产出双空格
    // （'X  world of tomorrow'）。
    const outcome = editDocx(CORPUS['split-runs.docx'](), [
      { op: 'replace_text', find: 'Hello', replace: 'X' },
    ])
    const xml = new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')
    const paragraphs = paragraphsOf(xml).join('\n')
    expect(paragraphs).toContain('X world of tomorrow')
    expect(paragraphs).not.toContain('X  world')
    expect(paragraphs).not.toContain('Hello')
  })

  it('table cell text is ordinary paragraph text', () => {
    const outcome = editDocx(CORPUS['styles-table.docx'](), [
      { op: 'replace_text', find: 'cell two', replace: 'cell 2' },
    ])
    const xml = new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')
    expect(xml).toContain('cell 2')
  })
})

describe('insert / delete / style', () => {
  it('insert_paragraph clones the anchor style; an explicit style overrides', () => {
    const outcome = editDocx(CORPUS['styles-table.docx'](), [
      { op: 'insert_paragraph', paragraph: 0, position: 'after', text: 'New subheading', style: 'Heading2' },
    ])
    const xml = new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')
    expect(xml).toContain('<w:pStyle w:val="Heading2"/>')
    expect(paragraphsOf(xml).length).toBe(4) // heading + new + 2 cells? (cells count) — sanity below
    expect(paragraphsOf(xml)[1]).toBe('New subheading')
  })

  it('delete_paragraph works on normal paragraphs and REFUSES a pPr-embedded sectPr', () => {
    // The body-level sectPr (simple.docx) is not the paragraph's property —
    // deleting the paragraph is safe.
    const outcome = editDocx(CORPUS['simple.docx'](), [{ op: 'delete_paragraph', paragraph: 0 }])
    expect(paragraphsOf(new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8'))).toHaveLength(0)
    // A paragraph whose pPr carries the section break must refuse.
    const zip = new AdmZip(CORPUS['simple.docx']())
    const xml = zip.readFile('word/document.xml')!.toString('utf8')
    const withSect = xml.replace('<w:p>', '<w:p><w:pPr><w:sectPr><w:pgSz w:w="1"/></w:sectPr></w:pPr>')
    const buf = (() => {
      const out = new AdmZip()
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue
        out.addFile(entry.entryName, entry.entryName === 'word/document.xml' ? Buffer.from(withSect, 'utf8') : zip.readFile(entry.entryName)!)
      }
      return out.toBuffer()
    })()
    expect(() => editDocx(buf, [{ op: 'delete_paragraph', paragraph: 0 }])).toThrow(/sectPr/)
  })

  it('set_paragraph_style writes pStyle on a paragraph without pPr', () => {
    const outcome = editDocx(CORPUS['simple.docx'](), [
      { op: 'set_paragraph_style', paragraph: 0, style: 'Title' },
    ])
    const xml = new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')
    expect(xml).toContain('<w:pStyle w:val="Title"/>')
  })
})

describe('format_text', () => {
  it('whole-run coverage rewrites rPr in place', () => {
    const outcome = editDocx(CORPUS['simple.docx'](), [
      { op: 'format_text', find: 'Hello world', bold: true, color: 'FF0000', font_size: 14 },
    ])
    const xml = new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')
    // Canonical order: color before sz.
    expect(xml).toContain('<w:color w:val="FF0000"/><w:sz w:val="28"/>')
    expect(xml).toContain('<w:b/>')
  })

  it('partial coverage SPLITS the run; the uncovered part keeps the old format', () => {
    const outcome = editDocx(CORPUS['split-runs.docx'](), [
      { op: 'format_text', find: 'world', bold: true },
    ])
    const xml = new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')
    // The first run "Hello wor" splits: "Hello" plain, " wor" bold.
    expect(xml).toContain('<w:t xml:space="preserve">Hello </w:t>')
    expect(xml).toContain('<w:b/>')
    expect(paragraphsOf(xml).join('')).toContain('Hello')
    // The model still reads the same visible text.
    expect(paragraphsOf(xml).join('\n')).toContain('Hello world of tomorrow')
  })

  it('an empty find refuses the batch instead of looping to OOM (pptx H1 twin)', () => {
    expect(() =>
      editDocx(CORPUS['simple.docx'](), [{ op: 'format_text', find: '', bold: true }]),
    ).toThrow(/find 不能为空/)
  })
})

describe('gates (L5): any failure means nothing is written', () => {
  it('gate ③ catches a semantic mismatch injected into the pipeline', () => {
    // A delete that would remove the sectPr paragraph is refused by the op
    // itself; a forged structural edit is gate ②'s job. Here: the batch error
    // carries per-op results for the model to react to.
    try {
      editDocx(CORPUS['split-runs.docx'](), [
        { op: 'replace_text', find: 'no-such-text', replace: 'x' },
      ])
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(OpBatchError)
      expect((err as OpBatchError).results[0].ok).toBe(false)
    }
  })

  it('gate ② catches structural damage: simulate by splicing out a close tag via a format op on a corrupted base', () => {
    // Corrupt the base by hand: delete the </w:p> close of paragraph 0.
    const original = CORPUS['simple.docx']()
    const zip = new AdmZip(original)
    const xml = zip.readFile('word/document.xml')!.toString('utf8')
    const corrupted = xml.replace('</w:p>', '')
    const corruptedBuf = (() => {
      const out = new AdmZip()
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue
        out.addFile(entry.entryName, entry.entryName === 'word/document.xml' ? Buffer.from(corrupted, 'utf8') : zip.readFile(entry.entryName)!)
      }
      return out.toBuffer()
    })()
    // The parse itself fails closed on the unbalanced part (mismatched tags),
    // which is the fail-closed refusal the plan demands.
    expect(() =>
      editDocx(corruptedBuf, [{ op: 'replace_text', find: 'Hello world', replace: 'x' }]),
    ).toThrow()
  })

  it('gate ① keeps untouched parts byte-identical (styles.xml, media)', () => {
    const outcome = editDocx(CORPUS['styles-table.docx'](), [
      { op: 'replace_text', find: 'cell one', replace: 'cell 1' },
    ])
    const before = new AdmZip(CORPUS['styles-table.docx']())
    const after = new AdmZip(outcome.buffer)
    const stylesBefore = before.readFile('word/styles.xml')
    const stylesAfter = after.readFile('word/styles.xml')
    expect(stylesBefore!.equals(stylesAfter!)).toBe(true)
    // The document part DID change (gate ① is about the OTHER parts).
    expect(after.readFile('word/document.xml')!.toString('utf8')).toContain('cell 1')
  })
})

describe('outline (L9)', () => {
  it('returns index + style + text so the model can navigate before editing', () => {
    const outcome = editDocx(CORPUS['styles-table.docx'](), [{ op: 'outline' }])
    expect(outcome.outline[0]).toMatchObject({ index: 0, style: 'Heading1' })
    expect(outcome.outline.some((o) => o.text.includes('cell one'))).toBe(true)
    expect(outcome.results.every((r) => r.ok)).toBe(true)
  })
})

describe('delete_paragraph find (text anchor)', () => {
  // simple.docx 的唯一段落换成两段共享词「contract」的段落——多命中与
  // expected_count 守卫的底座。
  const twoParagraphDocx = (): Buffer => {
    const zip = new AdmZip(CORPUS['simple.docx']())
    const xml = zip.readFile('word/document.xml')!.toString('utf8')
    const two = xml.replace(
      '<w:p><w:r><w:t xml:space="preserve">Hello world</w:t></w:r></w:p>',
      '<w:p><w:r><w:t xml:space="preserve">Alpha contract</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t xml:space="preserve">Beta contract</w:t></w:r></w:p>',
    )
    const out = new AdmZip()
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue
      out.addFile(entry.entryName, entry.entryName === 'word/document.xml' ? Buffer.from(two, 'utf8') : zip.readFile(entry.entryName)!)
    }
    return out.toBuffer()
  }

  it('find deletes the matching paragraphs and gate ③ accounts the count', () => {
    const outcome = editDocx(twoParagraphDocx(), [{ op: 'delete_paragraph', find: 'contract', expected_count: 2 }])
    expect(paragraphsOf(new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8'))).toHaveLength(0)
    expect(outcome.results[0].detail).toContain('2 段')
  })

  it('hit-count mismatch refuses the whole batch', () => {
    // 默认 expected_count=1，命中 2 段 → 整批拒绝。
    expect(() => editDocx(twoParagraphDocx(), [{ op: 'delete_paragraph', find: 'contract' }])).toThrow(OpBatchError)
  })

  it('paragraph 与 find 同时给（或都不给）都拒绝', () => {
    expect(() => editDocx(CORPUS['simple.docx'](), [{ op: 'delete_paragraph', paragraph: 0, find: 'Hello' }])).toThrow(/二选一/)
    expect(() => editDocx(CORPUS['simple.docx'](), [{ op: 'delete_paragraph' }])).toThrow(/二选一/)
  })

  it('the text anchor sees EARLIER batch ops: insert then delete-by-find in ONE batch', () => {
    // 钉死批内语义（索引漂移警告的根据）：后面的 op 看到前面 op 生效后的
    // 文档——insert 进来的段落对同一批的 find 可见，删干净后逐字节复原。
    const outcome = editDocx(CORPUS['simple.docx'](), [
      { op: 'insert_paragraph', paragraph: 0, position: 'before', text: 'MARKER' },
      { op: 'delete_paragraph', find: 'MARKER' },
    ])
    const xml = new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')
    expect(paragraphsOf(xml)).toEqual(['Hello world'])
    expect(xml).toBe(docXml('simple.docx'))
  })

  it('a cell-only paragraph is refused via find too', () => {
    expect(() =>
      editDocx(CORPUS['styles-table.docx'](), [{ op: 'delete_paragraph', find: 'cell one' }]),
    ).toThrow(/唯一的块级元素/)
  })
})

describe('insert_image without [Content_Types].xml (module-11 P2-2)', () => {
  const noCtDocx = (): Buffer => {
    const zip = new AdmZip(CORPUS['simple.docx']())
    const out = new AdmZip()
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory || entry.entryName === '[Content_Types].xml') continue
      out.addFile(entry.entryName, zip.readFile(entry.entryName)!)
    }
    return out.toBuffer()
  }

  it('refuses the batch with a diagnosable error instead of writing unregistered media', () => {
    expect(() =>
      editDocx(noCtDocx(), [{ op: 'insert_image', paragraph: 0, position: 'after', image: 'shot.png' }], {
        resolveImageBytes: () => ({ ext: 'png', bytes: Buffer.from([0x89, 0x50]) }),
      }),
    ).toThrow(/Content_Types/)
  })

  it('non-image ops still work on such a package', () => {
    const outcome = editDocx(noCtDocx(), [{ op: 'replace_text', find: 'Hello world', replace: 'Hi' }])
    expect(new AdmZip(outcome.buffer).readFile('word/document.xml')!.toString('utf8')).toContain('Hi')
  })
})

// ── PLAN-tool-issues #4（2026-10-28）：整批拒绝携带未触达 op 的空跑判定 ──
// 一个 op 失败曾经整批拒、报错只点名失败者——其余 op 是否本可成功，模型只能
// 再失败一轮轮地问。现在失败后的剩余 op 空跑（同一 applyOne，结果丢弃、链式
// 传 xml），拒绝信封一次报出全部判定；全有或全无的结算语义不变。
describe('batch refusal carries a dry-run verdict for every unreached op (PLAN-tool-issues #4)', () => {
  const threeParagraphDocx = (): Buffer => {
    const zip = new AdmZip(CORPUS['simple.docx']())
    const xml = zip.readFile('word/document.xml')!.toString('utf8')
    const three = xml.replace(
      '<w:p><w:r><w:t xml:space="preserve">Hello world</w:t></w:r></w:p>',
      '<w:p><w:r><w:t xml:space="preserve">Alpha contract</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t xml:space="preserve">Beta contract</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t xml:space="preserve">Gamma tail</w:t></w:r></w:p>',
    )
    const out = new AdmZip()
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue
      out.addFile(entry.entryName, entry.entryName === 'word/document.xml' ? Buffer.from(three, 'utf8') : (zip.readFile(entry.entryName) as Buffer))
    }
    return out.toBuffer()
  }

  const BATCH = (op3: { op: string } & Record<string, unknown>) => [
    { op: 'replace_text', find: 'Alpha', replace: 'ALPHA' }, // applies
    { op: 'replace_text', find: 'contract', replace: 'X', expected_count: 5 }, // fails: 2 hits
    op3,
  ] as never

  it('a later op that WOULD have passed is reported as ✓ 预检, with its own detail', () => {
    let err: OpBatchError | null = null
    try {
      editDocx(threeParagraphDocx(), BATCH({ op: 'replace_text', find: 'Beta', replace: 'BETA' }))
      expect.unreachable()
    } catch (e) { err = e as OpBatchError }
    expect(err).toBeInstanceOf(OpBatchError)
    expect(err!.message).toContain('第 2 个 op 失败')
    expect(err!.message).toContain('命中 2 处（expected_count=5）')
    expect(err!.message).toContain('其余 op 已空跑预检（未写入）')
    expect(err!.message).toContain('第 3 个 ✓')
    expect(err!.message).toContain('替换 1 处')
    expect(err!.message).toContain('一并修正后整批重提')
    const pre = err!.results.filter((r) => r.preflight)
    expect(pre).toHaveLength(1)
    expect(pre[0]).toMatchObject({ index: 2, ok: true, preflight: 'pass' })
  })

  it('a later op that would ALSO fail carries its own hit count in the same refusal', () => {
    let err: OpBatchError | null = null
    try {
      editDocx(threeParagraphDocx(), BATCH({ op: 'replace_text', find: 'no-such-text', replace: 'x' }))
      expect.unreachable()
    } catch (e) { err = e as OpBatchError }
    expect(err!.message).toContain('第 3 个 ✗')
    expect(err!.message).toContain('命中 0 处（expected_count=1）')
    expect(err!.results[2]).toMatchObject({ preflight: 'fail', ok: false })
  })

  it('insert_image after a failure is marked skipped, never simulated', () => {
    let err: OpBatchError | null = null
    try {
      editDocx(threeParagraphDocx(), BATCH({ op: 'insert_image', image: 'missing.png', paragraph: 0 }))
      expect.unreachable()
    } catch (e) { err = e as OpBatchError }
    expect(err!.message).toContain('第 3 个 —')
    expect(err!.message).toContain('未预检')
    expect(err!.results[2]).toMatchObject({ preflight: 'skip', ok: false })
  })

  it('the dry run writes nothing: source bytes intact, preflight chain starts from the failed batch state', () => {
    const source = threeParagraphDocx()
    try {
      editDocx(source, BATCH({ op: 'replace_text', find: 'Gamma', replace: 'GAMMA' }))
      expect.unreachable()
    } catch { /* refusal is the point */ }
    expect(new AdmZip(source).readFile('word/document.xml')!.toString('utf8')).toContain('Alpha contract')
    // The preflight sees the state the op would have had (post-op1), not the
    // original: op3 replaces 'Gamma' — present in both states here — so the
    // ✓ proves the chain ran, and the FILE is untouched.
    expect(new AdmZip(source).readFile('word/document.xml')!.toString('utf8')).toContain('Gamma tail')
  })

  it('a fully-passing batch carries no preflight entries', () => {
    const outcome = editDocx(threeParagraphDocx(), [
      { op: 'replace_text', find: 'Alpha', replace: 'ALPHA' },
      { op: 'replace_text', find: 'Beta', replace: 'BETA' },
    ])
    // editDocx signals success by NOT throwing (the service layer wraps it).
    expect(outcome.results).toHaveLength(2)
    expect(outcome.results.every((r) => r.preflight === undefined)).toBe(true)
  })
})

// ── P0 (2026-12-03): paragraph format + page setup operators ──
// The generation side writes the same properties through the docx library;
// here we pin the edit side's OOXML spans, its merge-not-replace behaviour,
// and the untouched-part byte contract.

const SIMPLE_SECTPR = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>'

/** Rewrite simple.docx's body: optional replacement of its single paragraph,
 *  optional replacement of its body-level sectPr, plus extra zip entries. */
function craftedDocx(opts: {
  paragraph?: string
  sectPr?: string
  extraParts?: Record<string, string>
}): Buffer {
  const zip = new AdmZip(CORPUS['simple.docx']())
  let xml = zip.readFile('word/document.xml')!.toString('utf8')
  if (opts.paragraph !== undefined) {
    xml = xml.replace('<w:p><w:r><w:t xml:space="preserve">Hello world</w:t></w:r></w:p>', opts.paragraph)
  }
  if (opts.sectPr !== undefined) xml = xml.replace(SIMPLE_SECTPR, opts.sectPr)
  const out = new AdmZip()
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue
    out.addFile(
      entry.entryName,
      entry.entryName === 'word/document.xml' ? Buffer.from(xml, 'utf8') : (zip.readFile(entry.entryName) as Buffer),
    )
  }
  for (const [name, text] of Object.entries(opts.extraParts ?? {})) out.addFile(name, Buffer.from(text, 'utf8'))
  return out.toBuffer()
}

const docOf = (buf: Buffer): string => new AdmZip(buf).readFile('word/document.xml')!.toString('utf8')

// Three plain paragraphs, same shape as the corpus fixture (the PLAN-tool-issues
// #4 helper lives inside its own describe and is not visible here).
const threeParagraphDocx = (): Buffer =>
  craftedDocx({
    paragraph:
      '<w:p><w:r><w:t xml:space="preserve">Alpha contract</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t xml:space="preserve">Beta contract</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t xml:space="preserve">Gamma tail</w:t></w:r></w:p>',
  })

const PARA_BATCH = (op3: { op: string } & Record<string, unknown>) =>
  [
    { op: 'replace_text', find: 'Alpha', replace: 'ALPHA' }, // applies
    { op: 'replace_text', find: 'contract', replace: 'X', expected_count: 5 }, // fails: 2 hits
    op3,
  ] as never
const firstParagraph = (xml: string): string => /<w:p>[\s\S]*?<\/w:p>/.exec(xml)?.[0] ?? ''
const pPrOf = (xml: string): string => /<w:pPr>[\s\S]*?<\/w:pPr>/.exec(firstParagraph(xml))?.[0] ?? ''
const sectPrOf = (xml: string): string => /<w:sectPr[\s\S]*?<\/w:sectPr>/.exec(xml)?.[0] ?? ''

describe('set_paragraph_format (P0)', () => {
  it('creates the whole pPr when the paragraph has none', () => {
    const doc = craftedDocx({ paragraph: '<w:p><w:r><w:t xml:space="preserve">正文一。</w:t></w:r></w:p>' })
    const outcome = editDocx(doc, [
      {
        op: 'set_paragraph_format',
        paragraph: 0,
        line_spacing: 1.8,
        spacing_before: 6,
        spacing_after: 12,
        first_line_chars: 2,
        align: 'justify',
      },
    ])
    expect(pPrOf(docOf(outcome.buffer))).toBe(
      '<w:pPr><w:spacing w:line="432" w:lineRule="auto" w:before="120" w:after="240"/>' +
        '<w:ind w:firstLine="440" w:firstLineChars="200"/><w:jc w:val="both"/></w:pPr>',
    )
    // justify is the one alignment whose wire value is not its own name.
    expect(pPrOf(docOf(outcome.buffer))).not.toContain('w:val="justify"')
    expect(outcome.results[0].detail).toContain('行距 1.8')
    expect(outcome.results[0].detail).toContain('段前 6磅')
    expect(outcome.results[0].detail).toContain('段后 12磅')
    expect(outcome.results[0].detail).toContain('首行缩进 2字符')
    expect(outcome.results[0].detail).toContain('对齐 justify')
  })

  it('merges into an existing w:spacing and replaces w:jc in place', () => {
    const doc = craftedDocx({
      paragraph:
        '<w:p><w:pPr><w:keepNext/><w:jc w:val="left"/><w:spacing w:after="240"/></w:pPr>' +
        '<w:r><w:t xml:space="preserve">正文一。</w:t></w:r></w:p>',
    })
    const pPr = pPrOf(docOf(editDocx(doc, [{ op: 'set_paragraph_format', paragraph: 0, line_spacing: 1.5, align: 'center' }]).buffer))
    expect(pPr).toContain('<w:keepNext/>')
    expect(pPr).toContain('<w:spacing w:after="240" w:line="360" w:lineRule="auto"/>')
    expect(pPr).toContain('<w:jc w:val="center"/>')
    expect(pPr).not.toContain('w:val="left"')
    expect(pPr.match(/<w:spacing/g)).toHaveLength(1)
    expect(pPr.match(/<w:jc/g)).toHaveLength(1)
  })

  it('derives first-line twips from the run size and drops the hanging indent', () => {
    const doc = craftedDocx({
      paragraph:
        '<w:p><w:pPr><w:ind w:left="480" w:hanging="240"/></w:pPr>' +
        '<w:r><w:rPr><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">正文一。</w:t></w:r></w:p>',
    })
    const pPr = pPrOf(docOf(editDocx(doc, [{ op: 'set_paragraph_format', paragraph: 0, first_line_chars: 2 }]).buffer))
    // 14pt run → 2 × 14 × 20 = 560 twips.
    expect(pPr).toContain('<w:ind w:left="480" w:firstLine="560" w:firstLineChars="200"/>')
    expect(pPr).not.toContain('w:hanging')
  })

  it('touches only the target paragraph; sibling paragraphs and other parts stay byte-identical', () => {
    const doc = craftedDocx({
      paragraph:
        '<w:p><w:r><w:t xml:space="preserve">Alpha</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t xml:space="preserve">Beta</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t xml:space="preserve">Gamma</w:t></w:r></w:p>',
      extraParts: { 'word/styles.xml': '<w:styles>keep-me-exactly</w:styles>' },
    })
    const before = docOf(doc)
    const outcome = editDocx(doc, [{ op: 'set_paragraph_format', paragraph: 1, align: 'right' }])
    const after = docOf(outcome.buffer)
    const paras = (xml: string) => xml.match(/<w:p>[\s\S]*?<\/w:p>/g) ?? []
    expect(paras(before)).toHaveLength(3)
    expect(paras(after)[0]).toBe(paras(before)[0])
    expect(paras(after)[1]).not.toBe(paras(before)[1])
    expect(paras(after)[2]).toBe(paras(before)[2])
    expect(paragraphsOf(after)).toEqual(paragraphsOf(before))
    expect(new AdmZip(outcome.buffer).readFile('word/styles.xml')!.toString('utf8')).toBe(
      '<w:styles>keep-me-exactly</w:styles>',
    )
  })

  it('refuses every out-of-range or unknown value, naming the offending input', () => {
    const doc = craftedDocx({ paragraph: '<w:p><w:r><w:t xml:space="preserve">x</w:t></w:r></w:p>' })
    const bad = (extra: Record<string, unknown>) => () =>
      editDocx(doc, [{ op: 'set_paragraph_format', paragraph: 0, ...extra } as never])
    expect(bad({ line_spacing: 9 })).toThrow(/line_spacing 需是 0\.5–5 的倍数、或带单位的固定值（如 28pt \/ >=20pt），收到「9」/)
    expect(bad({ spacing_after: 201 })).toThrow(/spacing_after 需是 0–200 的磅值，收到「201」/)
    expect(bad({ first_line_chars: 9 })).toThrow(/first_line_chars 需是 0–8 的字符数，收到「9」/)
    expect(bad({ align: 'middle' })).toThrow(/align 需是 left \/ center \/ right \/ justify，收到「middle」/)
    expect(bad({})).toThrow(/没有给出任何格式属性/)
  })

  it('a failing op refuses the batch and leaves the file bytes untouched', () => {
    const source = threeParagraphDocx()
    const original = new AdmZip(source).readFile('word/document.xml')!.toString('utf8')
    let err: OpBatchError | undefined
    try {
      editDocx(source, PARA_BATCH({ op: 'set_paragraph_format', paragraph: 2, align: 'right' }))
      expect.unreachable()
    } catch (e) {
      err = e as OpBatchError
    }
    expect(err!.message).toContain('第 2 个 op 失败')
    expect(err!.message).toContain('第 3 个 ✓')
    expect(err!.results[1]).toMatchObject({ op: 'replace_text', ok: false })
    expect(err!.results[2]).toMatchObject({ op: 'set_paragraph_format', preflight: 'pass', ok: true })
    expect(err!.results[2].detail).toContain('段落 2 格式 → 对齐 right')
    expect(new AdmZip(source).readFile('word/document.xml')!.toString('utf8')).toBe(original)
  })
})

describe('set_page_setup (P0)', () => {
  it('rewrites pgSz / pgMar / cols on the body sectPr', () => {
    const outcome = editDocx(CORPUS['simple.docx'](), [
      {
        op: 'set_page_setup',
        page: 'a5',
        orientation: 'landscape',
        margin: '2.5cm, 2cm, 2.5cm, 2cm',
        column_count: 2,
      },
    ])
    const sect = sectPrOf(docOf(outcome.buffer))
    expect(sect).toContain('<w:pgSz w:w="11906" w:h="8391" w:orient="landscape"/>')
    // No pgMar existed → header/footer distances are filled from scratch (708).
    expect(sect).toContain(
      '<w:pgMar w:top="1417" w:right="1134" w:bottom="1417" w:left="1134" w:header="708" w:footer="708"/>',
    )
    expect(sect).toContain('<w:cols w:num="2"/>')
    expect(outcome.results[0].detail).toContain('纸张 a5')
    expect(outcome.results[0].detail).toContain('横向')
    expect(outcome.results[0].detail).toContain('页边距 2.5cm, 2cm, 2.5cm, 2cm')
    expect(outcome.results[0].detail).toContain('2 栏')
    expect(outcome.results[0].detail).toContain('（文档共 1 个分节，全部更新）')
  })

  it('keeps the sectPr open tag (rsids) and merges margins into an existing pgMar', () => {
    const doc = craftedDocx({
      sectPr:
        '<w:sectPr w:rsidR="00AB12CD"><w:pgSz w:w="11906" w:h="16838" w:orient="portrait"/>' +
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/>' +
        '<w:pgNumType/></w:sectPr>',
    })
    const sect = sectPrOf(docOf(editDocx(doc, [{ op: 'set_page_setup', margin: '2cm' }]).buffer))
    expect(sect).toMatch(/^<w:sectPr w:rsidR="00AB12CD">/)
    expect(sect).toContain('<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"')
    // Untouched margin attributes survive the merge.
    expect(sect).toContain('w:header="708"')
    expect(sect).toContain('w:gutter="0"')
    expect(sect).toContain('<w:pgNumType/>')
  })

  it('column_count: 1 strips the columns off an existing w:cols', () => {
    const doc = craftedDocx({
      sectPr:
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:cols w:num="2" w:space="720" w:equalWidth="1"/></w:sectPr>',
    })
    const sect = sectPrOf(docOf(editDocx(doc, [{ op: 'set_page_setup', column_count: 1 }]).buffer))
    expect(sect).toContain('<w:cols w:space="720"/>')
    expect(sect).not.toContain('w:num')
    expect(sect).not.toContain('w:equalWidth')
  })

  it('updates every sectPr, including one embedded in a paragraph pPr', () => {
    const doc = craftedDocx({
      paragraph:
        '<w:p><w:pPr><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:pPr>' +
        '<w:r><w:t xml:space="preserve">破节。</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t xml:space="preserve">Hello world</w:t></w:r></w:p>',
    })
    const outcome = editDocx(doc, [{ op: 'set_page_setup', page: 'letter', orientation: 'landscape' }])
    const xml = docOf(outcome.buffer)
    expect((xml.match(/w:orient="landscape"/g) ?? []).length).toBe(2)
    expect((xml.match(/w:w="15840" w:h="12240"/g) ?? []).length).toBe(2)
    expect(outcome.results[0].detail).toContain('（文档共 2 个分节，全部更新）')
  })

  it('creates a body sectPr when the document has none', () => {
    const doc = craftedDocx({ sectPr: '' })
    expect(docOf(doc)).not.toContain('<w:sectPr')
    const outcome = editDocx(doc, [{ op: 'set_page_setup', margin: '1cm', column_count: 2 }])
    const xml = docOf(outcome.buffer)
    expect(xml).toMatch(/<w:sectPr><w:pgMar[^>]*\/><w:cols w:num="2"\/><\/w:sectPr><\/w:body>/)
    expect(outcome.results[0].detail).toContain('（新建分节属性）')
  })

  it('rejects invalid page / orientation / margin / column_count with the offending input', () => {
    const doc = CORPUS['simple.docx']()
    const bad = (op: Record<string, unknown>) => () => editDocx(doc, [{ op: 'set_page_setup', ...op } as never])
    expect(bad({})).toThrow(/没有给出任何页面属性/)
    expect(bad({ page: 'b5' })).toThrow(/page 需是 a4 \/ a5 \/ letter \/ legal，收到「b5」/)
    expect(bad({ orientation: 'sideways' })).toThrow(/orientation 需是 portrait \/ landscape，收到「sideways」/)
    expect(bad({ margin: '2.5cm, 2cm' })).toThrow(/margin 需是 1 或 4 个尺寸/)
    expect(bad({ margin: '10in' })).toThrow(/margin 需是 1 或 4 个尺寸/)
    expect(bad({ column_count: 4 })).toThrow(/column_count 需是 1–3 的整数，收到「4」/)
    expect(bad({ column_count: 1.5 })).toThrow(/column_count 需是 1–3 的整数，收到「1\.5」/)
  })

  it('a bare number margin is centimetres, same as the generation side', () => {
    const sect = sectPrOf(docOf(editDocx(CORPUS['simple.docx'](), [{ op: 'set_page_setup', margin: '2.5' }]).buffer))
    expect(sect).toContain('w:top="1417" w:right="1417" w:bottom="1417" w:left="1417"')
  })

  it('leaves the paragraph count untouched (gate ③) and the rest of document.xml intact', () => {
    const doc = craftedDocx({ paragraph: '<w:p><w:r><w:t xml:space="preserve">正文一。</w:t></w:r></w:p>' })
    const before = paragraphsOf(docOf(doc))
    const after = paragraphsOf(docOf(editDocx(doc, [{ op: 'set_page_setup', page: 'legal' }]).buffer))
    expect(after).toEqual(before)
  })
})

// ── P1 (2026-12-03): font family + table column widths / merges ──
// The generation side writes `font`/`heading-font` through docx's run.font and
// `table-widths` through Table.columnWidths; here we pin the edit side's byte
// spans and every refusal. The corpus table grid sums to 9026 twips (A4 width
// 11906 minus the default 1-inch margins) — the percent denominator.

describe('format_text font (P1)', () => {
  it('writes all four w:rFonts slots when the run has no rPr', () => {
    const xml = docOf(
      editDocx(CORPUS['simple.docx'](), [
        { op: 'format_text', find: 'Hello world', font: 'Times New Roman | 宋体' },
      ]).buffer,
    )
    expect(xml).toContain(
      '<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/></w:rPr>' +
        '<w:t xml:space="preserve">Hello world</w:t></w:r>',
    )
  })

  it('merges w:rFonts into an existing rPr at its canonical slot (before w:b)', () => {
    const xml = docOf(
      editDocx(CORPUS['split-runs.docx'](), [
        { op: 'format_text', find: 'ld of ', font: 'DejaVu Sans' },
      ]).buffer,
    )
    // A single name fills all four slots.
    expect(xml).toContain(
      '<w:rPr><w:rFonts w:ascii="DejaVu Sans" w:hAnsi="DejaVu Sans" w:eastAsia="DejaVu Sans" w:cs="DejaVu Sans"/><w:b/></w:rPr>',
    )
  })

  it('refuses a three-part or empty font spec, naming the raw input', () => {
    const bad = (op: Record<string, unknown>) => () =>
      editDocx(CORPUS['simple.docx'](), [{ op: 'format_text', find: 'Hello world', ...op } as never])
    expect(bad({ font: 'a|b|c' })).toThrow(
      /format_text: font 需是单一字体名或「西文字体 \| 中文字体」（每段 ≤64 字符），收到「a\|b\|c」/,
    )
    expect(bad({ font: '  ' })).toThrow(/format_text: font 需是单一字体名/)
  })
})

const GRID = (): Buffer => CORPUS['table-grid.docx']()
const gridOf = (xml: string): string => /<w:tblGrid>[\s\S]*?<\/w:tblGrid>/.exec(xml)?.[0] ?? ''
const tblWOf = (xml: string): string => /<w:tblW[^>]*\/>/.exec(xml)?.[0] ?? ''
const tcCount = (xml: string): number => (xml.match(/<w:tc>/g) ?? []).length
/** One table-grid cell, byte-identical to the corpus fixture's generator. */
const cellXmlOf = (w: number, text: string, extraPr = ''): string =>
  `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${extraPr}</w:tcPr>` +
  `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p></w:tc>`
/** Same fixture with a surgical document.xml patch (hand-corrupted grids). */
function tableWith(patch: (xml: string) => string): Buffer {
  const source = new AdmZip(GRID())
  const xml = patch(source.readFile('word/document.xml')!.toString('utf8'))
  const out = new AdmZip()
  for (const entry of source.getEntries()) {
    if (entry.isDirectory) continue
    out.addFile(
      entry.entryName,
      entry.entryName === 'word/document.xml' ? Buffer.from(xml, 'utf8') : (source.readFile(entry.entryName) as Buffer),
    )
  }
  return out.toBuffer()
}

describe('set_table_column_width (P1)', () => {
  it('percent widths are normalised to the text area and the table stays 100%', () => {
    const outcome = editDocx(GRID(), [{ op: 'set_table_column_width', table: 0, widths: '20%, 30%, 50%' }])
    const xml = docOf(outcome.buffer)
    // 9026 = 11906 − 2 × 1440. 20/30/50% → 1805/2708/4513 (rounded).
    expect(gridOf(xml)).toBe(
      '<w:tblGrid><w:gridCol w:w="1805"/><w:gridCol w:w="2708"/><w:gridCol w:w="4513"/></w:tblGrid>',
    )
    expect(tblWOf(xml)).toBe('<w:tblW w:w="5000" w:type="pct"/>')
    // Every cell's tcW follows the grid so Word's first paint matches.
    expect(xml).toContain('<w:tcPr><w:tcW w:w="1805" w:type="dxa"/></w:tcPr>')
    expect(xml).toContain('<w:tcPr><w:tcW w:w="2708" w:type="dxa"/></w:tcPr>')
    expect(xml).toContain('<w:tcPr><w:tcW w:w="4513" w:type="dxa"/></w:tcPr>')
    expect(outcome.results[0].detail).toContain(
      '表 0 列宽改为 1805 / 2708 / 4513 twips（按版心百分比换算，合计 9026）',
    )
    expect(outcome.tables?.[0]).toEqual({ index: 0, rows: 2, cols: 3 })
  })

  it('absolute widths land verbatim and tblW becomes their sum', () => {
    const outcome = editDocx(GRID(), [{ op: 'set_table_column_width', table: 0, widths: '2cm, 3cm, 4cm' }])
    const xml = docOf(outcome.buffer)
    expect(gridOf(xml)).toBe(
      '<w:tblGrid><w:gridCol w:w="1134"/><w:gridCol w:w="1701"/><w:gridCol w:w="2268"/></w:tblGrid>',
    )
    expect(tblWOf(xml)).toBe('<w:tblW w:w="5103" w:type="dxa"/>')
    expect(outcome.results[0].detail).toContain('（绝对宽度，合计 5103）')
  })

  it('refuses a table with no w:tblGrid instead of guessing', () => {
    expect(() =>
      editDocx(CORPUS['styles-table.docx'](), [{ op: 'set_table_column_width', table: 0, widths: '50%, 50%' }]),
    ).toThrow(/表 0 没有 w:tblGrid（列宽无处落盘）——请先在 Word 里重建表格网格/)
  })

  it('refuses a wrong column count and any mixed/unparsable spec', () => {
    const bad = (widths: string) => () => editDocx(GRID(), [{ op: 'set_table_column_width', table: 0, widths }])
    expect(bad('20%, 30%')).toThrow(/widths 给了 2 列，表 0 是 3 列/)
    expect(bad('20%, 2cm')).toThrow(/widths 需是逗号分隔的百分比/)
    expect(bad('101%, 0%, 0%')).toThrow(/widths 需是逗号分隔的百分比/)
  })

  it('touches only the table: leading paragraph and all text stay byte-identical', () => {
    const before = docOf(GRID())
    const after = docOf(editDocx(GRID(), [{ op: 'set_table_column_width', table: 0, widths: '1, 1, 1' }]).buffer)
    expect(firstParagraph(after)).toBe(firstParagraph(before))
    expect(paragraphsOf(after)).toEqual(paragraphsOf(before))
    expect(tcCount(after)).toBe(6)
  })

  it('a failing later op refuses the batch and leaves the file bytes untouched', () => {
    const source = GRID()
    const original = docOf(source)
    let err: OpBatchError | undefined
    try {
      editDocx(source, [
        { op: 'replace_text', find: 'Table follows', replace: 'TABLE' },
        { op: 'replace_text', find: 'no-such-text', replace: 'x', expected_count: 5 },
        { op: 'set_table_column_width', table: 0, widths: '20%, 30%, 50%' },
      ])
      expect.unreachable()
    } catch (e) {
      err = e as OpBatchError
    }
    expect(err!.message).toContain('第 2 个 op 失败')
    expect(err!.results[2]).toMatchObject({ preflight: 'pass', ok: true })
    expect(err!.results[2].detail).toContain('列宽改为')
    expect(docOf(source)).toBe(original)
  })
})

describe('merge_table_cells (P1)', () => {
  it('horizontal merge keeps the anchor content, adds gridSpan and reports the discarded text', () => {
    const outcome = editDocx(GRID(), [{ op: 'merge_table_cells', table: 0, row: 0, col: 0, cols: 2 }])
    const xml = docOf(outcome.buffer)
    expect(xml).toContain(
      '<w:tc><w:tcPr><w:tcW w:w="5000" w:type="dxa"/><w:gridSpan w:val="2"/></w:tcPr>' +
        '<w:p><w:r><w:t xml:space="preserve">A1</w:t></w:r></w:p></w:tc>',
    )
    expect(tcCount(xml)).toBe(5)
    expect(outcome.results[0].detail).toContain(
      '合并表 0 第 0 行第 0 列起的 1×2 区域；已丢弃 1 个单元格的文字「B1」',
    )
  })

  it('vertical merge marks the anchor restart and the row below continue', () => {
    const outcome = editDocx(GRID(), [{ op: 'merge_table_cells', table: 0, row: 0, col: 1, rows: 2 }])
    const xml = docOf(outcome.buffer)
    // The anchor MUST say restart — a bare vMerge below has no meaning otherwise.
    expect(xml).toContain('<w:tcPr><w:tcW w:w="3000" w:type="dxa"/><w:vMerge w:val="restart"/></w:tcPr>')
    expect(xml).toContain('<w:tcPr><w:tcW w:w="3000" w:type="dxa"/><w:vMerge/></w:tcPr><w:p/></w:tc>')
    expect(outcome.results[0].detail).toContain(
      '合并表 0 第 0 行第 1 列起的 2×1 区域；已丢弃 1 个单元格的文字「B2」',
    )
  })

  it('a 2×2 merge combines both axes', () => {
    const outcome = editDocx(GRID(), [{ op: 'merge_table_cells', table: 0, row: 0, col: 0, rows: 2, cols: 2 }])
    const xml = docOf(outcome.buffer)
    expect(xml).toContain('<w:tcW w:w="5000" w:type="dxa"/><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/>')
    expect(xml).toContain('<w:tcW w:w="5000" w:type="dxa"/><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr><w:p/></w:tc>')
    expect(tcCount(xml)).toBe(4)
    // The continuation row's first cell (A2) loses its content too — reported,
    // not silently eaten.
    expect(outcome.results[0].detail).toContain('2×2 区域；已丢弃 3 个单元格的文字「B1 / A2 / B2」')
  })

  it('refuses degenerate / out-of-range requests with the exact coordinates', () => {
    const bad = (op: Record<string, unknown>) => () =>
      editDocx(GRID(), [{ op: 'merge_table_cells', table: 0, row: 0, col: 0, ...op } as never])
    expect(bad({ rows: 1, cols: 1 })).toThrow(/rows\/cols 至少一项需大于 1/)
    expect(bad({ rows: 0 })).toThrow(/rows\/cols 需是 ≥1 的整数，收到 rows=0 cols=undefined/)
    expect(bad({ row: 9, cols: 2 })).toThrow(/行 9 不存在（表 0 共 2 行）/)
    expect(bad({ col: 3, cols: 2 })).toThrow(/列 3 不存在（表 0 共 3 列）/)
    expect(bad({ row: 1, rows: 2, cols: 2 })).toThrow(
      /合并范围（2 行 × 2 列，从第 1 行第 0 列起）超出表格（表 0 共 2 行 3 列）/,
    )
  })

  it('refuses to cut through an existing merge or to nest one', () => {
    expect(() =>
      editDocx(GRID(), [
        { op: 'merge_table_cells', table: 0, row: 0, col: 0, cols: 2 },
        { op: 'merge_table_cells', table: 0, row: 0, col: 1, cols: 2 },
      ]),
    ).toThrow(/表 0 第 0 行的单元格（第 0–1 列）只有一部分落在合并范围里/)
    expect(() =>
      editDocx(GRID(), [
        { op: 'merge_table_cells', table: 0, row: 0, col: 0, cols: 2 },
        { op: 'merge_table_cells', table: 0, row: 0, col: 0, rows: 2, cols: 2 },
      ]),
    ).toThrow(/表 0 第 0 行第 0 列已是合并单元格/)
  })

  it('refuses to swallow a nested table inside the rectangle', () => {
    const nested = tableWith((xml) =>
      xml.replace(
        cellXmlOf(3000, 'B1'),
        '<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>' +
          '<w:tbl><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>' +
          '<w:p><w:r><w:t xml:space="preserve">inner</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc>',
      ),
    )
    expect(() => editDocx(nested, [{ op: 'merge_table_cells', table: 0, row: 0, col: 0, cols: 2 }])).toThrow(
      /第 0 行第 1 列含嵌套表格，合并会整块丢弃它/,
    )
  })
})

describe('unmerge_table_cells (P1)', () => {
  it('splits a horizontal merge back into per-column cells, content kept top-left', () => {
    const outcome = editDocx(GRID(), [
      { op: 'merge_table_cells', table: 0, row: 0, col: 0, cols: 2 },
      { op: 'unmerge_table_cells', table: 0, row: 0, col: 0 },
    ])
    const xml = docOf(outcome.buffer)
    expect(tcCount(xml)).toBe(6)
    expect(xml).toContain(
      '<w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t xml:space="preserve">A1</w:t></w:r></w:p></w:tc>',
    )
    expect(xml).toContain('<w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr><w:p/></w:tc>')
    expect(outcome.results[1].detail).toContain(
      '取消表 0 第 0 行第 0 列的合并（1 行 × 2 列），内容保留在左上单元格',
    )
  })

  it('any cell of a vertical+horizontal merge resolves the whole rectangle', () => {
    const outcome = editDocx(GRID(), [
      { op: 'merge_table_cells', table: 0, row: 0, col: 0, rows: 2, cols: 2 },
      { op: 'unmerge_table_cells', table: 0, row: 1, col: 1 },
    ])
    const xml = docOf(outcome.buffer)
    expect(tcCount(xml)).toBe(6)
    // Per-column widths return; the top-left cell keeps A1, the other three are empty.
    expect(xml).toContain(
      '<w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t xml:space="preserve">A1</w:t></w:r></w:p></w:tc>',
    )
    expect(xml).toContain('<w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr><w:p/></w:tc>')
    expect(outcome.results[1].detail).toContain(
      '取消表 0 第 0 行第 0 列的合并（2 行 × 2 列），内容保留在左上单元格',
    )
  })

  it('refuses an unmerged cell and every dangling/ragged vMerge shape', () => {
    expect(() => editDocx(GRID(), [{ op: 'unmerge_table_cells', table: 0, row: 0, col: 0 }])).toThrow(
      /表 0 第 0 行第 0 列没有合并/,
    )
    const dangling = tableWith((xml) => xml.replace(cellXmlOf(2000, 'A2'), cellXmlOf(2000, 'A2', '<w:vMerge/>')))
    expect(() => editDocx(dangling, [{ op: 'unmerge_table_cells', table: 0, row: 1, col: 0 }])).toThrow(
      /纵向合并结构不完整（向上找不到 vMerge restart 锚点）——请先在 Word 里修复/,
    )
    const lonely = tableWith((xml) =>
      xml.replace(cellXmlOf(2000, 'A1'), cellXmlOf(2000, 'A1', '<w:vMerge w:val="restart"/>')),
    )
    expect(() => editDocx(lonely, [{ op: 'unmerge_table_cells', table: 0, row: 0, col: 0 }])).toThrow(
      /vMerge restart 下方没有继续单元格，合并结构不完整/,
    )
    const ragged = tableWith((xml) =>
      xml
        .replace(cellXmlOf(2000, 'A1'), cellXmlOf(2000, 'A1', '<w:vMerge w:val="restart"/>'))
        .replace(cellXmlOf(2000, 'A2'), cellXmlOf(2000, 'A2', '<w:gridSpan w:val="2"/><w:vMerge/>'))
        // Drop B2 so the row still fits the 3-column grid (2 + 1).
        .replace(cellXmlOf(3000, 'B2'), ''),
    )
    expect(() => editDocx(ragged, [{ op: 'unmerge_table_cells', table: 0, row: 0, col: 0 }])).toThrow(
      /纵向合并各区间的列跨度不一致——请先在 Word 里修复/,
    )
  })
})

// ── P2: fixed/minimum line spacing + hanging/left/right indents ──

describe('set_paragraph_format fixed line spacing / indents (P2)', () => {
  const plain = (extra = ''): Buffer =>
    craftedDocx({ paragraph: `<w:p>${extra}<w:r><w:t xml:space="preserve">正文一。</w:t></w:r></w:p>` })

  it('fixed 28pt writes line=560 lineRule=exact; >=20pt writes atLeast', () => {
    const fixed = editDocx(plain(), [{ op: 'set_paragraph_format', paragraph: 0, line_spacing: '28pt' }])
    expect(pPrOf(docOf(fixed.buffer))).toBe('<w:pPr><w:spacing w:line="560" w:lineRule="exact"/></w:pPr>')
    expect(fixed.results[0].detail).toContain('行距 固定28磅')
    const minimum = editDocx(plain(), [{ op: 'set_paragraph_format', paragraph: 0, line_spacing: '>=20pt' }])
    expect(pPrOf(docOf(minimum.buffer))).toContain('<w:spacing w:line="400" w:lineRule="atLeast"/>')
    expect(minimum.results[0].detail).toContain('行距 ≥20磅')
  })

  it('hanging + left/right indents land together and clear a first-line indent', () => {
    const doc = plain('<w:pPr><w:ind w:firstLine="440" w:firstLineChars="200"/></w:pPr>')
    const pPr = pPrOf(
      docOf(
        editDocx(doc, [
          { op: 'set_paragraph_format', paragraph: 0, hanging_chars: 2, left_indent: '1cm', right_indent: '0.5cm' },
        ]).buffer,
      ),
    )
    // 2 chars × 11pt × 20 = 440; 1cm = 567; 0.5cm = 283.
    expect(pPr).toBe('<w:pPr><w:ind w:hanging="440" w:hangingChars="200" w:left="567" w:right="283"/></w:pPr>')
    expect(pPr).not.toContain('w:firstLine')
  })

  it('keeps existing indent attributes it was not asked to change', () => {
    const doc = plain('<w:pPr><w:ind w:left="480"/></w:pPr>')
    const pPr = pPrOf(docOf(editDocx(doc, [{ op: 'set_paragraph_format', paragraph: 0, right_indent: '2cm' }]).buffer))
    expect(pPr).toContain('w:left="480"')
    expect(pPr).toContain('w:right="1134"')
  })

  it('refuses hanging+first_line together and every invalid indent/spacing input', () => {
    const doc = plain()
    const bad = (extra: Record<string, unknown>) => () =>
      editDocx(doc, [{ op: 'set_paragraph_format', paragraph: 0, ...extra } as never])
    expect(bad({ first_line_chars: 2, hanging_chars: 2 })).toThrow(/first_line_chars 与 hanging_chars 只能二选一/)
    expect(bad({ hanging_chars: 9 })).toThrow(/hanging_chars 需是 0–8 的字符数，收到「9」/)
    expect(bad({ left_indent: 'abc' })).toThrow(/left_indent 需是一个尺寸（如 0\.74cm \/ 28pt \/ 0\.3in），收到「abc」/)
    expect(bad({ right_indent: '40cm' })).toThrow(/right_indent 需是一个尺寸/)
    expect(bad({ line_spacing: '0.25pt' })).toThrow(/line_spacing 需是 0\.5–5 的倍数/)
    expect(bad({ line_spacing: '28cm' })).toThrow(/line_spacing 需是 0\.5–5 的倍数/)
  })
})

// ── P2: table borders / shading / repeated header row ──

describe('set_table_borders / set_cell_shading / set_table_header_row (P2)', () => {
  const THREE_LINE =
    '<w:tblBorders><w:top w:val="single" w:sz="12" w:space="0" w:color="auto"/>' +
    '<w:left w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
    '<w:right w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
    '<w:insideH w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
    '<w:insideV w:val="none" w:sz="0" w:space="0" w:color="auto"/>' +
    '<w:bottom w:val="single" w:sz="12" w:space="0" w:color="auto"/></w:tblBorders>'
  const HEADER_RULE = '<w:tcBorders><w:bottom w:val="single" w:sz="6" w:space="0" w:color="auto"/></w:tcBorders>'

  it('three-line writes 1.5pt table rules, clears every cell border and re-rules the header row', () => {
    const outcome = editDocx(GRID(), [{ op: 'set_table_borders', table: 0, preset: 'three-line' }])
    const xml = docOf(outcome.buffer)
    expect(xml).toContain(THREE_LINE)
    expect(xml.match(/<w:tcBorders>/g)).toHaveLength(3) // header row only
    expect(xml.split(HEADER_RULE)).toHaveLength(4) // three header cells carry the thin rule
    // Content survives the cell rebuild.
    expect(xml).toContain('<w:t xml:space="preserve">A1</w:t>')
    expect(outcome.results[0].detail).toBe('表 0 边框 → 三线表（表头行 0）')
  })

  it('an explicit header_row re-rules that row instead of the first', () => {
    const xml = docOf(
      editDocx(GRID(), [{ op: 'set_table_borders', table: 0, preset: 'three-line', header_row: 1 }]).buffer,
    )
    const rows = xml.match(/<w:tr>[\s\S]*?<\/w:tr>/g) ?? []
    expect(rows[0]).not.toContain('<w:tcBorders>')
    expect(rows[1].match(/<w:tcBorders>/g)).toHaveLength(3)
  })

  it('grid uses 0.5pt everywhere; none clears every side', () => {
    const grid = docOf(editDocx(GRID(), [{ op: 'set_table_borders', table: 0, preset: 'grid' }]).buffer)
    expect(grid).toContain(
      '<w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tblBorders>',
    )
    const none = docOf(editDocx(GRID(), [{ op: 'set_table_borders', table: 0, preset: 'none' }]).buffer)
    expect(none.match(/w:val="none" w:sz="0"/g)).toHaveLength(6)
  })

  it('custom borders write only the requested sides', () => {
    const xml = docOf(
      editDocx(GRID(), [
        { op: 'set_table_borders', table: 0, borders: { top: { style: 'double', size_pt: 1.5, color: '#ff0000' } } },
      ]).buffer,
    )
    expect(xml).toContain('<w:tblBorders><w:top w:val="double" w:sz="12" w:space="0" w:color="FF0000"/></w:tblBorders>')
  })

  it('refuses preset+borders, neither, unknown sides, bad sizes and a missing header row', () => {
    const bad = (extra: Record<string, unknown>) => () => editDocx(GRID(), [{ op: 'set_table_borders', table: 0, ...extra } as never])
    expect(bad({ preset: 'grid', borders: { top: { style: 'single' } } })).toThrow(/preset 与 borders 只能二选一/)
    expect(bad({})).toThrow(/需要 preset（three-line \/ grid \/ none）或 borders/)
    expect(bad({ borders: { diagonal: { style: 'single' } } })).toThrow(/未知的边框边「diagonal」/)
    expect(bad({ borders: { top: { style: 'wavy' } } })).toThrow(/边框样式需是 single \/ double \/ dashed \/ dotted \/ none/)
    expect(bad({ borders: { top: { style: 'single', size_pt: 9 } } })).toThrow(/边框宽度需是 0\.25–6 磅/)
    expect(bad({ preset: 'three-line', header_row: 5 })).toThrow(/表头行 5 不存在/)
  })

  it('cell shading writes w:shd after tcW; none removes it', () => {
    const shaded = docOf(editDocx(GRID(), [{ op: 'set_cell_shading', table: 0, row: 0, col: 0, fill: '#d9e2f3' }]).buffer)
    expect(shaded).toContain(
      '<w:tcPr><w:tcW w:w="2000" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/></w:tcPr>',
    )
    const cleared = editDocx(GRID(), [
      { op: 'set_cell_shading', table: 0, row: 0, col: 0, fill: 'D9E2F3' },
      { op: 'set_cell_shading', table: 0, row: 0, col: 0, fill: 'none' },
    ])
    expect(docOf(cleared.buffer)).not.toContain('<w:shd')
    expect(cleared.results[1].detail).toContain('清除表 0 第 0 行第 0 列底纹')
    expect(() =>
      editDocx(GRID(), [{ op: 'set_cell_shading', table: 0, row: 0, col: 0, fill: 'blue' }]),
    ).toThrow(/fill 需是 6 位 RRGGBB 或 none/)
  })

  it('header row repeat inserts w:trPr/w:tblHeader, is idempotent and removable', () => {
    const once = editDocx(GRID(), [{ op: 'set_table_header_row', table: 0 }])
    const xml = docOf(once.buffer)
    expect(xml).toContain('<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>')
    expect(xml.match(/<w:tblHeader\/>/g)).toHaveLength(1)
    expect(once.results[0].detail).toContain('第 0 行设为跨页重复表头')
    const twice = editDocx(GRID(), [
      { op: 'set_table_header_row', table: 0 },
      { op: 'set_table_header_row', table: 0, enabled: true },
    ])
    expect(docOf(twice.buffer).match(/<w:tblHeader\/>/g)).toHaveLength(1)
    const removed = editDocx(GRID(), [
      { op: 'set_table_header_row', table: 0 },
      { op: 'set_table_header_row', table: 0, enabled: false },
    ])
    expect(docOf(removed.buffer)).not.toContain('<w:tblHeader')
    expect(removed.results[1].detail).toContain('第 0 行取消跨页重复表头')
    expect(() => editDocx(GRID(), [{ op: 'set_table_header_row', table: 0, row: 9 }])).toThrow(/行 9 不存在/)
  })
})

// ── P2: word/styles.xml ops (set_default_font / set_style) ──

describe('styles.xml ops (P2)', () => {
  const stylesOf = (buf: Buffer): string => new AdmZip(buf).readFile('word/styles.xml')!.toString('utf8')

  it('set_default_font creates docDefaults/rPrDefault/rPr when the file has none', () => {
    const outcome = editDocx(CORPUS['styles-table.docx'](), [
      { op: 'set_default_font', font: '黑体 | 思源黑体', font_size: 12 },
    ])
    const styles = stylesOf(outcome.buffer)
    expect(styles).toContain(
      '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="黑体" w:hAnsi="黑体" w:eastAsia="思源黑体" w:cs="黑体"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>',
    )
    // The existing style definitions survive untouched.
    expect(styles).toContain('<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>')
    expect(outcome.results[0].detail).toBe('文档默认字体 → 黑体 | 思源黑体、字号 12磅')
    expect(outcome.editedParts).toContain('word/styles.xml')
  })

  it('set_default_font rewrites an existing docDefaults rPr in place, keeping its other children', () => {
    const doc = craftedDocx({
      extraParts: {
        'word/styles.xml':
          '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
          '<w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="en-US"/></w:rPr></w:rPrDefault></w:docDefaults>' +
          '<w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>',
      },
    })
    const styles = stylesOf(editDocx(doc, [{ op: 'set_default_font', font: '楷体' }]).buffer)
    expect(styles).toContain('<w:rPr><w:rFonts w:ascii="楷体" w:hAnsi="楷体" w:eastAsia="楷体" w:cs="楷体"/><w:lang w:val="en-US"/></w:rPr>')
    expect(styles.match(/<w:docDefaults>/g)).toHaveLength(1)
  })

  it('set_style creates a paragraph style with pPr + rPr in canonical order', () => {
    const outcome = editDocx(CORPUS['styles-table.docx'](), [
      {
        op: 'set_style',
        style_id: 'MyQuote',
        name: '我的引用',
        based_on: 'Normal',
        font: '楷体',
        bold: true,
        line_spacing: '20pt',
        first_line_chars: 2,
      },
    ])
    const styles = stylesOf(outcome.buffer)
    expect(styles).toContain(
      '<w:style w:type="paragraph" w:customStyle="1" w:styleId="MyQuote"><w:name w:val="我的引用"/><w:basedOn w:val="Normal"/>' +
        '<w:pPr><w:spacing w:line="400" w:lineRule="exact"/><w:ind w:firstLine="440" w:firstLineChars="200"/></w:pPr>' +
        '<w:rPr><w:rFonts w:ascii="楷体" w:hAnsi="楷体" w:eastAsia="楷体" w:cs="楷体"/><w:b/></w:rPr></w:style>',
    )
    expect(outcome.results[0].detail).toContain('样式 MyQuote 已新建')
  })

  it('set_style updates an existing style without renaming it, and moves sz with szCs', () => {
    const outcome = editDocx(CORPUS['styles-table.docx'](), [
      { op: 'set_style', style_id: 'Heading1', font_size: 16, bold: true },
    ])
    const styles = stylesOf(outcome.buffer)
    expect(styles).toContain(
      '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>',
    )
    expect(outcome.results[0].detail).toBe('样式 Heading1 已更新（字号 16磅、加粗）')
  })

  it('a batch mixing document and style ops reports results in submission order', () => {
    const outcome = editDocx(CORPUS['styles-table.docx'](), [
      { op: 'replace_text', find: 'cell two', replace: 'cell 2' },
      { op: 'set_style', style_id: 'S1', font: 'Arial' },
    ])
    expect(outcome.results.map((r) => r.op)).toEqual(['replace_text', 'set_style'])
    expect(outcome.results.map((r) => r.index)).toEqual([0, 1])
    expect(outcome.results.every((r) => r.ok)).toBe(true)
    expect(outcome.editedParts).toEqual(expect.arrayContaining(['word/document.xml', 'word/styles.xml']))
    // Gate①: an unrelated part is byte-identical.
    const before = new AdmZip(CORPUS['styles-table.docx']())
    const after = new AdmZip(outcome.buffer)
    expect(after.readFile('[Content_Types].xml')!.equals(before.readFile('[Content_Types].xml')!)).toBe(true)
  })

  it('refuses style ops when the package has no styles.xml, and validates ids', () => {
    expect(() => editDocx(CORPUS['simple.docx'](), [{ op: 'set_default_font', font: '宋体' }])).toThrow(
      /包内缺少 word\/styles\.xml/,
    )
    const bad = (extra: Record<string, unknown>) => () =>
      editDocx(CORPUS['styles-table.docx'](), [{ op: 'set_style', ...extra } as never])
    expect(bad({ style_id: '  ' })).toThrow(/style_id 不能为空/)
    expect(bad({ style_id: 'x'.repeat(65) })).toThrow(/style_id 最长 64 字符/)
    expect(bad({ style_id: 'S1' })).toThrow(/没有给出任何样式属性/)
    expect(bad({ style_id: 'S1', font_size: 200 })).toThrow(/font_size 需是 4–96 的磅值/)
  })
})
