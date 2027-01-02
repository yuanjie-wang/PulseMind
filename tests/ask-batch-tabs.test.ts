// @vitest-environment jsdom
// ── AskUserBatchCard pager + pending-ask visibility gate (2026-12-30) ───
// createElement, not JSX — vitest here runs plain .ts through esbuild (see
// the include glob), so JSX does not parse. Mount pattern mirrors
// ui-surface-render.test.ts (TranslationProvider + createRoot + act + flush).
//
// Pinned here: with 2+ unsettled questions a light ‹ x/y › pager sits in the
// header (second ruling the same day: the tab-chip strip felt heavy) and the
// user answers them in ANY order; answering falls back to the first unsettled
// question (auto-advance survives); the pager disappears once a single
// question remains and on an all-settled history card; in-progress
// multi-select picks and custom input survive pager switches via the
// controlled channel; a streaming first question no longer blocks answering a
// ready later one; the 350ms post-answer click lock still swallows the
// double-click bleed; and the unsettled card carries `data-ask-pending` — the
// hook ChatView's IntersectionObserver visibility gate watches.

import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AskUserBatchCard } from '../src/renderer/src/components/terminal/CommandCard'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import type { ToolUseBlock } from '../src/shared/types/agent'

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
// The card swallows clicks for 350ms after each answer (double-click bleed
// guard) — wait it out like a real user, exactly as probe-chat-ask-user does.
const settle = () => new Promise((r) => setTimeout(r, 400))

const ask = (id: string, prompt: string, choices: string, extra: Record<string, unknown> = {}): ToolUseBlock =>
  ({ type: 'tool_use', id, name: 'ask_user', status: 'running', input: { prompt, choices, ...extra } }) as ToolUseBlock

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({ matches: false,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })))
})
afterEach(() => { vi.unstubAllGlobals() })

interface Mounted { root: Root; container: HTMLElement; unmount: () => Promise<void> }

async function mount(blocks: ToolUseBlock[], onToolResponse?: (id: string, response: string) => void): Promise<Mounted> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(TranslationProvider, { initialLocale: 'zh' },
      React.createElement(AskUserBatchCard, { blocks, onToolResponse })))
    await flush()
  })
  return {
    root,
    container,
    unmount: async () => { await act(async () => { root.unmount(); await flush() }); container.remove() },
  }
}

const click = async (el: Element): Promise<void> => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await flush()
  })
}

const rowTexts = (container: HTMLElement): string[] =>
  Array.from(container.querySelectorAll('.pm-ask-row')).map((r) => r.textContent || '')

describe('AskUserBatchCard pager (问题切换)', () => {
  it('renders a ‹ x/y › pager over unsettled questions, switches freely, answers in any order', async () => {
    const responded: Array<[string, string]> = []
    const blocks = [
      ask('q1', '先发哪个环境？', '生产, 预发'),
      ask('q2', '要不要打 tag？', '要, 不要'),
      ask('q3', '用哪个分支？', 'main, dev'),
    ]
    const m = await mount(blocks, (id, r) => responded.push([id, r]))

    // Default pane = first unsettled question; the card carries the pending
    // hook the visibility gate watches.
    expect(m.container.querySelector('[data-ask-batch]')?.hasAttribute('data-ask-pending')).toBe(true)
    expect(m.container.querySelector('[data-ask-prev]')?.hasAttribute('disabled')).toBe(true)
    expect(m.container.querySelector('[data-ask-next]')?.hasAttribute('disabled')).toBe(false)
    expect(rowTexts(m.container)).toEqual(['生产', '预发'])
    expect(m.container.textContent).toContain('第 1/3 题')

    // Step forward twice → third question's rows.
    await click(m.container.querySelector('[data-ask-next]')!)
    expect(rowTexts(m.container)).toEqual(['要', '不要'])
    expect(m.container.textContent).toContain('第 2/3 题')
    await click(m.container.querySelector('[data-ask-next]')!)
    expect(rowTexts(m.container)).toEqual(['main', 'dev'])
    expect(m.container.textContent).toContain('第 3/3 题')
    expect(m.container.querySelector('[data-ask-next]')?.hasAttribute('disabled')).toBe(true)
    expect(m.container.querySelector('[data-ask-prev]')?.hasAttribute('disabled')).toBe(false)
    // Step back once → second question again.
    await click(m.container.querySelector('[data-ask-prev]')!)
    expect(rowTexts(m.container)).toEqual(['要', '不要'])
    expect(m.container.textContent).toContain('第 2/3 题')

    // Jump forward and answer the third question out of order.
    await click(m.container.querySelector('[data-ask-next]')!)
    await click(m.container.querySelectorAll('.pm-ask-row')[0]!)
    expect(responded).toEqual([['q3', 'main']])
    // Q3 collapses to a summary line and the pane falls back to the FIRST
    // unsettled question (auto-advance survives); the pager survives too
    // (two questions are still unsettled).
    expect(m.container.textContent).toContain('已选择：main')
    expect(rowTexts(m.container)).toEqual(['生产', '预发'])
    expect(m.container.textContent).toContain('第 1/3 题')
    expect(m.container.querySelector('[data-ask-prev]')).toBeTruthy()

    // Answer Q1 → a single unsettled question remains → pager gone (the plain
    // badge stays), same shape as a single-question card.
    await settle()
    await click(m.container.querySelectorAll('.pm-ask-row')[0]!)
    expect(responded).toEqual([['q3', 'main'], ['q1', '生产']])
    expect(m.container.querySelector('[data-ask-prev]')).toBeNull()
    expect(m.container.querySelector('[data-ask-next]')).toBeNull()
    expect(m.container.textContent).toContain('第 2/3 题')
    expect(m.container.textContent).toContain('已选择：生产')

    // Answer the last one → all settled: no pager, no rows, three summaries,
    // and the pending hook is gone (visibility gate has nothing to watch).
    await settle()
    await click(m.container.querySelectorAll('.pm-ask-row')[0]!)
    expect(responded).toEqual([['q3', 'main'], ['q1', '生产'], ['q2', '要']])
    expect(m.container.querySelector('.pm-ask-row')).toBeNull()
    expect(m.container.hasAttribute('data-ask-pending')).toBe(false)
    expect(m.container.querySelector('[data-ask-batch]')?.hasAttribute('data-ask-pending')).toBe(false)
    expect((m.container.textContent.match(/已选择：/g) || []).length).toBe(3)
    await m.unmount()
  })

  it('keeps in-progress multi-select picks across a pager switch', async () => {
    const responded: Array<[string, string]> = []
    const blocks = [
      ask('q1', '选哪些模块？', '网关, 存储, 通知', { multi: true }),
      ask('q2', '何时发布？', '今天, 明天'),
    ]
    const m = await mount(blocks, (id, r) => responded.push([id, r]))
    // Pick two options on the multi question.
    await click(m.container.querySelectorAll('.pm-ask-row')[0]!)
    await click(m.container.querySelectorAll('.pm-ask-row')[2]!)
    expect(m.container.querySelectorAll('.pm-ask-row-on').length).toBe(2)
    // Step away and back — the picks ride on the batch card (controlled
    // channel keyed by block id), never lost to the remount.
    await click(m.container.querySelector('[data-ask-next]')!)
    expect(m.container.querySelectorAll('.pm-ask-row-on').length).toBe(0)
    expect(rowTexts(m.container)).toEqual(['今天', '明天'])
    await click(m.container.querySelector('[data-ask-prev]')!)
    const on = Array.from(m.container.querySelectorAll('.pm-ask-row-on'))
    expect(on.map((r) => r.textContent)).toEqual(['网关', '通知'])
    // Confirm joins the preserved selection.
    const confirm = Array.from(m.container.querySelectorAll('button'))
      .find((b) => (b.textContent || '').replace(/\s/g, '') === '确认')
    expect(confirm).toBeTruthy()
    await click(confirm!)
    expect(responded).toEqual([['q1', '网关, 通知']])
    await m.unmount()
  })

  it('keeps the half-typed custom answer across a pager switch', async () => {
    const blocks = [
      ask('q1', 'A?', 'a1, a2'),
      ask('q2', 'B?', 'b1, b2'),
    ]
    const m = await mount(blocks)
    const input = m.container.querySelector('.pm-ask-customrow input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, '自定义回答甲')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()
    })
    expect(input.value).toBe('自定义回答甲')
    await click(m.container.querySelector('[data-ask-next]')!)
    expect((m.container.querySelector('.pm-ask-customrow input') as HTMLInputElement).value).toBe('')
    await click(m.container.querySelector('[data-ask-prev]')!)
    expect((m.container.querySelector('.pm-ask-customrow input') as HTMLInputElement).value).toBe('自定义回答甲')
    await m.unmount()
  })

  it('lets a ready later question be answered while the first still streams', async () => {
    const responded: Array<[string, string]> = []
    const blocks: ToolUseBlock[] = [
      { type: 'tool_use', id: 'q1', name: 'ask_user', status: 'pending', input: {} } as ToolUseBlock,
      ask('q2', '要不要打 tag？', '要, 不要'),
    ]
    const m = await mount(blocks, (id, r) => responded.push([id, r]))
    // The active (first) question is still streaming — generating placeholder,
    // no rows. The pager is up (two unsettled); prev is disabled at the start.
    expect(m.container.textContent).toContain('正在整理问题…')
    expect(m.container.querySelectorAll('.pm-ask-row').length).toBe(0)
    expect(m.container.querySelector('[data-ask-prev]')?.hasAttribute('disabled')).toBe(true)
    // Step to the ready one and answer it — the streaming question no longer
    // blocks the rest of the batch.
    await click(m.container.querySelector('[data-ask-next]')!)
    expect(rowTexts(m.container)).toEqual(['要', '不要'])
    await click(m.container.querySelectorAll('.pm-ask-row')[0]!)
    expect(responded).toEqual([['q2', '要']])
    // Auto-advance falls back to the first unsettled — still streaming, and
    // with one unsettled question left the pager is gone.
    expect(m.container.textContent).toContain('正在整理问题…')
    expect(m.container.querySelector('[data-ask-next]')).toBeNull()
    // The pending hook survives — the card is still an unsettled question.
    expect(m.container.querySelector('[data-ask-batch]')?.hasAttribute('data-ask-pending')).toBe(true)
    await m.unmount()
  })

  it('renders rows for a RESTORED unanswered card (status stripped on save)', async () => {
    const responded: Array<[string, string]> = []
    // Restore shape (user 2026-12-30「重启后没有展示选项，只展示正在整理问题」):
    // sanitizeContentBlocks strips `status` on save and only re-derives
    // 'completed' for blocks that carry a tool_result — an unanswered ask comes
    // back with status undefined and its input intact. The generating gate must
    // key on choices presence, not status.
    const blocks: ToolUseBlock[] = [
      { type: 'tool_use', id: 'q1', name: 'ask_user', input: { prompt: '先发哪个环境？', choices: '生产, 预发' } } as ToolUseBlock,
      { type: 'tool_use', id: 'q2', name: 'ask_user', input: { prompt: '要不要打 tag？', choices: '要, 不要' } } as ToolUseBlock,
    ]
    const m = await mount(blocks, (id, r) => responded.push([id, r]))
    expect(m.container.textContent).not.toContain('正在整理问题…')
    expect(rowTexts(m.container)).toEqual(['生产', '预发'])
    expect(m.container.querySelector('[data-ask-batch]')?.hasAttribute('data-ask-pending')).toBe(true)
    // The pager is up and answering still works on the restored card.
    await click(m.container.querySelector('[data-ask-next]')!)
    expect(rowTexts(m.container)).toEqual(['要', '不要'])
    await click(m.container.querySelectorAll('.pm-ask-row')[0]!)
    expect(responded).toEqual([['q2', '要']])
    await m.unmount()
  })

  it('still shows 整理中 while the choices have not streamed in', async () => {
    const blocks: ToolUseBlock[] = [
      { type: 'tool_use', id: 'q1', name: 'ask_user', status: 'pending', input: { prompt: '先发哪个环境？' } } as ToolUseBlock,
      ask('q2', 'B?', 'b1, b2'),
    ]
    const m = await mount(blocks)
    expect(m.container.textContent).toContain('正在整理问题…')
    await m.unmount()
  })

  it('renders an all-settled history card as summaries only (no pager, no hook)', async () => {
    const responded: Array<[string, string]> = []
    const blocks = [
      { ...ask('q1', '先发哪个环境？', '生产, 预发'), status: 'completed', output: '生产', exitCode: 0 },
      { ...ask('q2', '要不要打 tag？', '要, 不要'), status: 'rejected', exitCode: 1 },
      { ...ask('q3', '用哪个分支？', 'main, dev'), status: 'completed', output: 'dev', exitCode: 0 },
    ] as ToolUseBlock[]
    const m = await mount(blocks, (id, r) => responded.push([id, r]))
    expect(m.container.querySelector('[data-ask-prev]')).toBeNull()
    expect(m.container.querySelector('[data-ask-next]')).toBeNull()
    expect(m.container.querySelector('[data-ask-batch]')?.hasAttribute('data-ask-pending')).toBe(false)
    expect(m.container.querySelectorAll('.pm-ask-row').length).toBe(0)
    expect((m.container.textContent.match(/已选择：/g) || []).length).toBe(2)
    expect(m.container.textContent).toContain('已由用户跳过')
    expect(m.container.textContent).toContain('第 3/3 题')
    expect(responded).toEqual([])
    await m.unmount()
  })

  it('swallows clicks for a beat after each answer (350ms lock)', async () => {
    const responded: Array<[string, string]> = []
    const blocks = [ask('q1', 'A?', 'a1, a2'), ask('q2', 'B?', 'b1, b2')]
    const m = await mount(blocks, (id, r) => responded.push([id, r]))
    await click(m.container.querySelectorAll('.pm-ask-row')[0]!)
    expect(responded).toEqual([['q1', 'a1']])
    // The pane has auto-advanced to Q2; a click landing within the lock is
    // swallowed — never reaches the next question's rows.
    await click(m.container.querySelectorAll('.pm-ask-row')[0]!)
    expect(responded).toEqual([['q1', 'a1']])
    await settle()
    await click(m.container.querySelectorAll('.pm-ask-row')[0]!)
    expect(responded).toEqual([['q1', 'a1'], ['q2', 'b1']])
    await m.unmount()
  })
})

// ── Wiring scans: pending-ask hook + visibility gate (2026-12-30) ────────
// The visibility gate spans three files — the card carries `data-ask-pending`,
// ChatView watches it with an IntersectionObserver rooted at the transcript
// scroller, InputArea gates ONLY the strip (the composer lock must stay tied
// to isAwaitingInput alone). Source-scan pins keep the chain honest.
describe('pending-ask visibility gate wiring', () => {
  const read = (p: string): string => readFileSync(join(__dirname, p), 'utf8')

  it('both ask cards carry data-ask-pending while unsettled; tab CSS is gone', () => {
    const card = read('../src/renderer/src/components/terminal/CommandCard.tsx')
    expect(card.match(/data-ask-pending/g)?.length).toBeGreaterThanOrEqual(2)
    // The single card's hook covers restored unanswered asks too (status is
    // stripped on save — `undefined` must count as unsettled).
    expect(card).toContain("isAskUser && !isStreaming && block.status !== 'completed' && block.status !== 'rejected'")
    expect(card).toContain("allSettled ? {} : { 'data-ask-pending': '' }")
    expect(card).toContain('data-ask-prev')
    expect(card).toContain('data-ask-next')
    expect(card).not.toContain('pm-ask-tab')
  })

  it('ChatView observes the pending card and forwards pendingAskInView', () => {
    const chat = read('../src/renderer/src/components/layout/ChatView.tsx')
    expect(chat).toContain("querySelector<HTMLElement>('[data-ask-pending]')")
    expect(chat).toContain('new IntersectionObserver(')
    expect(chat).toContain('{ root: scroller, threshold: 0 }')
    // 两处宿主都要拿到门：欢迎页 InputArea 与转录形态的 ChatBody（2027-01-02
    // 实报「ask 卡已在屏幕中提示条还在」——只传了欢迎页，ChatBody 漏传，会话里
    // InputArea 收到的是 undefined，条子永远不隐藏）。`toContain` 单次匹配会被
    // 欢迎页那处满足，必须钉数量。
    expect(chat.match(/pendingAskInView=\{askPendingInView\}/g)?.length).toBe(2)
    // 卡片节点晚到或被重挂时重新对位观察对象，否则门停在 false。
    expect(chat).toContain('MutationObserver')
    // The composer lock rides isAwaitingInput itself, NOT the visibility gate.
    expect(chat).toContain("isAwaitingInput={agentStatus.status === 'awaiting_user_input'}")
    // The middle hop is load-bearing (2026-12-30 实报「提示条还是存在」：prop
    // 停在 ChatView→ChatBody，ChatBody 没转发，门永远不生效) — pin it.
    const body = read('../src/renderer/src/components/chat/ChatBody.tsx')
    expect(body).toContain('pendingAskInView?: boolean')
    expect(body.match(/pendingAskInView=\{pendingAskInView\}/g)?.length).toBe(2)
  })

  it('InputArea gates only the strip; the composer lock stays on isAwaitingInput', () => {
    const input = read('../src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toContain('pendingAskInView?: boolean')
    expect(input).toContain('isAwaitingApproval || (isAwaitingInput && !pendingAskInView)')
    // The composer lock rides isAwaitingInput alone — the gate never unlocks it.
    expect(input).toContain('const isInputDisabled = isAwaitingInput')
  })

  it('arrow labels exist in both locales', () => {
    expect(read('../src/renderer/src/i18n/locales/zh.ts')).toContain("prevQuestion: '上一题'")
    expect(read('../src/renderer/src/i18n/locales/zh.ts')).toContain("nextQuestion: '下一题'")
    expect(read('../src/renderer/src/i18n/locales/en.ts')).toContain("prevQuestion: 'Previous question'")
    expect(read('../src/renderer/src/i18n/locales/en.ts')).toContain("nextQuestion: 'Next question'")
  })

  it('the extension panel keys 整理中 on choices presence too (same restore bug)', () => {
    const ext = read('../src/extension/ui/MessageBlocks.tsx')
    expect(ext).toContain("return !String(block.input?.choices ?? '').trim()")
    expect(ext).not.toContain("block.status === 'pending' || block.status === undefined")
  })
})

// ── No page movement on switch (2026-12-30 第三裁) ───────────────────────
// Three pieces cooperate: the engine's automatic re-pins are vetoed while
// awaiting (shouldSnap), ChatView passes that gate, and the card captures its
// viewport position on every card click and compensates after the commit (the
// shrink direction would otherwise be dragged by the browser's scrollTop
// clamp).
describe('pager switch anchors the page (不拖页)', () => {
  const read = (p: string): string => readFileSync(join(__dirname, p), 'utf8')

  it('engine: shouldSnap vetoes only the automatic snaps (option + call-time read)', () => {
    const engine = read('../src/shared/tail-follow.ts')
    expect(engine).toContain('shouldSnap?: () => boolean')
    expect(engine).toContain('if (opts.shouldSnap && !opts.shouldSnap()) return')
    const hook = read('../src/shared/ui/useTailFollow.ts')
    expect(hook).toContain('shouldSnap: () => optsRef.current.shouldSnap?.() !== false')
  })

  it('ChatView vetoes while awaiting; the card captures and compensates', () => {
    const chat = read('../src/renderer/src/components/layout/ChatView.tsx')
    expect(chat).toContain("shouldSnap: () => agentStatus.status !== 'awaiting_user_input'")
    const card = read('../src/renderer/src/components/terminal/CommandCard.tsx')
    // Both state-changing click paths anchor: answer() (rows / confirm /
    // custom all funnel here) and the two pager arrows.
    expect(card).toContain('const captureAnchor')
    expect(card).toMatch(/captureAnchor\(\)\n?\s*lockUntilRef/)
    expect(card.match(/captureAnchor\(\)/g)?.length).toBeGreaterThanOrEqual(3)
    // Layout-phase compensation walks up to the scroll container.
    expect(card).toContain("getComputedStyle(p).overflowY")
    expect(card).toContain('p.scrollTop += delta')
  })
})
