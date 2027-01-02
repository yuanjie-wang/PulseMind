// @vitest-environment jsdom
// ── GFM 任务清单的增强渲染（MarkdownTaskList）─────────────────────────────
// 纯 GFM 语法（- [ ] / - [x]）的呈现增强：任务项换只读勾选态 + 列表级进度头。
// 这里真挂 XMarkdown 走全链路（marked → DOMPurify → html-react-parser →
// components 按标签名替换），外加接线扫描（各宿主 components 映射展开 + CSS
// 引入）与隔离负扫（语法键控、不认任何产出者/协议、不写盘不发消息）。
//
// createElement, not JSX — vitest runs plain .ts through esbuild (see the
// include glob), so JSX does not parse.

import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { XMarkdown } from '@ant-design/x-markdown'
import {
  MARKDOWN_TASK_LIST_COMPONENTS,
  taskItemStateOf,
  taskListSummaryOf,
  type MarkdownDomNode,
} from '../src/renderer/src/components/chat/MarkdownTaskList'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

interface Mounted {
  container: HTMLElement
  unmount: () => Promise<void>
}

async function mount(md: string): Promise<Mounted> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(XMarkdown, { content: md, components: MARKDOWN_TASK_LIST_COMPONENTS }))
    await flush()
  })
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount()
        await flush()
      })
      container.remove()
    },
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('task list helpers', () => {
  const li = (children: MarkdownDomNode[]): MarkdownDomNode => ({ type: 'tag', name: 'li', children })
  const input = (checked: boolean): MarkdownDomNode => ({
    type: 'tag',
    name: 'input',
    attribs: checked ? { type: 'checkbox', checked: '' } : { type: 'checkbox' },
  })

  it('taskItemStateOf detects tight / loose / plain items', () => {
    expect(taskItemStateOf(li([input(false), { type: 'text' }]))).toEqual({ task: true, checked: false })
    expect(taskItemStateOf(li([{ type: 'tag', name: 'p', children: [input(true), { type: 'text' }] }]))).toEqual({
      task: true,
      checked: true,
    })
    expect(taskItemStateOf(li([{ type: 'text' }]))).toEqual({ task: false, checked: false })
    expect(taskItemStateOf({ type: 'tag', name: 'ul', children: [input(true)] })).toEqual({
      task: false,
      checked: false,
    })
  })

  it('taskListSummaryOf counts direct task items only', () => {
    const list: MarkdownDomNode = {
      type: 'tag',
      name: 'ul',
      children: [li([input(false)]), li([input(true)]), li([{ type: 'text' }])],
    }
    expect(taskListSummaryOf(list)).toEqual({ total: 2, done: 1 })
  })
})

describe('checklist rendering (real XMarkdown pipeline)', () => {
  it('tight task list → card, progress head, custom read-only checkboxes, zero native inputs', async () => {
    const { container, unmount } = await mount('- [ ] one\n- [x] two\n- [ ] three')
    const card = container.querySelector('.pm-tasklist')
    expect(card).toBeTruthy()
    expect(card?.getAttribute('data-tasks-total')).toBe('3')
    expect(card?.getAttribute('data-tasks-done')).toBe('1')
    expect(container.querySelector('.pm-tasklist-count')?.textContent).toBe('1/3')
    expect(container.querySelector('.pm-tasklist-bar-fill')?.getAttribute('style')).toContain('width: 33%')
    expect(container.querySelectorAll('input').length).toBe(0)

    const items = container.querySelectorAll('li.pm-taskitem')
    expect(items.length).toBe(3)
    expect(items[0].getAttribute('data-checked')).toBe('false')
    expect(items[1].getAttribute('data-checked')).toBe('true')
    expect(items[2].getAttribute('data-checked')).toBe('false')
    expect(items[0].textContent).toContain('one')
    expect(items[1].textContent).toContain('two')

    const checks = container.querySelectorAll('[role="checkbox"]')
    expect(checks.length).toBe(3)
    expect(checks[1].getAttribute('aria-checked')).toBe('true')
    expect(checks[1].querySelector('svg')).toBeTruthy()
    expect(checks[0].getAttribute('aria-checked')).toBe('false')
    expect(checks[0].querySelector('svg')).toBeNull()
    await unmount()
  })

  it('a single task item hides the progress head but still gets the checkbox treatment', async () => {
    const { container, unmount } = await mount('- [ ] solo')
    expect(container.querySelector('.pm-tasklist')).toBeTruthy()
    expect(container.querySelector('.pm-tasklist-head')).toBeNull()
    expect(container.querySelectorAll('li.pm-taskitem').length).toBe(1)
    expect(container.querySelectorAll('input').length).toBe(0)
    await unmount()
  })

  it('loose task list (blank line between items): checkbox inside <p> is stripped, state survives', async () => {
    const { container, unmount } = await mount('- [ ] one\n\n- [x] two')
    const items = container.querySelectorAll('li.pm-taskitem')
    expect(items.length).toBe(2)
    expect(items[0].getAttribute('data-checked')).toBe('false')
    expect(items[1].getAttribute('data-checked')).toBe('true')
    expect(container.querySelector('.pm-tasklist-count')?.textContent).toBe('1/2')
    expect(container.querySelectorAll('input').length).toBe(0)
    const p = items[0].querySelector('p')
    expect(p).toBeTruthy()
    expect(p?.textContent).toContain('one')
    await unmount()
  })

  it('nested task lists render nested cards and count per list', async () => {
    const { container, unmount } = await mount('- [ ] parent\n  - [x] child\n- [ ] sibling')
    const cards = container.querySelectorAll('.pm-tasklist')
    expect(cards.length).toBe(2)
    expect(cards[0].getAttribute('data-tasks-total')).toBe('2')
    expect(cards[0].getAttribute('data-tasks-done')).toBe('0')
    expect(cards[1].getAttribute('data-tasks-total')).toBe('1')
    expect(cards[1].getAttribute('data-tasks-done')).toBe('1')
    expect(container.querySelectorAll('li.pm-taskitem').length).toBe(3)
    expect(container.querySelectorAll('input').length).toBe(0)
    await unmount()
  })

  it('mixed list: progress counts task items only; plain item keeps its text and no task chrome', async () => {
    const { container, unmount } = await mount('- [ ] task\n- normal\n- [x] done')
    expect(container.querySelector('.pm-tasklist-count')?.textContent).toBe('1/2')
    const items = container.querySelectorAll('.pm-tasklist-items > li')
    expect(items.length).toBe(3)
    expect(items[1].className).not.toContain('pm-taskitem')
    expect(items[1].textContent).toContain('normal')
    expect(items[0].getAttribute('data-pm-task')).toBe('')
    await unmount()
  })

  it('plain lists are untouched (no card, no checkboxes)', async () => {
    const { container, unmount } = await mount('- alpha\n- beta')
    expect(container.querySelector('.pm-tasklist')).toBeNull()
    expect(container.querySelectorAll('ul > li').length).toBe(2)
    expect(container.querySelectorAll('[role="checkbox"]').length).toBe(0)
    await unmount()
  })

  it('inline formatting inside a task item is preserved', async () => {
    const { container, unmount } = await mount('- [ ] **bold** and `code`')
    const item = container.querySelector('li.pm-taskitem')
    expect(item?.querySelector('strong')?.textContent).toBe('bold')
    expect(item?.querySelector('code')?.textContent).toBe('code')
    expect(item?.textContent).toContain('and')
    await unmount()
  })

  it('ordered task list keeps the <ol> container', async () => {
    const { container, unmount } = await mount('1. [ ] first\n2. [x] second')
    expect(container.querySelector('.pm-tasklist-items')?.tagName).toBe('OL')
    expect(container.querySelector('.pm-tasklist-count')?.textContent).toBe('1/2')
    await unmount()
  })
})

describe('wiring & isolation', () => {
  it('every XMarkdown chat/preview host spreads the task-list components', () => {
    const hosts = [
      'src/renderer/src/components/chat/assistant-markdown.tsx',
      'src/renderer/src/components/chat/MessageGroup.tsx',
      'src/renderer/src/components/chat/StreamingBlockPreview.tsx',
      'src/renderer/src/components/chat/FileRefChip.tsx',
      'src/renderer/src/components/preview/MarkdownPreview.tsx',
    ]
    for (const host of hosts) {
      const src = read(host)
      expect(src, host).toContain('MARKDOWN_TASK_LIST_COMPONENTS')
      expect(src, host).toMatch(/\.\.\.MARKDOWN_TASK_LIST_COMPONENTS/)
    }
  })

  it('the checklist stylesheet is imported in App and scoped to .x-markdown', () => {
    expect(read('src/renderer/src/App.tsx')).toContain("import './theme/markdown-checklist.css'")
    const css = read('src/renderer/src/theme/markdown-checklist.css')
    expect(css).toContain('.x-markdown .pm-tasklist')
    expect(css).toContain('.x-markdown .pm-task-check')
  })

  it('syntax-keyed & read-only: no producer/protocol coupling, no disk/message writes', () => {
    const src = read('src/renderer/src/components/chat/MarkdownTaskList.tsx')
    expect(src).not.toMatch(/openspec/i)
    expect(src).not.toMatch(/electronAPI|svcEditFile|writeFile|onSurfaceAction/)
  })
})
