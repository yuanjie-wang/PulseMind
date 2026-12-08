// @vitest-environment jsdom
// The streaming tail (2026-10-26, restructured 2026-11-21): the live text
// renders through x-markdown's streaming mode (hasNextChunk holds unclosed
// tokens back, enableAnimation fades in each refresh's new text). ALL cursors
// are retired now — the in-text caret on 2026-11-21 (渐变流式期间不要光标),
// the foot StreamingCursor family on 2026-12-08 (user「几个助手的对话转写区
// 的风格和主对话区不一致了」：运行指示收口为 TranscriptView 的 turnIndicator
// 单源配方，「执行中，已运行 X」行 + 渐变文本本身；StreamingCursor/
// StreamingCaret/hasLiveTextTail 组件删除，负扫钉死不长回来)。本文件留下的
// 是与光标无关的流式行为不变量：渐变淡入、hasNextChunk 的回吐、tool-call
// flush（执行卡挂载的那一拍句子必须完整）。createElement, not JSX — vitest
// here runs plain .ts through esbuild.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SegmentBlock } from '../src/renderer/src/components/chat/SegmentView'
import { buildSegments, getSegmentKey, type Segment } from '../src/renderer/src/components/chat/message-segments'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import type { ContentBlock } from '../src/renderer/src/types/agent'

const noop = () => {}
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const text = (t: string): ContentBlock => ({ type: 'text', text: t })
const thinking = (t: string): ContentBlock => ({ type: 'thinking', thinking: t })
const toolUse = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'read', input: { file_path: 'x.ts' } })
const R = (...p: string[]) => join(__dirname, '..', 'src', 'renderer', 'src', ...p)
const read = (p: string) => readFileSync(p, 'utf8')

// The stream throttle (150ms) freezes the shown snapshot between renders; the
// harness drives performance.now so every render lands past the interval.
let clock = 0

beforeEach(() => {
  clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({ matches: false,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })))
  vi.stubGlobal('electronAPI', new Proxy({}, { get: (_, key) => (String(key).startsWith('on') ? () => noop : async () => []) }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

/** The hosts' composition, reduced to what the streaming rules need: the
 *  segments buildSegments derives from the live blocks. No foot slot of any
 *  kind — the run indicator lives in TranscriptView's turnIndicator, and this
 *  harness is the place that proves the SEGMENT layer needs nothing else. */
function Host({ blocks, isRequesting }: { blocks: ContentBlock[]; isRequesting: boolean }): React.ReactElement {
  const segs: Segment[] = buildSegments({ messages: [], isStreaming: isRequesting, streamingBlocks: blocks, cached: [], streamingToolAccum: new Map() })
  return React.createElement(TranslationProvider, { initialLocale: 'zh' },
    ...segs.map((seg, i) => React.createElement(SegmentBlock, {
      key: getSegmentKey(seg), seg, isLastSegment: i === segs.length - 1, isRequesting,
      onApproveTool: noop, onRejectTool: noop,
    })))
}

async function mount(blocks: ContentBlock[], isRequesting = true) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const render = async (next: ContentBlock[], req = isRequesting) => {
    clock += 1000
    await act(async () => { root.render(React.createElement(Host, { blocks: next, isRequesting: req })); await flush() })
  }
  await render(blocks)
  return { container, render, close: async () => {
    await act(async () => { root.unmount(); await flush() })
    container.remove()
  } }
}

describe('the streaming markdown body', () => {
  it('the streamed markdown fades its text in (x-markdown enableAnimation)', async () => {
    const m = await mount([text('fade me')])
    try {
      const animated = [...m.container.querySelectorAll('.x-markdown p span')]
        .filter((el) => (el as HTMLElement).style.animation.includes('x-markdown-fade-in'))
      expect(animated.length).toBeGreaterThan(0)
    } finally { await m.close() }
  })

  // hasNextChunk's hold-back must cost nothing visible on plain prose — only
  // an unclosed token waits, and only until it closes.
  it('plain text shows at once; an unclosed ** is held back until it closes', async () => {
    const m = await mount([text('Hello wor')])
    try {
      const p = () => m.container.querySelector('.x-markdown p')?.textContent ?? ''
      expect(p()).toContain('Hello wor')
      await m.render([text('Hello world, **bo')])
      expect(p()).toContain('Hello world, ')
      expect(p()).not.toContain('**')
      expect(p()).not.toContain('bo')
      await m.render([text('Hello world, **bold** done')])
      expect(m.container.querySelector('.x-markdown strong')?.textContent).toBe('bold')
      expect(p()).toContain('done')
    } finally { await m.close() }
  })
})

// The tool-call flush (2026-10-28 report): within one round the model narrates
// text, then streams a tool_use. The execution segment (tool card) mounts on
// the first tick that carries the block — which can land INSIDE the parse
// throttle's 150ms interval — and the sentence above it must be COMPLETE in
// that same render, not one interval behind. buildSegments stamps the round's
// tool_use presence as `live.toolsStarted` on the tail segment; AssistantMarkdown
// force-feeds its throttle with it.
describe('tool-call flush signal', () => {
  it('buildSegments stamps toolsStarted from the round\'s tool_use presence', () => {
    const build = (blocks: ContentBlock[]): Segment[] =>
      buildSegments({ messages: [], isStreaming: true, streamingBlocks: blocks, cached: [], streamingToolAccum: new Map() })
    const textOnly = build([text('narration')])
    expect(textOnly[textOnly.length - 1]).toMatchObject({ type: 'single', live: { toolsStarted: false } })
    const withTool = build([text('narration'), toolUse('tu_1')])
    const streamingSeg = withTool.find((s) => s.type === 'single' && s.live !== undefined)
    expect(streamingSeg).toMatchObject({ type: 'single', live: { toolsStarted: true } })
    // thinking + tool, no text: no live tail exists to stamp
    expect(build([thinking('…'), toolUse('tu_2')]).some((s) => s.type === 'single' && s.live !== undefined)).toBe(false)
  })

  it('the tick that mounts the tool card renders the sentence complete, even inside the throttle interval', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const render = async (blocks: ContentBlock[]) => {
      await act(async () => { root.render(React.createElement(Host, { blocks, isRequesting: true })); await flush() })
    }
    try {
      clock = 0
      await render([text('Reading the config fi')])
      const p = () => container.querySelector('.x-markdown p')?.textContent ?? ''
      expect(p()).toContain('Reading the config fi')
      // Next tick at t=100 — INSIDE the 150ms interval. The old shape froze
      // the sentence tail here while the card rendered below it; the flush
      // must show the full sentence in the very render that mounts the card.
      clock = 100
      await render([text('Reading the config file done.'), toolUse('tu_1')])
      expect(p()).toContain('Reading the config file done.')
      // and the execution segment is on screen below the completed sentence
      expect(container.querySelector('[data-segment-head]')).not.toBeNull()
    } finally {
      await act(async () => { root.unmount(); await flush() })
      container.remove()
    }
  })
})

// The two production hosts compose the rule the harness above reproduces.
describe('wiring', () => {
  it('every cursor is retired — turnIndicator is the run indicator everywhere', () => {
    // 2026-11-21 user ruling: 聊天脚部光标退役，「本回合已运行 X」徽章就是
    // 会话进行中的指示。2026-12-08 user ruling: TranscriptView 侧的 foot
    // 光标家族同刀退役（工具 studio / 表单助手 / 例行转写 / 下钻全部由
    // turnIndicator 单源配方给「执行中，已运行 X」行）。负扫钉死不长回来。
    const body = read(R('components', 'chat', 'ChatBody.tsx'))
    expect(body).not.toContain('<StreamingCursor')
    expect(body).toContain('data-pm-turn-elapsed')
    const tv = read(R('components', 'chat', 'TranscriptView.tsx'))
    expect(tv).not.toContain('StreamingCursor')
    expect(tv).not.toContain('showCursor')
    expect(tv).toContain('<TurnElapsedLine')
  })

  it('the cursor component family is gone from the tree', () => {
    const exists = (p: string[]): boolean => { try { return readFileSync(join(__dirname, '..', ...p), 'utf8').length > 0 } catch { return false } }
    expect(exists(['src', 'renderer', 'src', 'components', 'chat', 'StreamingCursor.tsx'])).toBe(false)
    expect(exists(['src', 'renderer', 'src', 'components', 'chat', 'StreamingCaret.tsx'])).toBe(false)
    // 闸门函数随之退役（唯一消费者就是光标门）
    expect(read(R('components', 'chat', 'message-segments.ts'))).not.toContain('hasLiveTextTail')
    expect(read(R('components', 'chat', 'message-segments.ts'))).not.toContain('lastLiveTextIndex')
  })

  it('the live tail renders through x-markdown streaming mode with NO tail caret', () => {
    // 2026-11-13 step 2: the streaming config lives in the shared body now —
    // SegmentView no longer owns a streaming path of its own. 2026-11-21: the
    // in-text caret is retired — negative scans pin that no `tail` component
    // (and no StreamingCaret) can come back through this file.
    const src = read(R('components', 'chat', 'assistant-markdown.tsx'))
    expect(src).toContain('hasNextChunk: true, enableAnimation: true')
    expect(src).toContain('streaming={STREAMING_MD}')
    expect(src).not.toContain('STREAMING_MD_TAIL')
    expect(src).not.toContain("tail: { component:")
    expect(src).not.toContain('StreamingCaret')
    expect(src).toContain('a.shown === b.shown && a.streaming === b.streaming')
  })

  it('the tool-call flush rides buildSegments into the throttle feed', () => {
    expect(read(R('components', 'chat', 'message-segments.ts'))).toContain('toolsStarted: toolBlocks.length > 0')
    // `live` carries the signal across the boundary (2026-11-13 step 2):
    // buildSegments → SegmentView → MessageGroup → AssistantMarkdown.
    expect(read(R('components', 'chat', 'SegmentView.tsx'))).toContain('live={seg.live}')
    const body = read(R('components', 'chat', 'assistant-markdown.tsx'))
    expect(body).toContain('throttleRef.current.feed(text, performance.now(), live.toolsStarted === true)')
    // The tail pick (`lastLiveTextIndex` at the MessageGroup call site) is
    // retired with the in-text caret (2026-11-21) — pinned gone.
    expect(read(R('components', 'chat', 'MessageGroup.tsx'))).not.toContain('lastLiveTextIndex')
  })
})
