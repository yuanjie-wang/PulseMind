// @vitest-environment jsdom
// ── SurfaceCard DOM behavior (PLAN-ui-surfaces 第一刀) ─────────────────
// createElement, not JSX — vitest here runs plain .ts through esbuild (see
// the include glob), so JSX does not parse. Mount pattern mirrors
// deliverables-card.test.ts (createRoot + act + flush).
//
// What is pinned here: filter/sort really filter/sort; row click → the REAL
// previewPaneStore openFile with the line reveal; selection gates the ask
// button and composes the payload text; an invalid descriptor renders null;
// a host without a send channel renders no ask button at all.

import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SurfaceCard, type SurfaceActionPayload } from '../src/renderer/src/components/chat/surfaces/SurfaceCard'
import { MessageGroup } from '../src/renderer/src/components/chat/MessageGroup'
import { ExecutionSegment } from '../src/renderer/src/components/chat/ExecutionSegment'
import { CodeBlock } from '../src/renderer/src/components/chat/CodeBlock'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import { usePreviewPaneStore } from '../src/renderer/src/stores/previewPaneStore'
import { SURFACE_SCHEMA_VERSION, type SurfaceBlock, type SurfaceDescriptor } from '../src/shared/ui-surface/types'
import type { AgentMessage } from '../src/renderer/src/types/agent'

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }

const descriptor: SurfaceDescriptor = {
  version: SURFACE_SCHEMA_VERSION,
  surfaceId: 'search-u1',
  title: '搜索结果',
  blocks: [
    { type: 'stat', items: [{ label: '命中', value: '3 处' }] },
    {
      type: 'table',
      columns: [
        { key: 'file', label: '文件', kind: 'path' },
        { key: 'line', label: '行', kind: 'line' },
        { key: 'snippet', label: '片段', kind: 'mono' },
      ],
      rows: [
        ['src/alpha.ts', 12, 'const budget = applyToolResultBudget('],
        ['src/beta.ts', 3, 'import { budget } from "./a"'],
        ['docs/gamma.md', 8, 'budget 段落说明'],
      ],
      highlight: 'budget',
      selectable: true,
      filterable: true,
    },
    { type: 'callout', tone: 'info', text: '结果已截断示例。' },
    { type: 'actions', actions: [{ id: 'ask_about_selection' }] },
  ],
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({ matches: false,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })))
  usePreviewPaneStore.setState({ tabsByConversation: {}, activeByConversation: {}, workspaceDir: null })
})
afterEach(() => { vi.unstubAllGlobals() })

interface Mounted { root: Root; container: HTMLElement; unmount: () => Promise<void> }

async function mount(node: React.ReactNode): Promise<Mounted> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(TranslationProvider, { initialLocale: 'zh' }, node))
    await flush()
  })
  return {
    root,
    container,
    unmount: async () => { await act(async () => { root.unmount(); await flush() }); container.remove() },
  }
}

const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('SurfaceCard', () => {
  let onSurfaceAction: (payload: SurfaceActionPayload) => void
  let actions: SurfaceActionPayload[]

  beforeEach(() => {
    actions = []
    onSurfaceAction = (payload) => actions.push(payload)
  })

  it('renders rows, stat tiles and the callout', async () => {
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor, onSurfaceAction }))
    try {
      expect(mounted.container.querySelectorAll('[data-testid="surface-row"]')).toHaveLength(3)
      expect(mounted.container.textContent).toContain('3 处')
      expect(mounted.container.textContent).toContain('结果已截断示例')
      expect(mounted.container.textContent).toContain('搜索结果')
    } finally { await mounted.unmount() }
  })

  it('the filter input really filters rows', async () => {
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor, onSurfaceAction }))
    try {
      const input = mounted.container.querySelector('[data-testid="surface-filter-input"]') as HTMLInputElement
      expect(input).not.toBeNull()
      await act(async () => {
        setInputValue(input, 'beta')
        await flush()
      })
      const rows = mounted.container.querySelectorAll('[data-testid="surface-row"]')
      expect(rows).toHaveLength(1)
      expect(rows[0].textContent).toContain('src/beta.ts')
    } finally { await mounted.unmount() }
  })

  it('header click sorts (the arrow flips and the order follows)', async () => {
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor, onSurfaceAction }))
    try {
      const firstBefore = mounted.container.querySelector('[data-testid="surface-row"]')
      expect(firstBefore?.getAttribute('data-row-index')).toBe('0')
      const lineSort = mounted.container.querySelector('[data-testid="surface-sort-1"]') as HTMLButtonElement
      await act(async () => { lineSort.click(); await flush() })
      // dir=1 on the line column keeps 12 first → flip to dir=-1 puts 12 last.
      const afterAsc = mounted.container.querySelector('[data-testid="surface-row"]')
      expect(afterAsc?.getAttribute('data-row-index')).toBe('1')
      await act(async () => { lineSort.click(); await flush() })
      const afterDesc = mounted.container.querySelector('[data-testid="surface-row"]')
      expect(afterDesc?.getAttribute('data-row-index')).toBe('0')
    } finally { await mounted.unmount() }
  })

  it('row click opens the preview pane with the line reveal', async () => {
    usePreviewPaneStore.setState({ workspaceDir: '/ws' })
    const openFileSpy = vi.spyOn(usePreviewPaneStore.getState(), 'openFile')
    const revealSpy = vi.spyOn(usePreviewPaneStore.getState(), 'requestReveal')
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor, onSurfaceAction }))
    try {
      const row = mounted.container.querySelector('[data-testid="surface-row"]') as HTMLElement
      await act(async () => { row.click(); await flush() })
      expect(openFileSpy).toHaveBeenCalledTimes(1)
      // openInPreviewPane resolves against the store's workspace dir and opens
      // on the store's active conversation (null in this bare store); the
      // reveal rides requestReveal keyed by the RESOLVED path.
      expect(openFileSpy.mock.calls[0]?.[0]).toBeNull()
      expect(openFileSpy.mock.calls[0]?.[1]).toBe('/ws/src/alpha.ts')
      expect(revealSpy.mock.calls[0]?.[0]).toBe('/ws/src/alpha.ts')
      expect(revealSpy.mock.calls[0]?.[1]).toEqual({ mode: 'line', line: 12 })
    } finally {
      await mounted.unmount()
      openFileSpy.mockRestore()
      revealSpy.mockRestore()
    }
  })

  it('selection gates the ask button; clicking composes the quoted payload', async () => {
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor, onSurfaceAction }))
    try {
      const ask = mounted.container.querySelector('[data-testid="surface-ask-btn"]') as HTMLButtonElement
      expect(ask.disabled).toBe(true)
      const checks = mounted.container.querySelectorAll('[data-testid="surface-row-check"]')
      await act(async () => {
        ;(checks[0] as HTMLInputElement).click();
        (checks[2] as HTMLInputElement).click()
        await flush()
      })
      expect(ask.disabled).toBe(false)
      await act(async () => { ask.click(); await flush() })
      expect(actions).toHaveLength(1)
      expect(actions[0].actionId).toBe('ask_about_selection')
      expect(actions[0].text).toContain('src/alpha.ts:12')
      expect(actions[0].text).toContain('docs/gamma.md:8')
    } finally { await mounted.unmount() }
  })

  it('a host without a send channel renders no ask button', async () => {
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor }))
    try {
      expect(mounted.container.querySelector('[data-testid="surface-ask-btn"]')).toBeNull()
      // The table still renders — read-only, not blank.
      expect(mounted.container.querySelectorAll('[data-testid="surface-row"]')).toHaveLength(3)
    } finally { await mounted.unmount() }
  })

  it('an invalid descriptor renders null (plain-output fallback gate)', async () => {
    const bad = { ...descriptor, version: 99 } as unknown as SurfaceDescriptor
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor: bad, onSurfaceAction }))
    try {
      expect(mounted.container.querySelector('[data-testid="surface-card"]')).toBeNull()
    } finally { await mounted.unmount() }
  })
})

// ── v2 组合层：containers / new leaves ──
describe('SurfaceCard v2 composition', () => {
  const nested: SurfaceDescriptor = {
    version: SURFACE_SCHEMA_VERSION,
    surfaceId: 'nested-1',
    title: '工作区体检',
    blocks: [
      { type: 'grid', columns: 2, children: [
        { type: 'stat', size: 'sm', items: [{ label: '文件', value: '3' }] },
        { type: 'stat', size: 'lg', items: [{ label: '命中', value: '12' }] },
      ] } as never,
      { type: 'tabs', tabs: [
        { title: '明细', children: [{ type: 'text', text: '第一页内容', variant: 'body' }] },
        { title: '概览', children: [
          { type: 'kv', items: [{ label: '目录', value: 'src/renderer' }] },
          { type: 'list', ordered: true, items: ['第一步', '第二步'] },
          { type: 'image', src: '/ws/shot.png', alt: '截图' },
          { type: 'progress', value: 72, label: '进度' },
          { type: 'divider' },
        ] },
      ] } as never,
      { type: 'section', title: '小结', children: [
        { type: 'text', text: '**强调**不解析，纯文本', variant: 'caption' },
        { type: 'callout', tone: 'warn', text: '注意项' },
      ] } as never,
    ],
  }

  it('grid renders both stat tiles; section renders its title and children', async () => {
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor: nested }))
    try {
      expect(mounted.container.querySelector('[data-testid="surface-grid"]')).not.toBeNull()
      expect(mounted.container.textContent).toContain('文件')
      expect(mounted.container.textContent).toContain('命中')
      expect(mounted.container.querySelector('[data-testid="surface-section"]')).not.toBeNull()
      expect(mounted.container.textContent).toContain('小结')
      expect(mounted.container.textContent).toContain('注意项')
    } finally { await mounted.unmount() }
  })

  it('tabs switch content locally (no agent round)', async () => {
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor: nested }))
    try {
      expect(mounted.container.textContent).toContain('第一页内容')
      expect(mounted.container.textContent).not.toContain('第二步')
      const tabs = mounted.container.querySelectorAll('[data-testid="surface-tab-button"]')
      await act(async () => { (tabs[1] as HTMLElement).click(); await flush() })
      expect(mounted.container.textContent).toContain('第二步')
      expect(mounted.container.textContent).toContain('目录')
      expect(mounted.container.querySelector('[data-testid="surface-progress"]')).not.toBeNull()
      expect(mounted.container.querySelector('[data-testid="surface-image"]')).not.toBeNull()
    } finally { await mounted.unmount() }
  })

  it('table v2 variants land as attributes (density/zebra)', async () => {
    const withTable: SurfaceDescriptor = {
      version: SURFACE_SCHEMA_VERSION, surfaceId: 't', title: 't',
      blocks: [{ type: 'table', columns: [{ key: 'a' }], rows: [['x'], ['y']], density: 'compact', zebra: true }],
    }
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor: withTable }))
    try {
      const block = mounted.container.querySelector('[data-testid="surface-table-block"]')
      // markdown-tables.css 的 display:block/width:max-content 必须被内联 display:table 击败
      expect(mounted.container.querySelector('[data-testid="surface-table"]').style.display).toBe('table')
      expect(mounted.container.querySelector('[data-testid="surface-table"]').style.margin).toBe('0px')
      expect(block?.getAttribute('data-density')).toBe('compact')
      expect(block?.getAttribute('data-zebra')).toBe('true')
    } finally { await mounted.unmount() }
  })

  it('scroll hint anchors to the non-scrolling shell, not the horizontal scroll container', async () => {
    const withTable: SurfaceDescriptor = {
      version: SURFACE_SCHEMA_VERSION, surfaceId: 'scroll', title: 'scroll',
      blocks: [{ type: 'table', columns: [{ key: 'a' }, { key: 'b' }], rows: [['x', 'y']] }],
    }
    const mounted = await mount(React.createElement(SurfaceCard, { descriptor: withTable }))
    try {
      const table = mounted.container.querySelector('[data-testid="surface-table"]')
      const scroll = table?.parentElement
      const shell = scroll?.parentElement
      expect(scroll?.className).toBe('pm-surface-scroll-wrap')
      expect(scroll?.style.overflowX).toBe('auto')
      expect(scroll?.style.overflowY).toBe('auto')
      expect(scroll?.style.maxHeight).toBe('400px')
      expect(shell?.className).toContain('pm-surface-scroll-shell')
      expect(shell?.className).not.toContain('pm-surface-scroll-wrap')
    } finally { await mounted.unmount() }
  })

  it('a table nested inside a container still feeds selection + ask (recursive find)', async () => {
    const nestedTable: SurfaceDescriptor = {
      version: SURFACE_SCHEMA_VERSION, surfaceId: 'nt', title: 'nt',
      blocks: [
        { type: 'section', title: 's', children: [
          { type: 'tabs', tabs: [{ title: 't', children: [
            { type: 'table', columns: [{ key: 'file', label: 'F', kind: 'path' }, { key: 'line', label: 'L', kind: 'line' }], rows: [['a.ts', 5]], selectable: true },
          ] }] },
        ] },
        { type: 'actions', actions: [{ id: 'ask_about_selection' }] },
      ] as never,
    }
    const actions: SurfaceActionPayload[] = []
    const mounted = await mount(React.createElement(SurfaceCard, {
      descriptor: nestedTable, onSurfaceAction: (p) => actions.push(p),
    }))
    try {
      const checks = mounted.container.querySelectorAll('[data-testid="surface-row-check"]')
      await act(async () => { (checks[0] as HTMLInputElement).click(); await flush() })
      const ask = mounted.container.querySelector('[data-testid="surface-ask-btn"]') as HTMLButtonElement
      expect(ask.disabled).toBe(false)
      await act(async () => { ask.click(); await flush() })
      expect(actions[0]?.text).toContain('a.ts:5')
    } finally { await mounted.unmount() }
  })

  it('TWO tables in two tabs: selections merge into one ask payload (v2 放开)', async () => {
    const mkTable = (file: string): SurfaceBlock => ({
      type: 'table',
      columns: [{ key: 'file', label: 'F', kind: 'path' }, { key: 'line', label: 'L', kind: 'line' }],
      rows: [[file, 5], [file, 9]],
      selectable: true,
    })
    const twoTables: SurfaceDescriptor = {
      version: SURFACE_SCHEMA_VERSION, surfaceId: 'tt', title: 'tt',
      blocks: [
        { type: 'tabs', tabs: [
          { title: '明细', children: [mkTable('a.ts')] },
          { title: '依赖', children: [mkTable('b.ts')] },
        ] } as never,
        { type: 'actions', actions: [{ id: 'ask_about_selection' }] },
      ],
    }
    const seen: SurfaceActionPayload[] = []
    const mounted = await mount(React.createElement(SurfaceCard, {
      descriptor: twoTables, onSurfaceAction: (p) => seen.push(p),
    }))
    try {
      // select one row in the FIRST tab
      const checks = mounted.container.querySelectorAll('[data-testid="surface-row-check"]')
      await act(async () => { (checks[0] as HTMLInputElement).click(); await flush() })
      // switch to the SECOND tab, select one row there
      const tabBtns = mounted.container.querySelectorAll('[data-testid="surface-tab-button"]')
      await act(async () => { (tabBtns[1] as HTMLElement).click(); await flush() })
      const checks2 = mounted.container.querySelectorAll('[data-testid="surface-row-check"]')
      await act(async () => { (checks2[0] as HTMLInputElement).click(); await flush() })
      const ask = mounted.container.querySelector('[data-testid="surface-ask-btn"]') as HTMLButtonElement
      expect(ask.disabled).toBe(false)
      await act(async () => { ask.click(); await flush() })
      expect(seen).toHaveLength(1)
      expect(seen[0].text).toContain('a.ts:5')
      expect(seen[0].text).toContain('b.ts:5')
    } finally { await mounted.unmount() }
  })

  it('back-compat: a flat v1 card renders unchanged', async () => {
    const seen: SurfaceActionPayload[] = []
    const mounted = await mount(React.createElement(SurfaceCard, {
      descriptor, onSurfaceAction: (p) => seen.push(p),
    }))
    try {
      expect(mounted.container.querySelectorAll('[data-testid="surface-row"]')).toHaveLength(3)
      expect(mounted.container.querySelector('[data-testid="surface-ask-btn"]')).not.toBeNull()
      // 构建标记：验证「窗口跑的哪版 surface 渲染」用（stale-HMR 排查锚点）
      expect(mounted.container.querySelector('[data-surface-build="20261230-v2.3"]')).not.toBeNull()
    } finally { await mounted.unmount() }
  })
})

// ── MessageGroup integration: surface blocks stay collapsed until clicked ──
// (2027-01-02 用户：展开 execution_segment 后 SurfaceDescriptor 表格不用自动展开)
describe('MessageGroup keeps surface blocks collapsed until clicked', () => {
  const uiToolMsg: AgentMessage = {
    id: 'm-ui', role: 'assistant', createdAt: '2026-12-29T15:00:00.000Z',
    contentBlocks: [
      { type: 'tool_use', id: 'u1', name: 'render_ui', status: 'completed', exitCode: 0,
        input: { blocks: [] }, output: 'Rendered card "t" — 1 block(s).',
        ui: descriptor },
    ],
  }

  async function mountGroup() {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(TranslationProvider, { initialLocale: 'zh' },
        React.createElement(MessageGroup, {
          msg: uiToolMsg, actions: 'none',
          onApproveTool: () => {}, onRejectTool: () => {}, onKillTool: () => {},
        })))
      await flush()
    })
    return {
      container,
      unmount: async () => { await act(async () => { root.unmount(); await flush() }); container.remove() },
    }
  }

  it('the surface card is hidden until the tool head is clicked', async () => {
    const mounted = await mountGroup()
    try {
      expect(mounted.container.querySelector('[data-testid="surface-card"]')).toBeNull()
      const head = mounted.container.querySelector('[data-tool-head]') as HTMLElement
      await act(async () => { head.click(); await flush() })
      expect(mounted.container.querySelector('[data-testid="surface-card"]')).not.toBeNull()
      expect(mounted.container.querySelectorAll('[data-testid="surface-row"]')).toHaveLength(3)
    } finally { await mounted.unmount() }
  })

  it('clicking the tool head again collapses the card', async () => {
    const mounted = await mountGroup()
    try {
      const head = mounted.container.querySelector('[data-tool-head]') as HTMLElement
      await act(async () => { head.click(); await flush() })
      expect(mounted.container.querySelector('[data-testid="surface-card"]')).not.toBeNull()
      await act(async () => { head.click(); await flush() })
      expect(mounted.container.querySelector('[data-testid="surface-card"]')).toBeNull()
    } finally { await mounted.unmount() }
  })

  it('expanding an ExecutionSegment does not auto-open the surface tool block', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(React.createElement(TranslationProvider, { initialLocale: 'zh' },
          React.createElement(ExecutionSegment, {
            messages: [uiToolMsg],
            isLastSegment: false,
            isRequesting: false,
            onApproveTool: () => {},
            onRejectTool: () => {},
            onKillTool: () => {},
          })))
        await flush()
      })
      const segHead = container.querySelector('[data-segment-head]') as HTMLElement
      expect(segHead).not.toBeNull()
      await act(async () => { segHead.click(); await flush() })
      expect(container.querySelector('[data-testid="surface-card"]')).toBeNull()
      const toolHead = container.querySelector('[data-tool-head]') as HTMLElement
      expect(toolHead).not.toBeNull()
      await act(async () => { toolHead.click(); await flush() })
      expect(container.querySelector('[data-testid="surface-card"]')).not.toBeNull()
    } finally {
      await act(async () => { root.unmount(); await flush() })
      container.remove()
    }
  })
})

// ── CodeBlock: the legacy ```ui fence is RETIRED (2027-01-02) ──────────
// No release shipped the JSON-fence channel, so it is deleted outright: a
// ```ui block falls through to the plain code path and never renders a
// SurfaceCard (the host-tool ui mirror keeps using SurfaceCard directly).
describe('CodeBlock retired ```ui fence', () => {
  it('never renders a native surface card from a ```ui fence', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(React.createElement(TranslationProvider, { initialLocale: 'zh' },
          React.createElement(CodeBlock, { block: true, lang: 'ui', streamStatus: 'done' }, JSON.stringify(descriptor))))
        await flush()
      })
      expect(container.querySelector('[data-testid="surface-card"]')).toBeNull()
      expect(container.querySelector('[data-testid="surface-card-fallback"]')).toBeNull()
      expect(container.textContent).toContain('"surfaceId"')
    } finally {
      await act(async () => { root.unmount(); await flush() })
      container.remove()
    }
  })
})
