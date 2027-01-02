// ── 行/列文本编辑的纯换算（2027-01-02 刀二）──
//
// 主进程落盘（apply-edits.ts）与渲染端编辑器应用共用同一套行列语义：
// line 1-based、col 0-based UTF-16，与 CodeMirror/Lezer 契约同源。零依赖
// 纯模块（vitest 直测）。

import type { TextEdit } from '../types/code-index'

/** 每行行首偏移（按 \n 切分；与 extract.ts 的 computeLineStarts 同源）。 */
export function computeTextLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

/** 行/列 → 文本偏移，钳制到行尾（不含换行符）。 */
export function lineColToTextOffset(starts: number[], line: number, col: number): number {
  const idx = Math.min(Math.max(Math.floor(line), 1), starts.length) - 1
  const start = starts[idx]
  const lineEnd = idx + 1 < starts.length ? starts[idx + 1] - 1 : Number.MAX_SAFE_INTEGER
  return Math.min(start + Math.max(Math.floor(col), 0), lineEnd)
}

/** 把一组行/列替换应用到文本：越界/重叠/非法项跳过（不猜），其余一次成形。 */
export function applyTextEditsToText(text: string, edits: TextEdit[]): string {
  if (!Array.isArray(edits) || edits.length === 0) return text
  const starts = computeTextLineStarts(text)
  const lineCount = starts.length
  const spans: Array<{ from: number; to: number; newText: string }> = []
  for (const e of edits) {
    if (!e || typeof e.newText !== 'string') continue
    if (!Number.isFinite(e.line) || e.line < 1 || e.line > lineCount) continue
    const startLine = Math.min(Math.max(Math.floor(e.line), 1), lineCount)
    const endLine = Number.isFinite(e.endLine) ? Math.min(Math.max(Math.floor(e.endLine), startLine), lineCount) : startLine
    const from = lineColToTextOffset(starts, startLine, Number.isFinite(e.col) ? e.col : 0)
    const to = lineColToTextOffset(starts, endLine, Number.isFinite(e.endCol) ? e.endCol : Number.MAX_SAFE_INTEGER)
    if (to < from) continue
    spans.push({ from, to, newText: e.newText })
  }
  if (spans.length === 0) return text
  spans.sort((a, b) => a.from - b.from || a.to - b.to)
  const nonOverlap: typeof spans = []
  let lastTo = -1
  for (const s of spans) {
    if (s.from < lastTo) continue
    nonOverlap.push(s)
    lastTo = s.to
  }
  let out = text
  for (let i = nonOverlap.length - 1; i >= 0; i--) {
    const s = nonOverlap[i]
    out = out.slice(0, s.from) + s.newText + out.slice(s.to)
  }
  return out
}
