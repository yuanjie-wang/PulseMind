import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Same HOME sandbox as mid-stream-steer.test.ts — the engine import chain
// touches real stores, and a test must never write into the user's live
// ~/.pulsemind.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-tool-period-steer-'))

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { openaiAdapter } = await import('../src/renderer/src/llm/OpenAIAdapter')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')
const { setHost } = await import('../src/renderer/src/agent/host')

import type { PulseHost } from '../src/renderer/src/agent/host/types'
import type { AgentEngineOptions, AgentMessage } from '../src/renderer/src/agent/AgentEngine'
import type { ImageBlock } from '../src/shared/types/agent'

/**
 * PLAN-mid-stream-steer M2 (2026-12-13, Pi 对标第二刀): a steer arriving while
 * tools execute (or while a retry chain waits) must NOT abort the committed
 * work. It is buffered and lands at the next loop boundary — continueLoop's top
 * (after the cancel/reentrancy guards and the loop-cap check), the turn-end
 * fallback in handleEndTurnResponse, or prepareTurn before the next user
 * message. The buffer is history-scoped: reset/loadConversation drop it; stop
 * and pause keep it for resume/extendLoop to drain.
 */

const noopUnsub = () => () => {}
function makeHost(): PulseHost & { aborts: string[] } {
  const h = {
    aborts: [] as string[],
    onApiStreamChunk: noopUnsub,
    onApiStreamError: noopUnsub,
    onApiStreamDone: noopUnsub,
    onApiStreamRetry: noopUnsub,
    apiFetchStream: () => Promise.resolve(),
    apiAbortStream: (requestId: string) => { h.aborts.push(requestId) },
    onTerminalOutput: noopUnsub,
    onTerminalExit: noopUnsub,
    onTerminalError: noopUnsub,
    onMcpServersChanged: noopUnsub,
    onSkillsChanged: noopUnsub,
    mcpListServers: () => Promise.resolve([]),
    expertList: () => Promise.resolve([]),
    getSkillPreferences: () => Promise.resolve({}),
    getSettings: () => Promise.resolve({ locale: 'zh' }),
  }
  return h as unknown as PulseHost & { aborts: string[] }
}

const userMsg = (text: string): AgentMessage => ({
  id: `u_${text.slice(0, 6)}`,
  role: 'user',
  contentBlocks: [{ type: 'text', text }],
  createdAt: new Date().toISOString(),
})

function makeEngine(extra: Partial<AgentEngineOptions> = {}) {
  const engine = new AgentEngine({
    apiKey: 'test-key',
    baseURL: 'https://example.invalid',
    model: 'test-model',
    maxTokens: 1024,
    myName: 'tester',
    soul: '',
    yourName: 'user',
    adapter: openaiAdapter,
    toolManager: new ToolManager() as never,
    skillManager: new SkillManager(),
    conversationId: 'conv_tool_period_steer',
    ...extra,
  } as unknown as AgentEngineOptions)
  engine.messages = [userMsg('原始任务')]
  return engine
}

describe('steer during tool execution: buffered, never aborting', () => {
  it('accepts a steer while a tool runs and queues it without touching the wire', async () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.agentStatus = { status: 'executing', toolUseId: 't1' }

    const outcome = await engine.steer('先别删，换个目录')
    expect(outcome).toEqual({ ok: true, buffered: true })
    // Committed work is not aborted, the transcript is untouched, the message
    // waits in the buffer.
    expect(host.aborts).toHaveLength(0)
    expect(engine.messages).toHaveLength(1)
    expect(engine.pendingSteers).toEqual([{ text: '先别删，换个目录' }])
  })

  it('accepts a steer while the retry chain is waiting', async () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.agentStatus = { status: 'retrying', message: '429', attempt: 1, maxRetries: 20, delay: 5000 }

    const outcome = await engine.steer('模型一直重试的话就停下来汇报')
    expect(outcome).toEqual({ ok: true, buffered: true })
    expect(engine.pendingSteers).toHaveLength(1)
  })

  it('still rejects while awaiting approval (the composer is disabled there)', async () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.agentStatus = { status: 'awaiting_approval', tools: [] }

    const outcome = await engine.steer('转向')
    expect(outcome).toEqual({ ok: false, reason: 'not_streaming', status: 'awaiting_approval' })
    expect(engine.pendingSteers).toHaveLength(0)
  })

  it('applies the same 4K clip and vision gate as a live-stream steer', async () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine({ vision: false })
    engine.agentStatus = { status: 'executing', toolUseId: 't1' }
    const img: ImageBlock = { type: 'image', path: '/tmp/shot.png', mediaType: 'image/png' }

    await engine.steer('长'.repeat(5000), [img])
    expect(engine.pendingSteers).toEqual([{ text: '长'.repeat(4000) }])
  })

  it('keeps queued images when the profile has vision', async () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.agentStatus = { status: 'executing', toolUseId: 't1' }
    const img: ImageBlock = { type: 'image', path: '/tmp/shot.png', mediaType: 'image/png' }

    await engine.steer('看看这张', [img])
    expect(engine.pendingSteers).toEqual([{ text: '看看这张', images: [img] }])
  })
})

describe('drainPendingSteers: the buffer becomes transcript messages', () => {
  it('appends each queued steer as a user message and clears the buffer', () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.pendingSteers = [{ text: '第一条' }, { text: '第二条' }]

    expect(engine.drainPendingSteers()).toBe(true)
    expect(engine.pendingSteers).toEqual([])
    expect(engine.messages.map((m) => m.role)).toEqual(['user', 'user', 'user'])
    expect(engine.messages.slice(1).map((m) => (m.contentBlocks[0] as { text: string }).text)).toEqual(['第一条', '第二条'])
  })

  it('is a no-op on an empty buffer (no transcript churn)', () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    const before = engine.messages
    expect(engine.drainPendingSteers()).toBe(false)
    expect(engine.messages).toBe(before)
  })
})

describe('turn-end fallback: a queued steer re-opens the turn', () => {
  it('drains and re-enters continueLoop instead of closing as completed', () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.agentStatus = { status: 'streaming' }
    engine.pendingSteers = [{ text: '还有一个新方向' }]
    let continues = 0
    engine.continueLoop = async (): Promise<void> => { continues += 1 }

    engine.handleEndTurnResponse('end_turn')

    expect(continues).toBe(1)
    expect(engine.messages[engine.messages.length - 1].contentBlocks[0]).toEqual({ type: 'text', text: '还有一个新方向' })
    // The turn stays open: no completed status, so the clock keeps running.
    expect(engine.agentStatus.status).not.toBe('completed')
  })

  it('closes normally when nothing is buffered', () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.agentStatus = { status: 'streaming' }
    let continues = 0
    engine.continueLoop = async (): Promise<void> => { continues += 1 }

    engine.handleEndTurnResponse('end_turn')

    expect(continues).toBe(0)
    expect(engine.agentStatus).toEqual({ status: 'completed', stopReason: 'end_turn' })
  })
})

describe('buffer lifetime: history-scoped, stop-safe', () => {
  it('stop/pause keeps the buffer for resume to drain (continueLoop early-returns on cancel)', async () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.pendingSteers = [{ text: '停下后还要做的事' }]
    engine.isCancelled = true

    await engine.continueLoop()
    expect(engine.pendingSteers).toHaveLength(1)
    expect(engine.messages).toHaveLength(1)
  })

  it('reset drops the buffer with the history it belonged to', () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.pendingSteers = [{ text: '旧会话的转向' }]
    engine.reset()
    expect(engine.pendingSteers).toEqual([])
  })

  it('loadConversation drops the buffer (switching history)', () => {
    const host = makeHost()
    setHost(host)
    const engine = makeEngine()
    engine.pendingSteers = [{ text: '旧会话的转向' }]
    engine.loadConversation([userMsg('另一段历史')])
    expect(engine.pendingSteers).toEqual([])
  })
})

// ── Wiring scans (the runtime paths above drive pieces; these pin the seams) ──
describe('tool-period steer wiring', () => {
  const readSrc = (p: string) => readFileSync(join(__dirname, '..', p), 'utf-8')

  it('continueLoop drains after the guard/cap block, before the request is built', () => {
    const src = readSrc('src/renderer/src/agent/AgentEngine.ts')
    const loop = src.slice(src.indexOf('continueLoop = async'))
    const drain = loop.indexOf('this.drainPendingSteers()')
    const cap = loop.indexOf('awaiting_extension')
    const build = loop.indexOf('this.prepareLoopInProgress = true')
    expect(drain).toBeGreaterThan(cap)
    expect(drain).toBeLessThan(build)
  })

  it('prepareTurn drains before appending the new user message', () => {
    const src = readSrc('src/renderer/src/agent/AgentEngine.ts')
    const turn = src.slice(src.indexOf('private prepareTurn = async'))
    const drain = turn.indexOf('this.drainPendingSteers()')
    const append = turn.indexOf('this.messages = [...this.messages, userMsg]')
    expect(drain).toBeGreaterThan(0)
    expect(drain).toBeLessThan(append)
  })

  it('execution-flow re-opens the turn at the natural close', () => {
    const src = readSrc('src/renderer/src/agent/engine/execution-flow.ts')
    // detached（2026-12-28 卡死加固）：批尾续跑的 pre-build rejection 必须
    // 大声结算而不是 unhandled——语义不变，收敛点还是「drain → return」。
    expect(src).toMatch(/if \(this\.engine\.drainPendingSteers\(\)\) \{\s*this\.engine\.continueLoopDetached\('steer-drain'\)\s*return/)
  })

  it('the composer treats executing/retrying as steer phases on every chat host', () => {
    const chatView = readSrc('src/renderer/src/components/layout/ChatView.tsx')
    expect(chatView).toContain("agentStatus.status === 'executing'")
    expect(chatView).toContain('steerPhase={steerPhase}')
    // 2026-12-16 接线补全：steerPhase 必须穿过 ChatBody 到主会话 composer——
    // M2 只接了 welcome 臂，缺这根线时主 composer 的 executing/retrying 回落
    // isStreaming，工具期 ⌘/Ctrl+Enter 插嘴到不了引擎缓冲。
    const body = readSrc('src/renderer/src/components/chat/ChatBody.tsx')
    expect(body).toContain('steerPhase={steerPhase}')
    const input = readSrc('src/renderer/src/components/chat/InputArea.tsx')
    expect(input).toContain('steerPhase ?? isStreaming')
  })

  it('the controller hints the buffered outcome (「工具完成后生效」)', () => {
    const controller = readSrc('src/renderer/src/hooks/useChatController.ts')
    expect(controller).toContain('outcome.buffered')
    expect(controller).toContain('chatView.sender.steerQueued')
  })
})
