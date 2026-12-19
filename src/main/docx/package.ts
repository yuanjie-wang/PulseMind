// ── L3 package layer + gates (PLAN-office-editing §3.4, T6) ──
// The package keeps every untouched part's bytes VERBATIM and re-encodes only
// the edited parts — container recompression is known and honest, content is
// what the gates check. All-or-nothing: the gates run on in-memory buffers
// and a failure means nothing is ever written.

import type AdmZip from 'adm-zip'
import { createAdmZip } from '../utils/adm-zip'
import { structuralCheck } from './xml-splice'
import { applyOps, validateOpsPayload, type DocxOp, type OpResult } from './ops'
import { applyStyleOps, isStyleOp, type StyleOp } from './styles'
import { buildDocumentModel, outlineOf, GAP_CHAR } from './model'
import { prepareImage, type ImageBatchState, type PreparedImage } from './image'
import type { DocxEditOutcome, OfficeEditCheck } from '../../shared/office/ops'
import { findPlaceholders } from '../../shared/office/hygiene'

export type { DocxOp }

export interface EditDocxResult extends DocxEditOutcome {
  buffer: Buffer
  editedParts: string[]
  checks?: OfficeEditCheck[]
}

const DOCUMENT_PART = 'word/document.xml'
const STYLES_PART = 'word/styles.xml'

/** Read a .docx package and refuse anything that is not an editable
 *  OOXML word document: OLE blobs (.doc / encrypted), missing document.xml,
 *  non-UTF-8 parts. Fail-closed — a half-understood file is never edited. */
export function openDocxPackage(buffer: Buffer): AdmZip {
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error('这不是 .docx（OOXML）文件——可能是 .doc 旧格式或已加密文档，请先另存为 .docx')
  }
  const zip = createAdmZip(buffer)
  const entry = zip.getEntry(DOCUMENT_PART)
  if (!entry) throw new Error('包内缺少 word/document.xml — 不是有效的 Word 文档')
  const text = (zip.readFile(DOCUMENT_PART) as Buffer).toString('utf8')
  const decl = /\bencoding="([^"]+)"/.exec(text.slice(0, 200))
  if (decl && !/^(UTF-8|ASCII|US-ASCII)$/i.test(decl[1])) {
    throw new Error(`document.xml 使用了不支持的编码（${decl[1]}），拒绝编辑`)
  }
  return zip
}

export function editDocx(buffer: Buffer, ops: DocxOp[], opts?: { resolveImageBytes?: (path: string) => { ext: string; bytes: Buffer } | null }): EditDocxResult {
  const payload = validateOpsPayload(ops)
  if (!payload.ok) throw new Error(payload.reason)

  const zip = openDocxPackage(buffer)
  const originalXml = (zip.readFile(DOCUMENT_PART) as Buffer).toString('utf8')

  // M3: the image batch state — working copies of rels/content-types live
  // HERE, so a multi-image batch accumulates rIds/media numbers correctly.
  const entryNames = zip.getEntries().filter((e) => !e.isDirectory).map((e) => e.entryName)
  const relsEntry = zip.getEntry('word/_rels/document.xml.rels')
  const ctEntry = zip.getEntry('[Content_Types].xml')
  // module-11 P2-2: a package without [Content_Types].xml would receive media
  // parts with no type registration — Word/WPS refuses the file or silently
  // drops the image (the "insert succeeded, picture missing" report). Refusing
  // the batch here is the loud failure; the media write would be the silent one.
  if (!ctEntry && payload.ops.some((op) => op.op === 'insert_image')) {
    throw new Error('insert_image: 包内缺少 [Content_Types].xml，插入的媒体无法登记类型（Word/WPS 会拒开或丢图）——请先在 Word/WPS 中另存为 .docx 重建包结构')
  }
  const imageState: ImageBatchState = {
    relsXml: relsEntry ? (zip.readFile(relsEntry) as Buffer).toString('utf8') : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
    contentTypesXml: ctEntry ? (zip.readFile(ctEntry) as Buffer).toString('utf8') : '',
    mediaEntries: [],
    existingEntryNames: entryNames,
    altText: '',
  }
  const preparedImages: PreparedImage[] = []

  // M2/M3: compile the ops to the edited document string. A failed op returns
  // (xml=original, results with ok:false) — surface it without writing.
  // Style ops target word/styles.xml, a different part: split them out so each
  // part keeps its own gate and its own edited-set entry.
  const docOps = payload.ops.filter((op) => !isStyleOp(op))
  const styleEntries = payload.ops
    .map((op, index) => ({ op, index }))
    .filter((e): e is { op: StyleOp; index: number } => isStyleOp(e.op))
  const outcome = applyOps(originalXml, docOps, opts?.resolveImageBytes
    ? (path, currentXml) => {
        const resolved = opts.resolveImageBytes!(path)
        if (!resolved) throw new Error(`insert_image: 图片「${path}」读取失败——先确认文件在工作区里（png/jpg/jpeg/gif）`)
        const prepared = prepareImage(imageState, currentXml, { ext: resolved.ext, bytes: resolved.bytes })
        preparedImages.push(prepared)
        return { paragraphXml: prepared.paragraphXml, mediaName: prepared.mediaName }
      }
    : undefined)

  const stylesEntry = zip.getEntry(STYLES_PART)
  const originalStyles = stylesEntry ? (zip.readFile(STYLES_PART) as Buffer).toString('utf8') : null
  if (styleEntries.length > 0 && originalStyles === null) {
    throw new Error('set_style / set_default_font: 包内缺少 word/styles.xml——无法修改样式表，请先在 Word/WPS 中另存为 .docx 重建包结构')
  }
  const styleOutcome = originalStyles !== null && styleEntries.length > 0
    ? applyStyleOps(originalStyles, styleEntries)
    : { xml: originalStyles ?? '', results: [] as OpResult[] }

  // Merge verdicts back into submission order — OpBatchError reports by op
  // position, and the model reasons about the batch it sent, not our split.
  const merged: OpResult[] = new Array(payload.ops.length)
  let docResult = 0
  for (let i = 0; i < payload.ops.length; i++) {
    if (isStyleOp(payload.ops[i])) {
      merged[i] = styleOutcome.results.find((r) => r.index === i)!
    } else {
      const r = outcome.results[docResult++]
      merged[i] = { ...r, index: i }
    }
  }
  if (!merged.every((r) => r.ok)) {
    throw new OpBatchError(merged)
  }

  // Gate ② (structural): the edited part must re-tokenize with balanced tags
  // and its declaration intact. An image batch re-checks the two small parts
  // it rewrote (rels / [Content_Types]) as well.
  const structure = structuralCheck(originalXml, outcome.xml)
  if (!structure.ok) throw new Error(`门禁②未通过：编辑后的 document.xml 结构损坏（${structure.reason}）`)
  const stylesChanged = originalStyles !== null && styleOutcome.xml !== originalStyles
  if (stylesChanged) {
    const stylesStructure = structuralCheck(originalStyles!, styleOutcome.xml)
    if (!stylesStructure.ok) throw new Error(`门禁②未通过：编辑后的 styles.xml 结构损坏（${stylesStructure.reason}）`)
  }
  if (preparedImages.length > 0) {
    const relsAfter = structuralCheck(imageState.relsXml, imageState.relsXml)
    if (!relsAfter.ok) throw new Error(`门禁②未通过：编辑后的 rels 结构损坏（${relsAfter.reason}）`)
    const ctAfter = structuralCheck(imageState.contentTypesXml, imageState.contentTypesXml)
    if (!ctAfter.ok) throw new Error(`门禁②未通过：编辑后的 [Content_Types] 结构损坏（${ctAfter.reason}）`)
  }

  // Gate ③ (semantic): the paragraph sequence must differ exactly the way the
  // ops declared. Cheap and strong — it catches off-by-one spans that gate ②
  // cannot see. insert_image adds one paragraph each.
  verifySemantic(originalXml, outcome.xml, docOps, outcome.states)

  const editedXml = Buffer.from(outcome.xml, 'utf8')

  // Rebuild the package: untouched entries keep their ORIGINAL bytes. The
  // image half adds media parts and replaces rels/[Content_Types].
  const out = createAdmZip()
  const editedParts: string[] = []
  const editedSet = new Set<string>([DOCUMENT_PART])
  if (stylesChanged) editedSet.add(STYLES_PART)
  if (preparedImages.length > 0) {
    editedSet.add('word/_rels/document.xml.rels')
    editedSet.add('[Content_Types].xml')
    for (const img of preparedImages) editedSet.add(img.mediaName)
  }
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) { out.addFile(`${entry.entryName}/`, Buffer.alloc(0)); continue }
    if (entry.entryName === DOCUMENT_PART) {
      out.addFile(entry.entryName, editedXml)
      editedParts.push(entry.entryName)
    } else if (entry.entryName === STYLES_PART && stylesChanged) {
      out.addFile(entry.entryName, Buffer.from(styleOutcome.xml, 'utf8'))
      editedParts.push(entry.entryName)
    } else if (entry.entryName === 'word/_rels/document.xml.rels' && preparedImages.length > 0) {
      out.addFile(entry.entryName, Buffer.from(imageState.relsXml, 'utf8'))
      editedParts.push(entry.entryName)
    } else if (entry.entryName === '[Content_Types].xml' && preparedImages.length > 0) {
      out.addFile(entry.entryName, Buffer.from(imageState.contentTypesXml, 'utf8'))
      editedParts.push(entry.entryName)
    } else {
      out.addFile(entry.entryName, zip.readFile(entry.entryName) as Buffer)
    }
  }
  for (const img of preparedImages) {
    out.addFile(img.mediaName, img.bytes)
    editedParts.push(img.mediaName)
  }

  // Gate ① (content identity of untouched parts) — by construction above the
  // bytes are copied verbatim; the check makes the contract explicit and
  // catches future refactors that might re-encode. The EDITED set (document +
  // an image batch's media/rels/CT) is skipped — gate① generalized from
  // "only document.xml" to the set of parts the ops actually touched.
  const checkZip = createAdmZip(out.toBuffer())
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory || editedSet.has(entry.entryName)) continue
    const before = zip.readFile(entry.entryName) as Buffer
    const after = checkZip.readFile(entry.entryName) as Buffer
    if (!before.equals(after)) throw new Error(`门禁①未通过：未编辑部件 ${entry.entryName} 的内容发生了变化`)
  }

  // Delivery assertions (2026-12-19): deterministic facts about the result
  // the model can trust without re-reading the whole file — untouched-part
  // fidelity, paragraph/table conservation, empty-paragraph hygiene and
  // placeholder residue. Warnings (text budget / placeholders) are advisory
  // and never block the write.
  const beforeModel = buildDocumentModel(originalXml)
  const afterModel = buildDocumentModel(outcome.xml)
  const checks: OfficeEditCheck[] = []
  const untouchedCount = zip.getEntries().filter((e) => !e.isDirectory && !editedSet.has(e.entryName)).length
  checks.push({
    id: 'fidelity',
    status: 'pass',
    detail: `保真：${untouchedCount} 个未触碰部件字节一致（改写 ${editedParts.length} 个：${editedParts.join('、') || '无'}）`,
  })
  checks.push({
    id: 'paragraphs',
    status: 'pass',
    detail: `段落数 ${beforeModel.paragraphs.length} → ${afterModel.paragraphs.length}`,
  })
  if (beforeModel.tables.length > 0 || afterModel.tables.length > 0) {
    checks.push({
      id: 'tables',
      status: 'pass',
      detail: `表格数 ${beforeModel.tables.length} → ${afterModel.tables.length}`,
    })
  }
  const emptyParagraphs = (m: typeof beforeModel): number =>
    m.paragraphs.filter((p) => p.text.replace(new RegExp(GAP_CHAR, 'g'), '').trim() === '').length
  const emptyBefore = emptyParagraphs(beforeModel)
  const emptyAfter = emptyParagraphs(afterModel)
  if (emptyAfter > emptyBefore) {
    checks.push({
      id: 'hygiene',
      status: 'warn',
      detail: `卫生：空段落数 ${emptyBefore} → ${emptyAfter}（新增 ${emptyAfter - emptyBefore} 个空段落）`,
    })
  } else {
    checks.push({ id: 'hygiene', status: 'pass', detail: `卫生：未新增空段落（共 ${emptyAfter} 个）` })
  }

  const warnings: string[] = []
  const afterTexts = afterModel.paragraphs.map((p) => p.text)
  const placeholders = findPlaceholders(afterTexts)
  if (placeholders.length > 0) {
    checks.push({
      id: 'placeholder',
      status: 'warn',
      detail: `疑似占位符残留 ${placeholders.length} 处：${placeholders.join('、')}`,
    })
  } else {
    checks.push({ id: 'placeholder', status: 'pass', detail: '未发现占位符残留（{{…}} / 待补充）' })
  }

  const charCount = (m: typeof beforeModel): number => m.paragraphs.reduce((n, p) => n + p.text.length, 0)
  const beforeChars = charCount(beforeModel)
  const afterChars = charCount(afterModel)
  if (beforeChars > 0 && afterChars > Math.ceil(beforeChars * 1.1)) {
    warnings.push(
      `篇幅风险：正文总字数 ${beforeChars} → ${afterChars}（+${Math.round(((afterChars - beforeChars) / beforeChars) * 100)}%）——确认不是替换误命中或内容膨胀`,
    )
  }

  return {
    buffer: out.toBuffer(),
    results: merged,
    outline: outcome.outline.length > 0 ? outcome.outline : outlineOf(buildDocumentModel(originalXml)),
    tables: outcome.tables,
    editedParts,
    warnings,
    checks,
  }
}

export class OpBatchError extends Error {
  readonly results: OpResult[]
  constructor(results: OpResult[]) {
    // Real failures head the message; the dry-run verdicts of the ops the batch
    // never reached follow (PLAN-tool-issues #4) — one refusal now tells the
    // model everything it must fix before resubmitting, instead of one op per
    // failed round.
    const failed = results.filter((r) => !r.ok && !r.preflight)
    const preflight = results.filter((r) => r.preflight)
    let message = `第 ${failed.map((f) => f.index + 1).join('、')} 个 op 失败，整批未应用: ${failed.map((f) => f.detail).join('；')}`
    if (preflight.length > 0) {
      const mark = (r: OpResult): string => r.preflight === 'pass' ? '✓' : r.preflight === 'fail' ? '✗' : '—'
      message += `。其余 op 已空跑预检（未写入）: ${preflight.map((r) => `第 ${r.index + 1} 个 ${mark(r)} ${r.detail}`).join('；')}。一并修正后整批重提`
    }
    super(message)
    this.results = results
  }
}

/** Gate ③: the paragraph outline before vs after must match the ops' declared
 *  effects — replacements vanish, inserted/deleted paragraphs move the count,
 *  style ops flip exactly one style. */
export function verifySemantic(beforeXml: string, afterXml: string, ops: DocxOp[], states?: string[]): void {
  const before = buildDocumentModel(beforeXml)
  const after = buildDocumentModel(afterXml)
  let expectedCount = before.paragraphs.length
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (op.op === 'merge_table_cells' || op.op === 'unmerge_table_cells') {
      // A merge/unmerge's paragraph arithmetic depends on the rectangle's
      // cells, spans and vMerge state — predicting it here would mean
      // duplicating the operator. Use the measured delta of this op's own
      // state transition (`states[i]` → `states[i+1]`); gate ② plus the
      // operator's geometry refusals cover its corruption modes, and every
      // other op's declared effect is still checked exactly.
      if (states && states[i] !== undefined && states[i + 1] !== undefined) {
        expectedCount +=
          buildDocumentModel(states[i + 1]).paragraphs.length - buildDocumentModel(states[i]).paragraphs.length
      }
      continue
    }
    if (op.op === 'insert_paragraph') expectedCount += 1
    if (op.op === 'insert_image') expectedCount += 1
    if (op.op === 'delete_paragraph') expectedCount -= op.find !== undefined ? (op.expected_count ?? 1) : 1
    if (op.op === 'insert_table_row') {
      // Every cloned cell carries exactly one new <w:p> (the clone rebuilds
      // cell content) — the row count is cell count.
      const row = before.tables[op.table]?.rows[op.after_row]
      if (row) expectedCount += row.cells.length
    }
    if (op.op === 'delete_table_row') {
      // The deleted row's ACTUAL paragraph count (cells may hold several) —
      // counting 1 per row undercounted and the gate failed a legal delete.
      const row = before.tables[op.table]?.rows[op.row]
      if (row) {
        const rowXml = beforeXml.slice(row.element.start, row.element.end)
        expectedCount -= (rowXml.match(/<w:p[\s/>]/g) ?? []).length
      }
    }
    if (op.op === 'replace_text') {
      const scope = op.paragraph !== undefined ? [before.paragraphs[op.paragraph]] : before.paragraphs
      const occurrences = scope.filter(Boolean).reduce((acc, p) => {
        let count = 0
        let from = 0
        for (;;) {
          const at = p.text.indexOf(op.find, from)
          if (at < 0) break
          count++
          from = at + op.find.length
        }
        return acc + count
      }, 0)
      if (occurrences !== (op.expected_count ?? 1)) {
        throw new Error(`门禁③未通过：replace_text 命中数与声明不符`)
      }
    }
  }
  if (after.paragraphs.length !== expectedCount) {
    throw new Error(`门禁③未通过：段落数 ${before.paragraphs.length} → ${after.paragraphs.length}（期望 ${expectedCount}）`)
  }
  // Replace ops: the expected occurrence count of `find` in the AFTER text is
  // computable exactly — before minus the replaced hits, plus whatever times
  // the replacement itself embeds the find (a replacement like
  // 「⟨已改:world⟩」 legitimately still contains 「world」).
  for (const op of ops) {
    if (op.op !== 'replace_text') continue
    const occurrences = op.paragraph !== undefined
      ? countOf(before.paragraphs[op.paragraph]?.text ?? '', op.find)
      : before.paragraphs.reduce((acc, p) => acc + countOf(p.text, op.find), 0)
    const declared = op.expected_count ?? 1
    const reintroduced = countOf(op.replace, op.find)
    const expected = occurrences - declared + reintroduced * declared
    const actual = after.paragraphs.reduce((acc, p) => acc + countOf(p.text, op.find), 0)
    if (actual !== expected) {
      throw new Error(`门禁③未通过：replace_text 后「${op.find.slice(0, 30)}」出现 ${actual} 次（期望 ${expected}）`)
    }
  }
}

function countOf(text: string, find: string): number {
  let count = 0
  let from = 0
  for (;;) {
    const at = text.indexOf(find, from)
    if (at < 0) break
    count++
    from = at + find.length
  }
  return count
}
