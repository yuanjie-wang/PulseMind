// ── welcome 门的三个「在跑」事实（2026-12-04）──
// 用户报告：卡顿时小概率「首条消息发出去了，界面还停在 welcome」。发送那一刻
// 草稿已清、会话已物化，而 welcome 门只看 hasMessages/isStreaming 时，这条
// 会话在主进程第一个事件到达前仍旧读作「空白会话」：
//   · status 是 queued（等全局并发槽位）——回合没开跑，用户消息也还没 append；
//   · ask 已发出、主进程还没回声（建会话/刷 options/装配引擎的窗口，卡顿
//     机器上是秒级，排队时是分钟级）；
//   · 首个事件就是 error（welcome 页没有任何错误出口，停在 welcome 等于吞掉
//     失败原因）。
// 本文件钉住这三处的接线与 queued 的纯行为映射：门一旦退回二条件式判据，
// 同一份用户报告就会复现。

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isActiveStatus } from '../src/shared/agent-session/mirror'
import { statusToLight } from '../src/renderer/src/hooks/useConversationEngine'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

const CHAT_VIEW = 'src/renderer/src/components/layout/ChatView.tsx'
const CHAT_BODY = 'src/renderer/src/components/chat/ChatBody.tsx'
const ENGINE_HOOK = 'src/renderer/src/hooks/useConversationEngine.ts'
const CONTROLLER = 'src/renderer/src/hooks/useChatController.ts'
const AGENT_TYPES = 'src/renderer/src/types/agent.ts'

describe('the welcome gate counts an in-flight first send as a conversation', () => {
  it('isWelcomeForm requires !isRequesting and !isError', () => {
    const src = read(CHAT_VIEW)
    const decl = src.match(/const isWelcomeForm = ([^\n]+)/)
    expect(decl, 'isWelcomeForm declaration moved — update this test').toBeTruthy()
    const expr = decl![1]
    expect(expr).toContain('!hasMessages')
    expect(expr).toContain('!isLoadingConversation')
    // queued / ask-in-flight / executing 全部经 isRequesting 进门。
    expect(expr).toContain('!isRequesting')
    // 首条消息之前就失败的回合：转录面才有 ErrorDisplay（welcome 页没有出口）。
    expect(expr).toContain('!isError')
  })

  it('a queued ask no longer waits invisibly: status light + transcript placeholder', () => {
    // 纯映射：queued 是「在跑」，不是暗灯。
    expect(statusToLight('queued', /* isRead */ false)).toBe('running')
    expect(statusToLight('queued', /* isRead */ true)).toBe('running')

    const body = read(CHAT_BODY)
    // 占位只在地板为空时出现，且不与浏览器开场卡抢位。
    expect(body).toContain('renderedSegments.length === 0 && !emptySlot && isRequesting')
    expect(body).toContain("t('chatView.pendingTurn.queued')")
    expect(body).toContain("t('chatView.pendingTurn.sending')")
    expect(body).toContain('data-pm-pending-turn')
  })
})

describe('pendingAsks: the ask-sent / echo-pending window', () => {
  const engine = read(ENGINE_HOOK)

  it('the ask marks the session pending BEFORE the IPC leaves', () => {
    const markAt = engine.indexOf('if (content.trim()) setPendingAsks')
    const askAt = engine.indexOf('window.electronAPI.agentSessionAsk(convId, content')
    expect(markAt).toBeGreaterThan(-1)
    expect(askAt).toBeGreaterThan(-1)
    // 顺序是承重的：先发 IPC 再标记，第一个事件可能先于标记折进镜像，
    // pending 就永远摘不掉（welcome 门被永久关死）。
    expect(markAt).toBeLessThan(askAt)
  })

  it('main answering with a mirrored status/messages/error clears it; transport noise does not', () => {
    // 清除点必须挂在这四类镜像事件之后（status / messages / messages_append /
    // error）：`error` 是 startTurn 抛错的独立终局事件（不经 status），漏了它
    // 就把「正在发送…」永远挂在错误卡旁边；token / spawn_progress 是传输层，
    // 可能是上一回合的迟到尾巴，拿它们清会把 welcome 又放回来。
    expect(engine).toContain(
      "if (data.type === 'status' || data.type === 'messages' || data.type === 'messages_append' || data.type === 'error') {",
    )
  })

  it('the echo clear and the mirror→React sync land in one render (welcome must not flash back)', () => {
    // 2026-12-16 user「发送会话首条消息后，welcome 会闪现」：镜像 fold 只写
    // ref，React 的 messages/agentStatus 走 coalesced sync（setTimeout+rAF，
    // 最长 ~80ms 后才到）。只清不同步的话，clear 独占一帧渲染——pendingAsk
    // 已摘、React 还端着空 messages / idle status，welcome 门五个条件全假 →
    // welcome 闪回一帧到 80ms。活跃会话的回声必须先同步 flush（把本会话镜像
    // 塞进 pendingSyncRef 后直接跑 flushActiveSync）再清：同一回调里的
    // setStates 被 React 并成一次原子渲染，门从 pendingAsk 交棒给镜像事实时
    // 没有真空帧。flush 也只许属于活跃会话（所有权纪律，见
    // session-sync-ownership）：非活跃会话没有 gate 在读它的 pendingAsk，
    // 乱 flush 会把别人的切片推进当前视图。
    const echoAt = engine.indexOf(
      "if (data.type === 'status' || data.type === 'messages' || data.type === 'messages_append' || data.type === 'error') {",
    )
    expect(echoAt).toBeGreaterThan(-1)
    const clearAt = engine.indexOf('clearPendingAsk(sessionId)', echoAt)
    expect(clearAt).toBeGreaterThan(-1)
    const block = engine.slice(echoAt, clearAt)
    const activeAt = block.indexOf('if (activeEngineIdRef.current === sessionId) {')
    const seedAt = block.indexOf('pendingSyncRef.current = { sessionId, st }')
    const flushAt = block.indexOf('flushActiveSync()')
    expect(activeAt, 'flush must be gated on the active-engine ownership check').toBeGreaterThan(-1)
    expect(seedAt, 'flushActiveSync only consumes pendingSyncRef.current — seed it first').toBeGreaterThan(activeAt)
    expect(flushAt, 'sync BEFORE the clear: the batched render must already carry the mirror slices').toBeGreaterThan(seedAt)
  })

  it('a rejected ask clears pending too (the catch already wrote the error status)', () => {
    const catchAt = engine.indexOf('agentSessionAsk(convId, content')
    const clearAt = engine.indexOf('clearPendingAsk(convId)', catchAt)
    expect(catchAt).toBeGreaterThan(-1)
    expect(clearAt).toBeGreaterThan(catchAt)
  })

  it('pendingAsks is exposed for the controller and dropped with the mirror', () => {
    expect(engine).toMatch(/\n\s+pendingAsks,\n/)
    const evictAt = engine.indexOf('const evictEngine = useCallback')
    const clearAt = engine.indexOf('clearPendingAsk(convId)', evictAt)
    expect(evictAt).toBeGreaterThan(-1)
    expect(clearAt).toBeGreaterThan(evictAt)
  })

  it("the controller folds the active conversation's pending ask into isRequesting", () => {
    const src = read(CONTROLLER)
    expect(src).toContain('!!engine.pendingAsks[persistence.activeConversationKey')
  })
})

describe("the wire's 'queued' status is a first-class renderer status", () => {
  it('AgentStatus carries it and isActiveStatus counts it as a turn in motion', () => {
    expect(read(AGENT_TYPES)).toContain("| { status: 'queued' }")
    expect(isActiveStatus({ status: 'queued' })).toBe(true)
    // 终态与空闲仍是空闲。
    expect(isActiveStatus({ status: 'idle' })).toBe(false)
    expect(isActiveStatus({ status: 'completed' })).toBe(false)
    expect(isActiveStatus({ status: 'error', error: 'boom' })).toBe(false)
  })

  it('both locales name the two placeholder states', () => {
    expect(zhDict.chatView.pendingTurn.sending.length).toBeGreaterThan(0)
    expect(zhDict.chatView.pendingTurn.queued.length).toBeGreaterThan(0)
    expect(enDict.chatView.pendingTurn.sending.length).toBeGreaterThan(0)
    expect(enDict.chatView.pendingTurn.queued.length).toBeGreaterThan(0)
    // 同一件事两 locale 不能同名糊过去。
    expect(zhDict.chatView.pendingTurn.queued).not.toBe(enDict.chatView.pendingTurn.queued)
  })
})
