// ── 文件缩进自动识别（2027-01-02 刀五）──
//
// Enter 自动缩进走 indentUnit；不同项目 2/4 空格与 Tab 混存，默认值一刀切
// 会让 4 空格项目回车只进 2 格。这里从当前文件内容抽样识别缩进步长：
// - 按行统计 Tab 缩进行 vs 空格缩进行决定风格（多数胜，平局不猜）；
// - 空格风格下取相邻非空行缩进增量的众数（平局取较小），没有正向增量时
//   回退到最常见的正缩进宽度；
// - 无缩进证据（单行/全部顶格）或只有 1 格孤证时返回 null，调用方回落设置。

import {
  EDITOR_TAB_SIZE_MAX,
  clampEditorTabSize,
  type DetectedIndentation,
} from './editor-settings'

const MAX_SAMPLE_CHARS = 200_000
const MAX_LEVELS = 600

function positiveMode(values: number[]): number | undefined {
  if (values.length === 0) return undefined
  const counts = new Map<number, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  let best: number | undefined
  let bestCount = 0
  for (const [value, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== undefined && value < best)) {
      best = value
      bestCount = count
    }
  }
  return best
}

/** Guess indentation from file text. Returns null when there is no usable
 *  evidence (caller falls back to editor settings). */
export function detectIndentation(text: string | null | undefined): DetectedIndentation | null {
  if (!text) return null
  const sample = text.length > MAX_SAMPLE_CHARS ? text.slice(0, MAX_SAMPLE_CHARS) : text
  const rawLines = sample.split(/\r?\n/)

  let tabLines = 0
  let spaceLines = 0
  const levels: number[] = []
  const spaceWidths: number[] = []

  for (const raw of rawLines) {
    if (levels.length >= MAX_LEVELS) break
    if (!raw) continue
    let spaces = 0
    let tabs = 0
    let i = 0
    while (i < raw.length) {
      const ch = raw[i]
      if (ch === ' ') spaces++
      else if (ch === '\t') tabs++
      else break
      i++
    }
    const content = raw.slice(i)
    if (!content.trim()) continue // whitespace-only line
    // Continuation lines of block comments (` * ...`) often carry 1-space
    // alignment; ignoring them avoids biasing the width to 1.
    if (content.startsWith('*')) continue
    if (tabs > 0 && spaces === 0) {
      tabLines++
      continue
    }
    if (tabs > 0) continue // mixed leading whitespace: ambiguous, skip
    if (spaces > 0) {
      spaceLines++
      spaceWidths.push(spaces)
    }
    levels.push(spaces)
  }

  if (tabLines > 0 && spaceLines === 0) return { insertSpaces: false }
  if (tabLines > 0 && spaceLines > 0) {
    if (tabLines > spaceLines) return { insertSpaces: false }
    if (tabLines === spaceLines) return null // mixed and tied: don't guess
  }
  if (spaceLines === 0 || spaceWidths.length === 0) return null

  // A single 1-space indented line is almost always alignment noise.
  if (spaceLines === 1 && spaceWidths[0] < 2) return null

  const deltas: number[] = []
  const firstPositive = levels.find((level) => level > 0)
  if (firstPositive !== undefined && firstPositive <= EDITOR_TAB_SIZE_MAX) deltas.push(firstPositive)
  for (let i = 1; i < levels.length; i++) {
    const diff = levels[i] - levels[i - 1]
    if (diff > 0 && diff <= EDITOR_TAB_SIZE_MAX) deltas.push(diff)
  }

  const width =
    positiveMode(deltas) ??
    positiveMode(
      spaceWidths
        .map((width) => clampEditorTabSize(width))
        .filter((width): width is number => width !== undefined),
    )
  if (width === undefined) return null
  return { tabSize: width, insertSpaces: true }
}
