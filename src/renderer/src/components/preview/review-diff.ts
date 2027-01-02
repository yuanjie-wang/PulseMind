/**
 * Read-only agent-change review diff for the preview VIEW half.
 *
 * Why this exists instead of @codemirror/merge's `unifiedMergeView`:
 * upstream decides inline vs. block via `chunkCanDisplayInline` (a word-
 * expanded diff plus a delete-length ratio cutoff). A one-character edit
 * inside a long line is expanded to the whole word, and the ratio check can
 * reject the chunk, so the same line gets rendered as a full red deleted line
 * + a full green added line. Users read that as two lines changed instead of
 * one inline edit.
 *
 * It also diffs at the LINE level first (exact line LCS) instead of relying on
 * `Chunk.build`'s character-level presentable diff: when a line is deleted
 * above two identical lines, character diff can shift and report all three
 * lines as deleted + re-added. Line LCS keeps the identical lines untouched.
 * Inside each changed line hunk, a small weighted sequence alignment pairs
 * modified lines (so a replaced line + an adjacent added/deleted line still
 * renders the replaced line inline and only the extra line as green added /
 * red deleted).
 *
 * Class names match the previous unifiedMergeView DOM/theme so the probe
 * (`scripts/probe-preview-edit.mjs`) and the mergeTheme keep working:
 *   cm-merge-b, cm-changedLine, cm-changedLineGutter, cm-changedText,
 *   cm-deletedChunk, cm-deletedLine, cm-deletedText,
 *   cm-deletedLineGutter, cm-changeGutter.
 * No accept/reject buttons are ever emitted (user ruling: read-only review).
 *
 * 2026-12-27 业界两行形态 (user「同行部分变更反而不符合业界习惯」): a paired
 * (1:1 replaced) line no longer renders as ONE merged yellow line with the
 * deleted fragments struck through inline — that shape is VS Code's opt-in
 * inline view, not the mainstream. GitHub/GitLab/JetBrains keep the −/+ ROWS
 * separate and highlight the changed fragments WITHIN each row: the old line
 * now renders as a cm-deletedChunk block above (whole old text, changed
 * fragments darkened via the DeletionWidget's fragment ranges) and the new
 * line renders as a cm-changedLine with cm-changedText fragment marks.
 * Pairing itself (alignHunkLines) is unchanged — it still decides WHICH lines
 * pair and computes the fragment changes; only the render shape moved.
 */
import { Extension, Range, RangeSet, RangeSetBuilder, StateField, Text } from '@codemirror/state'
import { Decoration, EditorView, GutterMarker, WidgetType, gutter, type DecorationSet } from '@codemirror/view'
import { Change, presentableDiff } from '@codemirror/merge'

const normalizeLineEndings = (text: string): string => text.replace(/\r\n?/g, '\n')

/** Trailing-newline differences are noise for review: a file saved with/without
 *  its final newline should not turn a one-line edit into a two-line block.
 *  Only equalize when one side has a final newline and the other does not —
 *  stripping when BOTH have one would turn "append a new line" into a change
 *  glued to the previous line. */
function alignTrailingNewline(a: string, b: string): [string, string] {
  const aNl = a.endsWith('\n')
  const bNl = b.endsWith('\n')
  if (aNl === bNl) return [a, b]
  return aNl ? [a.slice(0, -1), b] : [a, b.slice(0, -1)]
}

interface DocLine {
  /** 0-based line index in its document (mapped onto the real editor doc). */
  index: number
  from: number
  to: number
  text: string
}

export type ReviewDiffStyle = 'full' | 'markers'

export interface ReviewDiffOptions {
  /** 'full'（审阅 diff）= 旧行删除块 + 新行高亮 + 片段；'markers'（编辑态
   *  轻量标记）= 只给改动/新增行铺浅色底 + gutter 条，不插入删除块，避免
   *  在正常编辑时把文档撑变形。 */
  style?: ReviewDiffStyle
}

export interface ReviewLineOp {
  kind: 'inline' | 'added' | 'deleted'
  /** Old line text (inline/deleted). */
  aText?: string
  /** New line text (inline/added). */
  bText?: string
  /** Absolute line start in the normalized plan document B (inline/added). */
  bFrom?: number
  /** 0-based line index in document B; rendering uses this instead of bFrom so
   *  CRLF editor docs (whose real offsets include the `\r`) stay aligned. */
  bLine?: number
  /** Per-line character changes relative to the line starts (inline). */
  changes?: readonly Change[]
}

export interface ReviewChunkInfo {
  /** 0-based first line index of the hunk on each side (normalized docs). */
  aStartLine: number
  bStartLine: number
  fromA: number
  toA: number
  fromB: number
  toB: number
  endA: number
  endB: number
  changes: readonly Change[]
  inline: boolean
  aText: string
  bText: string
  /** Line-wise operations for this changed hunk. */
  lineOps?: ReviewLineOp[]
}

function docLines(doc: Text): DocLine[] {
  const lines: DocLine[] = []
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    lines.push({ index: n - 1, from: line.from, to: line.to, text: line.text })
  }
  return lines
}

type LineDiffOp = { kind: 'equal'; i: number; j: number } | { kind: 'delete'; i: number } | { kind: 'insert'; j: number }

/** Bounded Myers O(ND) diff for large middles where the DP table would be too
 *  big. Sparse edits (even in a very large file, or among repeated lines) have
 *  small D and stay exact; when D exceeds the cap (a genuine whole-file
 *  rewrite) return null and let the caller show honest delete/add blocks. */
function diffWithMyers(aLines: DocLine[], bLines: DocLine[], prefix: number, maxD: number): LineDiffOp[] | null {
  const n = aLines.length
  const m = bLines.length
  const capD = Math.min(n + m, maxD)
  const offset = capD + 2
  const v = new Int32Array(2 * capD + 5)
  v[offset + 1] = 0
  const trace: Int32Array[] = []
  let foundD = -1
  let x = 0
  let y = 0
  outer: for (let d = 0; d <= capD; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      const idx = k + offset
      if (k === -d || (k !== d && v[idx - 1] < v[idx + 1])) x = v[idx + 1]
      else x = v[idx - 1] + 1
      y = x - k
      while (x < n && y < m && aLines[x].text === bLines[y].text) {
        x++
        y++
      }
      v[idx] = x
      if (x >= n && y >= m) {
        foundD = d
        break outer
      }
    }
  }
  if (foundD < 0) return null
  const rev: LineDiffOp[] = []
  x = n
  y = m
  for (let d = foundD; d >= 0; d--) {
    const row = trace[d]
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && row[k - 1 + offset] < row[k + 1 + offset])) prevK = k + 1
    else prevK = k - 1
    const prevX = row[prevK + offset]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      x--
      y--
      rev.push({ kind: 'equal', i: prefix + x, j: prefix + y })
    }
    if (d > 0) {
      if (x === prevX) {
        y--
        rev.push({ kind: 'insert', j: prefix + y })
      } else {
        x--
        rev.push({ kind: 'delete', i: prefix + x })
      }
    }
  }
  rev.reverse()
  return rev
}

/** Exact line-level diff (trim common prefix/suffix, then LCS on the middle).
 *  Small middles use the bounded LCS DP; larger middles use bounded Myers so
 *  two distant edits in a huge file do not collapse into a whole-file change;
 *  only genuine huge rewrites fall back to delete-all + add-all blocks. */
function diffDocLines(aLines: DocLine[], bLines: DocLine[]): LineDiffOp[] {
  const totalA = aLines.length
  const totalB = bLines.length
  let prefix = 0
  while (prefix < totalA && prefix < totalB && aLines[prefix].text === bLines[prefix].text) prefix++
  let suffix = 0
  while (suffix < totalA - prefix && suffix < totalB - prefix && aLines[totalA - 1 - suffix].text === bLines[totalB - 1 - suffix].text) {
    suffix++
  }

  const ops: LineDiffOp[] = []
  for (let i = 0; i < prefix; i++) ops.push({ kind: 'equal', i, j: i })

  const aMid = aLines.slice(prefix, totalA - suffix)
  const bMid = bLines.slice(prefix, totalB - suffix)
  const n = aMid.length
  const m = bMid.length
  if (n === 0) {
    for (let j = 0; j < m; j++) ops.push({ kind: 'insert', j: prefix + j })
  } else if (m === 0) {
    for (let i = 0; i < n; i++) ops.push({ kind: 'delete', i: prefix + i })
  } else if (n * m <= 1_000_000) {
    const width = m + 1
    const dp = new Int32Array((n + 1) * width)
    for (let i = 1; i <= n; i++) {
      const prevRow = (i - 1) * width
      const row = i * width
      const aText = aMid[i - 1].text
      for (let j = 1; j <= m; j++) {
        if (aText === bMid[j - 1].text) dp[row + j] = dp[prevRow + j - 1] + 1
        else {
          const up = dp[prevRow + j]
          const left = dp[row + j - 1]
          dp[row + j] = up >= left ? up : left
        }
      }
    }
    const rev: LineDiffOp[] = []
    let i = n
    let j = m
    while (i > 0 && j > 0) {
      if (aMid[i - 1].text === bMid[j - 1].text && dp[i * width + j] === dp[(i - 1) * width + j - 1] + 1) {
        rev.push({ kind: 'equal', i: i - 1, j: j - 1 })
        i--
        j--
      } else if (dp[(i - 1) * width + j] >= dp[i * width + j - 1]) {
        rev.push({ kind: 'delete', i: i - 1 })
        i--
      } else {
        rev.push({ kind: 'insert', j: j - 1 })
        j--
      }
    }
    while (i > 0) {
      i--
      rev.push({ kind: 'delete', i })
    }
    while (j > 0) {
      j--
      rev.push({ kind: 'insert', j })
    }
    rev.reverse()
    for (const op of rev) {
      if (op.kind === 'equal') ops.push({ kind: 'equal', i: prefix + op.i, j: prefix + op.j })
      else if (op.kind === 'delete') ops.push({ kind: 'delete', i: prefix + op.i })
      else ops.push({ kind: 'insert', j: prefix + op.j })
    }
  } else {
    const myers = diffWithMyers(aMid, bMid, prefix, 1000)
    if (myers) {
      for (const op of myers) ops.push(op)
    } else {
      for (let i = 0; i < n; i++) ops.push({ kind: 'delete', i: prefix + i })
      for (let j = 0; j < m; j++) ops.push({ kind: 'insert', j: prefix + j })
    }
  }

  for (let s = 0; s < suffix; s++) {
    ops.push({ kind: 'equal', i: totalA - suffix + s, j: totalB - suffix + s })
  }
  return ops
}

/** Line similarity used only to pair replaced lines inside one changed hunk.
 *  Common prefix is weighted heavier: line labels / indentation / shared
 *  leading tokens are the strongest signal that two lines are the same line
 *  with an edit rather than one line replaced by an unrelated line. */
function lineSimilarity(a: string, b: string): number {
  if (a === b) return 1
  const aa = a.trim()
  const bb = b.trim()
  if (!aa || !bb) return 0
  const max = Math.max(aa.length, bb.length)
  if (!max) return 0
  let prefix = 0
  while (prefix < aa.length && prefix < bb.length && aa[prefix] === bb[prefix]) prefix++
  let suffix = 0
  while (suffix < aa.length - prefix && suffix < bb.length - prefix && aa[aa.length - 1 - suffix] === bb[bb.length - 1 - suffix]) {
    suffix++
  }
  return Math.min(1, (prefix * 2 + suffix) / max)
}

const MIN_LINE_PAIR_SIMILARITY = 0.2

/** Small weighted sequence alignment: pair modified lines, keep unrelated
 *  lines as separate added/deleted operations (so a fully rewritten block
 *  still reads as blocks instead of being force-paired linearly). */
function alignHunkLines(aLines: DocLine[], bLines: DocLine[]): ReviewLineOp[] {
  const n = aLines.length
  const m = bLines.length
  // Huge rewritten hunks stay block-level: avoid an O(n*m) similarity/DP
  // matrix on a pathological preview (e.g. replace the whole file).
  if (n * m > 250_000) {
    return [
      ...aLines.map((a): ReviewLineOp => ({ kind: 'deleted', aText: a.text })),
      ...bLines.map((b): ReviewLineOp => ({ kind: 'added', bText: b.text, bFrom: b.from, bLine: b.index })),
    ]
  }
  const width = m + 1
  const sim = new Float64Array(n * m)
  const dp = new Float64Array((n + 1) * width)
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) sim[i * m + j] = lineSimilarity(aLines[i].text, bLines[j].text)
  }
  for (let i = 1; i <= n; i++) {
    const row = i * width
    const prevRow = (i - 1) * width
    for (let j = 1; j <= m; j++) {
      let best = Math.max(dp[prevRow + j], dp[row + j - 1])
      const s = sim[(i - 1) * m + j - 1]
      if (s >= MIN_LINE_PAIR_SIMILARITY) best = Math.max(best, dp[prevRow + j - 1] + s)
      dp[row + j] = best
    }
  }
  type AlignOp = { kind: 'pair'; i: number; j: number } | { kind: 'delete'; i: number } | { kind: 'insert'; j: number }
  const opsRev: AlignOp[] = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const s = sim[(i - 1) * m + j - 1]
      if (s >= MIN_LINE_PAIR_SIMILARITY && Math.abs(dp[i * width + j] - (dp[(i - 1) * width + j - 1] + s)) < 1e-9) {
        opsRev.push({ kind: 'pair', i: i - 1, j: j - 1 })
        i--
        j--
        continue
      }
    }
    if (i > 0 && (j === 0 || dp[(i - 1) * width + j] >= dp[i * width + j - 1])) {
      opsRev.push({ kind: 'delete', i: i - 1 })
      i--
    } else {
      opsRev.push({ kind: 'insert', j: j - 1 })
      j--
    }
  }
  const ops = opsRev.reverse()
  const out: ReviewLineOp[] = []
  for (const op of ops) {
    if (op.kind === 'pair') {
      const a = aLines[op.i]
      const b = bLines[op.j]
      out.push({
        kind: 'inline',
        aText: a.text,
        bText: b.text,
        bFrom: b.from,
        bLine: b.index,
        changes: presentableDiff(a.text, b.text),
      })
    } else if (op.kind === 'delete') {
      out.push({ kind: 'deleted', aText: aLines[op.i].text })
    } else {
      const b = bLines[op.j]
      out.push({ kind: 'added', bText: b.text, bFrom: b.from, bLine: b.index })
    }
  }
  return out
}

function planHunkLineOps(aHunk: DocLine[], bHunk: DocLine[]): ReviewLineOp[] {
  if (aHunk.length === 0) {
    return bHunk.map((b) => ({ kind: 'added', bText: b.text, bFrom: b.from, bLine: b.index }))
  }
  if (bHunk.length === 0) {
    return aHunk.map((a) => ({ kind: 'deleted', aText: a.text }))
  }
  // A one-line replacement is always inline (the reported case: a single
  // line rewritten in place), regardless of how much the text differs.
  if (aHunk.length === 1 && bHunk.length === 1) {
    const a = aHunk[0]
    const b = bHunk[0]
    return [
      {
        kind: 'inline',
        aText: a.text,
        bText: b.text,
        bFrom: b.from,
        bLine: b.index,
        changes: presentableDiff(a.text, b.text),
      },
    ]
  }
  return alignHunkLines(aHunk, bHunk)
}

/** Pure planning step (exported for tests): normalized docs + line hunks with
 *  their per-line operations already decided. */
export function planReviewDiff(original: string, after: string): { aDoc: Text; bDoc: Text; chunks: ReviewChunkInfo[] } {
  const [aRaw, bRaw] = alignTrailingNewline(normalizeLineEndings(original), normalizeLineEndings(after))
  const aDoc = Text.of(aRaw.split('\n'))
  const bDoc = Text.of(bRaw.split('\n'))
  if (aRaw === bRaw) return { aDoc, bDoc, chunks: [] }

  // An empty file has no logical lines. Text.of(['']) still exposes one empty
  // line, which would otherwise make "empty file -> new content" look like a
  // one-line in-place edit (yellow) instead of added lines (green), and
  // "content -> empty file" like an inline edit on a blank line.
  const aLines = aRaw === '' ? [] : docLines(aDoc)
  const bLines = bRaw === '' ? [] : docLines(bDoc)
  const ops = diffDocLines(aLines, bLines)
  const chunks: ReviewChunkInfo[] = []

  let opIndex = 0
  let aPos = 0
  let bPos = 0
  while (opIndex < ops.length) {
    if (ops[opIndex].kind === 'equal') {
      aPos++
      bPos++
      opIndex++
      continue
    }
    const startA = aPos
    const startB = bPos
    while (opIndex < ops.length && ops[opIndex].kind !== 'equal') {
      const op = ops[opIndex]
      if (op.kind === 'delete') aPos++
      else if (op.kind === 'insert') bPos++
      opIndex++
    }
    const aHunk = aLines.slice(startA, aPos)
    const bHunk = bLines.slice(startB, bPos)
    const lineOps = planHunkLineOps(aHunk, bHunk)
    const aText = aHunk.map((l) => l.text).join('\n')
    const bText = bHunk.map((l) => l.text).join('\n')
    const fromA = startA < aLines.length ? aLines[startA].from : aDoc.length
    const fromB = startB < bLines.length ? bLines[startB].from : bDoc.length
    const endA = aHunk.length ? aHunk[aHunk.length - 1].to : fromA
    const endB = bHunk.length ? bHunk[bHunk.length - 1].to : fromB
    const inline = lineOps.length > 0 && lineOps.every((op) => op.kind === 'inline')
    // `changes` is the legacy whole-hunk char diff; it is not used by the
    // renderer. Skip the expensive char-level diff for huge hunks (whole-file
    // rewrites can spend hundreds of ms there) and report one honest
    // whole-hunk replacement instead.
    const hugeChunk = aText.length + bText.length > 4000
    const chunkChanges: readonly Change[] = aText === bText ? [] : hugeChunk ? [new Change(0, aText.length, 0, bText.length)] : presentableDiff(aText, bText)
    chunks.push({
      aStartLine: startA,
      bStartLine: startB,
      fromA,
      toA: endA,
      fromB,
      toB: endB,
      endA,
      endB,
      changes: chunkChanges,
      inline,
      aText,
      bText,
      lineOps,
    })
  }
  return { aDoc, bDoc, chunks }
}

/** Highlights ranges inside one deleted line using absolute offsets in aDoc. */
function appendHighlightedLine(del: HTMLElement, lineText: string, lineStart: number, ranges: ReadonlyArray<readonly [number, number]>): void {
  let pos = 0
  for (const [hs, he] of ranges) {
    const s = Math.max(0, hs - lineStart)
    const e = Math.min(lineText.length, he - lineStart)
    if (e <= pos || s >= lineText.length) continue
    const from = Math.max(pos, s)
    if (from > pos) del.appendChild(document.createTextNode(lineText.slice(pos, from)))
    const span = document.createElement('span')
    span.className = 'cm-deletedText'
    span.textContent = lineText.slice(from, e)
    del.appendChild(span)
    pos = e
  }
  if (pos < lineText.length) del.appendChild(document.createTextNode(lineText.slice(pos)))
}

class DeletionWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly ranges: ReadonlyArray<readonly [number, number]>,
  ) {
    super()
  }
  eq(other: DeletionWidget): boolean {
    if (other.text !== this.text || other.ranges.length !== this.ranges.length) return false
    for (let i = 0; i < this.ranges.length; i++) {
      if (other.ranges[i][0] !== this.ranges[i][0] || other.ranges[i][1] !== this.ranges[i][1]) return false
    }
    return true
  }
  toDOM(): HTMLElement {
    const dom = document.createElement('div')
    dom.className = 'cm-deletedChunk'
    const rawLines = this.text.split('\n')
    let offset = 0
    for (const lineText of rawLines) {
      const line = dom.appendChild(document.createElement('div'))
      line.className = 'cm-deletedLine'
      const del = line.appendChild(document.createElement('del'))
      appendHighlightedLine(del, lineText, offset, this.ranges)
      if (!del.firstChild) del.appendChild(document.createElement('br'))
      offset += lineText.length + 1
    }
    return dom
  }
}

const changedLine = Decoration.line({ class: 'cm-changedLine' })
const changedText = Decoration.mark({ class: 'cm-changedText' })
const aiMarkerLine = Decoration.line({ class: 'cm-aiChangedLine' })

class ChangedLineGutter extends GutterMarker {
  elementClass = 'cm-changedLineGutter'
}
class DeletedLineGutter extends GutterMarker {
  elementClass = 'cm-deletedLineGutter'
}
class AiChangedGutter extends GutterMarker {
  elementClass = 'cm-aiChangedGutter'
}
const changedLineGutterMarker = new ChangedLineGutter()
const deletedChunkGutterMarker = new DeletedLineGutter()
const aiChangedGutterMarker = new AiChangedGutter()

interface ReviewDecorations {
  deco: DecorationSet
  gutter: RangeSet<GutterMarker>
}

/** Add a mark for [from, to) clipped per line (mark decorations must never
 *  cross line breaks). */
function addPerLineMark(doc: Text, from: number, toExclusive: number, out: Range<Decoration>[]): void {
  const s = Math.min(Math.max(from, 0), doc.length)
  const e = Math.min(Math.max(toExclusive, s), doc.length)
  if (s >= e) return
  let pos = s
  while (pos < e) {
    const line = doc.lineAt(pos)
    const end = Math.min(e, line.to)
    if (pos < end) out.push(changedText.range(pos, end))
    if (line.to >= e) break
    pos = line.to + 1
  }
}

/** Explicit empty per-line fragment set: pure deletions stay PALE (no
 *  cm-deletedText mark across the line) — the industry tier scheme. */
const NO_FRAGMENTS: ReadonlyArray<readonly [number, number]> = []

function buildMarkerDecorations(original: string, doc: Text): ReviewDecorations {
  const { chunks } = planReviewDiff(original, doc.toString())
  const decoRanges: Range<Decoration>[] = []
  const gutterBuilder = new RangeSetBuilder<GutterMarker>()
  const seen = new Set<number>()
  for (const chunk of chunks) {
    for (const op of chunk.lineOps ?? []) {
      if (op.bLine == null || seen.has(op.bLine)) continue
      seen.add(op.bLine)
      const line = doc.line(Math.min(op.bLine + 1, doc.lines))
      decoRanges.push(aiMarkerLine.range(line.from))
      gutterBuilder.add(line.from, line.from, aiChangedGutterMarker)
    }
  }
  return { deco: Decoration.set(decoRanges, true), gutter: gutterBuilder.finish() }
}

function buildDecorations(original: string, doc: Text): ReviewDecorations {
  const { chunks } = planReviewDiff(original, doc.toString())
  const decoRanges: Range<Decoration>[] = []
  const gutterBuilder = new RangeSetBuilder<GutterMarker>()

  const pushDeletionWidget = (lines: string[], pos: number, fragmentRanges?: ReadonlyArray<ReadonlyArray<readonly [number, number]>>): void => {
    if (!lines.length) return
    const ranges: Array<readonly [number, number]> = []
    let offset = 0
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]
      // Default (no per-line entry): whole-line ranges — a pure deletion
      // darkens everything it removed. A replaced line's old version passes
      // its own CHANGED-fragment ranges (possibly EMPTY: a pure-insertion
      // pair highlights nothing on the old side — the untouched parts stay
      // plain either way, the GitHub row style).
      const frags = fragmentRanges?.[i]
      if (frags) ranges.push(...frags)
      else ranges.push([offset, offset + text.length])
      offset += text.length + 1
    }
    decoRanges.push(
      Decoration.widget({
        block: true,
        side: -1,
        widget: new DeletionWidget(lines.join('\n'), ranges),
      }).range(Math.min(Math.max(pos, 0), doc.length)),
    )
  }

  for (const chunk of chunks) {
    const lineOps = chunk.lineOps ?? []
    let pendingDeletes: string[] = []
    let lastBLineTo: number | null = null
    for (const op of lineOps) {
      if (op.kind === 'deleted') {
        pendingDeletes.push(op.aText ?? '')
        continue
      }
      if (op.bLine == null) continue
      const line = doc.line(Math.min(op.bLine + 1, doc.lines))
      if (pendingDeletes.length) {
        // Deletions preceding this B line belong above it (keeps the order
        // readable when a modified line is followed by a deleted line).
        // 纯删除行不铺深色片段（业界约定：整行删就是整行浅红，深色只给配对行
        // 里真正变化的片段）——显式传每行空片段集。
        pushDeletionWidget(pendingDeletes, line.from, pendingDeletes.map(() => NO_FRAGMENTS))
        pendingDeletes = []
      }
      lastBLineTo = line.to
      if (op.kind === 'inline') {
        // ── 业界两行形态（2026-12-27）：−/+ 各占一行，行内只加深变更片段 ──
        // 旧行整行进上方删除块（DeletionWidget 的片段高亮），新行整行绿底 +
        // 片段 mark。合并黄行（cm-inlineChangedLine）退役。
        const changes = op.changes ?? []
        if (!changes.some((ch) => ch.toA > ch.fromA || ch.toB > ch.fromB)) continue
        const aText = op.aText ?? ''
        // Single line → fragment offsets are line-relative (no cross-line
        // accumulation like the multi-line widget path below).
        const fragRanges: Array<readonly [number, number]> = []
        for (const ch of changes) {
          if (ch.toA > ch.fromA) {
            const s = Math.max(0, Math.min(ch.fromA, aText.length))
            const e = Math.max(s, Math.min(ch.toA, aText.length))
            if (e > s) fragRanges.push([s, e])
          }
        }
        // Insertion order preserves the visual order at the same anchor:
        // pending deletes first, then the replaced line's old version.
        pushDeletionWidget([aText], line.from, [fragRanges])
        decoRanges.push(changedLine.range(line.from))
        gutterBuilder.add(line.from, line.from, changedLineGutterMarker)
        for (const ch of changes) {
          if (ch.toB > ch.fromB) addPerLineMark(doc, line.from + ch.fromB, line.from + ch.toB, decoRanges)
        }
      } else {
        // 纯新增行（业界约定）：只给浅色行底 + gutter 条，不铺深色片段——
        // 深色强调只属于「修改行里真正变化的片段」，整行铺深会把层级读反
        // （纯新增行比修改行的未变部分更显眼）。
        decoRanges.push(changedLine.range(line.from))
        gutterBuilder.add(line.from, line.from, changedLineGutterMarker)
      }
    }
    if (pendingDeletes.length) {
      const afterLast = lastBLineTo == null ? chunk.fromB : Math.min(doc.length, lastBLineTo + 1)
      pushDeletionWidget(pendingDeletes, afterLast, pendingDeletes.map(() => NO_FRAGMENTS))
    }
  }

  return { deco: Decoration.set(decoRanges, true), gutter: gutterBuilder.finish() }
}

/** The extension group for one review baseline (stateless across renders;
 *  the caller reconfigures via Compartment when the baseline changes). */
export function reviewDiffExtension(original: string, opts?: ReviewDiffOptions): Extension[] {
  const markersOnly = opts?.style === 'markers'
  const build = (doc: Text): ReviewDecorations =>
    markersOnly ? buildMarkerDecorations(original, doc) : buildDecorations(original, doc)
  const reviewField = StateField.define<ReviewDecorations>({
    create: (state) => build(state.doc),
    update(value, tr) {
      if (!tr.docChanged) return value
      return build(tr.state.doc)
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  })
  const reviewGutter = gutter({
    class: 'cm-changeGutter',
    markers: (view) => view.state.field(reviewField, false)?.gutter ?? RangeSet.empty,
    widgetMarker: (_view, widget) => (widget instanceof DeletionWidget ? deletedChunkGutterMarker : null),
  })
  return [
    EditorView.editorAttributes.of({ class: markersOnly ? 'cm-ai-markers' : 'cm-merge-b' }),
    reviewField,
    reviewGutter,
  ]
}
