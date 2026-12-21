// @vitest-environment jsdom
// ── 扩展面板追赶桌面端 12 月演进的三件（2026-12-09）──
//
// 桌面端 11-21 之后走了三刀，面板都还停在旧口径：
//   ① 额度终态（dee71dc）——api-proxy 已按 shared/quota-errors 停止退避，
//      面板 ErrorCard 还给通用「错误」卡，`HTTP 429 · code 1308: …` 读起来
//      像一次可重试的失败；判据必须与重试门同源。
//   ② 压缩条口径（2026-12-05）——桌面浮窗改会话级累计「已执行 N 次 · 共释放
//      ~XK」，面板还按单事件展示 droppedMessages（nano 1:1 改写不丢消息，
//      混合口径下条数不准）。
//   ③ 运行指示（de8b71d + 12-07 TurnElapsedLine + 12-09 turnMsAt）——桌面
//      尾随光标退役、换「执行中，已运行 X」行；面板还在闪光标，且冷附着
//      （面板重开/页刷新）拿不到回合时钟锚点。
//
// 本文件三层钉：真渲染（假时钟驱动秒表行 / 真解析驱动错误卡）、纯折叠
// （compaction 字段回落）、wiring 扫描（快照载体与同源判据，非空条件写在
// 每条断言上）。

import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ErrorCard, TurnElapsedLine } from '../src/extension/ui/MessageBlocks'
import { freshSessionState, applySessionEvent } from '../src/shared/agent-session/mirror'
import type { CompactionEvent } from '../src/shared/agent-protocol'
import { toolDisplayName, toolObjectSummary } from '../src/extension/ui/format'
import zh from '../src/renderer/src/i18n/locales/zh'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const T0 = new Date('2026-12-09T10:00:00').getTime()
const REPO = process.cwd()
const read = (...p: string[]): string => readFileSync(join(REPO, ...p), 'utf-8')

const TRANSCRIPT = read('src', 'extension', 'ui', 'Transcript.tsx')
const MESSAGE_BLOCKS = read('src', 'extension', 'ui', 'MessageBlocks.tsx')
const STATE_STRIP = read('src', 'extension', 'ui', 'StateStrip.tsx')
const BRIDGE = read('src', 'extension', 'bridge.ts')
const PANEL_BRIDGE = read('src', 'extension', 'background', 'panel-bridge.ts')
const USE_PANEL = read('src', 'extension', 'ui', 'usePanel.ts')
const STYLES = read('src', 'extension', 'ui', 'styles.css')
const TSCONFIG_EXT = read('tsconfig.extension.json')

describe('TurnElapsedLine, rendered (the panel run indicator)', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot> | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    container = document.createElement('div')
    document.body.appendChild(container)
  })
  afterEach(async () => {
    if (root) await act(async () => { root!.unmount() })
    root = null
    container.remove()
    vi.useRealTimers()
  })

  const mount = async (props: { turnMs?: number; turnMsAt?: number; waiting?: boolean }): Promise<void> => {
    root = createRoot(container)
    await act(async () => { root!.render(React.createElement(TurnElapsedLine, props)) })
  }
  const row = (): Element | null => document.querySelector('[data-pm-turn-status]')
  const text = (): string => document.querySelector('[data-pm-turn-elapsed]')?.textContent ?? ''

  it('the anchor is the EVENT moment, not the mount moment (the 2026-12-09 re-time bug)', async () => {
    // 面板重开时 turnMsAt 是事件到达的墙钟（镜像折叠/快照转发都带）——读数
    // 必须从锚点外推，而不是把旧读数当「现在」。事件 10s 前到达、当时已跑
    // 5s → 挂载当下就该是 15s。Non-vacuous: 锚点若换成 Date.now()（挂载时刻），
    // 首拍读 5s、两条断言全红。
    await mount({ turnMs: 5_000, turnMsAt: T0 - 10_000 })
    await act(async () => { vi.advanceTimersByTime(0) })
    expect(text()).toContain('执行中，已运行 15秒')
    await act(async () => { vi.advanceTimersByTime(1_000) })
    expect(text()).toContain('16秒')
  })

  it('waiting on the user freezes the reading and switches the wording', async () => {
    await mount({ turnMs: 15_000, turnMsAt: T0, waiting: true })
    await act(async () => { vi.advanceTimersByTime(0) })
    expect(text()).toContain('已暂停，已运行 15秒')
    await act(async () => { vi.advanceTimersByTime(30_000) })
    // 停表 = interval 已拆：时间照走读数不动（桌面徽章同一语义）。
    expect(text()).toContain('已暂停，已运行 15秒')
  })

  it('absent carriers render nothing (older worker snapshot)', () => {
    // 旧版 worker 快照没有 turnMs/turnMsAt：不画行，诚实缺席好过从 0 虚跑。
    const container2 = document.createElement('div')
    document.body.appendChild(container2)
    const r = createRoot(container2)
    act(() => { r.render(React.createElement(TurnElapsedLine, {})) })
    expect(row()).toBeNull()
    act(() => { r.unmount() })
    container2.remove()
  })
})

describe('ErrorCard, rendered (the quota terminal face)', () => {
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

  const mount = async (message: string): Promise<void> => {
    root = createRoot(container)
    await act(async () => { root!.render(React.createElement(ErrorCard, { message, onDismiss: () => {} })) })
  }

  it('a quota error gets the dedicated title, the provider message and the stop hint', async () => {
    // 与桌面 ErrorDisplay 同文案（i18n zh 的字面量——面板没有 i18n 层）。
    await mount('HTTP 429 · code 1308: 已达到 5 小时的使用上限。您的限额将在 2026-12-07 17:27:22 重置。')
    expect(document.querySelector('.pm-error-title')?.textContent).toBe('供应商额度已用尽')
    // JSON 壳剥掉，供应商自己的可读消息上牌面。
    expect(document.querySelector('.pm-error')?.textContent).toContain('已达到 5 小时的使用上限')
    expect(document.querySelector('.pm-error-hint')?.textContent).toContain('自动重试已停止')
  })

  it('a regular error keeps the generic card (the judgment must not over-match)', async () => {
    // 常规 429（rate_limit_exceeded）不在终态集里——桌面重试门照旧退避，
    // 面板也就不该给「已停止」的谎话。
    await mount('HTTP 429 · rate_limit_exceeded: 请求过于频繁，请稍后重试')
    expect(document.querySelector('.pm-error-title')?.textContent).toBe('错误')
    expect(document.querySelector('.pm-error-hint')).toBeNull()
  })
})

describe('the compaction chip reads the session-cumulative pair with the per-event fallback', () => {
  // 纯折叠行为：桌面 2026-12-05 起 passCount/totalFreedTokens 由引擎唯一漏斗
  // 写入、随 last_compaction 落库、冷附着快照带回。旧事件缺席 → 回落 1 次/本次差值。
  const base: CompactionEvent = {
    ts: T0,
    source: 'request',
    strategies: ['nano', 'light'],
    droppedMessages: 3,
    replayedUserMessages: 0,
    tokensBefore: 100_000,
    tokensAfter: 40_000,
  }

  it('a fresh event shows pass count and the cumulative freed tokens', () => {
    const state = freshSessionState()
    applySessionEvent(state, { type: 'compaction', event: { ...base, passCount: 3, totalFreedTokens: 180_000 } })
    expect(state.lastCompaction?.passCount).toBe(3)
    expect(state.lastCompaction?.totalFreedTokens).toBe(180_000)
  })

  it('an old event without the pair still folds (the legacy DB rows)', () => {
    const state = freshSessionState()
    applySessionEvent(state, { type: 'compaction', event: base })
    expect(state.lastCompaction?.passCount).toBeUndefined()
    // 面板的回落读法钉在源码上（StateStrip 扫描组断言同一件事的接线侧）。
    expect(state.lastCompaction && Math.max(0, state.lastCompaction.tokensBefore - state.lastCompaction.tokensAfter)).toBe(60_000)
  })

  it('StateStrip shows 已执行 N 次 · 共释放 and never drops droppedMessages back on the label', () => {
    // Non-vacuous: 恢复单事件读法（tokensBefore-tokensAfter 上主标签、
    // 丢弃N）两条断言全红；缺回落臂第一条红。
    expect(STATE_STRIP).toMatch(/const passes = event\.passCount \?\? 1/)
    expect(STATE_STRIP).toMatch(/const freed = event\.totalFreedTokens \?\? Math\.max\(0, event\.tokensBefore - event\.tokensAfter\)/)
    expect(STATE_STRIP).toContain('已压缩 · 已执行 {passes} 次 · 共释放 ~{fmtTokens(freed)}')
    expect(STATE_STRIP).not.toMatch(/丢弃\{/)
  })
})

describe('the snapshot carries the turn clock (the cold-attach anchor)', () => {
  it('PanelSnapshot declares the pair, the worker forwards it, the panel seeds it', () => {
    // Non-vacuous: 摘掉任一站，锚点断链——冷附着的面板要干等下一个 status
    // 事件（长工具段可能几分钟）才能画运行行。
    expect(BRIDGE).toMatch(/turnMs\?: number\s*\n\s*turnMsAt\?: number/)
    expect(PANEL_BRIDGE).toMatch(/turnMs: state\.turnMs,\s*\n\s*turnMsAt: state\.turnMsAt,/)
    // 同写同清：seed 无条件落这对（idle 快照的缺席把旧值一并清掉）。
    expect(USE_PANEL).toMatch(/next\.turnMs = snapshot\.turnMs\s*\n\s*next\.turnMsAt = snapshot\.turnMsAt/)
  })

  it('Transcript drives the elapsed line off the mirror pair and the shared waiting set', () => {
    // Non-vacuous: 换回 <CursorRow /> 或删掉 waiting 臂都会红。
    expect(TRANSCRIPT).toMatch(/<TurnElapsedLine turnMs=\{session\.turnMs\} turnMsAt=\{session\.turnMsAt\} waiting=\{isWaitingOnUserStatus\(status\.status\)\}/)
    expect(TRANSCRIPT).toContain("from '../../renderer/src/agent/engine/turn-clock'")
    // 尾随光标退役（桌面 2026-11-21 同刀）：组件与样式一起走。
    expect(TRANSCRIPT).not.toContain('CursorRow')
    expect(MESSAGE_BLOCKS).not.toContain('CursorRow')
    expect(STYLES).not.toContain('pm-cursor')
    expect(STYLES).toContain('.pm-turn-elapsed')
    expect(STYLES).toContain('@keyframes pm-spin')
  })

  it('the quota judgment is imported from the shared module, never re-worded locally', () => {
    // 判据同源红线（2026-12-07）：一边不重试（api-proxy/重试门）、一边给
    // 专属卡（这里），两边读同一个 parseQuotaError——文案或判据本地化即红。
    expect(MESSAGE_BLOCKS).toContain("import { parseQuotaError } from '../../shared/quota-errors'")
    expect(MESSAGE_BLOCKS).toContain('parseQuotaError(message)')
    expect(MESSAGE_BLOCKS).toContain('供应商额度已用尽')
    expect(MESSAGE_BLOCKS).toContain('自动重试已停止')
  })

  it('the new imports are registered in tsconfig.extension.json (the explicit allowlist)', () => {
    expect(TSCONFIG_EXT).toContain('src/shared/quota-errors.ts')
    expect(TSCONFIG_EXT).toContain('src/renderer/src/agent/engine/turn-clock.ts')
  })
})

describe('the panel tool-label table follows the desktop toolLabel section', () => {
  it('every zh toolLabel key resolves to the same wording in the panel (the drift pin)', () => {
    // format.ts is a hand-copied table (the content script cannot import the
    // i18n locale); a key added/renamed in zh.ts must be carried over here.
    // Non-vacuous: the pre-2026-12-20 table failed on call / pick_tool wording
    // and the whole newer family (todo_write, office_edit, git_worktree_add,
    // script, knowledge/memory/conversation search, retired edit names).
    for (const [name, label] of Object.entries(zh.toolLabel as Record<string, string>)) {
      expect(toolDisplayName(name), `panel label for ${name}`).toBe(label)
    }
    // office_inspect is panel-only (zh falls to the schema description).
    expect(toolDisplayName('office_inspect')).toBe('查看 Office 文档结构')
  })

  it('object summaries cover the newer tool families (office edit/export, worktree add, todo)', () => {
    const block = (name: string, input: Record<string, unknown>) =>
      ({ type: 'tool_use', id: 't', name, input }) as never
    expect(toolObjectSummary(block('office_edit', { file_path: 'a.docx' }))).toBe('a.docx')
    expect(toolObjectSummary(block('docx_edit', { file_path: 'old.docx' }))).toBe('old.docx')
    expect(toolObjectSummary(block('office_export', { format: 'pdf', file_path: 'out/doc.pdf' }))).toBe('pdf · out/doc.pdf')
    expect(toolObjectSummary(block('export_document', { format: 'docx', file_path: 'out/doc.docx' }))).toBe('docx · out/doc.docx')
    expect(toolObjectSummary(block('git_worktree_add', { branch: 'feature/x' }))).toBe('feature/x')
    expect(toolObjectSummary(block('todo_write', { objective: '整理步骤' }))).toBe('整理步骤')
    expect(toolObjectSummary(block('todo_write', { items: [{}, {}] }))).toBe('2 项')
  })
})
