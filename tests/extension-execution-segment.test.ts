// @vitest-environment jsdom
// ── 面板版 ExecutionSegment（桌面 components/chat/ExecutionSegment 镜像）──
//
// 2026-12-18 user:「需要桌面端一样的executionSegment」。面板此前是扁平渲染
// （每条 thinking / tool_use 各自一行），桌面早已把 tool_use ↔ tool_result
// 周期（含 thinking）折成一条可折叠执行段，组头承担直播状态与活动叙事。
//
// 本文件钉三层：
//   ① 组件真渲染（jsdom）：完成态/纯思考/直播思考尾巴/直播工具/待批准身份条，
//      以及点击、键盘、折叠体卸载与按钮回调；
//   ② 分组接线与 tsconfig 白名单（共享 message-segments 是唯一分组真源）；
//   ③ 样式契约（组头度量、只淡入不位移的尾巴、reduced-motion、focus 环）。

import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ExecutionSegment } from '../src/extension/ui/ExecutionSegment'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const REPO = process.cwd()
const read = (...p: string[]): string => readFileSync(join(REPO, ...p), 'utf-8')
const TRANSCRIPT = read('src', 'extension', 'ui', 'Transcript.tsx')
const SEGMENT = read('src', 'extension', 'ui', 'ExecutionSegment.tsx')
const STYLES = read('src', 'extension', 'ui', 'styles.css')
const TSCONFIG_EXT = read('tsconfig.extension.json')

type Msg = Parameters<typeof ExecutionSegment>[0]['messages'][number]

const assistant = (id: string, contentBlocks: unknown[]): Msg =>
  ({ id, role: 'assistant', createdAt: '', contentBlocks } as unknown as Msg)
const user = (id: string, contentBlocks: unknown[]): Msg =>
  ({ id, role: 'user', createdAt: '', contentBlocks } as unknown as Msg)

function renderMessage(message: Msg): React.ReactNode {
  return React.createElement('div', { 'data-test-msg': message.id }, `msg:${message.id}`)
}

describe('ExecutionSegment rendered (panel parity)', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot> | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })
  afterEach(async () => {
    if (root) await act(async () => { root!.unmount() })
    root = null
    container.remove()
  })

  const mount = async (props: Partial<React.ComponentProps<typeof ExecutionSegment>> & { messages: Msg[] }): Promise<void> => {
    const all = {
      isLastSegment: false,
      isRequesting: false,
      awaitingApproval: false,
      onApprovalResponse: () => {},
      renderMessage,
      ...props,
    }
    root = createRoot(container)
    await act(async () => { root!.render(React.createElement(ExecutionSegment, all)) })
  }
  const head = (): HTMLElement => container.querySelector('[data-segment-head]') as HTMLElement
  const display = (): string => container.querySelector('[data-segment-display]')?.textContent ?? ''

  it('settled tools: check + activity narrative with edit-diff badge, collapsed by default', async () => {
    await mount({
      messages: [
        assistant('m__exec', [
          { type: 'tool_use', id: 'e1', name: 'edit', status: 'completed', input: { file_path: 'a.ts', old_str: 'a\nb', new_str: 'a\nc' } },
          { type: 'tool_use', id: 'x1', name: 'exec', status: 'completed', input: { command: 'npm test' } },
          { type: 'tool_use', id: 'r1', name: 'page_click', status: 'rejected', input: { index: 1 } },
        ]),
        user('result', [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok', is_error: false }]),
      ],
    })
    expect(display()).toBe('已完成 · 修改 1 个文件（+1/−1） · 运行 1 条命令 · 拒绝 1 次')
    expect(container.querySelector('[data-segment-check]')).not.toBeNull()
    expect(container.querySelector('[data-segment-spinner]')).toBeNull()
    expect(container.querySelector('.pm-segment-body')).toBeNull()
    expect(head().getAttribute('role')).toBe('button')
    expect(head().getAttribute('tabindex')).toBe('0')
    expect(head().getAttribute('aria-expanded')).toBe('false')
  })

  it('a failed edit result is not counted as a modified file or a diff', async () => {
    await mount({
      messages: [
        assistant('m__exec', [
          { type: 'tool_use', id: 'e1', name: 'edit', status: 'completed', input: { file_path: 'a.ts', old_str: 'a', new_str: 'b' } },
        ]),
        user('result', [{ type: 'tool_result', tool_use_id: 'e1', content: 'refused', is_error: true }]),
      ],
    })
    // No successful family count falls back to the call count.
    expect(display()).toBe('已完成 · 工具调用1次')
  })

  it('pure thinking: settled check + 已完成 · 深度思考N次', async () => {
    await mount({
      messages: [
        assistant('m__think', [
          { type: 'thinking', thinking: '先读页面' },
          { type: 'redacted_thinking', data: 'x' },
        ]),
      ],
    })
    expect(display()).toBe('已完成 · 深度思考2次')
    expect(container.querySelector('[data-segment-check]')).not.toBeNull()
    expect(container.querySelector('[data-segment-spinner]')).toBeNull()
  })

  it('click and keyboard toggle the collapse body; open rotates the caret and renders messages', async () => {
    await mount({
      messages: [assistant('m__exec', [{ type: 'tool_use', id: 't1', name: 'exec', status: 'completed', input: {} }])],
    })
    await act(async () => { head().click() })
    expect(head().getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('.pm-segment-body')).not.toBeNull()
    expect(container.querySelector('.pm-segment-caret')?.classList.contains('pm-segment-caret-open')).toBe(true)
    expect(container.querySelector('[data-test-msg="m__exec"]')).not.toBeNull()

    await act(async () => {
      head().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(head().getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.pm-segment-body')).toBeNull()

    await act(async () => {
      head().dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    })
    expect(container.querySelector('.pm-segment-body')).not.toBeNull()
  })

  it('held segment: amber 待批准 header with spinner, identity strip, callbacks without expanding', async () => {
    const decisions: Array<[string, boolean]> = []
    await mount({
      messages: [
        assistant('m__exec', [
          { type: 'tool_use', id: 't9', name: 'page_input', status: 'pending', input: { index: 4, text: '张三', description: '填写姓名' } },
        ]),
      ],
      isLastSegment: true,
      isRequesting: true,
      awaitingApproval: true,
      onApprovalResponse: (id, approved) => decisions.push([id, approved]),
    })
    expect(display()).toBe('待批准')
    expect(container.querySelector('.pm-segment-display')?.classList.contains('pm-segment-display-held')).toBe(true)
    expect(container.querySelector('[data-segment-spinner]')).not.toBeNull()
    expect(container.querySelector('[data-segment-check]')).toBeNull()
    expect(container.querySelector('.pm-segment-body')).toBeNull()

    const strip = container.querySelector('.pm-approve-area-identity')
    expect(strip).not.toBeNull()
    expect(strip?.querySelector('.pm-approve-name')?.textContent).toBe('填写输入框')
    expect(strip?.querySelector('.pm-approve-summary')?.textContent).toBe('index=4')
    expect(strip?.querySelector('.pm-approve-summary')?.getAttribute('title')).toBe('填写姓名')
    const buttons = [...(strip?.querySelectorAll('.pm-approve-btn') ?? [])]
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['跳过', '运行'])

    // trustedOnly requires a real user gesture; jsdom's synthetic click is
    // untrusted (Event.isTrusted is non-configurable), so drive the React
    // onClick handler with a native-event shape carrying isTrusted: true.
    const trustedClick = (el: Element): void => {
      const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))
      const onClick = key ? (el as unknown as Record<string, { onClick?: (e: unknown) => void }>)[key]?.onClick : undefined
      onClick?.({ nativeEvent: { isTrusted: true }, stopPropagation: () => {}, preventDefault: () => {} })
    }
    await act(async () => { trustedClick(buttons[1]) })
    // The decision is delivered and the segment stays shut (no accidental expand).
    expect(decisions).toEqual([['t9', true]])
    expect(head().getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('.pm-segment-body')).toBeNull()

    await act(async () => { trustedClick(buttons[0]) })
    expect(decisions).toEqual([['t9', true], ['t9', false]])

    // Expanding hands the decision down to the message body (inner tool card);
    // the outer identity strip must be gone, never stacked with the card's pair.
    await act(async () => { head().click() })
    expect(container.querySelector('.pm-segment-approval')).toBeNull()
    expect(container.querySelector('.pm-approve-area')).toBeNull()
    expect(container.querySelector('[data-test-msg="m__exec"]')).not.toBeNull()
  })

  it('pending call before the hold: 开始执行 + spinner', async () => {
    await mount({
      messages: [assistant('m__exec', [{ type: 'tool_use', id: 't1', name: 'page_click', status: 'pending', input: { index: 1 } }])],
      isLastSegment: true,
      isRequesting: true,
      awaitingApproval: false,
    })
    expect(display()).toBe('开始执行')
    expect(container.querySelector('[data-segment-spinner]')).not.toBeNull()
    expect(container.querySelector('.pm-approve-area')).toBeNull()
  })

  it('live reasoning: stable 深度思考 label + rotating tail, spinner, no display row', async () => {
    const thinking = '一二三四五六七八九十'.repeat(5)
    await mount({
      messages: [
        user('u', [{ type: 'text', text: '总结这个页面' }]),
        assistant('streaming-think', [{ type: 'thinking', thinking }]),
      ],
      isLastSegment: true,
      isRequesting: true,
      isReceiving: true,
    })
    expect(container.querySelector('.pm-segment-thinking-label')?.textContent).toBe('深度思考')
    expect(container.querySelector('[data-segment-tail]')?.textContent).toBe(`…${thinking.slice(-40)} (${thinking.length} chars)`)
    expect(container.querySelector('[data-segment-display]')).toBeNull()
    expect(container.querySelector('[data-segment-spinner]')).not.toBeNull()
    expect(container.querySelector('[data-segment-check]')).toBeNull()
  })

  it('live tool call: 读取文件 指令生成中...', async () => {
    await mount({
      messages: [
        assistant('streaming-exec', [
          { type: 'tool_use', id: 't1', name: 'read', status: 'running', input: { file_path: 'a.ts' }, output: 'reading…' },
        ]),
      ],
      isLastSegment: true,
      isRequesting: true,
      isReceiving: true,
    })
    expect(display()).toBe('读取文件 指令生成中...')
    expect(container.querySelector('[data-segment-spinner]')).not.toBeNull()
  })
})

describe('ExecutionSegment wiring and styling contracts', () => {
  it('Transcript groups through the shared desktop module and renders ExecutionSegment', () => {
    expect(TRANSCRIPT).toContain("from '../../renderer/src/components/chat/message-segments'")
    expect(TRANSCRIPT).toContain('buildSegments({')
    expect(TRANSCRIPT).toContain('createLiveKeys()')
    expect(TRANSCRIPT).toContain('getSegmentKey(seg)')
    expect(TRANSCRIPT).toContain('stripMessageIdSuffix(seg.msg.id)')
    expect(TRANSCRIPT).toContain("from './ExecutionSegment'")
    expect(TRANSCRIPT).toContain('isReceiving={seg.msgs.some(isLiveSlice)}')
    expect(TRANSCRIPT).toContain('awaitingApproval={handlers.awaitingApproval}')
    // Desktop SegmentBlock actionsVisible: assistant text before an execution
    // segment carries no action row; the busy tail also stays bare.
    expect(TRANSCRIPT).toContain("nextSeg?.type !== 'execution'")
    expect(TRANSCRIPT).toContain('busy && i === busyTailAssistantIdx')
    // No leftover flat streaming renderer.
    expect(TRANSCRIPT).not.toContain('StreamingBlocks')
    expect(TRANSCRIPT).not.toContain('actionRowIds')
  })

  it('message-segments.ts is on the extension tsconfig allowlist', () => {
    expect(TSCONFIG_EXT).toContain('src/renderer/src/components/chat/message-segments.ts')
  })

  it('ExecutionSegment mirrors the desktop state derivation without antd', () => {
    expect(SEGMENT).toContain("from '../../shared/tool-display/edit-diff'")
    expect(SEGMENT).toContain('summarizeEditChanges(')
    expect(SEGMENT).toContain('toolDisplayName(')
    expect(SEGMENT).toContain('toolDetailSummary(')
    expect(SEGMENT).toContain('LIVE_TAIL_ROTATE_MS = 700')
    expect(SEGMENT).toContain('key={rotatingTail}')
    expect(SEGMENT).toContain("pm-approve-area pm-approve-area-identity")
    expect(SEGMENT).toContain('role="button"')
    expect(SEGMENT).toContain('aria-expanded={expanded}')
    expect(SEGMENT).toContain("e.key === 'Enter' || e.key === ' '")
    expect(SEGMENT).toContain('pm-segment-body')
    expect(SEGMENT).not.toMatch(/from 'antd'|@ant-design\/icons/)
  })

  it('segment styles keep desktop metrics, opacity-only fade, reduced motion and focus ring', () => {
    expect(STYLES).toContain('.pm-segment {')
    expect(STYLES).toMatch(/\.pm-segment \{[\s\S]*?margin: 8px 0;[\s\S]*?border-radius: 8px;/)
    expect(STYLES).toMatch(/\.pm-segment-head \{[\s\S]*?height: 34px;[\s\S]*?padding: 0 10px;/)
    expect(STYLES).toContain('.pm-segment-spinner')
    expect(STYLES).toContain('border-top-color: var(--pm-ink)')
    expect(STYLES).toContain('animation: pm-spin 1s linear infinite')
    expect(STYLES).toContain('.pm-segment-check')
    expect(STYLES).toContain('.pm-segment-display-held')
    expect(STYLES).toMatch(/\.pm-segment-display-held \{[\s\S]*?color: var\(--pm-warn\);[\s\S]*?font-weight: 500;/)
    expect(STYLES).toContain('transform: rotate(90deg)')
    expect(STYLES).toContain('.pm-segment-body {')
    expect(STYLES).toContain('border: 1px solid var(--pm-border-soft)')
    expect(STYLES).toContain('transition: grid-template-rows 0.22s ease')
    expect(STYLES).toContain('@starting-style')
    // Live tail fade is opacity-only: desktop 2026-12-01 removed the slide.
    const fadeStart = STYLES.indexOf('@keyframes pm-fade-in')
    const fade = STYLES.slice(fadeStart, STYLES.indexOf('.pm-segment {', fadeStart))
    expect(fade).toContain('opacity: 0')
    expect(fade).toContain('opacity: 1')
    expect(fade).not.toContain('transform')
    // Identity strip carries the tool row; reduced-motion + focus-visible covered.
    expect(STYLES).toContain('.pm-approve-row-identity')
    expect(STYLES).toContain('.pm-approve-name')
    expect(STYLES).toContain('.pm-approve-summary')
    expect(STYLES).toContain('.pm-segment-head:focus-visible')
    const reduced = STYLES.slice(STYLES.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(reduced).toContain('.pm-segment-spinner')
    expect(reduced).toContain('.pm-segment-display')
    expect(reduced).toContain('.pm-segment-tail')
    expect(reduced).toContain('.pm-collapse')
  })
})
