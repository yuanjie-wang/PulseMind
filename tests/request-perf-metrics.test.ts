// ── 模型输出性能指标（2027-01-02）──────────────────────────────────────────
// 三层钉子：① 真 StreamRunner 计时（TTFT 从请求发出到首个内容块，requestMs
// 到流结束，两者不混用回合墙钟 processingMs）；② message_stats 增量通道透传
// ttftMs/requestMs（会话结束后的消息级统计更新走这条，不靠全量保存）；
// ③ 持久化/查询接线源码扫描（DB 层是 better-sqlite3 Electron ABI，vitest
// 不可直开，真库端到端由 scripts/probe-usage-analytics-db.mjs 覆盖）。

import { readFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

// Same HOME sandbox as streaming-preexec.test.ts — the engine import chain
// touches real stores and must never write into the user's live ~/.pulsemind.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-request-perf-'))

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { openaiAdapter } = await import('../src/renderer/src/llm/OpenAIAdapter')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')
const { diffMessageStats, messageStatsSignature } = await import('../src/shared/agent-session/message-stats')

import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { setHost } from '../src/renderer/src/agent/host'
import type { AgentEngineOptions, AgentMessage } from '../src/renderer/src/agent/AgentEngine'

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

const tick = () => new Promise((r) => setTimeout(r, 10))

// ── harness（streaming-preexec 同款 deferred host）───────────────────────

type Runner = {
  run(opts: AgentEngineOptions, req: { apiUrl: string; headers: Record<string, string>; resolvedBody: unknown }): Promise<void>
}
const REQ = { apiUrl: 'https://example.invalid/v1/chat/completions', headers: {}, resolvedBody: {} }
const runnerOf = (engine: InstanceType<typeof AgentEngine>): Runner =>
  (engine as unknown as { streamRunner: Runner }).streamRunner

function makeDeferredHost(): PulseHost & { pump(chunks: string[]): void; complete(): void } {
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
      const p = pending.get(requestId)
      if (!p) return
      pending.delete(requestId)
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
  } as unknown as PulseHost & { pump(chunks: string[]): void; complete(): void }
  const h = host as unknown as { pump(chunks: string[]): void; complete(): void }
  h.pump = (chunks: string[]) => {
    if (!liveId) throw new Error('pump before any request')
    for (const c of chunks) for (const fn of [...chunkListeners]) fn({ requestId: liveId, data: c })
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
const TEXT_DELTA = sse({ choices: [{ delta: { content: '你好' } }] })
const finish = (reason: string) =>
  sse({ choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
const DONE = 'data: [DONE]\n\n'

const userMsg = (text: string): AgentMessage => ({
  id: `u_${text.slice(0, 6)}`,
  role: 'user',
  contentBlocks: [{ type: 'text', text }],
  createdAt: new Date().toISOString(),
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
    conversationId: 'conv_request_perf',
  } as unknown as AgentEngineOptions)
  engine.messages = [userMsg('性能测试')]
  return engine
}

// ── ① 真 StreamRunner 计时 ───────────────────────────────────────────────

describe('StreamRunner per-request performance timing', () => {
  it('records TTFT at first content block and requestMs at stream end (not round processingMs)', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    let clock = 1000
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
      const runP = runnerOf(engine).run(engine.opts, REQ)
      // 请求发出时刻 = 1000（apiFetchStream 之前）
      expect(engine.currentRequestId).toBeTruthy()
      await tick()
      clock = 1250
      host.pump([TEXT_DELTA])
      await tick()
      clock = 2250
      host.pump([finish('stop'), DONE])
      host.complete()
      await runP
      await tick()

      const assistant = engine.messages.filter((m) => m.role === 'assistant')
      expect(assistant).toHaveLength(1)
      expect(assistant[0].ttftMs).toBe(250)
      expect(assistant[0].requestMs).toBe(1250)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('a fresh request re-measures from its own send time (no cross-request carryover)', async () => {
    const host = makeDeferredHost()
    setHost(host)
    const engine = makeEngine()
    engine.continueLoop = async () => {}
    let clock = 5000
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
      const runA = runnerOf(engine).run(engine.opts, REQ)
      await tick()
      clock = 5200
      host.pump([TEXT_DELTA])
      await tick()
      clock = 5600
      host.pump([finish('stop'), DONE])
      host.complete()
      await runA
      await tick()

      clock = 9000
      const runB = runnerOf(engine).run(engine.opts, REQ)
      await tick()
      clock = 9400
      host.pump([TEXT_DELTA])
      await tick()
      clock = 10000
      host.pump([finish('stop'), DONE])
      host.complete()
      await runB
      await tick()

      const assistant = engine.messages.filter((m) => m.role === 'assistant')
      expect(assistant).toHaveLength(2)
      expect({ ttftMs: assistant[0].ttftMs, requestMs: assistant[0].requestMs }).toEqual({ ttftMs: 200, requestMs: 600 })
      expect({ ttftMs: assistant[1].ttftMs, requestMs: assistant[1].requestMs }).toEqual({ ttftMs: 400, requestMs: 1000 })
    } finally {
      nowSpy.mockRestore()
    }
  })
})

// ── ② message_stats 增量通道 ─────────────────────────────────────────────

describe('message_stats diff carries performance fields', () => {
  it('signature and update include ttftMs/requestMs; absent values stay omitted', () => {
    const msg = { id: 'm1', role: 'assistant', contentBlocks: [], createdAt: '2027-01-02T00:00:00.000Z', ttftMs: 250, requestMs: 1250 } as AgentMessage
    const bare = { id: 'm2', role: 'assistant', contentBlocks: [], createdAt: '2027-01-02T00:00:00.000Z' } as AgentMessage
    expect(messageStatsSignature(msg)).not.toBe(messageStatsSignature({ ...msg, ttftMs: 999 }))
    expect(messageStatsSignature(bare)).toBe('|||||')

    const registry = new Map<string, string>()
    const first = diffMessageStats(registry, [msg, bare])
    expect(first).toEqual([{ messageId: 'm1', ttftMs: 250, requestMs: 1250 }])
    // unchanged → no patch
    expect(diffMessageStats(registry, [msg, bare])).toEqual([])
    // turn-end stamping changes processingMs only → performance fields still carried
    const stamped = { ...msg, processingMs: 9000 }
    expect(diffMessageStats(registry, [stamped, bare])).toEqual([
      { messageId: 'm1', processingMs: 9000, ttftMs: 250, requestMs: 1250 },
    ])
  })
})

// ── ③ wiring 源码扫描 ────────────────────────────────────────────────────

describe('request performance wiring', () => {
  it('stream-runner: clocks start at apiFetchStream; ttft clamped to requestMs; set on assistant message', () => {
    const src = read('src/renderer/src/agent/engine/stream-runner.ts')
    expect(src).toContain('let requestStartedAt = 0')
    expect(src).toContain('let firstTokenAt: number | null = null')
    expect(src).toContain('const markFirstToken = (): void => {')
    // first token marked on both block start and delta
    expect(src.match(/markFirstToken\(\)/g)?.length).toBe(2)
    expect(src).toContain('requestStartedAt = performance.now()')
    expect(src).toContain('const requestMs = requestStartedAt > 0 ?')
    expect(src).toContain('Math.min(requestMs, Math.round(firstTokenAt - requestStartedAt))')
    expect(src).toContain('...(ttftMs !== undefined ? { ttftMs } : {})')
    expect(src).toContain('...(requestMs !== undefined ? { requestMs } : {})')
  })

  it('types + converters carry both fields in both directions', () => {
    expect(read('src/renderer/src/types/agent.ts')).toContain('ttftMs?: number')
    expect(read('src/renderer/src/types/agent.ts')).toContain('requestMs?: number')
    expect(read('src/shared/types/conversation.ts')).toContain('ttftMs?: number')
    expect(read('src/shared/types/conversation.ts')).toContain('requestMs?: number')
    const conv = read('src/renderer/src/utils/message-utils.ts')
    expect(conv.match(/ttftMs: m\.ttftMs/g)?.length).toBe(2)
    expect(conv.match(/requestMs: m\.requestMs/g)?.length).toBe(2)
  })

  it('message_stats transport: payload type + session-manager persist + mirror patch', () => {
    expect(read('src/shared/agent-protocol/payloads.ts')).toMatch(/ttftMs\?: number[\s\S]*?requestMs\?: number/)
    const mirror = read('src/shared/agent-session/mirror.ts')
    expect(mirror).toContain('...(u.ttftMs !== undefined ? { ttftMs: u.ttftMs } : {})')
    expect(mirror).toContain('...(u.requestMs !== undefined ? { requestMs: u.requestMs } : {})')
    const manager = read('src/main/agent/session-manager.ts')
    expect(manager).toContain('ttftMs: u.ttftMs,')
    expect(manager).toContain('requestMs: u.requestMs,')
  })

  it('database: columns in CREATE + ALTER migrations + performance covering index', () => {
    const src = read('src/main/storage/database.ts')
    expect(src).toMatch(/CREATE TABLE IF NOT EXISTS messages \([\s\S]*?ttft_ms\s+INTEGER[\s\S]*?request_ms\s+INTEGER/)
    expect(src).toContain('ALTER TABLE messages ADD COLUMN ttft_ms INTEGER')
    expect(src).toContain('ALTER TABLE messages ADD COLUMN request_ms INTEGER')
    expect(src).toContain('CREATE INDEX IF NOT EXISTS idx_messages_performance ON messages(role, created_at, request_ms, ttft_ms, output_tokens, conversation_id)')
    // 索引必须建在迁移之后
    expect(src.indexOf('idx_messages_performance')).toBeGreaterThan(src.indexOf('ALTER TABLE messages ADD COLUMN request_ms INTEGER'))
  })

  it('conversation.db: both full-save upserts, load path and updateMessageStats carry the columns; fork does not', () => {
    const src = read('src/main/storage/conversation.db.ts')
    const upserts = src.match(/INSERT INTO messages[^;]+/g) ?? []
    const perfUpserts = upserts.filter((s) => s.includes('ttft_ms') && s.includes('request_ms'))
    expect(perfUpserts).toHaveLength(2)
    for (const upsert of perfUpserts) {
      expect(upsert).toContain('ttft_ms = excluded.ttft_ms')
      expect(upsert).toContain('request_ms = excluded.request_ms')
    }
    // 每处 upsertMsg.run 都传 msg.ttftMs / msg.requestMs（两处全量保存）
    expect(src.match(/msg\.ttftMs \?\? null/g)?.length).toBe(2)
    expect(src.match(/msg\.requestMs \?\? null/g)?.length).toBe(2)
    // load path
    expect(src).toMatch(/SELECT id, role, content, content_blocks[\s\S]*?ttft_ms, request_ms/)
    expect(src).toContain('ttftMs: m.ttft_ms ?? undefined, requestMs: m.request_ms ?? undefined')
    // incremental update
    expect(src).toContain("if (data.ttftMs !== undefined) { updates.push('ttft_ms = ?'); params.push(data.ttftMs) }")
    expect(src).toContain("if (data.requestMs !== undefined) { updates.push('request_ms = ?'); params.push(data.requestMs) }")
    // fork 不复制性能列（与计费清零同口径，避免历史重复进入性能统计）
    const forkInsert = upserts.find((s) => s.includes('processing_ms, auto_summary)'))
    expect(forkInsert).toBeTruthy()
    expect(forkInsert).not.toContain('ttft_ms')
    expect(forkInsert).not.toContain('request_ms')
  })

  it('stats.db + handler fallback + page wiring', () => {
    const stats = read('src/main/storage/stats.db.ts')
    expect(stats).toContain('export function getPerformanceByProfile(windowDays: number | null)')
    expect(stats).toContain("WHERE m.role = 'assistant' AND m.request_ms IS NOT NULL ${where}")
    const handler = read('src/main/ipc/conversation.handler.ts')
    expect(handler).toMatch(/performance: \{\s*overall: \{ requests: 0, outputTokens: 0, avgTtftMs: null, avgDurationMs: null, tokensPerSecond: null \},\s*byProfile: \[\],\s*\}/)
    const page = read('src/renderer/src/components/layout/StatisticsPage.tsx')
    expect(page).toContain('const performanceStats = analytics?.performance')
    expect(page).toContain('performanceStats.overall.requests > 0')
  })
})
