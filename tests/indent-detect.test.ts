// ── 文件缩进自动识别 + Enter 自动缩进（2027-01-02 刀五）──
// Pure detection first, then real CodeMirror `insertNewlineAndIndent` states to
// prove pressing Enter follows the detected 2/4-space unit (not just settings).
import { describe, expect, it } from 'vitest'
import { EditorSelection, EditorState } from '@codemirror/state'
import { indentUnit } from '@codemirror/language'
import { insertNewlineAndIndent } from '@codemirror/commands'
import { javascript } from '@codemirror/lang-javascript'
import { detectIndentation } from '../src/shared/preview/indent-detect'
import { indentUnitFor, resolveEditorSettings } from '../src/shared/preview/editor-settings'

const FOUR_TS = 'function f() {\n    if (x) {\n        return 1\n    }\n}'
const TWO_TS = 'function f() {\n  if (x) {\n    return 1\n  }\n}'

function enterAtLineEnd(doc: string, lineNumber: number, langId = 'typescript', settings?: Parameters<typeof resolveEditorSettings>[0]): EditorState {
  const detected = detectIndentation(doc)
  const resolved = resolveEditorSettings(settings, langId, detected)
  const line = doc.split('\n')[lineNumber - 1] ?? ''
  const before = doc.split('\n').slice(0, lineNumber - 1).join('\n')
  const offset = (lineNumber === 1 ? 0 : before.length + 1) + line.length
  let state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(offset),
    extensions: [
      javascript({ typescript: true }),
      indentUnit.of(indentUnitFor(resolved)),
    ],
  })
  insertNewlineAndIndent({
    state,
    dispatch: (tr: { state: EditorState }) => {
      state = tr.state
    },
  } as unknown as Parameters<typeof insertNewlineAndIndent>[0])
  return state
}

describe('detectIndentation', () => {
  it('detects 4-space and 2-space projects from nested code', () => {
    expect(detectIndentation(FOUR_TS)).toEqual({ tabSize: 4, insertSpaces: true })
    expect(detectIndentation(TWO_TS)).toEqual({ tabSize: 2, insertSpaces: true })
  })

  it('handles CRLF and JSDoc alignment noise', () => {
    expect(detectIndentation('function f() {\r\n  return 1\r\n}')).toEqual({ tabSize: 2, insertSpaces: true })
    expect(detectIndentation('/**\n * doc\n */\nfunction f() {\n    return 1\n}')).toEqual({ tabSize: 4, insertSpaces: true })
  })

  it('detects a single indented line (4 spaces) but ignores a lone 1-space line', () => {
    expect(detectIndentation('function f() {\n    return 1\n}')).toEqual({ tabSize: 4, insertSpaces: true })
    expect(detectIndentation('foo\n bar')).toBeNull()
  })

  it('detects tab-indented files and resolves mixed styles by majority', () => {
    expect(detectIndentation('function f() {\n\treturn 1\n}')).toEqual({ insertSpaces: false })
    const mostlyTabs = 'function f() {\n\tif (x) {\n\t\treturn 1\n\t}\n  stray\n}'
    expect(detectIndentation(mostlyTabs)).toEqual({ insertSpaces: false })
    const mostlySpaces = 'function f() {\n    if (x) {\n\t\treturn 1\n    }\n}'
    expect(detectIndentation(mostlySpaces)).toEqual({ tabSize: 4, insertSpaces: true })
    const tied = 'function f() {\n\tif (x) {\n    return 1\n\t}\n    }\n}'
    expect(detectIndentation(tied)).toBeNull()
  })

  it('returns null without indentation evidence', () => {
    expect(detectIndentation('')).toBeNull()
    expect(detectIndentation(null)).toBeNull()
    expect(detectIndentation('const a = 1\nconst b = 2')).toBeNull()
    expect(detectIndentation('/**\n * only docs\n */')).toBeNull()
  })
})

describe('resolveEditorSettings + detected indent priority', () => {
  it('detected wins over global, explicit per-language override wins over detected', () => {
    const settings = { tabSize: 2, insertSpaces: true, fontSize: 13, wordWrap: true, formatOnSave: false }
    expect(resolveEditorSettings(settings, 'typescript', { tabSize: 4, insertSpaces: true }))
      .toMatchObject({ tabSize: 4, insertSpaces: true, fontSize: 13, wordWrap: true })
    expect(resolveEditorSettings(settings, 'typescript', { insertSpaces: false }))
      .toMatchObject({ tabSize: 2, insertSpaces: false })
    const override = {
      tabSize: 2,
      insertSpaces: true,
      byLanguage: { typescript: { tabSize: 2, insertSpaces: true }, python: { tabSize: 4 } },
    }
    expect(resolveEditorSettings(override, 'typescript', { tabSize: 8, insertSpaces: false }))
      .toMatchObject({ tabSize: 2, insertSpaces: true })
    expect(resolveEditorSettings(override, 'python', { tabSize: 2, insertSpaces: true }))
      .toMatchObject({ tabSize: 4, insertSpaces: true })
    expect(resolveEditorSettings(override, 'go', { tabSize: 2, insertSpaces: false }))
      .toMatchObject({ tabSize: 2, insertSpaces: false })
  })
})

describe('Enter auto-indent follows detected indentation', () => {
  it('4-space file: Enter after an opening brace indents 4 spaces', () => {
    const state = enterAtLineEnd(FOUR_TS, 1)
    expect(state.doc.line(2).text).toBe('    ')
    const nested = enterAtLineEnd(FOUR_TS, 2)
    expect(nested.doc.line(3).text).toBe('        ')
  })

  it('2-space file: Enter after an opening brace indents 2 spaces', () => {
    const state = enterAtLineEnd(TWO_TS, 1)
    expect(state.doc.line(2).text).toBe('  ')
    const nested = enterAtLineEnd(TWO_TS, 2)
    expect(nested.doc.line(3).text).toBe('    ')
  })

  it('tab-indented file: Enter indents with a tab', () => {
    const doc = 'function f() {\n\treturn 1\n}'
    const state = enterAtLineEnd(doc, 1)
    expect(state.doc.line(2).text).toBe('\t')
  })
})
