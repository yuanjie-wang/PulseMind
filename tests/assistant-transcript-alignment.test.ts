// @vitest-environment jsdom
// ── 助手转写区对齐主对话（2026-12-08，user「几个助手的对话转写区的风格和主
// 对话区不一致了，包括光标、执行时长显示等」）──
// 12-07 的翻案（去光标 +「执行中，已运行 X」行）只落在了 plan 节点下钻，
// 工具工作室 / 表单助手 / 任务运行转写三个活会话宿主仍在画主对话已退役的
// 闪烁光标、也没有运行行。本刀把配方收进 TranscriptView 本体（turnIndicator
// 单源）：宿主只声明「我是活会话」，光标熄灭、运行行、计时起点（谁开口）、
// 等人语义（读数冻结换「已暂停」）全部单源——下一轮「与主对话对齐」的裁定
// 只需要改一处。只读宿主（工作流运行页右栏，isRequesting 恒 false）不传，
// 什么都不会画。挂载例用 FormAssistColumn（专家编辑器与任务向导共用的列）；
// 工作室与任务转写的会话钩子重（iframe / hosted IPC），按本仓惯例走接线扫描
// （tests/form-assist-approval.test.ts 同款理由）。
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FormAssistColumn } from '../src/renderer/src/components/form-assist/FormAssistColumn'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import { lastTurnStartAt } from '../src/shared/agent-session/message-stats'
import type { FormAssistSession } from '../src/renderer/src/components/form-assist/useFormAssistSession'
import type { AgentMessage, AgentStatus } from '../src/renderer/src/types/agent'

vi.mock('@ant-design/x-markdown', () => ({
  default: () => null,
  XMarkdown: () => null
}))

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const TV = read('src/renderer/src/components/chat/TranscriptView.tsx')
const STUDIO = read('src/renderer/src/components/tool-studio/ToolWorkspace.tsx')
const COLUMN = read('src/renderer/src/components/form-assist/FormAssistColumn.tsx')
const ROUTINE = read('src/renderer/src/components/routine/RoutineWorkspace.tsx')
const WORKFLOW = read('src/renderer/src/components/routine/WorkflowRunViewPage.tsx')
const STATS = read('src/shared/agent-session/message-stats.ts')
const LINE = read('src/renderer/src/components/chat/TurnElapsedLine.tsx')

const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const AT = '2026-12-08T10:00:00.000Z'

const userMsg = (id: string, at: string): AgentMessage => ({
  id, role: 'user', createdAt: at,
  contentBlocks: [{ type: 'text', text: id } as AgentMessage['contentBlocks'][number]]
})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({
    matches: false, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn()
  })))
  // antd 的 ripple/tooltip 在挂载期要 ResizeObserver（jsdom 没有，仓里此前
  // 的挂载测试没踩到这个组件面）
  vi.stubGlobal('ResizeObserver', class { observe(): void { /* noop */ } unobserve(): void { /* noop */ } disconnect(): void { /* noop */ } })
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number)
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
  ;(window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({}, {
    // InputArea/Composer 的挂载链（语音输入、专家包、平台探测…）会碰一串
    // IPC 订阅；本套件只关心转写区，通用兜底即可——on* 返回退订函数，列表类
    // 给空数组（消费方直接 .filter），其余一律 resolved undefined。
    get(_t, prop: string): unknown {
      if (prop.startsWith('on')) return () => (): void => {}
      if (prop === 'expertList' || prop === 'listImportedSkills') return () => Promise.resolve([])
      if (prop === 'getSettings' || prop === 'getSkillPreferences') return () => Promise.resolve({})
      return () => Promise.resolve(undefined)
    }
  })
})
afterEach(() => { vi.unstubAllGlobals() })

// ── 接线扫描：配方单源在 TranscriptView，宿主只声明 ──
describe('the run-indicator recipe is single-source in TranscriptView', () => {
  it('the recipe (cursor off + elapsed line + turn start + parked semantics) lives in the component', () => {
    expect(TV).toContain('turnIndicator?: boolean | { paused?: boolean }')
    expect(TV).toContain('<TurnElapsedLine')
    // 计时起点 = 回合统计同一条「谁开口」规则（单源在 message-stats）
    expect(TV).toContain('lastTurnStartAt(messages)')
    // 等人语义与主对话徽章同源（isWaitingOnUserStatus）
    expect(TV).toContain('isWaitingOnUserStatus(agentStatus.status)')
    // 紧贴分支 = 主对话徽章同款（执行段根 8px 下外边距，-8 抵掉）
    expect(TV).toContain("tight={segments.length > 0 && segments[segments.length - 1].type === 'execution'}")
    // 等人态也亮行（下钻的 paused 覆写不受 isRequesting 门限）
    expect(TV).toContain('isRequesting || (typeof turnIndicator === \'object\' && turnIndicator.paused === true)')
  })

  it('each live host declares it in one line and carries none of the recipe', () => {
    for (const [name, src] of [['tool studio', STUDIO], ['form assist column', COLUMN], ['routine run transcript', ROUTINE]] as const) {
      expect(src, name).toContain('turnIndicator')
      // 配方不在宿主手里：没有光标、没有 foot 渲染 prop、没有计时/等人判定
      expect(src, name).not.toContain('showCursor')
      expect(src, name).not.toContain('foot=')
      expect(src, name).not.toContain('TurnElapsedLine')
      expect(src, name).not.toContain('isWaitingOnUserStatus')
      expect(src, name).not.toContain('lastTurnStartAt')
      expect(src, name).not.toContain('<StreamingCursor')
    }
  })

  it('the drill-in overrides paused (its status chip is a synthesized idle)', () => {
    const sub = read('src/renderer/src/components/subagent/SubAgentSessionView.tsx')
    expect(sub).toContain('turnIndicator={paused ? { paused: true } : true}')
  })

  it('the read-only workflow run view stays bare (nothing can render there)', () => {
    expect(WORKFLOW).toContain('agentStatus={{ status: \'idle\' }}')
    expect(WORKFLOW).toContain('isRequesting={false}')
    expect(WORKFLOW).not.toContain('turnIndicator')
  })

  it('the turn-start rule lives once, in message-stats', () => {
    expect(STATS).toContain('export function lastTurnStartAt(messages: readonly AgentMessage[]): string | undefined {')
    // 「谁开口」规则：非 tool_result 的 user 才算用户说话
    expect(STATS).toMatch(/m\.role === 'user' && !\(m\.contentBlocks \?\? \[\]\)\.some\(\(b\) => b\.type === 'tool_result'\)/)
    expect(STATS).toContain('return messages[0]?.createdAt')
  })
})

// ── 「执行中，已运行 X」行的内部钉（从 drill-in 套件并来）──
describe('the live elapsed line', () => {
  it('mirrors the main badge — same icon, same wording keys, same row shape', () => {
    const body = read('src/renderer/src/components/chat/ChatBody.tsx')
    // 同一枚秒表图标（独立模块，两个宿主共用）
    expect(LINE).toContain("from './TurnStopwatchIcon'")
    expect(body).toContain("from './TurnStopwatchIcon'")
    expect(body).not.toMatch(/function TurnStopwatchIcon/)
    // 同一句文案（i18n key 就是「执行中，已运行 {{time}}」/「已暂停…」）
    expect(LINE).toContain('chatView.turnElapsedPaused')
    expect(LINE).toContain('chatView.turnElapsed')
    expect(LINE).toContain('data-pm-turn-elapsed')
    // 暂停 = 拆 interval 冻结 lastTick（Date.now 只活在 tick 回调里，render
    // 期取当前时间是 react-hooks 判定的不纯渲染）
    expect(LINE).toMatch(/if \(paused \|\| !startedAt\) return/)
    expect(LINE).toContain('const elapsed = Math.max(0, (lastTick ?? startMs) - startMs)')
    expect(LINE).toContain('tight = false')
    // 紧贴分支：执行段根 8px 下外边距，-8 抵掉 + 顶 padding 归零
    expect(LINE).toContain("margin: tight ? '-8px auto 0' : '0 auto',")
    expect(LINE).toContain('padding: tight ? `0 ${contentInset}px 4px` : `10px ${contentInset}px 4px`,')
  })
})

// ── 单元：回合起点规则 ──
describe('lastTurnStartAt', () => {
  const plain = (at: string): AgentMessage => ({ id: at, role: 'user', createdAt: at, contentBlocks: [{ type: 'text', text: 'q' }] })
  const toolResult = (at: string): AgentMessage => ({
    id: at, role: 'user', createdAt: at,
    contentBlocks: [{ type: 'tool_result', tool_use_id: 'u1', content: 'ok' } as AgentMessage['contentBlocks'][number]]
  })
  const assistant = (at: string): AgentMessage => ({ id: at, role: 'assistant', createdAt: at, contentBlocks: [{ type: 'text', text: 'a' }] })

  it('picks the LAST plain user message (the current turn opened there)', () => {
    const msgs = [plain('2026-12-08T10:00:00Z'), assistant('2026-12-08T10:00:05Z'), plain('2026-12-08T10:01:00Z')]
    expect(lastTurnStartAt(msgs)).toBe('2026-12-08T10:01:00Z')
  })

  it('skips tool_result-only user rows when scanning back', () => {
    const msgs = [plain('2026-12-08T10:00:00Z'), assistant('2026-12-08T10:00:05Z'), toolResult('2026-12-08T10:00:06Z')]
    expect(lastTurnStartAt(msgs)).toBe('2026-12-08T10:00:00Z')
  })

  it('falls back to the first message when no plain user message exists', () => {
    const msgs = [assistant('2026-12-08T10:00:00Z'), toolResult('2026-12-08T10:00:06Z')]
    expect(lastTurnStartAt(msgs)).toBe('2026-12-08T10:00:00Z')
  })

  it('answers undefined for an empty transcript', () => {
    expect(lastTurnStartAt([])).toBeUndefined()
  })
})

// ── 行为：共用的表单助手列（专家编辑器 + 任务向导）──
type AnySession = FormAssistSession<Record<string, never>>

const makeSession = (messages: AgentMessage[], agentStatus: AgentStatus): AnySession => ({
  messages,
  agentStatus,
  streamingBlocks: [],
  isBusy: !(agentStatus.status === 'idle' || agentStatus.status === 'completed' || agentStatus.status === 'error'),
  restoring: false,
  conversationId: 'assist_1',
  appliedPatch: null,
  clearAppliedPatch: (): void => {},
  send: (): void => {},
  cancel: (): void => {},
  engineCall: (): void => {},
  refreshOptions: (): void => {},
  approvalMode: undefined,
  setApprovalMode: (): void => {}
})

async function mount(session: AnySession): Promise<{ container: HTMLElement; unmount: () => Promise<void> }> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(
      TranslationProvider,
      { initialLocale: 'zh' },
      React.createElement(FormAssistColumn, {
        session,
        title: '表单助手',
        placeholder: '描述你想要的修改',
        onSendMessage: () => {}
      })
    ))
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

describe('FormAssistColumn run indicator', () => {
  it('while executing: no cursor, the 执行中，已运行 line is up', async () => {
    const mounted = await mount(makeSession([userMsg('u1', AT)], { status: 'executing', toolUseId: 't1' }))
    try {
      expect(mounted.container.querySelector('[data-streaming-cursor]')).toBeNull()
      expect(mounted.container.querySelector('[data-pm-turn-elapsed]')).not.toBeNull()
      expect(mounted.container.textContent).toContain('已运行')
    } finally {
      await mounted.unmount()
    }
  })

  it('while waiting on the user (approval): the line freezes into 已暂停', async () => {
    const mounted = await mount(makeSession([userMsg('u1', AT)], { status: 'awaiting_approval', tools: [] }))
    try {
      expect(mounted.container.querySelector('[data-streaming-cursor]')).toBeNull()
      expect(mounted.container.textContent).toContain('已暂停')
    } finally {
      await mounted.unmount()
    }
  })

  it('settled: neither the line nor the cursor', async () => {
    const mounted = await mount(makeSession([userMsg('u1', AT)], { status: 'idle' }))
    try {
      expect(mounted.container.querySelector('[data-streaming-cursor]')).toBeNull()
      expect(mounted.container.querySelector('[data-pm-turn-elapsed]')).toBeNull()
    } finally {
      await mounted.unmount()
    }
  })
})
