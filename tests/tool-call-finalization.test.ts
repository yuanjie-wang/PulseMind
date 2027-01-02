// ── Tool-call finalization allowlist (2026-12-31, OpenCode 2.7 PR #75446 同款) ──
// 只有「干净的完成原因」(end_turn / tool_use / stop_sequence) 才能 finalize 并
// 派发本轮工具调用。其余原因——content_filter、未知串、null、pause_turn、refusal——
// 一律不派发,并丢弃未确认的 tool_use 块(max_tokens 例外:保留块 + 合成截断结果,
// 既有设计)。同时钉死 Anthropic dispatcher 的完成闸:一条流只完成一次,usage-only
// message_delta 不再提前按 null 收口(message_stop 作非常规网关的最后兜底)。
//
// 分三层:
//   1. canFinalizeTools 纯矩阵;
//   2. Anthropic dispatcher 事件序列(usage-only delta / 双 delta / message_stop);
//   3. 真 StreamRunner + 真 OpenAIAdapter 跑假 host(thinking-only-retry 同款夹具):
//      content_filter / 未知原因 / max_tokens / 合法 tool_calls 四路行为。

import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canFinalizeTools } from '../src/renderer/src/llm/stop-reasons'

// Same HOME sandbox as thinking-only-retry.test.ts — the engine import chain
// touches real stores and must never write into the user's live ~/.pulsemind.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-tool-finalize-'))

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { openaiAdapter } = await import('../src/renderer/src/llm/OpenAIAdapter')
const { anthropicAdapter } = await import('../src/renderer/src/llm/AnthropicAdapter')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')

import type { PulseHost } from '../src/renderer/src/agent/host/types'
import type { StreamEventHandlers } from '../src/renderer/src/llm/stream-types'
import { setHost } from '../src/renderer/src/agent/host'
import type { AgentEngineOptions } from '../src/renderer/src/agent/AgentEngine'

const tick = () => new Promise((r) => setTimeout(r, 10))

// ── 1. allowlist matrix ────────────────────────────────────────────────

describe('canFinalizeTools — allowlist, not denylist', () => {
  it('true only for the three confirmed clean completion reasons', () => {
    for (const reason of ['end_turn', 'tool_use', 'stop_sequence']) {
      expect(canFinalizeTools(reason), reason).toBe(true)
    }
  })

  it('false for truncated / filtered / absent / unknown reasons', () => {
    for (const reason of ['max_tokens', 'content_filter', 'pause_turn', 'refusal', 'brand_new_reason', '', 'stop', 'tool_calls', null, undefined]) {
      expect(canFinalizeTools(reason as string | null | undefined), String(reason)).toBe(false)
    }
  })
})

// ── 2. Anthropic dispatcher completion gate ───────────────────────────

const anthropicFrame = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`

function record(): { events: unknown[][]; handlers: StreamEventHandlers } {
  const events: unknown[][] = []
  const handlers: StreamEventHandlers = {
    onContentBlockStart: (index, block) => { events.push(['start', index, block]) },
    onContentBlockDelta: (index, delta) => { events.push(['delta', index, delta]) },
    onContentBlockStop: (index) => { events.push(['stop', index]) },
    onStreamComplete: (stopReason, usage) => { events.push(['complete', stopReason, usage ?? null]) },
    onError: (error) => { events.push(['error', error]) },
  }
  return { events, handlers }
}

describe('Anthropic dispatcher — one stream completes once, only on a stop_reason', () => {
  it('a usage-only message_delta does not complete; the later stop_reason delta completes once', () => {
    const { events, handlers } = record()
    const p = anthropicAdapter.createStreamParser(handlers)
    p.processChunk(
      anthropicFrame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
      anthropicFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } }) +
      // gateway emits a usage-only delta mid-stream (stop_reason absent)
      anthropicFrame('message_delta', { type: 'message_delta', usage: { output_tokens: 3 } }) +
      anthropicFrame('content_block_stop', { type: 'content_block_stop', index: 0 }) +
      anthropicFrame('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }) +
      anthropicFrame('message_stop', { type: 'message_stop' })
    )
    p.flush()
    const completes = events.filter((e) => e[0] === 'complete')
    expect(completes).toHaveLength(1)
    expect(completes[0]).toEqual(['complete', 'tool_use', { inputTokens: 0, outputTokens: 9 }])
  })

  it('a trailing message_stop after a completed delta does not complete twice', () => {
    const { events, handlers } = record()
    const p = anthropicAdapter.createStreamParser(handlers)
    p.processChunk(
      anthropicFrame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }) +
      anthropicFrame('message_stop', { type: 'message_stop' })
    )
    p.flush()
    expect(events.filter((e) => e[0] === 'complete')).toEqual([
      ['complete', 'end_turn', { inputTokens: 0, outputTokens: 7 }],
    ])
  })

  it('message_stop with no stop_reason ever closes with null (non-finalizable, tools will be discarded)', () => {
    const { events, handlers } = record()
    const p = anthropicAdapter.createStreamParser(handlers)
    p.processChunk(anthropicFrame('message_stop', { type: 'message_stop' }))
    p.flush()
    expect(events).toEqual([['complete', null, { inputTokens: 0, outputTokens: 0 }]])
  })

  it('an error frame after completion reports only the error (never a second complete)', () => {
    const { events, handlers } = record()
    const p = anthropicAdapter.createStreamParser(handlers)
    p.processChunk(
      anthropicFrame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }) +
      anthropicFrame('error', { type: 'error', error: { message: 'Overloaded' } })
    )
    p.flush()
    expect(events.filter((e) => e[0] === 'complete')).toHaveLength(1)
    expect(events.filter((e) => e[0] === 'error')).toEqual([['error', 'Overloaded']])
  })
})

// ── 3. StreamRunner + OpenAIAdapter behavior over a fake host ───────────

type Runner = {
  run(opts: AgentEngineOptions, req: { apiUrl: string; headers: Record<string, string>; resolvedBody: unknown }): Promise<void>
}
const REQ = { apiUrl: 'https://example.invalid/v1/chat/completions', headers: {}, resolvedBody: {} }
const runnerOf = (engine: InstanceType<typeof AgentEngine>): Runner =>
  (engine as unknown as { streamRunner: Runner }).streamRunner

function makeStreamHost(): PulseHost & { pump(chunks: string[]): void } {
  const chunkListeners = new Set<(d: { requestId: string; data: string }) => void>()
  const doneListeners = new Set<(d: { requestId: string }) => void>()
  const queue: string[][] = []
  const noop = () => Promise.resolve([] as unknown[])
  const host = {
    onApiStreamChunk: (fn: (d: { requestId: string; data: string }) => void) => { chunkListeners.add(fn); return () => { chunkListeners.delete(fn) } },
    onApiStreamError: () => () => {},
    onApiStreamDone: (fn: (d: { requestId: string }) => void) => { doneListeners.add(fn); return () => { doneListeners.delete(fn) } },
    onApiStreamRetry: () => () => {},
    apiFetchStream: async (requestId: string) => {
      const chunks = queue.shift() ?? []
      for (const c of chunks) for (const fn of [...chunkListeners]) fn({ requestId, data: c })
      for (const fn of [...doneListeners]) fn({ requestId })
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
  } as unknown as PulseHost & { pump(chunks: string[]): void }
  ;(host as unknown as { pump(chunks: string[]): void }).pump = (chunks: string[]) => { queue.push(chunks) }
  return host
}

const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`
const TOOL_DELTA = sse({
  choices: [{
    // 'browser'（exec 档，永不预执行——加速三刀 B 后 webfetch 是预执行族，
    // 会让中流钩子污染本组的派发计数）
    delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'browser', arguments: '{"code":"1"}' } }] },
  }],
})
const TEXT_DELTA = sse({ choices: [{ delta: { content: '让我查一下。' } }] })
const finish = (reason: string) =>
  sse({ choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
const DONE = 'data: [DONE]\n\n'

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
    conversationId: 'conv_tool_finalize',
  } as unknown as AgentEngineOptions)
  return engine
}

describe('StreamRunner: non-finalizable completion reasons never dispatch', () => {
  it('content_filter discards the unconfirmed tool call, keeps the text, completes as unknown', async () => {
    const host = makeStreamHost()
    setHost(host)
    const engine = makeEngine()
    let dispatched = 0
    let continueCalls = 0
    engine.continueLoop = async () => { continueCalls += 1 }
    engine.toolExecutor.execBrowser = async (t) => { dispatched += 1; engine.addToolResult(t.id, 'ok', false) }

    host.pump([TEXT_DELTA, TOOL_DELTA, finish('content_filter'), DONE])
    await runnerOf(engine).run(engine.opts, REQ)
    await tick()

    expect(dispatched).toBe(0)
    expect(continueCalls).toBe(0)
    const assistant = engine.messages.filter((m) => m.role === 'assistant')
    expect(assistant).toHaveLength(1)
    // 文本保留、未确认的 tool_use 被丢弃(下一请求不会再看到幽灵调用)
    expect(assistant[0].contentBlocks.some((b) => b.type === 'text')).toBe(true)
    expect(assistant[0].contentBlocks.some((b) => b.type === 'tool_use')).toBe(false)
    expect(engine.agentStatus).toEqual({ status: 'completed', stopReason: 'unknown' })
  })

  it('content_filter with ONLY a tool call neither dispatches nor enters the thinking-only retry', async () => {
    const host = makeStreamHost()
    setHost(host)
    const engine = makeEngine()
    let dispatched = 0
    let continueCalls = 0
    engine.continueLoop = async () => { continueCalls += 1 }
    engine.toolExecutor.execBrowser = async (t) => { dispatched += 1; engine.addToolResult(t.id, 'ok', false) }

    host.pump([TOOL_DELTA, finish('content_filter'), DONE])
    await runnerOf(engine).run(engine.opts, REQ)
    await tick()

    expect(dispatched).toBe(0)
    // provider 已明确拦截:不做「只输出思考」式自动重发
    expect(continueCalls).toBe(0)
    expect(engine.agentStatus).toEqual({ status: 'completed', stopReason: 'unknown' })
  })

  it('an unknown finish reason discards the unconfirmed tool call the same way', async () => {
    const host = makeStreamHost()
    setHost(host)
    const engine = makeEngine()
    let dispatched = 0
    engine.continueLoop = async () => {}
    engine.toolExecutor.execBrowser = async (t) => { dispatched += 1; engine.addToolResult(t.id, 'ok', false) }

    host.pump([TOOL_DELTA, finish('brand_new_reason'), DONE])
    await runnerOf(engine).run(engine.opts, REQ)
    await tick()

    expect(dispatched).toBe(0)
    const assistant = engine.messages.filter((m) => m.role === 'assistant')
    expect(assistant).toHaveLength(1)
    expect(assistant[0].contentBlocks.some((b) => b.type === 'tool_use')).toBe(false)
  })
})

describe('StreamRunner: the two paths that keep their contract', () => {
  it('max_tokens keeps the tool call and answers it with a synthetic truncated result (no dispatch)', async () => {
    const host = makeStreamHost()
    setHost(host)
    const engine = makeEngine()
    let dispatched = 0
    let continueCalls = 0
    engine.continueLoop = async () => { continueCalls += 1 }
    engine.toolExecutor.execBrowser = async (t) => { dispatched += 1; engine.addToolResult(t.id, 'ok', false) }

    host.pump([TOOL_DELTA, finish('length'), DONE])
    await runnerOf(engine).run(engine.opts, REQ)
    await tick()

    expect(dispatched).toBe(0)
    // 既有设计:块保留(有配对结果),合成截断结果回给模型重试
    const assistant = engine.messages.filter((m) => m.role === 'assistant')
    expect(assistant[0].contentBlocks.some((b) => b.type === 'tool_use')).toBe(true)
    const synthetic = engine.messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => m.contentBlocks)
      .find((b) => b.type === 'tool_result' && b.tool_use_id === 'call_1') as { content?: string } | undefined
    expect(synthetic?.content ?? '').toMatch(/interrupted by the token limit/i)
    expect(continueCalls).toBeGreaterThanOrEqual(1) // maxTokens.continue 走了 detached 续环
  })

  it('tool_calls (valid completion) still dispatches the tool exactly once', async () => {
    const host = makeStreamHost()
    setHost(host)
    const engine = makeEngine()
    let dispatched = 0
    engine.continueLoop = async () => {}
    engine.toolExecutor.execBrowser = async (t) => { dispatched += 1; engine.addToolResult(t.id, 'ok', false) }

    host.pump([TOOL_DELTA, finish('tool_calls'), DONE])
    await runnerOf(engine).run(engine.opts, REQ)
    await tick()

    expect(dispatched).toBe(1)
  })
})
