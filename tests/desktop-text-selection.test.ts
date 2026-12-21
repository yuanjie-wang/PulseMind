// ── 桌面态文本选中口径（2026-12-21）──
// 用户实报「有很多地方的文字能够被双击选中，给人一种是个网页的感觉」。
// 规则：全局默认 user-select: none（侧栏/标题/按钮/标签/菜单等 chrome 不可选），
// 真正的内容区域（对话 markdown、代码块、工具输出、预览、知识/记忆正文、表单控件）
// 显式恢复 user-select: text。纯 CSS 门在 index.html（popout 窗口同吃这份全局表），
// 纯文本组件用 `pm-selectable` 显式 opt-in。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const INDEX_HTML = read('src/renderer/index.html')
const STYLE = INDEX_HTML.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? ''

describe('global selection gate (src/renderer/index.html)', () => {
  it('disables selection on the body by default', () => {
    expect(STYLE).toMatch(/body\s*\{[^}]*user-select:\s*none/)
    expect(STYLE).toMatch(/body\s*\{[^}]*webkit-user-select:\s*none/)
  })

  it('keeps form controls and editable regions selectable unconditionally', () => {
    const block = STYLE.slice(STYLE.indexOf('input,\n      textarea'))
    expect(block).toBeTruthy()
    expect(block).toMatch(/^input,[\s\S]{0,220}\[contenteditable\][^\n]*\{[^}]*user-select:\s*text/)
    expect(block).toContain(":not([contenteditable='false'])")
  })

  it('opts content surfaces back in to text selection', () => {
    for (const selector of [
      '.x-markdown',
      '.pm-chat-prose',
      '.pm-selectable',
      'pre',
      'code',
      '.cm-editor',
      '.pm-docx-preview',
      '.pm-pptx-scroll',
      '.pm-xlsx-scroll',
    ]) {
      expect(STYLE).toContain(selector)
    }
    const block = STYLE.slice(STYLE.indexOf('.x-markdown,'))
    expect(block).toMatch(/^\.x-markdown,[\s\S]*?\{[^}]*user-select:\s*text/)
  })

  it('keeps controls inert inside selectable content regions', () => {
    const block = STYLE.slice(STYLE.indexOf('/* Controls nested inside content regions'))
    expect(block).toMatch(/button,[\s\S]*?\{[^}]*user-select:\s*none/)
    for (const selector of ["[role='button']", "[role='menuitem']", "[role='tab']", '.ant-btn', '.pm-msg-actions', '.pm-user-tools']) {
      expect(block).toContain(selector)
    }
  })

  it('never blanket-enables selection on every element', () => {
    expect(STYLE).not.toMatch(/\*\s*\{[^}]*user-select:\s*text/)
  })
})

describe('plain-text content components opt in with pm-selectable', () => {
  const wire = (path: string, snippets: string[]): void => {
    const src = read(path)
    for (const snippet of snippets) expect(src).toContain(snippet)
  }

  it('CommandCard: command line, diff (normal + error), write preview, tool output', () => {
    const src = read('src/renderer/src/components/terminal/CommandCard.tsx')
    // every plain-text box carries the opt-in class; diff line numbers keep
    // their own inline userSelect: none for the gutter.
    expect(src.match(/className="pm-selectable"/g)?.length).toBeGreaterThanOrEqual(5)
    wire('src/renderer/src/components/terminal/CommandCard.tsx', [
      '<div className="pm-selectable" style={{ ...commandLineStyle',
      '<div className="pm-selectable" style={outputStyle} ref={outputRef}>',
    ])
  })

  it('TerminalOutput, ErrorDisplay, knowledge preview, memory modal, CSV preview', () => {
    wire('src/renderer/src/components/terminal/TerminalOutput.tsx', ['className="pm-selectable"'])
    wire('src/renderer/src/components/chat/ErrorDisplay.tsx', [
      '<div className="pm-selectable" style={{ color: \'var(--pm-text)\', wordBreak: \'break-word\'',
    ])
    wire('src/renderer/src/components/knowledge/KnowledgePanel.tsx', [
      "<div className=\"pm-selectable\" style={{ maxHeight: '70vh', overflow: 'auto' }}>",
    ])
    wire('src/renderer/src/components/knowledge/MemoryPagesPanel.tsx', ['<div className="pm-selectable">'])
    wire('src/renderer/src/components/preview/CsvPreview.tsx', [
      '<div className="pm-selectable" style={{ padding: 12 }}>',
    ])
  })
})
