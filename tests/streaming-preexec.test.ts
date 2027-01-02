// ── 流式工具预执行（2026-12-31，革新点①「把工具延迟藏进生成时间」）──
// 并行读族的 tool_use 参数 JSON 在流中闭合的瞬间（IncrementalJsonTracker 的
// justCompleted）提前交给 executor 跑——执行与剩余生成时间重叠；onStreamComplete
// 派发时由 execution-flow.settlePreExecuted 复用结果，按 addToolResult 正常路径
// 重放结算，绝不重跑。三条不变量：
//   1. 单一执行（预执行 OR 派发执行，不两次）；
//   2. 结算必须发生在派发后（预执行窗口内 addToolResult 被捕获分支拦进 hold，
//      不落转写——assistant 消息此刻还没 append）；
//   3. 迟到结算诚实蒸发（hold 即锚点）：steer/stop 后旧 promise 的结算被捕获
//      进自己的 hold、永不投递——丢弃面严格等于预执行管线自己启动的执行；
//      台账不按 run() 换新，入口只清扫旧请求的 done 条目（在途的留着接迟到结算）。
// write/exec 与 serial 组一律不预执行——M1 steer「丢弃在途 tool_use」语义的前提。
// 夹具：真 StreamRunner + 真 OpenAIAdapter + mid-stream-steer 同款 deferred host
// （流真正悬在半空，pump 完整参数、finish 与 DONE 分开投喂）。

import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Same HOME sandbox as tool-call-finalization.test.ts — the engine import chain
// touches real stores and must never write into the user's live ~/.pulsemind.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-streaming-preexec-'))

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { openaiAdapter } = await import('../src/renderer/src/llm/OpenAIAdapter')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')
const { preExecutableFamily } = await import('../src/renderer/src/agent/engine/tool-tiers')

import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { setHost } from '../src/renderer/src/agent/host'
import type { AgentEngineOptions, AgentMessage } from '../src/renderer/src/agent/AgentEngine'
import type { SurfaceDescriptor } from '../src/shared/ui-surface/types'

const tick = () => new Promise((r) => setTimeout(r, 10))

// ── harness（mid-stream-steer 同款 deferred host）─────────────────────────

type Runner = {
  run(opts: AgentEngineOptions, req: { apiUrl: string; headers: Record<string, string>; resolvedBody: unknown }): Promise<void>
}
const REQ = { apiUrl: 'https://example.invalid/v1/chat/completions', headers: {}, resolvedBody: {} }
const runnerOf = (engine: InstanceType<typeof AgentEngine>): Runner =>
  (engine as unknown as { streamRunner: Runner }).streamRunner

function makeDeferredHost(): PulseHost & {
  pump(chunks: string[], requestId?: string): void
  complete(): void
  aborted: string[]
} {
  const chunkListeners = new Set<(d: { requestId: string; data: string }) => void>()
  const errorListeners = new Set<(d: { requestId: string; error: string }) => void>()
  const doneListeners = new Set<(d: { requestId: string }) => void>()
  const pending = new Map<string, { resolve: () => void; reject: (e: Error) => void }>()
  let liveId: string | null = null
  const noop = () => Promise.resolve([] as unknown[])
  const host = {
    onApiStreamChunk: (fn: (d: { requestId: string; data: string }) => void) => { chunkListeners.add(fn); return () => { chunkListeners.delete(fn) } },
    onApiStreamError: (fn: (d: { requestId: string; error: string }) => void) => { errorListeners.add(fn); return () => { errorListeners.delete(fn) } },
    onApiStreamDone: (fn: (d: { requestId: string }) => void) => { doneListeners.add(fn); return () => { doneListeners.delete(fn) } },
    onApiStreamRetry: () => () => {},
    apiFetchStream: (requestId: string) => {
      liveId = requestId
      return new Promise<void>((resolve, reject) => { pending.set(requestId, { resolve, reject }) })
    },
    apiAbortStream: (requestId: string) => {
      ;(host as unknown as { aborted: string[] }).aborted.push(requestId)
      const p = pending.get(requestId)
      if (!p) return
      pending.delete(requestId)
      // The REAL abort wire: ERROR event + resolved invoke, never a rejection.
      for (const fn of [...errorListeners]) fn({ requestId, error: 'Request aborted' })
      p.resolve()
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
  } as unknown as PulseHost & { pump(chunks: string[], requestId?: string): void; complete(): void; aborted: string[] }
  const h = host as unknown as { pump(chunks: string[], requestId?: string): void; complete(): void; aborted: string[] }
  h.aborted = []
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
const TEXT_DELTA = sse({ choices: [{ delta: { content: '先看一眼。' } }] })
const finish = (reason: string) =>
  sse({ choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
const DONE = 'data: [DONE]\n\n'
/** 一次 delta 带完整参数——tracker 在这一拍 justCompleted（预执行钩子的触发形态）。 */
const searchDelta = (id = 'call_1') =>
  sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'search', arguments: '{"query":"pulsemind"}' } }] } }] })
const writeDelta = (id = 'call_w') =>
  sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'write', arguments: '{"file_path":"notes.md","content":"hello"}' } }] } }] })
/** id 在但 function.name 缺席——OpenAI 网关下 block.name 落 'unknown'（安全缺省的形态）。 */
const anonymousDelta = (id = 'call_9') =>
  sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { arguments: '{"query":"x"}' } }] } }] })

const UI = { marker: 'ui-card' } as unknown as SurfaceDescriptor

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
    conversationId: 'conv_streaming_preexec',
  } as unknown as AgentEngineOptions)
  engine.messages = [userMsg('原始任务')]
  return engine
}

/** 读族 executor 桩：镜像真 executor 的入口 running 标记，gate 未决时挂起
 *  （「工具在流式期间仍在跑」的形态），结算走 addToolResult（带上 ui，
 *  钉捕获分支的五参透传）。 */
function stubReadExecutor(engine: InstanceType<typeof AgentEngine>, gate?: { promise: Promise<void> }) {
  const calls: string[] = []
  engine.toolExecutor.execReadOnlyTools = async (tools: Array<{ id: string; status?: string }>) => {
    for (const t of tools) { calls.push(t.id); t.status = 'running' }
    if (gate) await gate.promise
    for (const t of tools) engine.addToolResult(t.id, 'ok', false, undefined, undefined, UI)
  }
  return calls
}

const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

const toolResultsOf = (engine: InstanceType<typeof AgentEngine>, id: string) =>
  engine.messages
    .filter((m) => m.role === 'user')
    .flatMap((m) => m.contentBlocks)
    .filter((b) => b.type === 'tool_result' && (b as { tool_use_id: string }).tool_use_id === id)

// ── 0. 单一来源谓词 ───────────────────────────────────────────────────────

describe('preExecutableFamily — 与 dispatchToolExecution 分区逐字同源（① + 加速三刀 B）', () => {
  it('READ_TIER_TOOLS → read；page read → page-read；serial 读组 → webfetch/serial-read；副作用与协议时序一律 null', () => {
    for (const name of ['read', 'list_dir', 'find', 'search', 'code_index', 'git_status', 'git_diff', 'git_log', 'git_worktree_list', 'office_inspect', 'office_read', 'office_search', 'ocr']) {
      expect(preExecutableFamily({ name }), name).toBe('read')
    }
    for (const name of ['page_list_tabs', 'page_get_content', 'page_scroll', 'page_wait']) {
      expect(preExecutableFamily({ name }), name).toBe('page-read')
    }
    expect(preExecutableFamily({ name: 'webfetch' }), 'webfetch').toBe('webfetch')
    for (const name of ['exec_logs', 'exec_list', 'recall', 'tool_result_search']) {
      expect(preExecutableFamily({ name }), name).toBe('serial-read')
    }
    // 副作用写（memory_save）/exec 档（script）/协议时序（finish_stage）不预执行
    for (const name of ['write', 'edit', 'browser', 'spawn_agent', 'script', 'memory_save', 'ask_user', 'page_click', 'page_execute_js', 'unknown']) {
      expect(preExecutableFamily({ name }), name).toBeNull()
    }
  })
})

// ── 1+2. justCompleted 即预执行；派发复用 ────────────────────────────────

describe('pre-exec: starts at justCompleted, replays at dispatch', () => {
  it('参数闭合的瞬间预执行启动（流未结束），结果被捕获、不落转写', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    let continueCalls = 0
    engine.continueLoop = async () => { continueCalls += 1 }
    const gate = deferred()
    const calls = stubReadExecutor(engine, gate)

    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([TEXT_DELTA, searchDelta()])
    await tick()

    // 流还在半空（host 的 pending 未决），executor 已经被调——执行与生成重叠
    expect(calls).toEqual(['call_1'])
    expect(engine.preExecCaptures.get('call_1')?.hold.done).toBe(false)
    // 结果未落转写（assistant 消息尚未 append——先落会产生悬空 tool_result）
    expect(toolResultsOf(engine, 'call_1')).toHaveLength(0)
    // 流式预览里工具卡已在跑（观感层：边说边干）
    const previewTool = engine.streamingBlocks.find((b) => b.type === 'tool_use') as { id: string; status: string } | undefined
    expect(previewTool?.id).toBe('call_1')
    expect(previewTool?.status).toBe('running')

    gate.resolve()
    await tick()
    // 捕获分支拦下了结算：hold 落袋、转写仍干净、loop 没有被触发
    expect(engine.preExecCaptures.get('call_1')?.hold.done).toBe(true)
    expect(engine.preExecCaptures.get('call_1')?.hold.content).toBe('ok')
    expect(toolResultsOf(engine, 'call_1')).toHaveLength(0)
    expect(continueCalls).toBe(0)

    host.complete()
    await runP
  })

  it('派发复用：finish(tool_use) 后恰好重放一次，块 completed、ui 透传、条目摘除', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    let continueCalls = 0
    engine.continueLoop = async () => { continueCalls += 1 }
    const gate = deferred()
    const calls = stubReadExecutor(engine, gate)

    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([TEXT_DELTA, searchDelta()])
    await tick()
    gate.resolve()
    await tick()
    host.pump([finish('tool_calls'), DONE])
    host.complete()
    await runP
    await tick()

    // 单一执行：预执行 + 派发复用 = 恰好一次
    expect(calls).toEqual(['call_1'])
    // 结算发生在派发后：assistant 消息（含 tool_use 块）先落，结果恰好一条
    const assistant = engine.messages.filter((m) => m.role === 'assistant')
    expect(assistant).toHaveLength(1)
    const toolBlock = assistant[0].contentBlocks.find((b) => b.type === 'tool_use') as { id: string; status: string; output?: string; ui?: unknown }
    expect(toolBlock.id).toBe('call_1')
    expect(toolBlock.status).toBe('completed')
    expect(toolBlock.ui).toBe(UI)
    const results = toolResultsOf(engine, 'call_1')
    expect(results).toHaveLength(1)
    expect((results[0] as { content: string }).content).toBe('ok')
    // pending 清空、批尾续环、台账摘除
    expect(engine.pendingToolIds.size).toBe(0)
    expect(continueCalls).toBeGreaterThanOrEqual(1)
    expect(engine.preExecCaptures.size).toBe(0)
  })

  it('派发时仍在途：settlePreExecuted await executor promise 后重放，仍恰好一条', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    const gate = deferred()
    const calls = stubReadExecutor(engine, gate)

    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([searchDelta()])
    await tick()
    // finish 到达时工具还没跑完——dispatch 挂在 settlePreExecuted 的 await 上
    host.pump([finish('tool_calls'), DONE])
    host.complete()
    await tick()
    await tick()
    expect(calls).toEqual(['call_1'])
    expect(toolResultsOf(engine, 'call_1')).toHaveLength(0)

    gate.resolve()
    await runP
    await tick()
    expect(calls).toEqual(['call_1'])
    expect(toolResultsOf(engine, 'call_1')).toHaveLength(1)
    const assistant = engine.messages.filter((m) => m.role === 'assistant')
    expect((assistant[0].contentBlocks.find((b) => b.type === 'tool_use') as { status: string }).status).toBe('completed')
  })
})

// ── 2b. 加速三刀 B：serial 读组预执行（webfetch / exec_logs / recall）──

describe('pre-exec B: serial read groups', () => {
  it('webfetch 参数闭合即预执行（秒级抓取藏进生成尾部），派发复用不重跑', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    const gate = deferred()
    const fetchCalls: string[] = []
    engine.toolExecutor.execWebFetch = async (t: { id: string; status?: string }) => {
      fetchCalls.push(t.id); t.status = 'running'
      if (gate) await gate.promise
      engine.addToolResult(t.id, 'fetched page', false)
    }

    const webfetchDelta = sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_wf', type: 'function', function: { name: 'webfetch', arguments: '{"url":"https://example.invalid"}' } }] } }] })
    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([TEXT_DELTA, webfetchDelta])
    await tick()

    // 流未结束，抓取已在跑
    expect(fetchCalls).toEqual(['call_wf'])
    expect(engine.preExecCaptures.get('call_wf')?.hold.done).toBe(false)

    gate.resolve()
    await tick()
    host.pump([finish('tool_calls'), DONE])
    host.complete()
    await runP
    await tick()

    expect(fetchCalls).toEqual(['call_wf']) // 派发复用，不重跑
    expect(toolResultsOf(engine, 'call_wf')).toHaveLength(1)
  })

  it('recall（serial 组）预执行；同批的 memory_save 不预执行（副作用写）', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    const gate = deferred()
    const otherCalls: string[] = []
    const saveCalls: string[] = []
    engine.toolExecutor.execOtherTool = async (t: { id: string; name: string; status?: string }) => {
      otherCalls.push(t.id); t.status = 'running'
      if (gate) await gate.promise
      engine.addToolResult(t.id, 'recalled', false)
    }
    engine.toolExecutor.execMemoryTool = async (t: { id: string }) => {
      saveCalls.push(t.id)
      engine.addToolResult(t.id, 'saved', false)
    }

    const recallDelta = sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_rec', type: 'function', function: { name: 'recall', arguments: '{"query":"x"}' } }] } }] })
    const saveDelta = sse({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_save', type: 'function', function: { name: 'memory_save', arguments: '{"text":"y"}' } }] } }] })
    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([recallDelta, saveDelta])
    await tick()

    // recall 预执行；memory_save 不预执行
    expect(otherCalls).toEqual(['call_rec'])
    expect(saveCalls).toEqual([])
    expect(engine.preExecCaptures.has('call_rec')).toBe(true)
    expect(engine.preExecCaptures.has('call_save')).toBe(false)

    gate.resolve()
    await tick()
    host.pump([finish('tool_calls'), DONE])
    host.complete()
    await runP
    await tick()

    // 派发各恰好一次：memory 组在派发里本就走 execOtherTool（串行臂），
    // save 的结算也经它——pre-dispatch 断言已锁「recall 预执行、save 不预执行」。
    expect(otherCalls).toEqual(['call_rec', 'call_save'])
    expect(saveCalls).toEqual([])
    expect(toolResultsOf(engine, 'call_rec')).toHaveLength(1)
    expect(toolResultsOf(engine, 'call_save')).toHaveLength(1)
  })
})

// ── 3. write/exec 层与未知名一律不预执行 ─────────────────────────────────

describe('pre-exec gate: writes and unknown names stay post-stream', () => {
  it('write 参数完整也不预执行——派发后照旧跑', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    const writeCalls: string[] = []
    engine.toolExecutor.execWorkspaceTool = async (t: { id: string }) => {
      writeCalls.push(t.id)
      engine.addToolResult(t.id, 'written', false)
    }

    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([TEXT_DELTA, writeDelta()])
    await tick()

    // 流还在半空：write 没有被提前跑（steer 丢弃语义的前提）
    expect(writeCalls).toEqual([])
    expect(engine.preExecCaptures.size).toBe(0)

    host.pump([finish('tool_calls'), DONE])
    host.complete()
    await runP
    await tick()
    expect(writeCalls).toEqual(['call_w'])
    expect(toolResultsOf(engine, 'call_w')).toHaveLength(1)
  })

  it("OpenAI 网关的 name='unknown' 块不预执行（安全缺省），派发走 honest failure", async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    const readCalls = stubReadExecutor(engine)
    const otherCalls: string[] = []
    engine.toolExecutor.execOtherTool = async (t: { id: string }) => {
      otherCalls.push(t.id)
      engine.addToolResult(t.id, 'Error: unknown tool', true)
    }

    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([anonymousDelta()])
    await tick()

    expect(readCalls).toEqual([])
    expect(engine.preExecCaptures.size).toBe(0)

    host.pump([finish('tool_calls'), DONE])
    host.complete()
    await runP
    await tick()
    // 预执行零参与，正常派发把它交给 other 组
    expect(readCalls).toEqual([])
    expect(otherCalls).toEqual(['call_9'])
    expect(toolResultsOf(engine, 'call_9')).toHaveLength(1)
  })
})

// ── 4. steer / content_filter / 守卫 ─────────────────────────────────────

describe('pre-exec vs. steer and non-finalizable stops', () => {
  it('steer 流中打断：tool_use 丢弃、无悬空 tool_result、在途结算被捕获不落转录', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    const gate = deferred()
    stubReadExecutor(engine, gate)

    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([TEXT_DELTA, searchDelta()])
    await tick()
    engine.agentStatus = { status: 'streaming' }
    await engine.steer('转向')
    expect(host.aborted).toHaveLength(1)

    // steer 丢弃在途 tool_use：转录 = 原始任务 + 固化的正文 + 转向指令
    const flat = engine.messages.flatMap((m) => m.contentBlocks)
    expect(flat.some((b) => b.type === 'tool_use')).toBe(false)
    expect(flat.some((b) => b.type === 'tool_result')).toBe(false)

    // 旧 promise 迟到结算：hold 还在（continueLoop 桩不重发请求、台账未重置）
    // → 捕获分支拦下，转写依旧干净
    gate.resolve()
    await runP
    await tick()
    expect(engine.preExecCaptures.get('call_1')?.hold.done).toBe(true)
    expect(engine.messages.flatMap((m) => m.contentBlocks).some((b) => b.type === 'tool_result')).toBe(false)
  })

  it('迟到结算跨 run() 边界：被捕获进自己的 hold、永不投递（hold 即锚点）', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    const gate = deferred()
    stubReadExecutor(engine, gate)

    // 请求 A：参数闭合即预执行（在途），随后被 steer 打断
    const runA = runnerOf(engine).run(engine.opts, REQ)
    host.pump([TEXT_DELTA, searchDelta()])
    await tick()
    engine.agentStatus = { status: 'streaming' }
    await engine.steer('转向')
    await runA

    // 请求 B 起飞（新 run）：入口清扫必须放过在途条目（它还要接住 A 的迟到结算）
    void runnerOf(engine).run(engine.opts, REQ)
    await tick()
    expect(engine.preExecCaptures.get('call_1')).toBeTruthy()

    // A 的 executor 迟到结算 → 被捕获进自己的 hold，转写依旧干净
    gate.resolve()
    await tick()
    expect(engine.preExecCaptures.get('call_1')?.hold.done).toBe(true)
    expect(engine.messages.flatMap((m) => m.contentBlocks).some((b) => b.type === 'tool_result')).toBe(false)

    // 再一个新 run 入口：旧请求的 done 条目被清扫
    void runnerOf(engine).run(engine.opts, REQ)
    await tick()
    expect(engine.preExecCaptures.size).toBe(0)
  })

  it('content_filter 剥块：预执行跑过的结果不落转录、不派发', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    const gate = deferred()
    const calls = stubReadExecutor(engine, gate)

    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([TEXT_DELTA, searchDelta()])
    await tick()
    gate.resolve()
    await tick()
    host.pump([finish('content_filter'), DONE])
    host.complete()
    await runP
    await tick()

    // 未确认的调用被丢弃（2026-12-31 finalize 门），预执行结果随之蒸发
    const assistant = engine.messages.filter((m) => m.role === 'assistant')
    expect(assistant).toHaveLength(1)
    expect(assistant[0].contentBlocks.some((b) => b.type === 'tool_use')).toBe(false)
    expect(engine.messages.flatMap((m) => m.contentBlocks).some((b) => b.type === 'tool_result')).toBe(false)
    expect(calls).toEqual(['call_1']) // 跑过一次（read 无副作用，浪费可接受）
  })

  it('streamingPreExec:false 显式关闭——参数闭合不预执行，派发照旧', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.opts.streamingPreExec = false
    engine.continueLoop = async () => {}
    const gate = deferred()
    const calls = stubReadExecutor(engine, gate)

    const runP = runnerOf(engine).run(engine.opts, REQ)
    host.pump([TEXT_DELTA, searchDelta()])
    await tick()
    expect(calls).toEqual([])
    expect(engine.preExecCaptures.size).toBe(0)

    gate.resolve()
    host.pump([finish('tool_calls'), DONE])
    host.complete()
    await runP
    await tick()
    // 关闭时完全回到串行世界：派发时才跑，恰好一次
    expect(calls).toEqual(['call_1'])
    expect(toolResultsOf(engine, 'call_1')).toHaveLength(1)
  })
})
