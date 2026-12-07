import { describe, expect, it, vi } from 'vitest'
import { ContextCompactor } from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'
import type { CompactionEvent } from '../src/shared/agent-protocol'

// ── Fixtures ──────────────────────────────────────────────────────────

let seq = 0
const text = (t: string): ContentBlock => ({ type: 'text', text: t })

/** One "narrative" sentence of real assistant prose: 55 CJK/full-width chars,
 *  and `estimateTextTokens` prices that at 55 tokens (1 token per char). The
 *  4_000-char narrative gate (SUMMARY_NARRATIVE_MIN_CHARS, D12) only counts
 *  ASSISTANT PROSE, so the fixture's assistant turns must carry real narration —
 *  a `回复：${t}` echo of ~13 chars leaves even a 40-message dropped region far
 *  under the bar and the summary call never fires (the trap this fixture hit). */
const NARRATION =
  '逐条核对术语、数字与条款引用，确认译名一致、格式未被破坏；记录本轮判断、理由与遗留问题，下一轮从这些问题继续。'

const turn = (t: string, i: number): AgentMessage[] => [
  { id: `u${++seq}`, role: 'user', contentBlocks: [text(t)], createdAt: '2026-09-23T10:00:00.000Z' },
  {
    id: `a${++seq}`, role: 'assistant',
    contentBlocks: [text(`回复：第${i}轮已完成。${NARRATION.repeat(5)}`)], createdAt: '2026-09-23T10:00:01.000Z',
  },
]

/** A conversation long enough that the prewarm target drops a region whose
 *  assistant prose clears the 4_000-char narrative gate:
 *   · 40 turns ⇒ 80 messages, ~295 tokens per pair ⇒ copy ≈ 11,800 tokens;
 *   · `contextLength: 5_000` ⇒ floor target 5_000 ⇒ `hardTruncate` keeps ~10
 *     (drops ~68 messages = 34 assistant turns = ~9,700 prose chars ≥ 4_000)
 *     — the summary LLM call fires once, replays follow, the cache is warm;
 *   · `contextLength: 500` (the concurrency/in-flight cases) ⇒ target 500 ⇒ the
 *     same walk hits the MIN_KEEP floor, dropping 70 messages = 35 assistant
 *     turns, well clear of the bar.
 *  A pure-text copy has no tool cycles, so `lightCompact` is a structural no-op
 *  here and `hardTruncate` is the landing tier — that is what makes the walk a
 *  faithful model of the real cut point. */
function makeConversation(): AgentMessage[] {
  return Array.from({ length: 40 }, (_, i) => turn(`第${i + 1}轮的完整需求描述`, i + 1).flat()).flat() as AgentMessage[]
}

function makeCompactor(messages: AgentMessage[], summary = '摘要内容') {
  const runHistorySummary = vi.fn(async (_regionText: string, _instruction?: string) => summary)
  const compactor = new ContextCompactor({
    runHistorySummary,
    getMessages: () => messages,
  })
  return { compactor, runHistorySummary }
}

/**
 * 差距分析 P0-1（2026-09-23）：压缩里贵的不是丢弃，是摘要那次 LLM 调用——它在
 * 请求路径上同步阻塞下一回合。prewarm 把这次调用挪到回合末的空闲窗口，这里钉住
 * 它的契约：摘要落进缓存（下次请求零 LLM）、事件数字真实、小会话直接 no-op。
 * （曾有的第四条「nano 压缩标记还原」随 marks 一起退场——W2 of
 * PLAN-nano-light-trigger-merge 之后归档计划是副本的纯函数，模拟 pass 不留
 * 任何需要隔离的状态。）
 */
describe('compactor.prewarm: the summary moves off the request path', () => {
  it('seeds the cache so the next injectHistorySummary is a zero-LLM cache hit', async () => {
    const messages = makeConversation()
    const { compactor, runHistorySummary } = makeCompactor(messages)

    const event = await compactor.prewarm({ contextLength: 5_000, source: 'post-turn' })
    expect(event).not.toBeNull()
    expect(event!.source).toBe('post-turn')
    expect(runHistorySummary).toHaveBeenCalledTimes(1)
    expect(compactor.getHistorySummary()?.text).toBe('摘要内容')

    // The request path later: same frontier → cache hit, no second LLM call.
    // The copy reads chronologically: the dropped region's user replays first,
    // then the summary, then the kept tail.
    const light = compactor.lightCompact(messages, 500, 0)
    const truncated = compactor.hardTruncate(light, 500, 0)
    const final = await compactor.injectHistorySummary(messages, truncated)
    // Still once: the prewarm covered 32 of the 40 messages this deeper request
    // cut drops, and the 8 uncovered ones (4 assistant turns ≈ 1_140 prose
    // chars) sit under the narrative gate — so the cached text is reused rather
    // than re-summarized.
    expect(runHistorySummary).toHaveBeenCalledTimes(1)
    const summaryIdx = final.findIndex((m) =>
      (m.contentBlocks[0] as { text: string }).text.includes('【历史对话摘要】'))
    expect(summaryIdx).toBeGreaterThan(0) // replays precede it
    expect(final.length).toBe(truncated.length + 1 + summaryIdx)
    expect(final.slice(final.length - truncated.length)).toEqual(truncated) // tail untouched
  })

  it('reports real numbers and rides the summary only when it changed', async () => {
    const messages = makeConversation()
    const { compactor } = makeCompactor(messages)
    const event = (await compactor.prewarm({ contextLength: 5_000, source: 'post-turn' }))!
    expect(event.strategies).toContain('hard')
    expect(event.strategies).toContain('summary')
    expect(event.droppedMessages).toBeGreaterThan(0)
    expect(event.replayedUserMessages).toBeGreaterThan(0)
    expect(event.tokensBefore).toBeGreaterThan(event.tokensAfter)
    expect(event.summary?.text).toBe('摘要内容')

    // A second prewarm at the same frontier: the cache is warm, the summary
    // did NOT change → the event must not re-ship the text.
    const second = await compactor.prewarm({ contextLength: 5_000, source: 'post-turn' })
    expect(second?.summary).toBeUndefined()
  })

  it('carries the /compact instruction into the summary call', async () => {
    const messages = makeConversation()
    const { compactor, runHistorySummary } = makeCompactor(messages)
    await compactor.prewarm({ contextLength: 5_000, source: 'manual', instruction: '重点保留所有决策与理由' })
    expect(runHistorySummary).toHaveBeenCalledWith(expect.any(String), '重点保留所有决策与理由', 'region')
  })

  it('no-ops on a small conversation and serializes concurrent prewarms', async () => {
    const small = turn('只有一轮').flat() as AgentMessage[]
    const { compactor } = makeCompactor(small)
    expect(await compactor.prewarm({ contextLength: 500, source: 'post-turn' })).toBeNull()

    const { compactor: busy } = makeCompactor(makeConversation())
    let release: (v: string) => void = () => {}
    const gate = new Promise<string>((r) => { release = r })
    const slow = vi.fn(async () => { await gate; return '慢摘要' })
    const gated = new ContextCompactor({ runHistorySummary: slow, getMessages: () => makeConversation() })
    const first = gated.prewarm({ contextLength: 500, source: 'post-turn' })
    const second = await gated.prewarm({ contextLength: 500, source: 'manual' })
    expect(second).toBeNull() // in-flight guard
    release('慢摘要')
    expect((await first)?.source).toBe('post-turn')
    expect(slow).toHaveBeenCalledTimes(1)
    void busy
  })

  // review0924 M2, first half: the user's next message lands INSIDE the
  // prewarm's LLM window (that's why the prewarm exists), and the request
  // path's injectHistorySummary must wait out the in-flight summary instead
  // of racing a second concurrent one-shot call.
  it('a request-path injectHistorySummary waits out an in-flight prewarm — one LLM summary, not two', async () => {
    const messages = makeConversation()
    let release: (v: string) => void = () => {}
    const gate = new Promise<string>((r) => { release = r })
    const slow = vi.fn(async () => { await gate; return '慢摘要' })
    const compactor = new ContextCompactor({ runHistorySummary: slow, getMessages: () => messages })

    const prewarmRun = compactor.prewarm({ contextLength: 500, source: 'post-turn' })
    const light = compactor.lightCompact(messages, 500, 0)
    const truncated = compactor.hardTruncate(light, 500, 0)
    const requestPath = compactor.injectHistorySummary(messages, truncated)
    await new Promise((r) => setTimeout(r, 10))
    expect(slow).toHaveBeenCalledTimes(1) // only the prewarm's call so far
    release('慢摘要')
    const [event, final] = await Promise.all([prewarmRun, requestPath])
    expect(event).not.toBeNull()
    expect(slow).toHaveBeenCalledTimes(1) // the request reused it — still once
    expect(compactor.getHistorySummary()?.text).toBe('慢摘要')
    expect(final.some((m) => (m.contentBlocks[0] as { text?: string }).text?.includes('【历史对话摘要】'))).toBe(true)
  })

  // review0924 M2's second half (marks merge across the suspension await) went
  // with the marks themselves — the archive plan is a pure function of the copy
  // since W2 of PLAN-nano-light-trigger-merge, so there is no per-compactor
  // set left for an interleaved request and a prewarm to fight over.
})

// ── Engine wiring: post-turn trigger + /compact ───────────────────────

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { setHost } = await import('../src/renderer/src/agent/host')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')
import type { AgentEngineOptions } from '../src/renderer/src/agent/AgentEngine'
import { fitLineOf, floorLineOf } from '../src/renderer/src/agent/engine/window-budget'

setHost(new Proxy({}, { get: () => () => Promise.resolve([] as unknown[]) }) as never)

/** The engine's trigger line is `T = y − floor(maxTokens × 1.5) − 5_000`
 *  (PLAN-compaction-fit-line M4), computed by the ENGINE and handed to the
 *  compactor, so the stub only has to be priced against it. 20_000 with a
 *  4_000 output ask ⇒ T = 9_000. */
const WINDOW = 20_000
const MAX_TOKENS = 4_000
const LINE = fitLineOf(WINDOW, MAX_TOKENS) // 9_000

function makeEngine(contextLength: number, onCompaction?: (e: CompactionEvent) => void): InstanceType<typeof AgentEngine> {
  return new AgentEngine({
    apiKey: 'test-key', baseURL: 'https://example.invalid', model: 'test-model', maxTokens: MAX_TOKENS,
    contextLength,
    myName: 'tester', soul: '', yourName: 'user',
    adapter: {} as never,
    toolManager: new ToolManager() as never, skillManager: new SkillManager() as never,
    conversationId: 'conv_compaction_preheat',
  } as unknown as AgentEngineOptions, { onCompaction })
}

function stubCompactor(engine: InstanceType<typeof AgentEngine>, price: number, event: CompactionEvent | null) {
  const prewarm = vi.fn(async () => event)
  // The post-turn gate is `priceFullCopy(assembleCopy(), lastRequestOverhead) >
  // T` — the engine's OWN line (fitLineOf in window-budget.ts), not anything on
  // the compactor. The stub therefore only has to supply the price and the
  // prewarm entry point.
  ;(engine as unknown as { compactor: unknown }).compactor = {
    assembleCopy: () => [],
    copyTokens: (_copy: unknown[], _overhead: number) => price,
    priceFullCopy: (_copy: unknown[], _overhead: number) => price,
    lastRequestOverhead: 0,
    prewarm,
  }
  return prewarm
}

const compactionEvent = (): CompactionEvent => ({
  ts: Date.now(), source: 'post-turn', strategies: ['hard', 'summary'],
  droppedMessages: 12, replayedUserMessages: 5, tokensBefore: 80_000, tokensAfter: 30_000,
  summary: { firstKeptId: 'u1', text: '摘要' },
})

// `price > T` is the ONE predicate (D11): the engine prices the full copy and
// compares against the fit line, then hands the SAME line and the TOTAL window
// to the prewarm — a prewarm compressed against a different denominator would
// summarize too late or never.
describe('engine: post-turn prewarm trigger', () => {
  it('prewarms and emits when the copy is already over the fit line', async () => {
    const seen: CompactionEvent[] = []
    const engine = makeEngine(WINDOW, (e) => seen.push(e))
    const prewarm = stubCompactor(engine, LINE + 500, compactionEvent()) // 9_500 > 9_000
    engine.schedulePostTurnCompaction()
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(prewarm).toHaveBeenCalledWith({
      contextLength: WINDOW, source: 'post-turn', fitLine: LINE, floorLine: floorLineOf(WINDOW),
    })
    expect(seen[0].droppedMessages).toBe(12)
  })

  it('stays idle at/below the fit line, for spawned sub-agents, and while manual is armed', async () => {
    const engine = makeEngine(WINDOW)
    const below = stubCompactor(engine, LINE, compactionEvent()) // 9_000 ≤ 9_000
    engine.schedulePostTurnCompaction()
    await new Promise((r) => setTimeout(r, 0))
    expect(below).not.toHaveBeenCalled()

    const spawned = makeEngine(WINDOW)
    ;(spawned as unknown as { isSpawnedSubAgent: boolean }).isSpawnedSubAgent = true
    const spawnedPrewarm = stubCompactor(spawned, LINE + 500, compactionEvent())
    spawned.schedulePostTurnCompaction()
    await new Promise((r) => setTimeout(r, 0))
    expect(spawnedPrewarm).not.toHaveBeenCalled()

    const manual = makeEngine(WINDOW)
    ;(manual as unknown as { manualCompactActive: boolean }).manualCompactActive = true
    const manualPrewarm = stubCompactor(manual, LINE + 500, compactionEvent())
    manual.schedulePostTurnCompaction()
    await new Promise((r) => setTimeout(r, 0))
    expect(manualPrewarm).not.toHaveBeenCalled()
  })

  it('fires from handleEndTurnResponse — the clean boundary', () => {
    const engine = makeEngine(WINDOW)
    const prewarm = stubCompactor(engine, LINE + 500, compactionEvent())
    engine.messages = [
      { id: 'u1', role: 'user', contentBlocks: [text('任务')], createdAt: '2026-09-23T10:00:00.000Z' },
      { id: 'a1', role: 'assistant', contentBlocks: [text('完成')], createdAt: '2026-09-23T10:00:05.000Z' },
    ]
    engine.handleEndTurnResponse('end_turn')
    expect(prewarm).toHaveBeenCalledTimes(1)
  })

  it('/compact arms the sticky force, prewarms with the instruction, and refuses mid-turn', async () => {
    const engine = makeEngine(WINDOW, () => {})
    const manualEvent = { ...compactionEvent(), source: 'manual' } as CompactionEvent
    const prewarm = stubCompactor(engine, 500, manualEvent)
    const event = await engine.compactNow('保留所有决策')
    expect(event?.source).toBe('manual')
    // The manual force is the user's explicit ask: it aims at the same floor as
    // every other cut and carries no fit line — it must not be gated by the
    // passive trigger it is meant to pre-empt.
    expect(prewarm).toHaveBeenCalledWith({
      contextLength: WINDOW, source: 'manual', instruction: '保留所有决策', floorLine: floorLineOf(WINDOW),
    })
    // The force must survive across requests — the triggers are stateless and
    // re-read the full live history each time, so a one-shot force would
    // re-inflate the very next copy.
    expect((engine as unknown as { manualCompactActive: boolean }).manualCompactActive).toBe(true)

    engine.agentStatus = { status: 'streaming' }
    const busyPrewarm = stubCompactor(engine, 500, null)
    await expect(engine.compactNow()).resolves.toBeNull()
    expect(busyPrewarm).not.toHaveBeenCalled()
  })

  it('emits cumulative passCount/totalFreedTokens and carries them across passes', async () => {
    // 环形浮窗要的是会话级累计（2026-12-05）：漏斗把累计值写在事件上，
    // 随 last_compaction 落库；下一次发射从这里继续加。
    const seen: CompactionEvent[] = []
    const engine = makeEngine(WINDOW, (e) => seen.push(e))
    stubCompactor(engine, 500, {
      ...compactionEvent(), source: 'manual', tokensBefore: 80_000, tokensAfter: 30_000,
    })
    await engine.compactNow()
    stubCompactor(engine, 500, {
      ...compactionEvent(), source: 'manual', tokensBefore: 45_000, tokensAfter: 35_000,
    })
    await engine.compactNow()
    expect(seen).toHaveLength(2)
    expect(seen[0].passCount).toBe(1)
    expect(seen[0].totalFreedTokens).toBe(50_000)
    expect(seen[1].passCount).toBe(2)
    expect(seen[1].totalFreedTokens).toBe(60_000)
    expect(engine.lastCompaction?.passCount).toBe(2)
  })

  it('a legacy persisted lastCompaction (no cumulative fields) counts as one prior pass', async () => {
    // 冷启动时 session-manager 把旧版落库事件灌回 lastCompaction：它确实
    // 是一次压缩事实的载体，升级后的第一次发射从「已有 1 次」继续数。
    const engine = makeEngine(WINDOW)
    engine.lastCompaction = { ...compactionEvent(), tokensBefore: 60_000, tokensAfter: 20_000 }
    stubCompactor(engine, 500, { ...compactionEvent(), source: 'manual', tokensBefore: 80_000, tokensAfter: 30_000 })
    const event = await engine.compactNow()
    expect(event?.passCount).toBe(2)
    expect(event?.totalFreedTokens).toBe(90_000)
  })

  it('a refill_breaker notification does not advance the count', () => {
    const seen: CompactionEvent[] = []
    const engine = makeEngine(WINDOW, (e) => seen.push(e))
    const emit = (engine as unknown as { emitCompaction: (e: CompactionEvent) => void }).emitCompaction.bind(engine)
    emit({ ...compactionEvent(), strategies: ['nano'], tokensBefore: 80_000, tokensAfter: 30_000 })
    emit({ ...compactionEvent(), strategies: ['refill_breaker'], droppedMessages: 0, tokensBefore: 9_000, tokensAfter: 9_000 })
    expect(seen).toHaveLength(2)
    expect(seen[1].passCount).toBe(1)
    expect(seen[1].totalFreedTokens).toBe(50_000)
  })
})
