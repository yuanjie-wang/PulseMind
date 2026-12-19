// ── xlsx OOXML direct-edit engine (PLAN-office-editing §P2.4) ──
// For workbooks with charts/drawings/themes that exceljs would destroy:
// bypass exceljs entirely, edit sheet XML directly through adm-zip.
// Supports: inspect, set_cell, find_replace (add_row not supported —
// requires row insertion which is complex in raw XML).
//
// Design: parse XML to LOCATE elements (with byte offsets), then modify the
// original XML string via targeted replacements. Never re-serialize from tree
// (that loses namespace declarations and breaks ExcelJS read-back).

import { createAdmZip } from '../utils/adm-zip'
import type { XlsxEditOutcome } from '../../shared/office/ops'
import { XlsxBatchError } from './engine'
import { markFullCalcOnLoad } from './calc-pr'
import { referencesSheet, rewriteSheetRefs, validateSheetName } from './sheet-refs'
import { buildXlsxChecks } from './delivery-checks'

// ── Detection ──

const OOXML_REQUIRED_PATTERNS: Array<[RegExp, string]> = [
  [/^xl\/charts\//, 'charts'],
  [/^xl\/drawings\//, 'drawings'],
  [/^xl\/themes\//, 'themes'],
]

export function needsOOXMLPath(buffer: Buffer): boolean {
  if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) return false
  try {
    const zip = createAdmZip(buffer)
    const names = zip.getEntries().map((e) => e.entryName)
    return OOXML_REQUIRED_PATTERNS.some(([pattern]) => names.some((n) => pattern.test(n)))
  } catch {
    return false
  }
}

// ── XML tokenizer with byte offsets ──
// Modified from docx/xml-splice.ts approach: single-pass, locate-only,
// produces offset-tracked nodes for targeted string replacement.

interface XmlNode {
  kind: 'element' | 'text' | 'pi' | 'comment'
  name?: string
  attrs?: Map<string, string>
  children?: XmlNode[]
  text?: string
  // Byte offsets in original XML string (UTF-16 code units after decode)
  start?: number   // '<' for elements, first char for text
  end?: number     // '>' exclusive for elements, end for text
  tagStart?: number   // start of opening tag including '<'
  tagEnd?: number     // end of opening tag (after '>')
  closeStart?: number // position of '<' in '</tag>' (for insertion before closing tag)
}

function parseXML(xml: string): XmlNode {
  const root: XmlNode = { kind: 'element', name: '?root', attrs: new Map(), children: [], start: 0, end: xml.length }
  const stack: XmlNode[] = [root]
  let i = 0
  const push = (n: XmlNode) => { stack[stack.length - 1].children!.push(n) }

  while (i < xml.length) {
    if (xml[i] !== '<') {
      let end = xml.indexOf('<', i)
      if (end < 0) end = xml.length
      push({ kind: 'text', text: xml.slice(i, end), start: i, end })
      i = end
      continue
    }
    if (xml.startsWith('<!--', i)) {
      const close = xml.indexOf('-->', i + 4)
      const end = close >= 0 ? close + 3 : xml.length
      push({ kind: 'comment', text: xml.slice(i, end), start: i, end })
      i = end
      continue
    }
    if (xml.startsWith('<?', i)) {
      const close = xml.indexOf('?>', i + 2)
      const end = close >= 0 ? close + 2 : xml.length
      push({ kind: 'pi', text: xml.slice(i, end), start: i, end })
      i = end
      continue
    }
    if (xml.startsWith('<![CDATA[', i)) {
      const close = xml.indexOf(']]>', i + 9)
      const end = close >= 0 ? close + 3 : xml.length
      push({ kind: 'text', text: xml.slice(i + 9, close >= 0 ? close : xml.length), start: i, end })
      i = end
      continue
    }

    if (xml[i + 1] === '/') {
      // closing tag
      const closeEnd = xml.indexOf('>', i + 2)
      const end = closeEnd >= 0 ? closeEnd + 1 : xml.length
      if (stack.length > 1) {
        const popped = stack[stack.length - 1]
        popped.end = end
        popped.closeStart = i  // position of '<' in '</tag>'
        stack.pop()
      }
      i = end
      continue
    }

    // opening or self-closing tag
    const tagStart = i
    const tagEnd = xml.indexOf('>', i + 1)
    if (tagEnd < 0) break
    const tagContent = xml.slice(i + 1, xml[tagEnd - 1] === '/' ? tagEnd - 1 : tagEnd)
    const spaceIdx = tagContent.search(/\s/)
    const name = spaceIdx > 0 ? tagContent.slice(0, spaceIdx) : tagContent
    const attrs = new Map<string, string>()
    if (spaceIdx > 0) {
      const attrStr = tagContent.slice(spaceIdx + 1).replace(/\/$/, '').trim()
      const re = /([\w:.-]+)(?:="([^"]*?)")/g
      let m: RegExpExecArray | null
      while ((m = re.exec(attrStr))) attrs.set(m[1], m[2])
    }
    const selfClose = tagContent.endsWith('/') || xml[tagEnd - 1] === '/'
    const nodeEnd = selfClose ? tagEnd + 1 : tagEnd + 1
    const node: XmlNode = {
      kind: 'element', name, attrs, children: [],
      start: tagStart, end: nodeEnd, tagStart, tagEnd: tagEnd + 1,
    }
    push(node)
    if (!selfClose) stack.push(node)
    i = nodeEnd
  }
  return root
}

function findElement(node: XmlNode, name: string): XmlNode | undefined {
  if (node.kind === 'element' && node.name === name) return node
  if (!node.children) return undefined
  for (const child of node.children) {
    const found = findElement(child, name)
    if (found) return found
  }
  return undefined
}


function getText(node: XmlNode): string {
  if (node.kind === 'text') return node.text ?? ''
  if (!node.children) return ''
  return node.children.map(getText).join('')
}

function getAttr(node: XmlNode, name: string): string | undefined { return node.attrs?.get(name) }

/** Flat text + rich flag of one <si>. A plain entry has a DIRECT <t> child
 *  (xml:space lives on the element); a rich one has <r> runs, and findElement
 *  would dive into the FIRST run's <t>, flattening it to that run alone. */
function sharedStringInfo(si: XmlNode): { text: string; rich: boolean } {
  const kids = si.children ?? []
  const tEl = kids.find((ch) => ch.kind === 'element' && ch.name === 't')
  if (tEl) return { text: getText(tEl), rich: false }
  const runs = kids.filter((ch) => ch.kind === 'element' && ch.name === 'r')
  const parts: string[] = []
  for (const r of runs) {
    const rt = findElement(r, 't')
    if (rt) parts.push(getText(rt))
  }
  return { text: parts.join(''), rich: runs.length > 0 }
}

// ── Cell reference parsing ──

function colToIndex(col: string): number {
  let n = 0
  for (const ch of col.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

function parseCellRef(ref: string): { col: string; row: number; colIdx: number } | null {
  const m = ref.match(/^([A-Za-z]{1,3})([1-9]\d*)$/)
  if (!m) return null
  return { col: m[1].toUpperCase(), row: parseInt(m[2], 10), colIdx: colToIndex(m[1]) }
}

// ── String replacement helper ──

function escapeXmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// ── post-edit structural gate ──

/** Throw unless every tag in `xml` is balanced. Offset-splice edits must
 *  leave the sheet well-formed; this is the check a bad splice cannot pass
 *  (duplicated document bodies, unclosed rows). */
function assertWellFormedXml(xml: string, label: string): void {
  const stack: Array<{ name: string }> = []
  let i = 0
  while (i < xml.length) {
    if (xml[i] !== '<') {
      const next = xml.indexOf('<', i)
      i = next < 0 ? xml.length : next
      continue
    }
    if (xml.startsWith('<!--', i)) { const c = xml.indexOf('-->', i + 4); i = c >= 0 ? c + 3 : xml.length; continue }
    if (xml.startsWith('<?', i)) { const c = xml.indexOf('?>', i + 2); i = c >= 0 ? c + 2 : xml.length; continue }
    if (xml.startsWith('<![CDATA[', i)) { const c = xml.indexOf(']]>', i + 9); i = c >= 0 ? c + 3 : xml.length; continue }
    if (xml[i + 1] === '/') {
      const closeEnd = xml.indexOf('>', i + 2)
      if (closeEnd < 0) throw new Error(`OOXML 直改产物结构校验失败（${label}）：存在残缺的闭合标签`)
      const name = xml.slice(i + 2, closeEnd).trim()
      const top = stack.pop()
      if (!top || top.name !== name) {
        throw new Error(`OOXML 直改产物结构校验失败（${label}）：</${name}> 与 <${top?.name ?? '（空）'}> 不匹配，拒绝写盘`)
      }
      i = closeEnd + 1
      continue
    }
    const tagEnd = xml.indexOf('>', i + 1)
    if (tagEnd < 0) throw new Error(`OOXML 直改产物结构校验失败（${label}）：存在未闭合的标签，拒绝写盘`)
    const tagContent = xml.slice(i + 1, xml[tagEnd - 1] === '/' ? tagEnd - 1 : tagEnd)
    const spaceIdx = tagContent.search(/\s/)
    const name = spaceIdx > 0 ? tagContent.slice(0, spaceIdx) : tagContent
    const selfClose = tagContent.endsWith('/') || xml[tagEnd - 1] === '/'
    if (!selfClose) stack.push({ name })
    i = tagEnd + 1
  }
  if (stack.length > 0) {
    throw new Error(`OOXML 直改产物结构校验失败（${label}）：${stack.length} 个标签未闭合（如 <${stack[stack.length - 1].name}>），拒绝写盘`)
  }
}

// ── OOXML edit engine ──

const MAX_CELL_TEXT = 32_000

interface OOXMLSheetState {
  name: string
  fileName: string
  xml: string
  /** XML as loaded from the ZIP — the change detector for the write gate
   *  (replacements can be drained mid-batch by the re-parse flow, so their
   *  count is not a dirty flag). */
  originalXml: string
  tree: XmlNode
  rows: Map<number, XmlNode>
  /** Accumulated string replacements (applied at the end, right-to-left by offset). */
  replacements: Array<{ start: number; end: number; text: string }>
}

export async function editXlsxOOXML(buffer: Buffer, ops: Array<Record<string, unknown>>): Promise<XlsxEditOutcome> {
  const zip = createAdmZip(buffer)
  const rawEntries = zip.getEntries()
  const entries = rawEntries.map((e) => e.entryName)

  if (!entries.some((n) => n === 'xl/workbook.xml')) {
    throw new Error('包内缺少 xl/workbook.xml — 不是有效的 Excel 工作簿')
  }

  // M5 (PLAN-office-expressiveness): the style ops are exceljs-engine only.
  // This path exists to spare charts/drawings/themes an exceljs round-trip —
  // styling through it is out of scope, so refuse loudly instead of guessing.
  const STYLE_OPS = new Set(['set_style', 'set_column_width', 'freeze_panes'])
  const styleOp = ops.find((o) => STYLE_OPS.has(String(o.op ?? '')))
  if (styleOp) {
    throw new Error(`op「${styleOp.op}」在含图表/绘图/主题的工作簿（OOXML 直编辑路径）上暂不支持——样式修改请先在不含这些对象的副本上操作`)
  }

  // Load shared strings (read-only here: find_replace rewrites the CELL as an
  // inline string, never this workbook-global table — rewriting an entry would
  // silently change the same text on every other sheet).
  const sharedStrings: string[] = []
  const richStrings = new Set<number>()
  if (entries.includes('xl/sharedStrings.xml')) {
    const ssXml = zip.readFile('xl/sharedStrings.xml')!.toString('utf8')
    const ssTree = parseXML(ssXml)
    const sst = findElement(ssTree, 'sst') ?? ssTree
    for (const si of sst.children ?? []) {
      if (si.kind !== 'element' || si.name !== 'si') continue
      const info = sharedStringInfo(si)
      if (info.rich) richStrings.add(sharedStrings.length)
      sharedStrings.push(info.text)
    }
  }

  // Resolve sheet files from workbook.xml + rels. Everything here is kept in
  // reassignable state: the sheet-level ops (add/rename/delete/move) rewrite
  // workbook.xml and its rels, so the index must be rebuildable mid-batch.
  const workbookPath = 'xl/workbook.xml'
  const relsPath = 'xl/_rels/workbook.xml.rels'
  const contentTypesPath = '[Content_Types].xml'
  let wbXml = zip.readFile(workbookPath)!.toString('utf8')
  let wbTree = parseXML(wbXml)
  let sheetsEl = findElement(wbTree, 'sheets')
  if (!sheetsEl) throw new Error('工作簿缺少 <sheets> 元素')
  let relsXml = ''
  let relsTree: XmlNode | null = null
  if (zip.getEntry(relsPath)) {
    relsXml = zip.readFile(relsPath)!.toString('utf8')
    relsTree = parseXML(relsXml)
  }

  const sheetFileMap = new Map<string, string>()
  let sheetOrder: string[] = []

  const rebuildWorkbookIndex = () => {
    wbXml = zip.readFile(workbookPath)!.toString('utf8')
    wbTree = parseXML(wbXml)
    sheetsEl = findElement(wbTree, 'sheets')
    relsXml = zip.getEntry(relsPath) ? zip.readFile(relsPath)!.toString('utf8') : ''
    relsTree = relsXml ? parseXML(relsXml) : null
    sheetFileMap.clear()
    sheetOrder = []
    if (!sheetsEl) return
    const relsRoot = relsTree ? (findElement(relsTree, 'Relationships') ?? relsTree) : null
    for (const sheetEl of sheetsEl.children ?? []) {
      if (sheetEl.kind !== 'element' || sheetEl.name !== 'sheet') continue
      const name = getAttr(sheetEl, 'name') ?? ''
      sheetOrder.push(name)
      const rId = getAttr(sheetEl, 'r:id') ?? ''
      if (!rId || !relsRoot) continue
      for (const rel of relsRoot.children ?? []) {
        if (rel.kind !== 'element' || rel.name !== 'Relationship') continue
        if (getAttr(rel, 'Id') !== rId) continue
        const target = getAttr(rel, 'Target') ?? ''
        sheetFileMap.set(name, target.startsWith('/') ? target.slice(1) : `xl/${target}`)
        break
      }
    }
  }
  rebuildWorkbookIndex()
  const beforeSheets = [...sheetOrder]

  const collectRows = (tree: XmlNode): Map<number, XmlNode> => {
    const rows = new Map<number, XmlNode>()
    const ws = findElement(tree, 'worksheet') ?? tree
    const sheetData = findElement(ws, 'sheetData')
    if (sheetData) {
      for (const row of sheetData.children ?? []) {
        if (row.kind === 'element' && row.name === 'row') {
          const r = parseInt(getAttr(row, 'r') ?? '0', 10)
          if (r > 0) rows.set(r, row)
        }
      }
    }
    return rows
  }

  // Load sheet states (with offset tracking)
  const sheetStates = new Map<string, OOXMLSheetState>()
  for (const [name, fileName] of sheetFileMap) {
    if (!zip.getEntry(fileName)) continue
    const xml = zip.readFile(fileName)!.toString('utf8')
    const tree = parseXML(xml)
    sheetStates.set(name, { name, fileName, xml, originalXml: xml, tree, rows: collectRows(tree), replacements: [] })
  }

  const resolveSheetState = (name?: string): OOXMLSheetState => {
    if (name) {
      const s = sheetStates.get(name)
      if (!s) throw new Error(`找不到工作表「${name}」；现有: ${sheetOrder.join(', ')}`)
      return s
    }
    const first = sheetOrder.length > 0 ? sheetStates.get(sheetOrder[0]) : undefined
    if (!first) throw new Error('工作簿中没有工作表')
    return first
  }

  /** Queue a replacement on the sheet's XML string. */
  const queueReplacement = (state: OOXMLSheetState, start: number, end: number, text: string) => {
    state.replacements.push({ start, end, text })
  }

  /** Queue content to be appended just inside `el`'s closing tag. A
   *  self-closing element (Excel writes `<row/>` for empty rows carrying a
   *  row height) has no closing tag, so its whole tag is replaced by the
   *  opened form — splicing at its undefined closeStart would replicate the
   *  entire sheet XML (the H4 corruption). */
  const appendInsideElement = (state: OOXMLSheetState, el: XmlNode, innerXml: string) => {
    if (el.closeStart !== undefined && el.closeStart >= (el.tagEnd ?? 0)) {
      queueReplacement(state, el.closeStart, el.closeStart, innerXml)
      return
    }
    const tagXml = state.xml.slice(el.start!, el.end!)
    const opened = tagXml.replace(/\/>$/, '>')
    if (opened === tagXml) throw new Error(`无法在自闭合元素 <${el.name}/> 内插入内容（标签形态异常）`)
    queueReplacement(state, el.start!, el.end!, `${opened}${innerXml}</${el.name}>`)
  }

  /** Build the final XML for a sheet by applying all queued replacements (right-to-left). */
  const buildSheetXml = (state: OOXMLSheetState): string => {
    if (state.replacements.length === 0) return state.xml
    const sorted = [...state.replacements].sort((a, b) => b.start - a.start) // right-to-left
    let result = state.xml
    for (const r of sorted) {
      result = result.slice(0, r.start) + r.text + result.slice(r.end)
    }
    return result
  }

  /** Apply a list of offset replacements to one XML string (right-to-left). */
  const applyReplacements = (xml: string, reps: Array<{ start: number; end: number; text: string }>): string => {
    const sorted = [...reps].sort((a, b) => b.start - a.start)
    let result = xml
    for (const r of sorted) result = result.slice(0, r.start) + r.text + result.slice(r.end)
    return result
  }

  const walkElements = (node: XmlNode, visit: (n: XmlNode) => void): void => {
    if (node.kind === 'element') visit(node)
    for (const ch of node.children ?? []) walkElements(ch, visit)
  }

  /** Worksheet XML writes `<f>`, chart XML writes `<c:f>` — same element. */
  const isFormulaEl = (name: string): boolean => name === 'f' || name.endsWith(':f')

  /** Commit every pending per-sheet edit to the ZIP and re-parse the state.
   *  Structural ops (row shifts, sheet renames) work on committed XML so
   *  offsets queued earlier in the same batch can never drift. */
  const flushSheets = () => {
    for (const [, state] of sheetStates) {
      const finalXml = buildSheetXml(state)
      if (finalXml === state.originalXml) continue
      assertWellFormedXml(finalXml, `工作表「${state.name}」`)
      zip.updateFile(state.fileName, Buffer.from(finalXml, 'utf8'))
      state.xml = finalXml
      state.originalXml = finalXml
      state.replacements = []
      state.tree = parseXML(finalXml)
      state.rows = collectRows(state.tree)
    }
  }

  const reloadSheetState = (state: OOXMLSheetState, nextXml: string, label: string) => {
    assertWellFormedXml(nextXml, label)
    zip.updateFile(state.fileName, Buffer.from(nextXml, 'utf8'))
    state.xml = nextXml
    state.originalXml = nextXml
    state.replacements = []
    state.tree = parseXML(nextXml)
    state.rows = collectRows(state.tree)
  }

  const escapeRegExpLocal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapeXmlAttr = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

  // ── package-level part helpers (content types / rels / calc chain) ──

  const addContentTypeOverride = (partName: string, contentType: string) => {
    if (zip.getEntry(contentTypesPath)) {
      const xml = zip.readFile(contentTypesPath)!.toString('utf8')
      if (xml.includes(`PartName="${partName}"`)) return
      const override = `<Override PartName="${partName}" ContentType="${contentType}"/>`
      const pos = xml.lastIndexOf('</Types>')
      const next = pos >= 0 ? `${xml.slice(0, pos)}${override}${xml.slice(pos)}` : `${xml}${override}`
      zip.updateFile(contentTypesPath, Buffer.from(next, 'utf8'))
      return
    }
    const minimal = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${'<Override PartName="' + partName + '" ContentType="' + contentType + '"/>'}</Types>`
    zip.addFile(contentTypesPath, Buffer.from(minimal, 'utf8'))
  }

  const removeContentTypeOverride = (partName: string) => {
    if (!zip.getEntry(contentTypesPath)) return
    const xml = zip.readFile(contentTypesPath)!.toString('utf8')
    const re = new RegExp(`<Override[^>]*PartName="${escapeRegExpLocal(partName)}"[^>]*/>`, 'i')
    const next = xml.replace(re, '')
    if (next !== xml) zip.updateFile(contentTypesPath, Buffer.from(next, 'utf8'))
  }

  const writeWorkbookRels = (xml: string) => {
    zip.updateFile(relsPath, Buffer.from(xml, 'utf8'))
    relsXml = xml
    relsTree = parseXML(xml)
  }

  const removeWorkbookRelById = (id: string) => {
    if (!relsTree) return
    const root = findElement(relsTree, 'Relationships') ?? relsTree
    for (const rel of root.children ?? []) {
      if (rel.kind !== 'element' || rel.name !== 'Relationship') continue
      if (getAttr(rel, 'Id') !== id) continue
      writeWorkbookRels(relsXml.slice(0, rel.start!) + relsXml.slice(rel.end!))
      return
    }
  }

  /** Drop the calc chain: it addresses cells that just disappeared (or a
   *  sheet id that no longer exists), and Excel treats a stale chain as
   *  damage. Excel rebuilds it on the next calculation. */
  const dropCalcChain = () => {
    const chainPath = 'xl/calcChain.xml'
    if (!zip.getEntry(chainPath)) return
    zip.deleteFile(chainPath)
    removeContentTypeOverride('/xl/calcChain.xml')
    if (relsTree) {
      const root = findElement(relsTree, 'Relationships') ?? relsTree
      for (const rel of root.children ?? []) {
        if (rel.kind !== 'element' || rel.name !== 'Relationship') continue
        if (!(getAttr(rel, 'Type') ?? '').endsWith('/calcChain')) continue
        removeWorkbookRelById(getAttr(rel, 'Id') ?? '')
        break
      }
    }
  }

  const rangeRowBounds = (ref: string): { startRow: number; endRow: number } | null => {
    const m = ref.match(/^([A-Za-z]{1,3})([1-9]\d*)(?::([A-Za-z]{1,3})([1-9]\d*))?$/)
    if (!m) return null
    const startRow = parseInt(m[2], 10)
    const endRow = m[4] ? parseInt(m[4], 10) : startRow
    return { startRow: Math.min(startRow, endRow), endRow: Math.max(startRow, endRow) }
  }

  /** Re-aim a single-cell/range reference after rows were removed. */
  type ShiftOutcome = { kind: 'unchanged' } | { kind: 'moved'; ref: string } | { kind: 'intersect' }
  const shiftRangeRef = (ref: string, row: number, count: number): ShiftOutcome => {
    const b = rangeRowBounds(ref)
    if (!b) return { kind: 'unchanged' }
    if (b.endRow < row) return { kind: 'unchanged' }
    const startRow = row
    const endRow = row + count - 1
    if (b.startRow > endRow) {
      const m = ref.match(/^([A-Za-z]{1,3})([1-9]\d*)(?::([A-Za-z]{1,3})([1-9]\d*))?$/)!
      const moved = (n: number) => n - count
      const start = `${m[1]}${moved(parseInt(m[2], 10))}`
      return { kind: 'moved', ref: m[4] ? `${start}:${m[3]}${moved(parseInt(m[4], 10))}` : start }
    }
    // Fully inside the deleted band: the anchor cell itself is gone.
    if (b.startRow >= startRow && b.endRow <= endRow) return { kind: 'intersect' }
    return { kind: 'intersect' }
  }

  const sheetNameOfEl = (el: XmlNode): string => getAttr(el, 'name') ?? ''
  const sheetElByName = (name: string): XmlNode | undefined => {
    for (const sheetEl of sheetsEl?.children ?? []) {
      if (sheetEl.kind === 'element' && sheetEl.name === 'sheet' && sheetNameOfEl(sheetEl) === name) return sheetEl
    }
    return undefined
  }
  const sheetEls = (): XmlNode[] =>
    (sheetsEl?.children ?? []).filter((el) => el.kind === 'element' && el.name === 'sheet')

  const results: XlsxEditOutcome['results'] = []
  const warnings: string[] = []
  /** A formula was written → the package gets fullCalcOnLoad (see calc-pr). */
  let wroteFormula = false

  for (let index = 0; index < ops.length; index++) {
    const op = ops[index] as Record<string, unknown>
    const kind = String(op.op ?? '')
    try {
      if (kind === 'inspect') {
        const state = resolveSheetState(op.sheet as string | undefined)
        let maxRow = 0, maxCol = 0
        for (const [, rowEl] of state.rows) {
          for (const c of rowEl.children ?? []) {
            if (c.kind !== 'element' || c.name !== 'c') continue
            const ref = parseCellRef(getAttr(c, 'r') ?? '')
            if (ref) { maxRow = Math.max(maxRow, ref.row); maxCol = Math.max(maxCol, ref.colIdx + 1) }
          }
        }
        results.push({ index, op: kind, ok: true, detail: `工作表「${state.name}」共 ${maxRow} 行 × ${maxCol} 列（OOXML 直改模式）` })
        continue
      }

      if (kind === 'set_cell') {
        const state = resolveSheetState(op.sheet as string | undefined)
        const address = String(op.cell ?? '')
        if (!/^[A-Za-z]{1,3}[1-9]\d*$/.test(address)) throw new Error(`set_cell: 非法单元格地址「${address}」`)
        // The cell's style index survives a rewrite (see sAttr below), but a
        // NEW number format needs styles.xml surgery this path does not do —
        // refuse loudly instead of silently ignoring the request.
        if (typeof op.number_format === 'string') {
          throw new Error('set_cell: number_format 在含图表/绘图/主题的工作簿（OOXML 直改路径）上不支持——改数字格式需要重写 styles.xml 并重编样式索引；请先在不含这些对象的副本上设置，或接受保留原格式')
        }
        const ref = parseCellRef(address)!
        let rowEl = state.rows.get(ref.row)

        if (!rowEl) {
          // Insert new <row> element — we need to splice it into the XML
          // Find sheetData and insert in row order
          const ws = findElement(state.tree, 'worksheet') ?? state.tree
          const sheetData = findElement(ws, 'sheetData')
          if (!sheetData) {
            // sheetData doesn't exist — add it before </worksheet>
            appendInsideElement(state, ws, `\n    <sheetData>\n      <row r="${ref.row}">\n        <c r="${address}"/>\n      </row>\n    </sheetData>`)
            // Re-parse to update tree for subsequent ops
            const updatedXml = buildSheetXml(state)
            state.xml = updatedXml
            state.tree = parseXML(updatedXml)
            state.replacements = []
            // Rebuild rows map
            state.rows.clear()
            const newWs = findElement(state.tree, 'worksheet') ?? state.tree
            const newSd = findElement(newWs, 'sheetData')
            if (newSd) {
              for (const row of newSd.children ?? []) {
                if (row.kind === 'element' && row.name === 'row') {
                  const r = parseInt(getAttr(row, 'r') ?? '0', 10)
                  if (r > 0) state.rows.set(r, row)
                }
              }
            }
            rowEl = state.rows.get(ref.row)!
          } else {
            // Insert new row in order within sheetData
            const rowXml = `\n      <row r="${ref.row}">\n        <c r="${address}"/>\n      </row>`
            let inserted = false
            const children = sheetData.children ?? []
            for (let i = 0; i < children.length; i++) {
              const existing = children[i]
              if (existing.kind === 'element' && existing.name === 'row') {
                const existR = parseInt(getAttr(existing, 'r') ?? '0', 10)
                if (existR > ref.row) {
                  queueReplacement(state, existing.start!, existing.start!, rowXml)
                  inserted = true
                  break
                }
              }
            }
            if (!inserted) {
              appendInsideElement(state, sheetData, rowXml)
            }
            // Re-parse
            const updatedXml = buildSheetXml(state)
            state.xml = updatedXml
            state.tree = parseXML(updatedXml)
            state.replacements = []
            state.rows.clear()
            const newWs = findElement(state.tree, 'worksheet') ?? state.tree
            const newSd = findElement(newWs, 'sheetData')
            if (newSd) {
              for (const row of newSd.children ?? []) {
                if (row.kind === 'element' && row.name === 'row') {
                  const r = parseInt(getAttr(row, 'r') ?? '0', 10)
                  if (r > 0) state.rows.set(r, row)
                }
              }
            }
            rowEl = state.rows.get(ref.row)!
          }
        }

        // Find existing cell
        let cellEl: XmlNode | undefined
        for (const c of rowEl.children ?? []) {
          if (c.kind === 'element' && c.name === 'c' && getAttr(c, 'r') === address) {
            cellEl = c; break
          }
        }

        // Read before value
        let beforeText = ''
        if (cellEl) {
          const vEl = findElement(cellEl, 'v')
          if (vEl) {
            const tAttr = getAttr(cellEl, 't')
            if (tAttr === 's') {
              const idx = parseInt(getText(vEl), 10)
              beforeText = sharedStrings[idx] ?? ''
            } else {
              beforeText = getText(vEl)
            }
          }
        }
        // Keep the cell's style index: rebuilding <c> without s="…" used to
        // silently drop the number format / font / fill of every edited cell.
        const sAttr = cellEl && getAttr(cellEl, 's') !== undefined ? ` s="${getAttr(cellEl, 's')}"` : ''

        if (typeof op.formula === 'string' && op.formula) {
          // Formula cell — replace entire cell content. NO <v>: we cannot
          // compute the result, and a hardcoded 0 is a lie a read-back would
          // repeat (it used to render "=SUM(…) → 0"). The package gets
          // fullCalcOnLoad instead, so Excel/WPS recompute on open.
          const formula = op.formula.startsWith('=') ? op.formula.slice(1) : op.formula
          const newCellXml = `<c r="${address}"${sAttr}><f>${escapeXmlText(formula)}</f></c>`
          wroteFormula = true
          if (cellEl) {
            queueReplacement(state, cellEl.start!, cellEl.end!, newCellXml)
          } else {
            // New cell — append to row
            appendInsideElement(state, rowEl, `\n        ${newCellXml}`)
          }
        } else if ('value' in op) {
          const value = op.value as string | number | boolean | null
          if (typeof value === 'string' && value.length > MAX_CELL_TEXT) throw new Error('set_cell: 单元格文本过长')

          if (!cellEl) {
            // New cell — append to row
            let newCellXml: string
            if (value === null || value === undefined || value === '') {
              newCellXml = `<c r="${address}"/>`
            } else if (typeof value === 'number') {
              newCellXml = `<c r="${address}"><v>${value}</v></c>`
            } else if (typeof value === 'boolean') {
              newCellXml = `<c r="${address}" t="b"><v>${value ? '1' : '0'}</v></c>`
            } else {
              newCellXml = `<c r="${address}" t="inlineStr"><is><t>${escapeXmlText(String(value))}</t></is></c>`
            }
            appendInsideElement(state, rowEl, `\n        ${newCellXml}`)
          } else {
            // Existing cell — replace entire cell, KEEPING its style index
            let newCellXml: string
            if (value === null || value === undefined || value === '') {
              newCellXml = `<c r="${address}"${sAttr}/>`
            } else if (typeof value === 'number') {
              newCellXml = `<c r="${address}"${sAttr}><v>${value}</v></c>`
            } else if (typeof value === 'boolean') {
              newCellXml = `<c r="${address}"${sAttr} t="b"><v>${value ? '1' : '0'}</v></c>`
            } else {
              newCellXml = `<c r="${address}"${sAttr} t="inlineStr"><is><t>${escapeXmlText(String(value))}</t></is></c>`
            }
            queueReplacement(state, cellEl.start!, cellEl.end!, newCellXml)
          }
        }

        results.push({ index, op: kind, ok: true, detail: `${address} ← ${op.formula ? '=' + String(op.formula) : JSON.stringify(op.value ?? null)}（原: ${beforeText.slice(0, 40) || '空'}）` })
        continue
      }

      if (kind === 'find_replace') {
        const state = resolveSheetState(op.sheet as string | undefined)
        const find = String(op.find ?? '')
        if (!find) throw new Error('find_replace: find 不能为空')
        const replace = String(op.replace ?? '')
        let count = 0
        const addresses: string[] = []

        // Shared strings are addressed by INDEX, so the rewrite is per CELL
        // (converted to an inline string), never a rewrite of the
        // workbook-global table — that would silently change the same text on
        // every other sheet. The old scan only matched inlineStr, which real
        // Excel/WPS/exceljs packages essentially never contain (H5 again: it
        // reported zero replacements on chart workbooks).
        for (const [, rowEl] of state.rows) {
          for (const c of rowEl.children ?? []) {
            if (c.kind !== 'element' || c.name !== 'c') continue
            const tAttr = getAttr(c, 't')
            if (tAttr === 'inlineStr') {
              const isEl = findElement(c, 'is')
              const tEl = isEl ? findElement(isEl, 't') : undefined
              if (!tEl) continue
              const text = getText(tEl)
              if (!text.includes(find)) continue
              const textNode = tEl.children?.find((ch) => ch.kind === 'text')
              if (!textNode || textNode.start === undefined || textNode.end === undefined) continue
              queueReplacement(state, textNode.start, textNode.end, escapeXmlText(text.split(find).join(replace)))
              count++
              addresses.push(getAttr(c, 'r') ?? '?')
              continue
            }
            if (tAttr !== 's') continue
            const vEl = findElement(c, 'v')
            if (!vEl) continue
            const idx = parseInt(getText(vEl), 10)
            const text = Number.isInteger(idx) ? sharedStrings[idx] : undefined
            if (text === undefined || !text.includes(find)) continue
            if (richStrings.has(idx)) {
              throw new Error(`find_replace: ${getAttr(c, 'r') ?? '(未知单元格)'} 是富文本单元格（共享字符串含 <r> 分段）——整格改写会丢失其格式，本批拒绝。请改用 set_cell 明确重写`)
            }
            const sAttr = getAttr(c, 's') !== undefined ? ` s="${getAttr(c, 's')}"` : ''
            const newText = escapeXmlText(text.split(find).join(replace))
            queueReplacement(state, c.start!, c.end!, `<c r="${getAttr(c, 'r')}"${sAttr} t="inlineStr"><is><t>${newText}</t></is></c>`)
            count++
            addresses.push(getAttr(c, 'r') ?? '?')
          }
        }

        const expected = (op.expected_count as number | undefined) ?? count
        if (count !== expected) {
          throw new Error(`find_replace: 替换了 ${count} 个单元格（expected_count=${expected}）`)
        }
        const addrDesc = addresses.length > 0 ? `（${addresses.slice(0, 8).join('、')}${addresses.length > 8 ? `…等 ${addresses.length} 个` : ''}）` : ''
        results.push({ index, op: kind, ok: true, detail: `替换 ${count} 个单元格（OOXML 直改模式）${addrDesc}` })
        continue
      }

      if (kind === 'delete_row') {
        const state = resolveSheetState(op.sheet as string | undefined)
        // Row shifts work on committed XML: earlier ops in this batch may have
        // queued offset replacements against this sheet's old byte layout.
        flushSheets()
        const row = Number(op.row)
        const count = op.count === undefined ? 1 : Number(op.count)
        if (!Number.isInteger(row) || row < 1) throw new Error(`delete_row: row 必须是 1-based 整数（收到 ${op.row}）`)
        if (!Number.isInteger(count) || count < 1) throw new Error(`delete_row: count 必须是正整数（收到 ${op.count}）`)
        const maxRow = state.rows.size > 0 ? Math.max(...state.rows.keys()) : 0
        if (row > maxRow) throw new Error(`delete_row: 工作表「${state.name}」只有 ${maxRow} 行，删不了第 ${row} 行`)

        const wsEl = findElement(state.tree, 'worksheet') ?? state.tree
        // A ListObject owns its own row metadata; raw XML row surgery would
        // leave the table part pointing at shifted cells. Refuse explicitly.
        if (findElement(wsEl, 'tableParts')) {
          throw new Error(`delete_row: 工作表「${state.name}」含表格对象（ListObject），本工具不重写表格定义——请用 Excel 删行，或先把表格转为普通区域`)
        }
        // Excel stores a filled-down formula once (master body + t="shared"
        // ref + slaves by si). Shifting rows would leave the master's ref and
        // any promoted-slave bookkeeping wrong; refuse rather than corrupt.
        let hasSharedFormula = false
        walkElements(wsEl, (n) => {
          if (n.name && isFormulaEl(n.name) && getAttr(n, 't') === 'shared') hasSharedFormula = true
        })
        if (hasSharedFormula) {
          throw new Error(`delete_row: 工作表「${state.name}」含共享公式（Excel 的 t="shared" 压缩存储），本工具不重写共享公式区域——请在 Excel/WPS 里删行`)
        }

        const reps: Array<{ start: number; end: number; text: string }> = []
        const band = `第 ${row}–${row + count - 1} 行`

        // Merged ranges: shift those below, refuse anything intersecting.
        const mergeCellsEl = findElement(wsEl, 'mergeCells')
        for (const mc of mergeCellsEl?.children ?? []) {
          if (mc.kind !== 'element' || mc.name !== 'mergeCell') continue
          const ref = getAttr(mc, 'ref') ?? ''
          if (!rangeRowBounds(ref)) throw new Error(`delete_row: 无法解析合并区域「${ref}」`)
          const outcome = shiftRangeRef(ref, row, count)
          if (outcome.kind === 'intersect') {
            throw new Error(`delete_row: ${band}与合并单元格「${ref}」相交——删掉会留下半个合并区域，请先取消合并或用 Excel 手动删行`)
          }
          if (outcome.kind === 'moved') {
            const tag = state.xml.slice(mc.start!, mc.end!)
            reps.push({ start: mc.start!, end: mc.end!, text: tag.replace(/ref="[^"]*"/, `ref="${outcome.ref}"`) })
          }
        }

        // Used-range marker. Map the surviving boundaries through the
        // deletion (a count that runs past the last row must not push the
        // end below the surviving rows).
        const dimEl = findElement(wsEl, 'dimension')
        const dimRef = dimEl ? getAttr(dimEl, 'ref') ?? '' : ''
        const dimBounds = dimRef ? rangeRowBounds(dimRef) : null
        if (dimEl && dimBounds) {
          const m = dimRef.match(/^([A-Za-z]{1,3})([1-9]\d*)(?::([A-Za-z]{1,3})([1-9]\d*))?$/)
          if (m) {
            const bandEnd = row + count - 1
            const mapStart = (n: number) => (n < row ? n : n > bandEnd ? n - count : row)
            const mapEnd = (n: number) => (n < row ? n : n > bandEnd ? n - count : row - 1)
            const startRow = mapStart(dimBounds.startRow)
            let endRow = mapEnd(dimBounds.endRow)
            if (endRow < startRow) endRow = startRow
            const newRef = m[4] ? `${m[1]}${startRow}:${m[3]}${endRow}` : `${m[1]}${startRow}`
            if (newRef !== dimRef) {
              const tag = state.xml.slice(dimEl.start!, dimEl.end!)
              reps.push({ start: dimEl.start!, end: dimEl.end!, text: tag.replace(/ref="[^"]*"/, `ref="${newRef}"`) })
            }
          }
        }

        // Hyperlinks: drop the ones whose anchor cell disappeared, shift the
        // ones below; a partially overlapping link has no correct answer.
        const hyperlinksEl = findElement(wsEl, 'hyperlinks')
        const linkEls = (hyperlinksEl?.children ?? []).filter((h) => h.kind === 'element' && h.name === 'hyperlink')
        const droppedLinks: XmlNode[] = []
        for (const h of linkEls) {
          const ref = getAttr(h, 'ref') ?? ''
          const b = rangeRowBounds(ref)
          if (!b) continue
          if (b.startRow >= row && b.endRow < row + count) {
            droppedLinks.push(h)
            continue
          }
          const outcome = shiftRangeRef(ref, row, count)
          if (outcome.kind === 'intersect') {
            throw new Error(`delete_row: ${band}与超链接「${ref}」相交——请先删除该超链接再删行`)
          }
          if (outcome.kind === 'moved') {
            const tag = state.xml.slice(h.start!, h.end!)
            reps.push({ start: h.start!, end: h.end!, text: tag.replace(/ref="[^"]*"/, `ref="${outcome.ref}"`) })
          }
        }
        if (droppedLinks.length > 0 && hyperlinksEl) {
          if (droppedLinks.length === linkEls.length) {
            reps.push({ start: hyperlinksEl.start!, end: hyperlinksEl.end!, text: '' })
          } else {
            for (const h of droppedLinks) reps.push({ start: h.start!, end: h.end!, text: '' })
            // Keep the container's count honest — Excel does read it.
            const openTag = state.xml.slice(hyperlinksEl.start!, hyperlinksEl.tagEnd!)
            if (/count="\d+"/.test(openTag)) {
              reps.push({
                start: hyperlinksEl.start!,
                end: hyperlinksEl.tagEnd!,
                text: openTag.replace(/count="\d+"/, `count="${linkEls.length - droppedLinks.length}"`),
              })
            }
          }
        }

        // Data validations and the autofilter are ranges with the same
        // intersection rule (sqref is a space-separated list).
        const rewriteRangeAttr = (value: string, label: string): string => {
          let changed = false
          const parts = value.split(/\s+/).filter(Boolean).map((part) => {
            const outcome = shiftRangeRef(part, row, count)
            if (outcome.kind === 'intersect') {
              throw new Error(`delete_row: ${band}与${label}「${part}」相交——请先在 Excel 里调整该区域`)
            }
            if (outcome.kind === 'moved') { changed = true; return outcome.ref }
            return part
          })
          return changed ? parts.join(' ') : value
        }
        const dataValidationsEl = findElement(wsEl, 'dataValidations')
        for (const dv of dataValidationsEl?.children ?? []) {
          if (dv.kind !== 'element' || dv.name !== 'dataValidation') continue
          const sqref = getAttr(dv, 'sqref') ?? ''
          const next = rewriteRangeAttr(sqref, '数据验证区域')
          if (next !== sqref) {
            const tag = state.xml.slice(dv.start!, dv.end!)
            reps.push({ start: dv.start!, end: dv.end!, text: tag.replace(/sqref="[^"]*"/, `sqref="${next}"`) })
          }
        }
        const autoFilterEl = findElement(wsEl, 'autoFilter')
        if (autoFilterEl) {
          const ref = getAttr(autoFilterEl, 'ref') ?? ''
          const next = rewriteRangeAttr(ref, '筛选区域')
          if (next !== ref) {
            const tag = state.xml.slice(autoFilterEl.start!, autoFilterEl.end!)
            reps.push({ start: autoFilterEl.start!, end: autoFilterEl.end!, text: tag.replace(/ref="[^"]*"/, `ref="${next}"`) })
          }
        }

        // The rows themselves: drop the band, shift every later row and its
        // cells up by `count`.
        for (const [r, rowEl] of state.rows) {
          if (r >= row && r < row + count) {
            reps.push({ start: rowEl.start!, end: rowEl.end!, text: '' })
            continue
          }
          if (r < row + count) continue
          const newR = r - count
          const rowTag = state.xml.slice(rowEl.start!, rowEl.tagEnd!)
          const newRowTag = rowTag.replace(/(\sr=")\d+(")/, `$1${newR}$2`)
          if (newRowTag !== rowTag) reps.push({ start: rowEl.start!, end: rowEl.tagEnd!, text: newRowTag })
          for (const c of rowEl.children ?? []) {
            if (c.kind !== 'element' || c.name !== 'c') continue
            if (!/^[A-Za-z]{1,3}[1-9]\d*$/.test(getAttr(c, 'r') ?? '')) continue
            const cellTag = state.xml.slice(c.start!, c.tagEnd!)
            const newCellTag = cellTag.replace(/(\sr="[A-Za-z]{1,3})\d+(")/, `$1${newR}$2`)
            if (newCellTag !== cellTag) reps.push({ start: c.start!, end: c.tagEnd!, text: newCellTag })
          }
        }

        let formulaCount = 0
        walkElements(state.tree, (n) => { if (n.name && isFormulaEl(n.name)) formulaCount++ })
        if (formulaCount > 0) {
          // Excel re-aims formulas on delete; raw edits leave them pointing at
          // the old rows, so say so instead of letting the user discover it.
          warnings.push(`delete_row: 工作表「${state.name}」含 ${formulaCount} 个公式，本工具不重新瞄准公式引用——删除后请在 Excel/WPS 里核对相关公式`)
          dropCalcChain()
        }
        reloadSheetState(state, applyReplacements(state.xml, reps), `工作表「${state.name}」`)
        results.push({ index, op: kind, ok: true, detail: `删除第 ${row}–${row + count - 1} 行（工作表「${state.name}」）` })
        continue
      }

      if (kind === 'add_sheet') {
        const name = String(op.name ?? '')
        const invalid = validateSheetName(name)
        if (invalid) throw new Error(`add_sheet: ${invalid}`)
        if (sheetOrder.some((n) => n.toLowerCase() === name.toLowerCase())) {
          throw new Error(`add_sheet: 工作表「${name}」已存在`)
        }
        const index = op.index === undefined ? sheetOrder.length : Number(op.index)
        if (!Number.isInteger(index) || index < 0 || index > sheetOrder.length) {
          throw new Error(`add_sheet: index 必须在 0–${sheetOrder.length} 之间（收到 ${op.index}）`)
        }
        if (!relsTree) throw new Error('add_sheet: 工作簿缺少 xl/_rels/workbook.xml.rels，无法挂载新工作表')

        const usedParts = new Set(zip.getEntries().map((e) => e.entryName))
        let partSeq = 1
        while (usedParts.has(`xl/worksheets/sheet${partSeq}.xml`)) partSeq++
        const fileName = `xl/worksheets/sheet${partSeq}.xml`
        const usedRelIds = new Set(
          (findElement(relsTree, 'Relationships') ?? relsTree).children
            ?.filter((r) => r.kind === 'element' && r.name === 'Relationship')
            .map((r) => getAttr(r, 'Id') ?? '') ?? [],
        )
        let relSeq = 1
        while (usedRelIds.has(`rId${relSeq}`)) relSeq++
        const rId = `rId${relSeq}`
        const usedSheetIds = sheetEls().map((el) => parseInt(getAttr(el, 'sheetId') ?? '0', 10)).filter((n) => n > 0)
        const sheetId = (usedSheetIds.length > 0 ? Math.max(...usedSheetIds) : 0) + 1

        const newSheetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>'
        zip.addFile(fileName, Buffer.from(newSheetXml, 'utf8'))
        addContentTypeOverride(`/${fileName}`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml')

        // Relationship for the new part.
        const relsRoot = findElement(relsTree, 'Relationships') ?? relsTree
        const relTag = `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${partSeq}.xml"/>`
        let nextRels: string
        if (relsRoot.closeStart !== undefined) {
          nextRels = relsXml.slice(0, relsRoot.closeStart) + relTag + relsXml.slice(relsRoot.closeStart)
        } else {
          const tagXml = relsXml.slice(relsRoot.start!, relsRoot.end!)
          const opened = tagXml.replace(/\/>$/, '>')
          if (opened === tagXml) throw new Error('add_sheet: xl/_rels/workbook.xml.rels 结构异常（Relationships 根节点未闭合）')
          nextRels = relsXml.slice(0, relsRoot.start!) + `${opened}${relTag}</Relationships>` + relsXml.slice(relsRoot.end!)
        }
        writeWorkbookRels(nextRels)

        // <sheet> entry at the requested position.
        const newSheetTag = `<sheet name="${escapeXmlAttr(name)}" sheetId="${sheetId}" r:id="${rId}"/>`
        const els = sheetEls()
        let nextWb: string
        if (els.length === 0) {
          const tagXml = wbXml.slice(sheetsEl!.start!, sheetsEl!.end!)
          const opened = tagXml.replace(/\/>$/, '>')
          nextWb = opened === tagXml
            ? wbXml.slice(0, sheetsEl!.closeStart) + newSheetTag + wbXml.slice(sheetsEl!.closeStart)
            : wbXml.slice(0, sheetsEl!.start!) + `${opened}${newSheetTag}</sheets>` + wbXml.slice(sheetsEl!.end!)
        } else if (index < els.length) {
          const anchor = els[index]
          nextWb = wbXml.slice(0, anchor.start!) + newSheetTag + wbXml.slice(anchor.start!)
        } else if (sheetsEl!.closeStart !== undefined) {
          nextWb = wbXml.slice(0, sheetsEl!.closeStart) + newSheetTag + wbXml.slice(sheetsEl!.closeStart)
        } else {
          throw new Error('add_sheet: <sheets> 结构异常，无法插入工作表')
        }
        assertWellFormedXml(nextWb, 'xl/workbook.xml')
        zip.updateFile(workbookPath, Buffer.from(nextWb, 'utf8'))

        const newTree = parseXML(newSheetXml)
        sheetStates.set(name, { name, fileName, xml: newSheetXml, originalXml: newSheetXml, tree: newTree, rows: collectRows(newTree), replacements: [] })
        rebuildWorkbookIndex()
        results.push({ index, op: kind, ok: true, detail: `新增工作表「${name}」（第 ${index + 1} 张）` })
        continue
      }

      if (kind === 'rename_sheet') {
        const oldName = String(op.sheet ?? '')
        const newName = String(op.name ?? '')
        flushSheets()
        const sheetEl = sheetElByName(oldName)
        if (!sheetEl) throw new Error(`rename_sheet: 找不到工作表「${oldName}」；现有: ${sheetOrder.join(', ')}`)
        const invalid = validateSheetName(newName)
        if (invalid) throw new Error(`rename_sheet: ${invalid}`)
        if (sheetOrder.some((n) => n !== oldName && n.toLowerCase() === newName.toLowerCase())) {
          throw new Error(`rename_sheet: 工作表「${newName}」已存在`)
        }
        if (zip.getEntries().some((e) => /^xl\/pivot(Cache|Tables)\//.test(e.entryName))) {
          throw new Error('rename_sheet: 工作簿含数据透视表（pivotCache/pivotTables），本工具不重写透视缓存里的表名——请用 Excel 改名')
        }

        // Formula text lives XML-escaped; a name containing & is stored as
        // &amp;, so rewrite both spellings (the escaped one first).
        const oldRaw = oldName
        const oldEsc = escapeXmlText(oldName)
        const newEsc = escapeXmlText(newName)
        const rewriteText = (text: string): { text: string; hits: number } => {
          let out = text
          let hits = 0
          const sources = oldEsc === oldRaw ? [oldRaw] : [oldEsc, oldRaw]
          for (const from of sources) {
            const r = rewriteSheetRefs(out, from, newEsc)
            out = r.text
            hits += r.hits
          }
          return { text: out, hits }
        }
        const rewriteElementTexts = (xml: string, tree: XmlNode, matches: (name: string) => boolean): { reps: Array<{ start: number; end: number; text: string }>; hits: number } => {
          const reps: Array<{ start: number; end: number; text: string }> = []
          let hits = 0
          walkElements(tree, (n) => {
            if (!n.name || !matches(n.name)) return
            const textNode = n.children?.find((ch) => ch.kind === 'text')
            if (!textNode || textNode.start === undefined || textNode.end === undefined) return
            const r = rewriteText(textNode.text ?? '')
            if (r.hits > 0) {
              reps.push({ start: textNode.start, end: textNode.end, text: r.text })
              hits += r.hits
            }
          })
          return { reps, hits: hits || 0 }
        }

        let hits = 0
        for (const [sName, st] of sheetStates) {
          const { reps, hits: sheetHits } = rewriteElementTexts(st.xml, st.tree, isFormulaEl)
          if (reps.length > 0) reloadSheetState(st, applyReplacements(st.xml, reps), `工作表「${sName}」`)
          hits += sheetHits
        }
        const wbRewrite = rewriteElementTexts(wbXml, wbTree, (n) => n === 'definedName')
        hits += wbRewrite.hits
        for (const entry of zip.getEntries()) {
          if (!/^xl\/charts\/.*\.xml$/.test(entry.entryName)) continue
          const chartXml = zip.readFile(entry.entryName)!.toString('utf8')
          const chartTree = parseXML(chartXml)
          const { reps, hits: chartHits } = rewriteElementTexts(chartXml, chartTree, isFormulaEl)
          if (reps.length > 0) {
            const next = applyReplacements(chartXml, reps)
            assertWellFormedXml(next, `图表 ${entry.entryName}`)
            zip.updateFile(entry.entryName, Buffer.from(next, 'utf8'))
          }
          hits += chartHits
        }

        const tag = wbXml.slice(sheetEl.start!, sheetEl.end!)
        const newTag = tag.replace(/(\sname=")[^"]*(")/, `$1${escapeXmlAttr(newName)}$2`)
        const nextWb = applyReplacements(wbXml, [...wbRewrite.reps, { start: sheetEl.start!, end: sheetEl.end!, text: newTag }])
        assertWellFormedXml(nextWb, 'xl/workbook.xml')
        zip.updateFile(workbookPath, Buffer.from(nextWb, 'utf8'))

        const state = sheetStates.get(oldName)
        if (state) {
          sheetStates.delete(oldName)
          state.name = newName
          sheetStates.set(newName, state)
        }
        rebuildWorkbookIndex()
        results.push({ index, op: kind, ok: true, detail: `工作表「${oldName}」→「${newName}」（改写 ${hits} 处引用）` })
        continue
      }

      if (kind === 'delete_sheet') {
        const name = String(op.sheet ?? '')
        flushSheets()
        const sheetEl = sheetElByName(name)
        if (!sheetEl) throw new Error(`delete_sheet: 找不到工作表「${name}」；现有: ${sheetOrder.join(', ')}`)
        if (sheetOrder.length <= 1) throw new Error('delete_sheet: 至少要保留一张工作表')
        if (zip.getEntries().some((e) => /^xl\/pivot(Cache|Tables)\//.test(e.entryName))) {
          throw new Error('delete_sheet: 工作簿含数据透视表（pivotCache/pivotTables），本工具不重写透视缓存——请用 Excel 删除工作表')
        }

        const nameForms = escapeXmlText(name) === name ? [name] : [escapeXmlText(name), name]
        const references = (text: string): boolean => nameForms.some((form) => referencesSheet(text, form))
        let refs = 0
        let refWhere = ''
        const scanReferences = (tree: XmlNode, where: string) => {
          walkElements(tree, (n) => {
            if (!n.name) return
            if (isFormulaEl(n.name) || n.name === 'formula1' || n.name === 'formula2') {
              const textNode = n.children?.find((ch) => ch.kind === 'text')
              if (textNode && references(textNode.text ?? '')) {
                refs++
                if (!refWhere) refWhere = where
              }
              return
            }
            // Internal hyperlinks point into a sheet by name too — deleting
            // the target would leave a dangling link.
            if (n.name === 'hyperlink') {
              const location = getAttr(n, 'location') ?? ''
              if (location && references(location)) {
                refs++
                if (!refWhere) refWhere = where
              }
            }
          })
        }
        for (const [sName, st] of sheetStates) {
          if (sName === name) continue
          scanReferences(st.tree, `工作表「${sName}」的公式/验证/超链接`)
        }
        walkElements(wbTree, (n) => {
          if (n.name !== 'definedName') return
          const textNode = n.children?.find((ch) => ch.kind === 'text')
          if (textNode && references(textNode.text ?? '')) {
            refs++
            if (!refWhere) refWhere = '名称定义'
          }
        })
        for (const entry of zip.getEntries()) {
          if (!/^xl\/charts\/.*\.xml$/.test(entry.entryName)) continue
          scanReferences(parseXML(zip.readFile(entry.entryName)!.toString('utf8')), `图表 ${entry.entryName}`)
        }
        if (refs > 0) {
          throw new Error(`delete_sheet: 有 ${refs} 处公式/名称/图表引用了「${name}」（${refWhere}）——删掉会让它们变成 #REF，请先改掉这些引用`)
        }

        const nextWb = wbXml.slice(0, sheetEl.start!) + wbXml.slice(sheetEl.end!)
        assertWellFormedXml(nextWb, 'xl/workbook.xml')
        zip.updateFile(workbookPath, Buffer.from(nextWb, 'utf8'))
        const rId = getAttr(sheetEl, 'r:id') ?? ''
        if (rId) removeWorkbookRelById(rId)
        const fileName = sheetFileMap.get(name)
        if (fileName) {
          const dir = fileName.lastIndexOf('/')
          const sheetRels = dir < 0 ? `_rels/${fileName}.rels` : `${fileName.slice(0, dir)}/_rels/${fileName.slice(dir + 1)}.rels`
          if (zip.getEntry(sheetRels)) zip.deleteFile(sheetRels)
          zip.deleteFile(fileName)
          removeContentTypeOverride(`/${fileName}`)
        }
        dropCalcChain()
        sheetStates.delete(name)
        rebuildWorkbookIndex()
        results.push({ index, op: kind, ok: true, detail: `删除工作表「${name}」（剩 ${sheetOrder.length} 张）` })
        continue
      }

      if (kind === 'move_sheet') {
        const name = String(op.sheet ?? '')
        flushSheets()
        if (!sheetElByName(name)) throw new Error(`move_sheet: 找不到工作表「${name}」；现有: ${sheetOrder.join(', ')}`)
        const index = Number(op.index)
        if (!Number.isInteger(index) || index < 0 || index >= sheetOrder.length) {
          throw new Error(`move_sheet: index 必须在 0–${sheetOrder.length - 1} 之间（收到 ${op.index}）`)
        }
        const els = sheetEls()
        const names = els.map((el) => sheetNameOfEl(el))
        const tags = new Map(els.map((el) => [sheetNameOfEl(el), wbXml.slice(el.start!, el.end!)]))
        const order = names.filter((n) => n !== name)
        order.splice(index, 0, name)
        if (sheetsEl!.closeStart === undefined) throw new Error('move_sheet: <sheets> 结构异常，无法重排工作表')
        const inner = `\n    ${order.map((n) => tags.get(n)).join('\n    ')}\n  `
        const nextWb = wbXml.slice(0, sheetsEl!.tagEnd!) + inner + wbXml.slice(sheetsEl!.closeStart)
        assertWellFormedXml(nextWb, 'xl/workbook.xml')
        zip.updateFile(workbookPath, Buffer.from(nextWb, 'utf8'))
        rebuildWorkbookIndex()
        results.push({ index, op: kind, ok: true, detail: `工作表「${name}」移到第 ${index + 1} 位` })
        continue
      }

      throw new Error(`未知 op: ${kind}（OOXML 直改模式不支持此操作）`)
    } catch (err) {
      results.push({ index, op: kind, ok: false, detail: err instanceof Error ? err.message : String(err) })
      throw new XlsxBatchError(results)
    }
  }

  // Structural gate before any byte reaches the ZIP (mirrors the docx
  // re-tokenize gate): the offset-splice edits must leave every touched
  // sheet balanced. A bad splice (e.g. the self-closing-row duplication)
  // fails HERE — refusing the write — instead of corrupting the file and
  // reporting success.
  flushSheets()

  const rawBuffer = zip.toBuffer()
  // A written formula has no cached <v>; make Excel/WPS recalculate on open.
  const outBuffer = wroteFormula ? markFullCalcOnLoad(rawBuffer) : rawBuffer

  // Outline: compute from modified state, in sheet order (Map insertion order
  // stops matching after renames/moves).
  const outline: XlsxEditOutcome['outline'] = []
  for (const name of sheetOrder) {
    const state = sheetStates.get(name)
    if (!state) continue
    let maxRow = 0, maxCol = 0
    for (const [, rowEl] of state.rows) {
      for (const c of rowEl.children ?? []) {
        if (c.kind !== 'element' || c.name !== 'c') continue
        const ref = parseCellRef(getAttr(c, 'r') ?? '')
        if (ref) { maxRow = Math.max(maxRow, ref.row); maxCol = Math.max(maxCol, ref.colIdx + 1) }
      }
    }
    outline.push({ sheet: name, usedRange: `${maxRow} 行 × ${maxCol} 列` })
  }

  const checks = buildXlsxChecks({
    beforeBuffer: buffer,
    afterBuffer: outBuffer,
    beforeSheets,
    afterSheets: sheetOrder,
    path: 'ooxml',
  })
  return { buffer: outBuffer, results, outline, warnings, checks }
}
