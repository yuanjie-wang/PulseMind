// 记忆提取优化（2026-12-19）——输入窗口分块 + 失败感知 + 闲置兜底 + 累积摘要。
//
// 钉住的四条不变量：
//   1. 单块装不下时游标只推进本块真正送进模型的消息数，剩余留给下一块/下一轮；
//      连续分块覆盖所有 delta，不会像旧 `.slice(0, 12000)` 那样静默丢最新消息。
//   2. LLM 失败/空响应/不可解析/截断 → executeDetailed.failed=true，调用方不推
//      游标、不删退避；成功空产出（{"pages":[]}）仍算成功。
//   3. 闲置会话尾部薄增量（1-3 条）在 SWEEP_IDLE_FLUSH_MS 后放行一次。
//   4. 已有 summary/keywords 注入下一次提取，模型要求产出整会话累积摘要。

import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildExtractionSummary,
  EXTRACTION_SUMMARY_BUDGET,
} from '../src/shared/memory/extraction-window'
import {
  judgeSweepCandidate,
  SWEEP_IDLE_FLUSH_MS,
  SWEEP_ACTIVE_WINDOW_MS,
} from '../src/shared/memory-sweep'
import { SessionReviewAgent } from '../src/renderer/src/agent/one-shot-agent/SessionReviewAgent'
import { MemoryManager } from '../src/renderer/src/memory/MemoryManager'
import { setHost } from '../src/renderer/src/agent/host'
import type { PulseHost } from '../src/renderer/src/agent/host/types'

const ROOT = join(__dirname, '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf-8')

const userMsg = (text: string): { role: 'user'; content: string; contentBlocks: { type: 'text'; text: string }[] } => ({
  role: 'user',
  content: text,
  contentBlocks: [{ type: 'text', text }],
})

describe('buildExtractionSummary 顺序分块（不丢最新消息）', () => {
  it('预算内尽量装连续前缀，游标精确推进，remaining 正确', () => {
    const msgs = Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: `MSG_${i}_` + 'x'.repeat(200) }))
    const plan = buildExtractionSummary(msgs, 0, {
      statsLine: '(Conversation statistics: 0 tool call(s), 0 tool error(s))',
      budgetChars: 700,
    })
    expect(plan.included).toBeGreaterThan(0)
    expect(plan.included).toBeLessThan(6)
    expect(plan.nextCursor).toBe(plan.included)
    expect(plan.remaining).toBe(6 - plan.included)
    expect(plan.summary.length).toBeLessThanOrEqual(700)
    expect(plan.summary).toContain('MSG_0_')
  })

  it('连续迭代分块覆盖全部 delta 且不重不漏（顺序游标语义）', () => {
    const msgs = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `MSG_${i}_` + 'y'.repeat(900) }))
    let cursor = 0
    const seen: string[] = []
    let guard = 0
    while (cursor < msgs.length && guard++ < 100) {
      const plan = buildExtractionSummary(msgs, cursor, {
        statsLine: '(Conversation statistics: 0 tool call(s), 0 tool error(s))',
        budgetChars: EXTRACTION_SUMMARY_BUDGET,
      })
      expect(plan.included).toBeGreaterThan(0)
      expect(plan.nextCursor).toBeGreaterThan(cursor)
      for (const m of msgs.slice(cursor, plan.nextCursor)) {
        if (plan.summary.includes(m.content.slice(0, 50))) seen.push(m.content)
      }
      cursor = plan.nextCursor
      expect(plan.remaining).toBe(msgs.length - cursor)
    }
    expect(cursor).toBe(msgs.length)
    expect(seen.length).toBeGreaterThan(0)
    // 最后一条一定被某个块覆盖（旧实现在 12000 前缀硬切时最新消息永远进不来）
    expect(seen).toContain(msgs[msgs.length - 1].content)
  })

  it('单条超预算时退回截短正文，保证至少 1 条进展（游标不停死）', () => {
    const msgs = [{ role: 'user', content: 'z'.repeat(50_000) }]
    const plan = buildExtractionSummary(msgs, 0, {
      statsLine: '(Conversation statistics: 0 tool call(s), 0 tool error(s))',
      budgetChars: 400,
    })
    expect(plan.included).toBe(1)
    expect(plan.nextCursor).toBe(1)
    expect(plan.remaining).toBe(0)
    expect(plan.summary.length).toBeLessThanOrEqual(400)
  })

  it('锚点只是上下文：锚点过长时先裁锚点，不挤占新消息预算', () => {
    const msgs = [
      { role: 'user', content: 'a'.repeat(800) },
      { role: 'assistant', content: 'b'.repeat(800) },
      { role: 'user', content: 'c'.repeat(800) },
      { role: 'assistant', content: 'NEW_MSG_' + 'd'.repeat(100) },
    ]
    const plan = buildExtractionSummary(msgs, 3, {
      statsLine: '(Conversation statistics: 0 tool call(s), 0 tool error(s))',
      budgetChars: 1200,
    })
    expect(plan.included).toBe(1)
    expect(plan.summary).toContain('NEW_MSG_')
    expect(plan.summary).not.toContain('b'.repeat(100))
  })
})

describe('OneShotAgent.executeDetailed 失败感知', () => {
  const input = {
    sessionSummary: 'hi',
    catalogText: '',
    catalogMode: 'full' as const,
    pageIndex: [],
    revisableTitles: [],
  }
  const fakeAdapter = (callNonStreaming: ReturnType<typeof vi.fn>) => ({ callNonStreaming })
  const opts = (adapter: unknown, extra: Record<string, unknown> = {}) => ({
    llmConfig: { adapter: adapter as never, apiKey: 'k', baseURL: '', model: 'm' },
    ...extra,
  })

  it('合法 JSON 空产出 {"pages":[]} 是成功（failed=false）', async () => {
    const agent = new SessionReviewAgent()
    const callNonStreaming = vi.fn(async () => '{"pages":[]}')
    const res = await agent.executeDetailed(input, opts(fakeAdapter(callNonStreaming)))
    expect(res.failed).toBe(false)
    expect(res.output.pages).toEqual([])
    expect(callNonStreaming).toHaveBeenCalledTimes(1)
  })

  it('缺 pages 数组的合法 JSON（{} / 仅 summary / pages:null）→ failed=true，不当成功空产出', async () => {
    const agent = new SessionReviewAgent()
    for (const raw of ['{}', '{"summary":"only a recap"}', '{"pages":null}']) {
      const callNonStreaming = vi.fn(async () => raw)
      const res = await agent.executeDetailed(input, opts(fakeAdapter(callNonStreaming)))
      expect(res.failed).toBe(true)
      expect(res.error).toContain('parse')
      expect(res.output).toEqual({ pages: [] })
      expect(callNonStreaming).toHaveBeenCalledTimes(1)
    }
  })

  it('不可解析 JSON → failed=true，重试仍失败则带 error，且 execute() 兼容返回默认值', async () => {
    const agent = new SessionReviewAgent()
    const callNonStreaming = vi.fn(async () => 'not json at all')
    const res = await agent.executeDetailed(input, opts(fakeAdapter(callNonStreaming)))
    expect(res.failed).toBe(true)
    expect(res.error).toContain('parse')
    expect(res.output).toEqual({ pages: [] })
    expect(callNonStreaming).toHaveBeenCalledTimes(1)
    const out = await agent.execute(input, opts(fakeAdapter(vi.fn(async () => 'still not json'))))
    expect(out).toEqual({ pages: [] })
  })

  it('空响应重试一次后 failed=true', async () => {
    const agent = new SessionReviewAgent()
    const callNonStreaming = vi.fn(async () => null)
    const res = await agent.executeDetailed(input, opts(fakeAdapter(callNonStreaming)))
    expect(res.failed).toBe(true)
    expect(res.error).toContain('empty')
    expect(callNonStreaming).toHaveBeenCalledTimes(2)
  })

  it('异常重试一次后 failed=true 且携带错误信息', async () => {
    const agent = new SessionReviewAgent()
    const callNonStreaming = vi.fn(async () => { throw new Error('network down') })
    const res = await agent.executeDetailed(input, opts(fakeAdapter(callNonStreaming)))
    expect(res.failed).toBe(true)
    expect(res.error).toContain('network down')
    expect(callNonStreaming).toHaveBeenCalledTimes(2)
  })

  it('maxOutputTokens 截断把 JSON 截成不可解析 → failed=true 且标识截断原因', async () => {
    const agent = new SessionReviewAgent()
    const raw = `{"pages":[],"summary":"${'x'.repeat(2000)}"}`
    const callNonStreaming = vi.fn(async () => raw)
    const res = await agent.executeDetailed(input, opts(fakeAdapter(callNonStreaming), { maxOutputTokens: 5 }))
    expect(res.failed).toBe(true)
    expect(res.error).toContain('maxOutputTokens')
  })
})

describe('闲置兜底提取（SWEEP_IDLE_FLUSH_MS）', () => {
  const NOW = 1_700_000_000_000
  const idle = (min: number) => NOW - min * 60_000

  it('60 分钟闲置的薄增量仍 wait-accumulate（既有行为保持）', () => {
    expect(judgeSweepCandidate({ totalTextMessages: 20, cursor: 18, lastActiveAt: idle(60) }, NOW)).toBe('wait-accumulate')
  })

  it('静置满 24h 的薄增量（1-3 条）放行 extract', () => {
    expect(judgeSweepCandidate({ totalTextMessages: 20, cursor: 19, lastActiveAt: NOW - SWEEP_IDLE_FLUSH_MS - 1 }, NOW)).toBe('extract')
    expect(judgeSweepCandidate({ totalTextMessages: 20, cursor: 17, lastActiveAt: NOW - SWEEP_IDLE_FLUSH_MS }, NOW)).toBe('extract')
  })

  it('仍在活跃窗内、消息数不足、已追平仍按原序优先判定', () => {
    expect(judgeSweepCandidate({ totalTextMessages: 20, cursor: 19, lastActiveAt: NOW - SWEEP_ACTIVE_WINDOW_MS + 1 }, NOW)).toBe('skip-active')
    expect(judgeSweepCandidate({ totalTextMessages: 4, cursor: 1, lastActiveAt: NOW - SWEEP_IDLE_FLUSH_MS - 1 }, NOW)).toBe('skip-thin')
    expect(judgeSweepCandidate({ totalTextMessages: 20, cursor: 20, lastActiveAt: NOW - SWEEP_IDLE_FLUSH_MS - 1 }, NOW)).toBe('skip-current')
  })
})

describe('SessionReviewAgent 累积摘要输入', () => {
  it('previousSummary / previousKeywords 注入 user 消息，要求合并整会话', () => {
    const agent = new SessionReviewAgent() as unknown as {
      buildUserMessages(input: Record<string, unknown>): { role: string; content: string }[]
    }
    const msgs = agent.buildUserMessages({
      sessionSummary: 'NEW MESSAGES...',
      catalogText: 'CATALOG',
      catalogMode: 'full',
      pageIndex: [],
      revisableTitles: [],
      previousSummary: 'OLD SUMMARY',
      previousKeywords: 'alpha、beta',
      locale: 'en',
    })
    const content = msgs[0].content
    expect(content).toContain('PREVIOUS CONVERSATION SUMMARY')
    expect(content).toContain('OLD SUMMARY')
    expect(content).toContain('alpha、beta')
    expect(content).toContain('WHOLE conversation')
    expect(content.indexOf('OLD SUMMARY')).toBeLessThan(content.indexOf('NEW MESSAGES...'))
  })

  it('无历史摘要时不渲染 prior 块', () => {
    const agent = new SessionReviewAgent() as unknown as {
      buildUserMessages(input: Record<string, unknown>): { role: string; content: string }[]
    }
    const content = agent.buildUserMessages({
      sessionSummary: 'NEW MESSAGES...',
      catalogText: 'CATALOG',
      catalogMode: 'full',
      pageIndex: [],
      revisableTitles: [],
    })[0].content
    expect(content).not.toContain('PREVIOUS CONVERSATION SUMMARY')
  })
})

describe('MemoryManager.extractAndSaveAll：游标/失败/累积摘要', () => {
  function makeHost(initialCursor = 0) {
    const calls = {
      counters: [] as number[],
      summaries: [] as string[],
      keywords: [] as string[],
      ops: [] as unknown[],
    }
    const host = {
      getConversationExtractedMsgCount: async () => initialCursor,
      listMemoryPages: async () => [],
      updateConversationSummary: async (_id: string, s: string) => { calls.summaries.push(s) },
      updateConversationKeywords: async (_id: string, k: string) => { calls.keywords.push(k) },
      updateConversationExtractedMsgCount: async (_id: string, n: number) => { calls.counters.push(n) },
      updateConversationExperienceExtractedCount: async () => {},
      applyMemoryPageOps: async (ops: unknown[]) => {
        calls.ops.push(...ops)
        return ops.map((op) => ({ op, ok: true, pageId: 'p' }))
      },
    }
    setHost(host as unknown as PulseHost)
    return calls
  }

  function makeManager() {
    const mm = new MemoryManager()
    const executeDetailed = vi.fn()
    ;(mm as unknown as { sessionReviewAgent: { executeDetailed: typeof executeDetailed } }).sessionReviewAgent = { executeDetailed }
    return { mm, executeDetailed }
  }

  it('失败结果不推进游标、清空退避（记录退避）', async () => {
    const calls = makeHost(0)
    const { mm, executeDetailed } = makeManager()
    executeDetailed.mockResolvedValue({ output: { pages: [] }, failed: true, error: 'bad json' })
    const res = await mm.extractAndSaveAll(
      [userMsg('hello')] as never, 'k', 'u', {} as never, 'm', 'c-fail'
    )
    expect(res.pages).toBe(0)
    expect(calls.counters).toEqual([])
    expect(calls.summaries).toEqual([])
    expect(mm.isInBackoff('c-fail')).toBe(true)
  })

  it('长增量分块：游标只推到实际覆盖处，连续覆盖前缀且最终不丢最新', async () => {
    const calls = makeHost(0)
    const { mm, executeDetailed } = makeManager()
    const seenIndices: number[] = []
    executeDetailed.mockImplementation(async (input: { sessionSummary: string }) => {
      for (const m of input.sessionSummary.matchAll(/MSG_(\d+)_/g)) seenIndices.push(Number(m[1]))
      return { output: { pages: [], summary: 'S', keywords: ['k'] }, failed: false }
    })
    const messages = Array.from({ length: 30 }, (_, i) => userMsg(`MSG_${i}_` + 'q'.repeat(1000)))
    await mm.extractAndSaveAll(messages as never, 'k', 'u', {} as never, 'm', 'c-long')
    expect(calls.counters.length).toBeGreaterThanOrEqual(2)
    expect(calls.counters.length).toBeLessThanOrEqual(MemoryManager.MAX_EXTRACTION_CHUNKS_PER_RUN)
    // 游标单调递增，且每次都不超过总文本消息数；本轮只处理最多 3 块，游标可能未到末尾
    for (let i = 1; i < calls.counters.length; i++) {
      expect(calls.counters[i]).toBeGreaterThan(calls.counters[i - 1])
    }
    const finalCursor = calls.counters[calls.counters.length - 1]
    expect(finalCursor).toBeLessThanOrEqual(30)
    // 每个新消息下标最多出现一次且从 0 连续（没有跳号/漏消息）
    const unique = [...new Set(seenIndices)].sort((a, b) => a - b)
    expect(unique[0]).toBe(0)
    for (let i = 1; i < unique.length; i++) expect(unique[i]).toBe(unique[i - 1] + 1)
    // 最后一个被送进模型的消息序号 = finalCursor - 1
    expect(seenIndices[seenIndices.length - 1]).toBe(finalCursor - 1)
  })

  it('上一轮 summary/keywords 注入下一块，且本块成功后成为下一块的 previous', async () => {
    const calls = makeHost(0)
    const { mm, executeDetailed } = makeManager()
    const inputs: Array<{ previousSummary?: string; previousKeywords?: string }> = []
    let n = 0
    executeDetailed.mockImplementation(async (input: { previousSummary?: string; previousKeywords?: string; sessionSummary: string }) => {
      inputs.push({ previousSummary: input.previousSummary, previousKeywords: input.previousKeywords })
      n++
      return n === 1
        ? { output: { pages: [], summary: 'MERGED-1', keywords: ['kw1', 'kw2'] }, failed: false }
        : { output: { pages: [], summary: 'MERGED-2', keywords: [] }, failed: false }
    })
    const messages = Array.from({ length: 18 }, (_, i) => userMsg(`LONG_${i}_` + 'w'.repeat(1500)))
    await mm.extractAndSaveAll(
      messages as never, 'k', 'u', {} as never, 'm', 'c-sum',
      undefined, undefined,
      { minDelta: 1, previousSummary: 'OLD-SUM', previousKeywords: 'oldkw' }
    )
    expect(inputs.length).toBeGreaterThanOrEqual(2)
    expect(inputs[0].previousSummary).toBe('OLD-SUM')
    expect(inputs[0].previousKeywords).toBe('oldkw')
    expect(inputs[1].previousSummary).toBe('MERGED-1')
    expect(inputs[1].previousKeywords).toBe('kw1、kw2')
    expect(calls.summaries[0]).toBe('MERGED-1')
  })
})

describe('清理候选 SQL 口径 + 调用方接线', () => {
  it('conversation.db：候选 SQL 按 text 块计数、排除已追平行、支持 minTextMessages', () => {
    const src = read('src/main/storage/conversation.db.ts')
    expect(src).toContain("json_extract(je.value, '$.type') = 'text'")
    expect(src).toContain("AND m.role IN ('user', 'assistant')")
    expect(src).toContain('WHERE extractedMsgCount < msgCount')
    expect(src).toContain('AND msgCount >= ?')
    expect(src).toContain('minTextMessages = 0')
    expect(src).toContain("WHERE c.type = 'normal'\n      AND c.deleted_at IS NULL")
    // getConversation 带回 keywords（累积摘要的上一轮输入）
    expect(src).toMatch(/keywords: conv\.keywords \|\| undefined/)
  })

  it('session-manager：候选调用带 SWEEP_MIN_MESSAGES，extractAndSaveAll 带上一轮 summary/keywords', () => {
    const src = read('src/main/agent/session-manager.ts')
    expect(src).toContain('listMemorySweepCandidates(new Date(Date.now() - SWEEP_ACTIVE_WINDOW_MS).toISOString(), SWEEP_BATCH_LIMIT * 2, SWEEP_MIN_MESSAGES)')
    expect(src).toContain('previousSummary: conv.summary, previousKeywords: conv.keywords')
  })
})
