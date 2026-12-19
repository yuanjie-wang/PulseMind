// @vitest-environment jsdom
// 深度思考行的状态图标（2026-12-15 用户报告「明明还在输出，看上去是打勾的
// 完成态」）。ThinkingBlockView 的 `streaming` prop 决定行头 glyph：转圈（直播
// 接收中）↔ 绿勾（已落定）——但它从初始提交起就没被 MessageGroup 接过线，
// 恒为 undefined，行头因此恒打绿勾：直播切片 'streaming-think' 的思考还在增长，
// 行却读作完成；行内预览也走已落定形态而不是活的尾巴。
//
// 钉子：直播切片（msg.id === 'streaming-think'）必须转圈 + 尾巴预览；提交后的
// `__think` 切片打勾 + 头部预览。判定与同组工具卡的 receiving
// （msg.id === 'streaming-exec'）同源。
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SegmentBlock } from '../src/renderer/src/components/chat/SegmentView'
import { buildSegments, getSegmentKey, type Segment } from '../src/renderer/src/components/chat/message-segments'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const noop = () => {}
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const R = (...p: string[]) => join(__dirname, '..', 'src', 'renderer', 'src', ...p)
const read = (p: string) => readFileSync(p, 'utf8')

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({ matches: false,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })))
  vi.stubGlobal('electronAPI', new Proxy({}, { get: (_, key) => (String(key).startsWith('on') ? () => noop : async () => []) }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const userMsg: AgentMessage = { role: 'user', id: 'm1', createdAt: '2026-12-15T00:00:00.000Z', contentBlocks: [{ type: 'text', text: '继续' }] }
const thinkBlock = (text: string): ContentBlock => ({ type: 'thinking', thinking: text })

/** The production composition: buildSegments → SegmentBlock → ExecutionSegment
 *  → MessageGroup → ThinkingBlockView. */
function Host({ segs }: { segs: Segment[] }): React.ReactElement {
  return React.createElement(TranslationProvider, { initialLocale: 'zh' },
    ...segs.map((seg, i) => React.createElement(SegmentBlock, {
      key: getSegmentKey(seg), seg, isLastSegment: i === segs.length - 1, isRequesting: true,
      onApproveTool: noop, onRejectTool: noop, onKillTool: noop, onRespondToTool: noop,
    })))
}

async function mount(segs: Segment[]) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => { root.render(React.createElement(Host, { segs })); await flush() })
  // 思考行住在展开体里（CollapseBody open=expanded，默认折叠）：点开段头
  await act(async () => {
    container.querySelector<HTMLElement>('[data-segment-head]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
  })
  return { container, close: async () => {
    await act(async () => { root.unmount(); await flush() })
    container.remove()
  } }
}

const head = (container: HTMLElement): HTMLElement => {
  const el = container.querySelector('[data-thinking-head]')
  expect(el, 'the thinking row head').not.toBeNull()
  return el as HTMLElement
}

describe('the thinking row glyph follows the slice state', () => {
  it('the live streaming-think slice spins (never the settled check)', async () => {
    const segs = buildSegments({
      messages: [userMsg],
      isStreaming: true,
      streamingBlocks: [thinkBlock('还'.repeat(120))],
      cached: [],
      streamingToolAccum: new Map(),
    })
    const live = segs.find((s) => s.type === 'execution')
    expect(live).toBeDefined()
    const m = await mount(segs)
    try {
      const h = head(m.container)
      expect(h.querySelector('.anticon-loading'), 'live row must spin').not.toBeNull()
      expect(h.querySelector('.anticon-check'), 'live row must NOT show the settled check').toBeNull()
      // 直播预览是活的尾巴（组件文档：tail 是「流还活着」的信号），不是行数
      expect(h.textContent).toMatch(/\(\d+ chars\)/)
    } finally { await m.close() }
  })

  it('the committed __think slice shows the settled check', async () => {
    const settled: AgentMessage = { role: 'assistant', id: 'm2', createdAt: '2026-12-15T00:00:01.000Z', contentBlocks: [thinkBlock('想完了')] }
    const segs = buildSegments({
      messages: [userMsg, settled],
      isStreaming: false,
      streamingBlocks: [],
      cached: [],
      streamingToolAccum: new Map(),
    })
    const m = await mount(segs)
    try {
      const h = head(m.container)
      expect(h.querySelector('.anticon-check'), 'settled row shows the check').not.toBeNull()
      expect(h.querySelector('.anticon-loading')).toBeNull()
      // 已落定预览是头部 + 行数形态，不是尾巴
      expect(h.textContent).not.toContain('(chars)')
    } finally { await m.close() }
  })

  it('the streaming prop stays wired to the live slice id (source scan)', () => {
    // 与同组工具卡的 receiving={msg.id === 'streaming-exec'} 同源判定；prop 再度
    // 缺席（回到 994596d 起的恒 undefined 形态）时这里红。
    expect(read(R('components', 'chat', 'MessageGroup.tsx'))).toContain("streaming={msg.id === 'streaming-think'}")
  })
})
