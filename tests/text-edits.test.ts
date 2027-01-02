import { describe, it, expect } from 'vitest'
import { applyTextEditsToText, computeTextLineStarts, lineColToTextOffset } from '../src/shared/code-index/text-edits'
import type { TextEdit } from '../src/shared/types/code-index'

// 刀二纯换算：TextEdit 行/列（line 1-based、col 0-based UTF-16）→ 文本。
describe('shared/code-index/text-edits：行/列编辑纯换算（刀二）', () => {
  it('行首/行尾偏移与钳制', () => {
    const text = 'abc\ndef'
    const starts = computeTextLineStarts(text)
    expect(starts).toEqual([0, 4])
    expect(lineColToTextOffset(starts, 1, 0)).toBe(0)
    expect(lineColToTextOffset(starts, 1, 99)).toBe(3) // 行尾（不含换行）
    expect(lineColToTextOffset(starts, 2, 1)).toBe(5)
    expect(lineColToTextOffset(starts, 99, 0)).toBe(4)
    expect(lineColToTextOffset(starts, 0, 0)).toBe(0)
  })

  it('单行替换 / 行首插入 / 删除', () => {
    const text = 'const a = 1\nconst b = 2\n'
    const replace: TextEdit[] = [{ line: 1, col: 6, endLine: 1, endCol: 7, newText: 'x' }]
    expect(applyTextEditsToText(text, replace)).toBe('const x = 1\nconst b = 2\n')
    const insertTop: TextEdit[] = [{ line: 1, col: 0, endLine: 1, endCol: 0, newText: 'import { Box } from "./a"\n' }]
    expect(applyTextEditsToText(text, insertTop)).toBe('import { Box } from "./a"\nconst a = 1\nconst b = 2\n')
    const del: TextEdit[] = [{ line: 2, col: 0, endLine: 2, endCol: 12, newText: '' }]
    expect(applyTextEditsToText(text, del)).toBe('const a = 1\n\n')
  })

  it('多行跨度删除/替换含换行', () => {
    const text = 'a\nb\nc\nd\n'
    const edits: TextEdit[] = [{ line: 2, col: 0, endLine: 4, endCol: 0, newText: 'X\n' }]
    expect(applyTextEditsToText(text, edits)).toBe('a\nX\nd\n')
  })

  it('多个编辑一次成形；重叠/越界/非法项跳过', () => {
    const text = 'one two three\n'
    const edits: TextEdit[] = [
      { line: 1, col: 0, endLine: 1, endCol: 3, newText: 'ONE' },
      { line: 1, col: 4, endLine: 1, endCol: 7, newText: 'TWO' },
      // 重叠：跳过
      { line: 1, col: 2, endLine: 1, endCol: 4, newText: 'BAD' },
      // 行越界：跳过
      { line: 5, col: 0, endLine: 5, endCol: 1, newText: 'BAD' },
      { line: 1, col: 8, endLine: 1, endCol: 13, newText: 'THREE' },
    ]
    expect(applyTextEditsToText(text, edits)).toBe('ONE TWO THREE\n')
    expect(applyTextEditsToText(text, [])).toBe(text)
    expect(applyTextEditsToText(text, [{ line: 1, col: 3, endLine: 1, endCol: 1, newText: 'x' }])).toBe(text)
  })
})
