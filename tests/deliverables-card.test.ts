// @vitest-environment jsdom
// The deliverables surface (2026-09-19): the per-turn inline card. The
// workbench 产物 aggregate tab was removed the same day — the turn cards are
// the only surface. The non-negotiable links are store-level facts, assertable
// here without a layout engine:
//   - a row click → the REAL previewPaneStore.openFile → the workbench flips
//     to 'workspace' (the 文件预览 tab merged into 工作区) with the file's tab
//     registered;
//   - when a turn ends on assistant text, the card mounts INSIDE the message
//     ABOVE its action toolbar (MessageGroup's aboveActions slot) — DOM order
//     card-before-toolbar is pinned here;
//   - the workbench pane has no deliverables tab/panel any more.
// The pixel-side facts (spacing to the next turn's bubble, scroll-following)
// belong to probe-chat-deliverables.mjs. createElement, not JSX — vitest here
// runs plain .ts through esbuild (see the include glob), so JSX does not parse.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TurnDeliverablesCard, rowStatTarget } from '../src/renderer/src/components/chat/TurnDeliverablesCard'
import { deliverableGlyph, KIND_GLYPH, MAX_EXT_GLYPH_LENGTH } from '../src/renderer/src/components/chat/DeliverableRows'
import { detectFileKind } from '../src/shared/preview/file-kind'
import { SegmentBlock } from '../src/renderer/src/components/chat/SegmentView'
import { collectDeliverables } from '../src/renderer/src/components/chat/deliverables'
import { usePreviewPaneStore } from '../src/renderer/src/stores/previewPaneStore'
import { useWorkbenchStore } from '../src/renderer/src/stores/workbenchStore'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import type { AgentMessage } from '../src/renderer/src/types/agent'

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const AT = '2026-09-18T10:00:00.000Z'

const msgs: AgentMessage[] = [
  {
    id: 'm-a', role: 'assistant', createdAt: AT,
    contentBlocks: [
      { type: 'tool_use', id: 'u1', name: 'write', input: { file_path: 'report.md', content: '# 报告\n' } },
      { type: 'tool_use', id: 'u2', name: 'write', input: { file_path: 'report.md', content: '' } },
      { type: 'tool_use', id: 'u3', name: 'edit', input: { file_path: 'report.md', old_str: 'a', new_str: 'b' } },
      { type: 'tool_use', id: 'u4', name: 'docx_edit', input: { file_path: '交付.docx' } }
    ]
  },
  {
    id: 'm-r', role: 'user', createdAt: AT,
    contentBlocks: [
      { type: 'tool_result', tool_use_id: 'u1', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'u2', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'u3', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'u4', content: 'ok' }
    ]
  }
]

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({ matches: false,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })))
  useWorkbenchStore.setState({ activeTabByConversation: { conv_1: 'browser' }, openByConversation: {} })
  usePreviewPaneStore.setState({ tabsByConversation: {}, activeByConversation: {} })
})
afterEach(() => { vi.unstubAllGlobals() })

async function mount(node: React.ReactElement): Promise<{ container: HTMLElement; unmount: () => Promise<void> }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(TranslationProvider, { initialLocale: 'zh' }, node))
    await flush()
  })
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); await flush() })
      container.remove()
    }
  }
}

const noop = () => {}

describe('deliverableGlyph (2026-12-19 audit small item)', () => {
  it('prefers the real file extension, uppercase and capped', () => {
    expect(deliverableGlyph('report.md')).toBe('MD')
    expect(deliverableGlyph('/ws/src/app.ts')).toBe('TS')
    expect(deliverableGlyph('/ws/数据.xlsx')).toBe('XLSX')
    expect(deliverableGlyph('/ws/archive.tar.gz')).toBe('GZ')
    expect(deliverableGlyph('/ws/photo.JPG')).toBe('JPG')
    expect(deliverableGlyph('x.verylongext')).toBe('VERY')
    expect(MAX_EXT_GLYPH_LENGTH).toBe(4)
  })

  it('falls back to the kind glyph only when there is no extension', () => {
    const expected = (p: string): string => KIND_GLYPH[detectFileKind(p)] ?? 'BIN'
    expect(deliverableGlyph('/ws/README')).toBe(expected('/ws/README'))
    expect(deliverableGlyph('/ws/.gitignore')).toBe(expected('/ws/.gitignore'))
  })
})

describe('TurnDeliverablesCard', () => {
  it('renders nothing when the derivation is empty', async () => {
    const mounted = await mount(
      React.createElement(TurnDeliverablesCard, { deliverable: collectDeliverables([]), conversationId: 'conv_1' })
    )
    try {
      expect(mounted.container.querySelector('[data-testid="turn-deliverables"]')).toBeNull()
    } finally {
      await mounted.unmount()
    }
  })

  it('shows one row per path with op counts, office badge and child attribution', async () => {
    const base = collectDeliverables(msgs)
    const withChild = {
      rows: [
        ...base.rows,
        { path: '/ws/child-only.md', ops: [{ tool: 'write', at: AT, ok: true }], lastAt: AT, fromConvIds: ['sub_9'] },
        // export-only: the row exists (the file WAS delivered) but carries no
        // count badge — 导出不计数 (user ruling 2026-09-26)；shape 由
        // collectDeliverables 赋值，手拼行需自带
        { path: '/ws/报告.pdf', ops: [{ tool: 'office_export', at: AT, ok: true }], lastAt: AT, fromConvIds: [], shape: 'exported' as const }
      ],
      sources: [...base.sources, { convId: 'sub_9', title: '调研专家' }]
    }
    const mounted = await mount(
      React.createElement(TurnDeliverablesCard, { deliverable: withChild, conversationId: 'conv_1', workspaceDir: '/ws' })
    )
    try {
      const rows = mounted.container.querySelectorAll('[data-testid="turn-deliverables-row"]')
      expect(rows).toHaveLength(4)
      expect(rows[0].textContent).toContain('report.md')
      expect(rows[0].textContent).toContain('新建')
      expect(rows[1].textContent).toContain('Word')
      expect(rows[1].textContent).toContain('文档编辑')
      expect(rows[2].textContent).toContain('来自：调研专家')
      expect(rows[3].textContent).toContain('报告.pdf')
      expect(rows[3].textContent).toContain('导出')
      // 动词计数退役（2026-12-27 user「不关心编辑几次，关心增删多少行」）：任何
      // 行都不再有 ×N 徽章。可计与不可计同屏：report.md = 新建写(+1) + 空写(0)
      // + 编辑(+1 −1) → +2 −1；交付.docx（文档编辑）/child-only（无 input 手拼
      // 行）/报告.pdf（导出）不可计 → 头部 +2 −1 与「另 3 个未计行数」并列，
      // 且未计行悬停带原因说明。
      for (const row of rows) expect(row.textContent).not.toContain('×')
      expect(rows[0].textContent).toContain('+2')
      expect(rows[0].textContent).toContain('−1')
      expect(mounted.container.textContent).toContain('本轮改动')
      expect(mounted.container.textContent).toContain('另 3 个未计行数')
      expect(mounted.container.querySelector('[data-testid="turn-deliverables"] [title*="行数无法精确统计"]'))
        .not.toBeNull()
      // 未计行本身的 title 也带原因（悬停即知是哪个文件、为什么）
      expect(rows[1].getAttribute('title')).toContain('行数无法精确统计')
      // the honesty boundary rides the head's tooltip — the footnote itself
      // went away with the aggregate panel
      expect(mounted.container.querySelector('[data-testid="turn-deliverables"]')!.getAttribute('title'))
        .toContain('命令行间接产物不在此列')
    } finally {
      await mounted.unmount()
    }
  })

  it('countable rows carry ± badges and the header sums them; 看改动 expands per-call diffs', async () => {
    const deliverable = collectDeliverables([
      {
        id: 'm-a', role: 'assistant', createdAt: AT,
        contentBlocks: [
          { type: 'tool_use', id: 'e1', name: 'edit', input: { file_path: 'code.ts', old_str: 'a\nb\n', new_str: 'a\nx\ny\n' } }
        ]
      },
      {
        id: 'm-r', role: 'user', createdAt: AT,
        contentBlocks: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }]
      }
    ])
    const mounted = await mount(
      React.createElement(TurnDeliverablesCard, { deliverable, conversationId: 'conv_1', workspaceDir: '/ws' })
    )
    try {
      const row = mounted.container.querySelector('[data-testid="turn-deliverables-row"]')!
      // a\nb → a\nx\ny 的 unified diff：−1 +2
      expect(row.textContent).toContain('+2')
      expect(row.textContent).toContain('−1')
      const card = mounted.container.querySelector('[data-testid="turn-deliverables"]')!
      expect(card.textContent).toContain('+2')
      expect(card.textContent).toContain('−1')
      expect(card.textContent).not.toContain('未计行数')
      // 展开：per-call diff 复用 EditDiffView（删 b / 增 x、y 都在面板里）
      const chevron = mounted.container.querySelector('[data-testid="turn-deliverables-expand"]')!
      await act(async () => {
        chevron.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        await flush()
      })
      expect(mounted.container.querySelector('.pm-selectable')?.textContent).toContain('x')
      expect(mounted.container.querySelector('.pm-selectable')?.textContent).toContain('y')
    } finally {
      await mounted.unmount()
    }
  })

  it('row hover actions: 预览 opens the preview pane, 打开 hands the file to the OS', async () => {
    const openFolder = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('electronAPI', { openFolder })
    const mounted = await mount(
      React.createElement(TurnDeliverablesCard, {
        deliverable: collectDeliverables(msgs), conversationId: 'conv_1', workspaceDir: '/ws'
      })
    )
    try {
      const row = mounted.container.querySelector('[data-testid="turn-deliverables-row"]')!
      const openBtn = row.querySelector('.pm-dl-open') as HTMLButtonElement
      expect(openBtn.textContent).toBe('打开')
      await act(async () => { openBtn.click(); await flush() })
      expect(openFolder).toHaveBeenCalledWith('/ws/report.md')
      // 打开 is its own action: the row's preview click must not fire alongside it
      expect(usePreviewPaneStore.getState().tabsByConversation['conv_1'] ?? []).toHaveLength(0)
      const previewBtn = row.querySelector('.pm-dl-preview') as HTMLButtonElement
      expect(previewBtn.textContent).toBe('预览')
      await act(async () => { previewBtn.click(); await flush() })
      expect(usePreviewPaneStore.getState().tabsByConversation['conv_1']?.map((t) => t.path)).toContain('/ws/report.md')
    } finally {
      await mounted.unmount()
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    }
  })

  it('row click calls the REAL openFile — tab registered, workbench flips to 工作区', async () => {
    const mounted = await mount(
      React.createElement(TurnDeliverablesCard, {
        deliverable: collectDeliverables(msgs), conversationId: 'conv_1', workspaceDir: '/ws'
      })
    )
    try {
      const row = mounted.container.querySelector('[data-testid="turn-deliverables-row"]')!
      await act(async () => { ; (row as HTMLElement).click(); await flush() })
      const store = usePreviewPaneStore.getState()
      const tabs = store.tabsByConversation['conv_1'] ?? []
      expect(tabs.map((tb) => tb.path)).toContain('/ws/report.md')
      expect(store.activeByConversation['conv_1']).toBe('/ws/report.md')
      expect(useWorkbenchStore.getState().activeTabByConversation['conv_1']).toBe('workspace')
    } finally {
      await mounted.unmount()
    }
  })
})

describe('Placement — the card mounts above the action toolbar', () => {
  it('a turn-ending assistant text carries the card between its bubble and its 对话工具条', async () => {
    const textSeg: AgentMessage = {
      id: 'm-text', role: 'assistant', createdAt: AT,
      contentBlocks: [{ type: 'text', text: '两份报告已经生成完毕。' }]
    }
    const card = React.createElement(TurnDeliverablesCard, {
      deliverable: collectDeliverables(msgs), conversationId: 'conv_1', workspaceDir: '/ws'
    })
    const mounted = await mount(
      React.createElement(SegmentBlock, {
        seg: { type: 'single', msg: textSeg },
        isLastSegment: true,
        actions: 'full',
        onApproveTool: noop,
        onRejectTool: noop,
        onKillTool: noop,
        aboveActions: card
      })
    )
    try {
      const cardEl = mounted.container.querySelector('[data-testid="turn-deliverables"]')!
      const toolbar = mounted.container.querySelector('[data-testid="knowledge-save"]')!
      // card strictly BEFORE the toolbar in document order (the toolbar's
      // compareDocumentPosition reports PRECEDING for a node before it)
      expect((toolbar.compareDocumentPosition(cardEl) & Node.DOCUMENT_POSITION_PRECEDING) !== 0).toBe(true)
      // …and both live inside the same segment block — the card did not fall
      // out to a sibling slot
      const segment = toolbar.closest('div[id^="chat-msg-"]')
      expect(segment).not.toBeNull()
      expect(segment!.contains(cardEl)).toBe(true)
    } finally {
      await mounted.unmount()
    }
  })
})

describe('TurnDeliverablesCard — 已删除文件不进卡（2027-01-02）', () => {
  const writeMsgs = (base: string, names: string[]): AgentMessage[] => [
    {
      id: 'm-w', role: 'assistant', createdAt: AT,
      contentBlocks: names.map((n, i) => ({
        type: 'tool_use', id: `w${i}`, name: 'write', input: { file_path: `${base}/${n}`, content: 'x' }
      }))
    },
    {
      id: 'm-r', role: 'user', createdAt: AT,
      contentBlocks: names.map((_, i) => ({ type: 'tool_result', tool_use_id: `w${i}`, content: 'ok' }))
    }
  ]
  const stat = { size: 1, birthtime: AT, mtime: AT, isDirectory: false }

  it('rowStatTarget skips unprobeable spellings (relative without workspace / tilde), keeps absolute', () => {
    expect(rowStatTarget('/ws/a.md', '/ws')).toBe('/ws/a.md')
    expect(rowStatTarget('a.md', '/ws')).toBe('/ws/a.md')
    expect(rowStatTarget('a.md', undefined)).toBeNull()
    expect(rowStatTarget('~/a.md', '/ws')).toBeNull()
  })

  it('filters missing rows and updates the header count; all-missing renders no card', async () => {
    const getFileStat = vi.fn(async (p: string) => (p === '/ws-card-keep/alive.md' ? stat : null))
    vi.stubGlobal('electronAPI', { getFileStat })
    const mounted = await mount(
      React.createElement(TurnDeliverablesCard, {
        deliverable: collectDeliverables(writeMsgs('/ws-card-keep', ['alive.md', 'gone.md'])),
        conversationId: 'conv_1',
        workspaceDir: '/ws-card-keep'
      })
    )
    try {
      await act(async () => { await flush() })
      const card = mounted.container.querySelector('[data-testid="turn-deliverables"]')!
      expect(card).not.toBeNull()
      const rows = card.querySelectorAll('[data-testid="turn-deliverables-row"]')
      expect(rows).toHaveLength(1)
      expect(rows[0].textContent).toContain('alive.md')
      expect(card.textContent).not.toContain('gone.md')
    } finally {
      await mounted.unmount()
    }
  })

  it('all rows missing → the card renders nothing at all', async () => {
    vi.stubGlobal('electronAPI', { getFileStat: vi.fn(async () => null) })
    const mounted = await mount(
      React.createElement(TurnDeliverablesCard, {
        deliverable: collectDeliverables(writeMsgs('/ws-card-gone', ['a.md', 'b.md'])),
        conversationId: 'conv_1',
        workspaceDir: '/ws-card-gone'
      })
    )
    try {
      await act(async () => { await flush() })
      expect(mounted.container.querySelector('[data-testid="turn-deliverables"]')).toBeNull()
    } finally {
      await mounted.unmount()
    }
  })

  it('stat rejects → fail-open keeps the row (never hide a deliverable on an IPC hiccup)', async () => {
    vi.stubGlobal('electronAPI', { getFileStat: vi.fn(async () => { throw new Error('ipc down') }) })
    const mounted = await mount(
      React.createElement(TurnDeliverablesCard, {
        deliverable: collectDeliverables(writeMsgs('/ws-card-flaky', ['keep.md'])),
        conversationId: 'conv_1',
        workspaceDir: '/ws-card-flaky'
      })
    )
    try {
      await act(async () => { await flush() })
      const rows = mounted.container.querySelectorAll('[data-testid="turn-deliverables-row"]')
      expect(rows).toHaveLength(1)
      expect(rows[0].textContent).toContain('keep.md')
    } finally {
      await mounted.unmount()
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    }
  })
})

describe('Wiring (source scans — the mount itself is probe territory)', () => {
  const read = (p: string) => require('node:fs').readFileSync(p, 'utf-8')
  const CHAT_VIEW = 'src/renderer/src/components/layout/ChatView.tsx'
  const CHAT_BODY = 'src/renderer/src/components/chat/ChatBody.tsx'
  const WORKBENCH_PANE = 'src/renderer/src/components/workbench/WorkbenchPane.tsx'

  it('ChatView: the derivation eats the FULL messages; the slot and the sibling path both exist', () => {
    const src = read(CHAT_VIEW)
    expect(src).toContain('useDeliverables(conversationId, messages, agentStatus)')
    // per-turn derivation keyed on the FULL message identity — never the
    // render window (head truncation would drop old turns' cards). The
    // workspace rides along so relative inputs canonicalize (one file, one
    // row — the conv_20260925211304 double-row regression).
    expect(src).toContain('collectTurnDeliverables(messages, childDeliverables, { workspaceDir })')
    expect(src).not.toContain('collectTurnDeliverables(renderedSegments')
    // the workbench aggregate is gone — no data flows to the pane
    expect(src).not.toContain('deliverable={deliverables')
    // PLAN-layout-modes: the card map itself lives in ChatBody (the transcript
    // face both hosts — primary card / side dock — render).
    const body = read(CHAT_BODY)
    expect(body).toContain('<TurnDeliverablesCard')
    // the two mount points: the aboveActions slot for text-ending turns, the
    // sibling column wrapper for everything else
    expect(body).toContain('renderSegment(seg, abs, cardInMessage ? card : undefined)')
    // prettier 可能折叠/展开三元后的包裹块——对格式鲁棒。
    expect(body).toMatch(/\{!cardInMessage && card &&/)
  })

  it('WorkbenchPane: the deliverables tab/panel is gone', () => {
    const src = read(WORKBENCH_PANE)
    expect(src).not.toContain('DeliverablesPanel')
    expect(src).not.toContain("'deliverables'")
    // a remembered tab naming the removed tab — or one that IS the
    // primary itself (视图模式) — must not blank the pane; reconcileActiveTab
    // owns that fallback now (PLAN-layout-modes).
    expect(src).toContain('reconcileActiveTab(primary, activeTabOf(s, key))')
  })

  it('ChatView: the live turn card waits for the turn to settle (2026-10-25)', () => {
    // The live turn (the last one while the engine is still working) is
    // suppressed from the card map; the settle predicate is routine-entry's —
    // the same idle/completed/error rule 存为任务 rides. Earlier turns are
    // settled history and must keep rendering, so the gate is per-turn, not a
    // blanket `turnRows` shutdown. PLAN-layout-modes: the predicate computes
    // in ChatView (liveTurn), the per-turn gate renders in ChatBody.
    expect(read(CHAT_VIEW)).toContain('!routineEntryAllowed(agentStatus.status)')
    expect(read(CHAT_BODY)).toContain('turn !== liveTurn && turnPlacement.lastSegmentOfTurn[turn] === abs')
  })
})
