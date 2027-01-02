// @vitest-environment jsdom
// ── ask 卡的直接前导文本段不挂动作行（user 2026-12-30）──
// 「ask user 上方的消息块尾部不应该出现小工具 bar」：提问回合的版式是
// [叙述文本 `__text`][ask 卡 `__ask`]——同一条 assistant 消息被 groupMessages
// 拆成的前后两段。ask_user-only 消息本就不挂动作行（MessageGroup 的 every
// 门），但它的前导文本段一直挂着复制/收藏/分叉那排小图标，正好夹在文本与
// 提问卡之间。SegmentBlock 的 actionsVisible 现在对「紧随其后是 `__ask` 切片」
// 的段熄火；回答之后也不恢复——提问卡不会挪走，答完一题工具条突然冒出来
// 同样奇怪。本文件用真实 SegmentBlock 组合（两宿主同款 nextSeg 接线）钉住：
// 提问回合零工具条、普通收尾文本段工具条照旧（不过度熄火）、答完后依旧不挂。
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SegmentBlock } from '../src/renderer/src/components/chat/SegmentView'
import { groupMessages } from '../src/renderer/src/components/chat/message-segments'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const noop = () => {}
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const text = (t: string): ContentBlock => ({ type: 'text', text: t })
const askUse = (id: string, prompt: string, extra?: Partial<ContentBlock>): ContentBlock =>
  ({ type: 'tool_use', id, name: 'ask_user', input: { prompt }, ...extra }) as ContentBlock
const R = (...p: string[]) => join(__dirname, '..', 'src', 'renderer', 'src', ...p)
const read = (p: string) => readFileSync(p, 'utf8')

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({ matches: false,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })))
  vi.stubGlobal('electronAPI', new Proxy({}, { get: (_, key) => (String(key).startsWith('on') ? () => noop : async () => []) }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

/** The hosts' composition: groupMessages → SegmentBlock with the same nextSeg
 *  wiring ChatView (allSegments[index + 1]) and TranscriptView (segments[i + 1]) use. */
async function mountTranscript(messages: AgentMessage[]) {
  const segs = groupMessages(messages)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      React.createElement(TranslationProvider, { initialLocale: 'zh' },
        ...segs.map((seg, i) => React.createElement(SegmentBlock, {
          key: seg.type === 'single' ? seg.msg.id : `exec-${i}`,
          seg,
          nextSeg: segs[i + 1],
          isLastSegment: i === segs.length - 1,
          onApproveTool: noop,
          onRejectTool: noop,
          onRespondToTool: noop,
        }))),
    )
    await flush()
  })
  return { container, close: async () => {
    await act(async () => { root.unmount(); await flush() })
    container.remove()
  } }
}

const userMsg = (id: string, t: string): AgentMessage =>
  ({ id, role: 'user', createdAt: '2026-12-30T10:00:00Z', contentBlocks: [text(t)] })
const assistantMsg = (id: string, blocks: ContentBlock[]): AgentMessage =>
  ({ id, role: 'assistant', createdAt: '2026-12-30T10:00:05Z', contentBlocks: blocks })

describe('the text segment leading an ask card mounts no action row', () => {
  it('a [narration][ask] turn renders zero toolbars — the ask card is the turn outlet', async () => {
    const m = await mountTranscript([
      userMsg('m1', '帮我部署一下'),
      assistantMsg('m2', [text('部署前需要确认目标环境。'), askUse('tu1', '发到哪个环境？')]),
    ])
    try {
      // The narration and the ask card are both on screen…
      expect(m.container.textContent).toContain('部署前需要确认目标环境。')
      expect(m.container.textContent).toContain('发到哪个环境？')
      // …and neither the `__text` lead nor the `__ask` slice mounts a toolbar.
      expect(m.container.querySelectorAll('.pm-msg-actions').length).toBe(0)
    } finally { await m.close() }
  })

  it('stays hidden after the question is answered (a toolbar must not pop in)', async () => {
    const m = await mountTranscript([
      userMsg('m1', '帮我部署一下'),
      assistantMsg('m2', [text('部署前需要确认目标环境。'), askUse('tu1', '发到哪个环境？', { status: 'completed', output: '生产' })]),
    ])
    try {
      expect(m.container.textContent).toContain('生产')
      expect(m.container.querySelectorAll('.pm-msg-actions').length).toBe(0)
    } finally { await m.close() }
  })

  it('a settled text-only tail keeps its toolbar (the rule must not over-suppress)', async () => {
    const m = await mountTranscript([
      userMsg('m1', '打个招呼'),
      assistantMsg('m2', [text('你好，有什么可以帮你？')]),
    ])
    try {
      expect(m.container.querySelectorAll('.pm-msg-actions').length).toBe(1)
    } finally { await m.close() }
  })
})

describe('wiring', () => {
  it('SegmentBlock gates the action row on the `__ask` slice following the segment', () => {
    const src = read(R('components', 'chat', 'SegmentView.tsx'))
    expect(src).toContain("nextSeg.msg.id.endsWith('__ask')")
    // The original execution-tail rule stays in the same expression (the
    // extension-transcript parity scan in extension-execution-segment.test.ts
    // pins this exact substring).
    expect(src).toContain("nextSeg?.type !== 'execution'")
  })

  it('groupMessages still mints the `__ask` suffix the gate reads', () => {
    const segs = groupMessages([assistantMsg('m9', [text('前言。'), askUse('tu9', 'Q？')])])
    const ids = segs.map((s) => (s.type === 'single' ? s.msg.id : ''))
    expect(ids).toContain('m9__text')
    expect(ids).toContain('m9__ask')
  })
})
