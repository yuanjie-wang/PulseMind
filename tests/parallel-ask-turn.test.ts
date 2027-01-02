// ── 提问不停车（2027-01-01，革新点②「ask_user 挂起期并行回合」）──
// 纯 ask 挂起期间，用户自由输入的消息开一轮**并行回合**：挂起的 ask 块穿
// status:'queued'，reconcile 在 wire 上织入 ask 专属占位符（「仍在等待回答，
// 勿重复派发」）；回合收尾按「ask 是否已答」三态处置——
//   · 仍有未答 → 重停 awaiting_user_input（id 回归 pendingToolIds）；
//   · 全部已答 → 续跑（答案驱动下一轮，模型读到真实回答继续原任务）；
//   · 无并行窗口 → 照旧 completed。
// 混合批（ask + held 审批块）维持现状打断语义（诚实边界，v1 不分化两类重停面）。
// 夹具：真 AgentEngine + streaming-preexec 同款 deferred host（捕获请求 body
// 以断言 wire 占位符；pump 分段投喂驱动并行回合与续跑轮）。

import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Same HOME sandbox as tool-call-finalization.test.ts — the engine import chain
// touches real stores and must never write into the user's live ~/.pulsemind.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-parallel-ask-'))

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { openaiAdapter } = await import('../src/renderer/src/llm/OpenAIAdapter')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')

import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { setHost } from '../src/renderer/src/agent/host'
import type { AgentEngineOptions, AgentMessage, ToolUseBlock } from '../src/renderer/src/agent/AgentEngine'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

const tick = () => new Promise((r) => setTimeout(r, 10))

// ── harness ──────────────────────────────────────────────────────────────

type Runner = {
  run(opts: AgentEngineOptions, req: { apiUrl: string; headers: Record<string, string>; resolvedBody: unknown }): Promise<void>
}
const REQ = { apiUrl: 'https://example.invalid/v1/chat/completions', headers: {}, resolvedBody: {} }
const runnerOf = (engine: InstanceType<typeof AgentEngine>): Runner =>
  (engine as unknown as { streamRunner: Runner }).streamRunner

function makeDeferredHost(): PulseHost & {
  pump(chunks: string[], requestId?: string): void
  complete(): void
  bodies: string[]
} {
  const chunkListeners = new Set<(d: { requestId: string; data: string }) => void>()
  const doneListeners = new Set<(d: { requestId: string }) => void>()
  const pending = new Map<string, { resolve: () => void }>()
  let liveId: string | null = null
  const noop = () => Promise.resolve([] as unknown[])
  const host = {
    onApiStreamChunk: (fn: (d: { requestId: string; data: string }) => void) => { chunkListeners.add(fn); return () => { chunkListeners.delete(fn) } },
    onApiStreamError: () => () => {},
    onApiStreamDone: (fn: (d: { requestId: string }) => void) => { doneListeners.add(fn); return () => { doneListeners.delete(fn) } },
    onApiStreamRetry: () => () => {},
    apiFetchStream: (requestId: string, _url: string, init: { body?: unknown }) => {
      liveId = requestId
      ;(host as unknown as { bodies: string[] }).bodies.push(typeof init?.body === 'string' ? init.body : JSON.stringify(init?.body ?? {}))
      return new Promise<void>((resolve) => { pending.set(requestId, { resolve }) })
    },
    onTerminalOutput: () => () => {},
    onTerminalExit: () => () => {},
    onTerminalError: () => () => {},
    onMcpServersChanged: () => () => {},
    onSkillsChanged: () => () => {},
    mcpListServers: noop,
    expertList: noop,
    getSkillPreferences: () => Promise.resolve({}),
    getSettings: () => Promise.resolve({ locale: 'zh' }),
  } as unknown as PulseHost & { pump(chunks: string[], requestId?: string): void; complete(): void; bodies: string[] }
  const h = host as unknown as { pump(chunks: string[], requestId?: string): void; complete(): void; bodies: string[] }
  h.bodies = []
  h.pump = (chunks: string[], requestId?: string) => {
    const id = requestId ?? liveId
    if (!id) throw new Error('pump before any request')
    for (const c of chunks) for (const fn of [...chunkListeners]) fn({ requestId: id, data: c })
  }
  h.complete = () => {
    if (!liveId) throw new Error('complete before any request')
    for (const fn of [...doneListeners]) fn({ requestId: liveId })
    const p = pending.get(liveId)
    if (p) { pending.delete(liveId); p.resolve() }
    liveId = null
  }
  return host
}

const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`
const finish = (reason: string) =>
  sse({ choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
const DONE = 'data: [DONE]\n\n'
const textStream = (text: string): string[] => [sse({ choices: [{ delta: { content: text } }] }), finish('stop'), DONE]
/** ask_user 工具调用（一次 delta 带完整参数——tracker 在这一拍 justCompleted，
 *  ask 不在预执行族所以不会触发预执行分支，直接走批派发停车）。 */
const askDelta = (id = 'call_ask') =>
  sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'ask_user', arguments: '{"question":"A 还是 B？","choices":["A","B"]}' } }] } }] })

const userMsg = (text: string): AgentMessage => ({
  id: `u_${text.slice(0, 6)}`,
  role: 'user',
  contentBlocks: [{ type: 'text', text }],
  createdAt: new Date().toISOString()
})

function makeEngine() {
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
    conversationId: 'conv_parallel_ask',
  } as unknown as AgentEngineOptions)
  engine.messages = [userMsg('原始任务')]
  return engine
}

/** 驱动一轮「模型发出 ask_user」的流到停车。 */
async function parkOnAsk(engine: InstanceType<typeof AgentEngine>, host: ReturnType<typeof makeDeferredHost>, id = 'call_ask'): Promise<void> {
  const runP = runnerOf(engine).run(engine.opts, REQ)
  host.pump([askDelta(id)])
  await tick()
  host.pump([finish('tool_calls'), DONE])
  host.complete()
  await runP
  await tick()
}

const toolResultFor = (engine: InstanceType<typeof AgentEngine>, id: string): string =>
  engine.messages
    .flatMap(m => m.contentBlocks)
    .filter(b => b.type === 'tool_result' && (b as { tool_use_id: string }).tool_use_id === id)
    .map(b => (b as { content: string }).content)
    .join('\n')

// ── 1. 并行窗口开启 + wire 占位符 ────────────────────────────────────────

describe('parallel window: opens on a pure-ask park', () => {
  it('挂起的 ask id 移交 parkedAskIds，wire 织入 ask 专属占位符，并行消息上线', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    await parkOnAsk(engine, host)

    expect(engine.agentStatus.status).toBe('awaiting_user_input')
    expect(engine.pendingToolIds.has('call_ask')).toBe(true)
    expect(engine.parkedAskIds.size).toBe(0) // 尚无并行窗口

    // 并行消息：startLoop 直驱（生产链经 session-manager.ask → 同一引擎入口）
    const bodiesBefore = host.bodies.length // parkOnAsk 的请求轮占 1
    void engine.startLoop('顺便确认一下项目结构')
    await tick()
    await tick()

    // 窗口登记：寄存器权移交
    expect(engine.parkedAskIds.has('call_ask')).toBe(true)
    expect(engine.pendingToolIds.has('call_ask')).toBe(false)
    expect(engine.agentStatus.status).toBe('streaming')
    // 转录多了并行用户消息 + reconcile 占位符（ask 专属文案）
    const lastUser = engine.messages.filter(m => m.role === 'user').at(-1)
    expect((lastUser?.contentBlocks[0] as { text: string }).text).toContain('顺便确认一下项目结构')
    expect(toolResultFor(engine, 'call_ask')).toContain('awaiting their answer')

    // wire 占位符：并行回合的请求 body 带合成结果（原位替换的锚点）
    expect(host.bodies.length).toBe(bodiesBefore + 1)
    expect(host.bodies[bodiesBefore]).toContain('awaiting their answer')
    expect(host.bodies[bodiesBefore]).toContain('顺便确认一下项目结构')
  })

  it('并行回合收尾且未应答 → 重停 awaiting_user_input（不是 completed）', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    await parkOnAsk(engine, host)

    void engine.startLoop('看看别的')
    await tick()
    await tick()
    // 并行回合自己的输出
    host.pump(textStream('好的，这一段先做完。'))
    host.complete()
    await tick()
    await tick()

    expect(engine.parkedAskIds.has('call_ask')).toBe(false) // 已归还
    expect(engine.pendingToolIds.has('call_ask')).toBe(true) // 回归现行主路
    expect(engine.agentStatus.status).toBe('awaiting_user_input')
    const tools = (engine.agentStatus as { tools?: ToolUseBlock[] }).tools ?? []
    expect(tools.map(t => t.id)).toEqual(['call_ask'])
    // ask 块仍是活卡（queued，可答）
    const askBlock = engine.messages.flatMap(m => m.contentBlocks).find(b => b.type === 'tool_use' && (b as ToolUseBlock).id === 'call_ask') as ToolUseBlock
    expect(askBlock.status).toBe('queued')
  })

  it('重停后再应答 → 走现行 flip+tail 主路完成', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    await parkOnAsk(engine, host)
    void engine.startLoop('看看别的')
    await tick(); await tick()
    host.pump(textStream('先做完这段。'))
    host.complete()
    await tick(); await tick()

    // 重停后的应答走现行路径：addToolResult tail（flip streaming + continueLoopDetached）
    engine.respondToTool('call_ask', 'B')
    await tick()
    expect(engine.parkedAskIds.size).toBe(0)
    expect(toolResultFor(engine, 'call_ask')).toContain('B')
    // tail 续环发出应答轮请求（deferred host 上挂起——不影响断言）
  })
})

// ── 2. 窗口中应答 → 续跑 ────────────────────────────────────────────────

describe('parallel window: answer mid-turn resumes the parked task', () => {
  it('窗口中应答：占位符原位替换、tail 早退、收尾续跑（parkedAsk.resume）', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()

    await parkOnAsk(engine, host)
    const bodiesBefore = host.bodies.length
    void engine.startLoop('先干点别的')
    await tick(); await tick()
    expect(host.bodies.length).toBe(bodiesBefore + 1) // 并行回合请求已上线

    // 窗口中应答：真实答案原位替换合成占位符
    engine.respondToTool('call_ask', '选 B')
    await tick()
    expect(engine.parkedAskAnsweredIds.has('call_ask')).toBe(true)
    expect(toolResultFor(engine, 'call_ask')).toContain('选 B')

    // 并行回合收尾 → 三态：已答 → 续跑（不落 completed）
    host.pump(textStream('别的干完了。'))
    host.complete()
    await tick(); await tick()
    expect(engine.agentStatus.status).not.toBe('completed')
    expect(engine.parkedAskIds.size).toBe(0)

    // 续跑轮：模型读到真实答案继续原任务（第二轮 LLM 请求）
    expect(host.bodies.length).toBe(bodiesBefore + 2)
    expect(host.bodies[bodiesBefore + 1]).toContain('选 B')
    host.pump(textStream('收到 B，按 B 继续。'))
    host.complete()
    await tick(); await tick()
    expect(engine.agentStatus.status).toBe('completed')
  })

  it('续跑轮的收尾是正常 completed（parkedAskIds 已清，不再进三态）', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    await parkOnAsk(engine, host)
    void engine.startLoop('干别的')
    await tick(); await tick()
    engine.respondToTool('call_ask', 'A')
    await tick()
    host.pump(textStream('done'))
    host.complete()
    await tick(); await tick()
    expect(engine.parkedAskIds.size).toBe(0)
    expect(engine.parkedAskAnsweredIds.size).toBe(0)
  })
})

// ── 3. 纯挂起应答与混合挂起（现状语义） ─────────────────────────────────

describe('existing semantics preserved', () => {
  it('纯挂起应答（无并行窗口）：现行 flip + tail 不变，parkedAskIds 全程为空', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    await parkOnAsk(engine, host)

    expect(engine.parkedAskIds.size).toBe(0)
    engine.respondToTool('call_ask', 'A')
    await tick()
    // 现行路径：addToolResult tail 把 awaiting 翻成 streaming 再续环
    expect(engine.agentStatus.status).toBe('streaming')
    expect(toolResultFor(engine, 'call_ask')).toContain('A')
  })

  it('混合挂起（ask + held）：并行发送维持现状打断语义（诚实边界）', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    // 造混合挂起：ask 块 + held 块都在 pending
    const askBlock = { type: 'tool_use', id: 'call_ask', name: 'ask_user', input: { question: 'q', choices: 'a' }, status: 'queued' } as unknown as ToolUseBlock
    const heldBlock = { type: 'tool_use', id: 'call_exec', name: 'exec', input: { command: 'ls' }, status: 'pending' } as unknown as ToolUseBlock
    engine.messages = [...engine.messages, { id: 'm_mixed', role: 'assistant', contentBlocks: [askBlock, heldBlock], createdAt: new Date().toISOString() }]
    engine.pendingToolIds = new Set(['call_ask', 'call_exec'])
    engine.agentStatus = { status: 'awaiting_user_input', tools: [askBlock] }

    void engine.startLoop('并行一句')
    await tick(); await tick()

    // 非纯 ask → 不开窗口：pending 全清（现状打断语义），parkedAskIds 空
    expect(engine.parkedAskIds.size).toBe(0)
    expect(engine.pendingToolIds.size).toBe(0)
    expect(engine.agentStatus.status).toBe('streaming')
  })
})

// ── 4. Renderer 锁 wiring（源扫描 + i18n 双语） ─────────────────────────

describe('renderer unlock wiring', () => {
  const repo = join(__dirname, '..')
  const source = (p: string): string => readFileSync(join(repo, p), 'utf-8')

  it('InputArea 锁 = awaiting && !parallelInputAllowed；占位符三档含并行提示', () => {
    const inputArea = source('src/renderer/src/components/chat/InputArea.tsx')
    expect(inputArea).toContain('isInputDisabled = isAwaitingInput && !parallelInputAllowed')
    expect(inputArea).toContain("t('chatView.sender.parallelInput')")
  })

  it('ChatView 按「无 pending 块」计算并传入自身 InputArea 与 ChatBody；ChatBody 转发两处', () => {
    const chatView = source('src/renderer/src/components/layout/ChatView.tsx')
    expect(chatView).toContain("b.type === 'tool_use' && b.status === 'pending'")
    expect(chatView).toContain('parallelInputAllowed={parallelInputAllowed}')
    const chatBody = source('src/renderer/src/components/chat/ChatBody.tsx')
    // 两处 InputArea 转发（多跳 prop 链每跳都要钉）
    expect((chatBody.match(/parallelInputAllowed=\{parallelInputAllowed\}/g) ?? []).length).toBe(2)
  })

  it('i18n 双语键存在', () => {
    expect((zhDict as { chatView: { sender: Record<string, string> } }).chatView.sender.parallelInput).toBeTruthy()
    expect((enDict as { chatView: { sender: Record<string, string> } }).chatView.sender.parallelInput).toBeTruthy()
  })
})
