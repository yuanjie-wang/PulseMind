// 压缩摘要覆盖回归（2026-09-29，conv_20260927170026 复盘）：三个叠在一起的缺陷
// 让长工具会话的摘要机制整体失效——
//   A. injectHistorySummaryInto 的丢区只数 hardTruncate 砍掉的消息
//      (lightCompacted.length - truncated.length)，lightCompact 才是长会话的
//      主力（实测 618/806），于是摘要和用户消息重放被整段跳过：模型每请求静默
//      丢掉数百条历史、零补偿。
//   B. lightCompact 触发后无目标清仓（砍到 8K 热区为止），模型长时只拿到窗口
//      的 11-18%。
//   C. prewarm 的 droppedCount 同病：light-only 丢弃时返回 null，摘要预热失灵。
//   D. 摘要增量扩展（branch 3）每个前沿推进都发一次 LLM 调用。
//
// 2026-11-28（PLAN-compaction-fit-line D12）：摘要准入换成**叙事门槛**——
// `worthSummarizing` 只数 assistant 的 text 块（`narrativeCharsOf`，thinking /
// tool_use / tool_result / 用户文本全记 0），阈值 4K 字符。纯工具马拉松因此
// 拿不到摘要（体积便宜、散文才稀缺），所以 A/C 的夹具必须带真实散文：不带
// 散文的形态由 A 组末尾的**阴性钉**覆盖（正是「不该发就不发」）。
import { describe, expect, it, vi } from 'vitest'
import { ContextCompactor, SUMMARY_NARRATIVE_MIN_CHARS } from '../src/renderer/src/agent/engine/context-compactor'
import { estimateMessagesTokens } from '../src/renderer/src/agent/engine/context-estimate'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-09-29T00:00:00.000Z'
let seq = 0

const text = (t: string): ContentBlock => ({ type: 'text', text: t })

/** 一轮完整工具循环：assistant(text? + thinking + tool_use) → user(tool_result)。
 *  用 tier-2 的 read（nano 每 20 个才压一档）：马拉松里 light 之所以是主力
 *  丢弃层，靠的正是 tier-2 工具 + 思考块只增不减，nano 压不完。
 *  `proseChars > 0` 时挂一段 assistant 散文——D12 叙事门槛只认它。 */
function cycle(i: number, resultChars: number, proseChars = 0, thinkingChars = 3_000): AgentMessage[] {
  const blocks: ContentBlock[] = []
  if (proseChars > 0) blocks.push(text(`第${i}轮小结：` + '述'.repeat(proseChars)))
  blocks.push({ type: 'thinking', thinking: `第${i}轮推理。`.padEnd(thinkingChars, '思') })
  blocks.push({ type: 'tool_use', id: `tu${i}`, name: 'read', input: { file_path: `f-${i}.txt` } })
  return [
    {
      id: `a${++seq}`, role: 'assistant', createdAt: AT,
      contentBlocks: blocks,
    },
    {
      id: `u${++seq}`, role: 'user', createdAt: AT,
      contentBlocks: [
        { type: 'tool_result', tool_use_id: `tu${i}`, content: `result-${i}-` + '果'.repeat(resultChars) },
      ] as ContentBlock[],
    },
  ]
}

function makeCompactor(messages: AgentMessage[], summary = '摘要内容') {
  const runHistorySummary = vi.fn(async (_regionText: string, _instruction?: string) => summary)
  const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })
  return { compactor, runHistorySummary }
}

/** 80 轮 × 5K 中文结果 ≈ 40 万 token 的转写：200K 窗口下 light 是唯一实际
 *  丢弃层（hard 的 0.9 线在 light 收完后永远够不到）——马拉松的稳定形态。
 *  散文每 `proseEvery` 轮一段（实测 48 轮被丢时 4 段 × 1.5K = 6K > 4K 门槛），
 *  保留「散文稀疏、体积靠工具堆」的真实比例，而不是每轮都写总结。 */
function makeCycles(n: number, resultChars: number, proseEvery = 10, proseChars = 1_500): AgentMessage[] {
  const msgs: AgentMessage[] = [{ id: `u0`, role: 'user', createdAt: AT, contentBlocks: [text('初始任务')] }]
  for (let i = 0; i < n; i++) {
    msgs.push(...cycle(i, resultChars, i % proseEvery === 0 ? proseChars : 0))
  }
  return msgs
}

// ── A：light-only 丢弃必须有摘要 + 用户重放 ───────────────────────────

describe('injectHistorySummaryInto: the dropped region spans light AND hard', () => {
  it('summarizes the region light skeletonized AND hard truncated (the marathon shape)', async () => {
    const msgs = makeCycles(80, 5000) // 400K tokens vs a 200K window
    const { compactor, runHistorySummary } = makeCompactor(msgs)

    const nano = compactor.nanoCompact(msgs)
    const light = compactor.lightCompact(nano, 200_000, 0)
    // Skeleton light preserves every assistant prose paragraph (text-only
    // shells), so the narrative loss — and therefore the summary material —
    // comes from hard's prefix truncation. Force it with a lower target.
    const truncated = compactor.hardTruncate(light, 150_000, 0)
    expect(nano.length - light.length).toBeGreaterThan(0) // light dropped tool halves
    expect(light.length - truncated.length).toBeGreaterThan(0) // hard dropped the old prose shells

    const final = await compactor.injectHistorySummary(msgs, truncated)

    expect(runHistorySummary).toHaveBeenCalledTimes(1)
    // The summarizer saw the region's REAL tool results — the oldest cycles and
    // a middle light-dropped cycle — not just hard's (empty) share. The middle
    // marker is derived from the ACTUAL dropped prefix (nano's retention table
    // decides how many cycles light has to drop, so a hard-coded cycle number
    // would pin yesterday's archive economics).
    const region = runHistorySummary.mock.calls[0][0] as string
    const keptIds = new Set(truncated.map((m) => m.id))
    const droppedMarkers = msgs
      .filter((m) => !keptIds.has(m.id))
      .flatMap((m) => m.contentBlocks)
      .filter((b): b is ContentBlock & { type: 'tool_result'; content: string } => b.type === 'tool_result')
      .map((b) => b.content.match(/^result-\d+-/)?.[0])
      .filter((m): m is string => !!m)
    expect(droppedMarkers.length).toBeGreaterThan(2)
    expect(region).toContain(droppedMarkers[0])
    expect(region).toContain(droppedMarkers[Math.floor(droppedMarkers.length / 2)])
    expect(region).not.toContain('result-79-') // the kept tail is not "dropped"
    // Frontier = the newest DROPPED message (hole-shape key), never the kept
    // tail's start — that pinning is what froze the old cache.
    const frontier = msgs.filter((m) => !keptIds.has(m.id)).at(-1)!.id
    expect(compactor.getHistorySummary()?.firstKeptId).toBe(frontier)
    expect(frontier).not.toBe(truncated[0].id)
    // Copy shape: [replays…, summary, …kept tail untouched].
    const summaryIdx = final.findIndex((m) =>
      (m.contentBlocks[0] as { text?: string }).text?.includes('【历史对话摘要】'))
    expect(summaryIdx).toBeGreaterThanOrEqual(0)
    expect(final.slice(final.length - truncated.length)).toEqual(truncated)
  })

  it('replays the dropped region\'s user words verbatim (they ride the same region)', async () => {
    const msgs: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('记住：交付物必须是 xlsx 而不是 csv')] },
      ...makeCycles(80, 5000),
    ]
    const { compactor } = makeCompactor(msgs)
    const nano = compactor.nanoCompact(msgs)
    const light = compactor.lightCompact(nano, 200_000, 0)
    const truncated = compactor.hardTruncate(light, 200_000, 0)
    const final = await compactor.injectHistorySummary(msgs, truncated)
    const replayed = final.find((m) =>
      m.id === 'u-intent' &&
      (m.contentBlocks[0] as { text?: string }).text?.includes('xlsx 而不是 csv'))
    expect(replayed).toBeDefined()
  })

  it('a prose-free tool marathon does NOT buy a summary — the narrative gate holds', async () => {
    // 阴性钉（D12）：体积便宜、散文稀缺——整段被丢区只有 thinking 与
    // tool_result，`narrativeCharsOf` 读 0，远在 4K 门槛下。此时不发 LLM、
    // 不盖戳、不改缓存，区域继续累积（自愈臂），下一刀再判。
    const msgs = makeCycles(80, 5000, 10, 0)
    const { compactor, runHistorySummary } = makeCompactor(msgs)
    const nano = compactor.nanoCompact(msgs)
    const light = compactor.lightCompact(nano, 200_000, 0)
    const truncated = compactor.hardTruncate(light, 200_000, 0)
    expect(nano.length - light.length).toBeGreaterThan(0) // 确实丢了东西…
    expect(SUMMARY_NARRATIVE_MIN_CHARS).toBe(4_000)        // …门槛本身没被悄悄下调

    const final = await compactor.injectHistorySummary(msgs, truncated)
    expect(runHistorySummary).toHaveBeenCalledTimes(0)
    expect(compactor.getHistorySummary()).toBeNull()
    expect(final.some((m) =>
      (m.contentBlocks[0] as { text?: string }).text?.includes('【历史对话摘要】'))).toBe(false)
  })
})

// ── B：lightCompact 是按目标的步长（触发线/margin/下限/账本随 epoch 退役）──
//
// 2026-11-20 的形态里 light 自带 0.7 触发线、0.12 回收 margin、0.02 地板、
// 0.5×窗托底与「丢弃账本」；epoch 之后这些都是 `directCut` 的事，light 只回答
// 「按这个目标丢到哪」：最老优先、整周期、连续后缀、落点 ≤ 目标。

describe('lightCompact: a step that lands just under the named target', () => {
  it('lands under the target, dropping whole old cycles only', () => {
    const msgs = makeCycles(80, 5000) // ~341K vs a 200K target
    const { compactor } = makeCompactor(msgs)
    const compacted = compactor.lightCompact(msgs, 200_000, 0)

    const keptH = estimateMessagesTokens(compacted)
    expect(keptH).toBeLessThanOrEqual(200_000)
    // 整周期粒度（3K 思考 + 5K 结果 ≈ 8K/轮）：落点在一轮之内，不再有 margin
    // 预先多丢。
    expect(keptH).toBeGreaterThan(190_000)
    // …but never a wipe: light 不会退化成清仓。
    expect(keptH).toBeGreaterThan(100_000)

    const survivors = compacted
      .flatMap((m) => m.contentBlocks)
      .filter((b): b is Extract<ContentBlock, { type: 'tool_result' }> => b.type === 'tool_result')
    const byId = new Map(survivors.map((b) => [(b as { tool_use_id: string }).tool_use_id, b] as const))
    const keptIds = [...byId.keys()].map((id) => Number(id.slice(2))).sort((a, b) => a - b)

    // What must hold is a CONTINUOUS SUFFIX: the cut only ever eats from the old
    // end, so nothing is missing from the middle and the newest work always
    // survives.
    expect(keptIds.at(-1)).toBe(79)
    expect(keptIds).toEqual(Array.from({ length: keptIds.length }, (_, i) => keptIds[0] + i))
    expect(keptIds.length).toBeGreaterThanOrEqual(10)

    // …and the retained cycles are WHOLE, not halved by a partial trim.
    for (const id of keptIds) {
      const block = byId.get(`tu${id}`) as Extract<ContentBlock, { type: 'tool_result' }>
      expect(block.content).toContain(`result-${id}-`)
      expect(block.content.length).toBeGreaterThan(5000)
    }
    // The oldest cycles are gone from the copy.
    expect(byId.has('tu0')).toBe(false)
    expect(byId.has('tu40')).toBe(false)
  })

  it('is a no-op when the transcript already fits', () => {
    const msgs = makeCycles(10, 5000) // 50K on a 200K target
    const { compactor } = makeCompactor(msgs)
    expect(compactor.lightCompact(msgs, 200_000, 0)).toBe(msgs)
  })

  it('lands even a tiny cut — no floor, no revert, no ledger', () => {
    // 形态：两个 20K token 的工具循环 + 141K 的纯文本巨块。热区（target 140K
    // → 32K）保护最新那个循环，最老的成为唯一候选——walk 把它丢完就停，
    // 即使远未达到 target 也照落（旧形态的 0.02 地板会整体回退）。文本消息
    // 不是任何 (tool_use, tool_result) 循环的一半，永远不会成为候选。
    const giant = (chars: number) => '巨'.repeat(chars)
    const msgs: AgentMessage[] = [
      ...cycle(0, 20_000),
      { id: 'g-u1', role: 'user', createdAt: AT, contentBlocks: [text(giant(70_000))] },
      { id: 'g-a1', role: 'assistant', createdAt: AT, contentBlocks: [text(giant(70_000))] },
      { id: 'g-u2', role: 'user', createdAt: AT, contentBlocks: [text(giant(1_000))] },
      ...cycle(1, 20_000),
    ]
    // 前置自证：目标确实够不到（可丢区只有最老的那个循环，热区保护最新）。
    expect(estimateMessagesTokens(msgs)).toBeGreaterThan(140_000)

    const { compactor } = makeCompactor(msgs)
    const compacted = compactor.lightCompact(msgs, 140_000, 0)
    expect(compacted).not.toBe(msgs)
    expect(compacted.length).toBe(msgs.length - 2) // 最老循环的两条消息被丢
    // 巨块文本（非工具文本）原样保留，最新循环被热区保护。
    expect(compacted.filter((m) => m.contentBlocks.some((b) => b.type === 'text' && b.text.length >= 70_000))).toHaveLength(2)
    expect(compacted.some((m) => m.contentBlocks.some((b) => b.type === 'tool_result' && b.content.includes('result-1-')))).toBe(true)
  })
})

// ── C：prewarm 在 light-only 丢弃时也要预热摘要 ──────────────────────

describe('prewarm: a skeleton-only cut keeps the narrative in place', () => {
  it('returns an event, but buys no summary when every prose paragraph survives', async () => {
    // 8 cycles × (25K 结果 + 10K thinking + 1.5K 散文) ≈ 292K transcript.
    // nano 只能归档结果（target 92K → hot 25.8K 保 1 条、read 的 16K cap 一条
    // 都保不住）；加 post-nano 占位符不计热区后，light 能丢掉 6 个循环的工具
    // 半边。但骨架带保留全部 assistant 散文 —— 叙事一条没丢，D12 + 批量门
    // 因此不买 LLM 调用（工具动作由指针/回放兜底，4.7）。
    const msgs: AgentMessage[] = []
    for (let i = 0; i < 8; i++) msgs.push(...cycle(i, 25_000, 1_500, 10_000))
    const { compactor, runHistorySummary } = makeCompactor(msgs)

    const event = await compactor.prewarm({ contextLength: 200_000, source: 'post-turn' })
    expect(event).not.toBeNull() // the cut landed even though no summary was due
    expect(event!.strategies).toContain('light')
    expect(runHistorySummary).not.toHaveBeenCalled()
    expect(compactor.getHistorySummary()).toBeNull()
  })
})

// ── D：前沿推进的摘要增量按累积门槛摊销 ─────────────────────────────

describe('history-summary cache: frontier accrual bounds the LLM call rate', () => {
  function textPair(i: number): AgentMessage[] {
    // 每对 1.2K 散文：2 对 = 2.4K < 4K 门槛 < 4 对 = 4.8K——阶梯因此是
    // 1/1/1/2（D12 的摊销口径；散文再厚就会提前一拍开门）。
    return [
      { id: `tu${i}`, role: 'user', createdAt: AT, contentBlocks: [text(`用户指令 MARKER-${i}。` + '言'.repeat(2400))] },
      { id: `ta${i}`, role: 'assistant', createdAt: AT, contentBlocks: [text(`回复 MARKER-${i}。` + '述'.repeat(1200))] },
    ]
  }
  const build = (n: number): AgentMessage[] => Array.from({ length: n }, (_, i) => textPair(i)).flat()

  it('a small frontier advance reuses the cache without an LLM call; the accrual closes with one', async () => {
    const msgs = build(20)
    const { compactor, runHistorySummary } = makeCompactor(msgs)

    // 1st inject: no cache → full-region summarize (branch 4). The frontier is
    // the NEWEST DROPPED message (msgs[9]) — the hole-shape key — not the kept
    // tail's start (msgs[10]), which is what pinned the old cache forever.
    await compactor.injectHistorySummary(msgs, msgs.slice(10))
    expect(runHistorySummary).toHaveBeenCalledTimes(1)
    const frontier0 = compactor.getHistorySummary()!.firstKeptId
    expect(frontier0).toBe(msgs[9].id)
    expect(frontier0).not.toBe(msgs[10].id)

    // 2nd: frontier advanced by 2 small messages — below the accrual line →
    // reused verbatim, NO call, frontier deliberately NOT re-keyed.
    const second = await compactor.injectHistorySummary(msgs, msgs.slice(12))
    expect(runHistorySummary).toHaveBeenCalledTimes(1)
    expect(compactor.getHistorySummary()!.firstKeptId).toBe(frontier0)
    expect(second.some((m) => (m.contentBlocks[0] as { text?: string }).text?.includes('【历史对话摘要】'))).toBe(true)

    // 3rd: advance by 5 more (still below the line alone) — still no call.
    await compactor.injectHistorySummary(msgs, msgs.slice(15))
    expect(runHistorySummary).toHaveBeenCalledTimes(1)

    // 4th: the accrued slice (msgs 10-17 = pairs 5-8, 4.8K chars of assistant
    // prose) crosses the narrative bar → exactly ONE call covering the whole
    // accrual, frontier re-keyed.
    const fourth = await compactor.injectHistorySummary(msgs, msgs.slice(18))
    expect(runHistorySummary).toHaveBeenCalledTimes(2)
    const accrued = runHistorySummary.mock.calls[1][0] as string
    expect(accrued).toContain('MARKER-5')
    expect(accrued).toContain('MARKER-8')
    expect(accrued).not.toContain('MARKER-9') // pair 9 is still kept
    expect(compactor.getHistorySummary()!.firstKeptId).toBe(msgs[17].id)
    expect(fourth.some((m) => (m.contentBlocks[0] as { text?: string }).text?.includes('摘要内容')))
    void fourth
  })
})

// ── E：摘要输入撞 40K 上限时只盖戳真正构建进文本的前缀（review_20260929 中3）──
// 旧形态把整个 dropped/uncovered 的 id 全数标进 covered，而摘文只装得下最旧
// 40K 字符——被截掉的恰是贴近保留尾部的最热内容，且永远不再补偿。

describe('history-summary coverage: the 40K input cap does not stamp what it never built', () => {
  function pair(i: number): AgentMessage[] {
    return [
      { id: `cu${i}`, role: 'user', createdAt: AT, contentBlocks: [text(`用户指令 MARKER-${i}。` + '言'.repeat(2400))] },
      { id: `ca${i}`, role: 'assistant', createdAt: AT, contentBlocks: [text(`回复 MARKER-${i}。` + '述'.repeat(2400))] },
    ]
  }
  const build = (n: number): AgentMessage[] => Array.from({ length: n }, (_, i) => pair(i)).flat()

  it('a capped region covers only the built prefix; the capped-away tail is absorbed by the next pass', async () => {
    const msgs = build(20) // 40 messages ≈ 80K chars of region text — two passes at the 40K cap
    const { compactor, runHistorySummary } = makeCompactor(msgs)

    // 1st pass: only the oldest ~40K chars are built; the ledger must not
    // claim coverage of the capped-away tail.
    await compactor.injectHistorySummary(msgs, [])
    expect(runHistorySummary).toHaveBeenCalledTimes(1)
    const first = runHistorySummary.mock.calls[0][0] as string
    expect(first).toContain('MARKER-0')
    expect(first).not.toContain('MARKER-19') // the tail was never built…
    expect(first.length).toBeLessThanOrEqual(41_000) // …because the cap cut here
    // The frontier stays the NEWEST dropped message — coverage truth lives
    // in the covered set, the frontier stays the key.
    expect(compactor.getHistorySummary()!.firstKeptId).toBe(msgs[39].id)

    // 2nd pass: the capped-away tail is still uncovered → one call absorbs it.
    await compactor.injectHistorySummary(msgs, [])
    expect(runHistorySummary).toHaveBeenCalledTimes(2)
    const second = runHistorySummary.mock.calls[1][0] as string
    expect(second).toContain('MARKER-19') // THE defect: the old shape stamped it covered and never summarized it

    // 3rd pass: fully covered → cache reused, no further call.
    const text = await compactor.injectHistorySummary(msgs, [])
    expect(runHistorySummary).toHaveBeenCalledTimes(2)
    expect(compactor.getHistorySummary()!.text).toBe('摘要内容\n\n摘要内容')
    expect(text.some((m) => (m.contentBlocks[0] as { text?: string }).text?.includes('【历史对话摘要】'))).toBe(true)
  })
})

// ── F：light 没有自己的下限——目标由调用方给，它只负责落到目标下 ─────────
// 旧形态 target = contextLength − max(0.3×窗口, 30K) 并自带 0.5×窗托底：26K
// 窗口算出 −4000，fits() 恒假、丢弃游标一路删到三条保护为止（清仓）；epoch 之后
// 窗/线/托底全在 `epochLines` 与 `directCut`，light 拿到的就是一个 token 目标，
// 于是「小目标也只丢到目标为止、永不退化成清仓」成了它唯一的性质。

describe('lightCompact: honors the caller target at any size, never wipes to the protections', () => {
  /** ASCII-only cycles so tokens ≈ chars/4: an 8,000-char tool_result prices
   *  ~2,000 tokens and the 8K-char hot zone prices ~7K tokens — comfortably
   *  below the target, so the FIT (not the hot-zone protection) is the
   *  binding stop and the assertion measures exactly the target. */
  function asciiCycle(i: number): AgentMessage[] {
    return [
      { id: `ba${++seq}`, role: 'assistant', createdAt: AT, contentBlocks: [{ type: 'tool_use', id: `btu${i}`, name: 'read', input: { file_path: `f-${i}.txt` } } as ContentBlock] },
      { id: `bu${++seq}`, role: 'user', createdAt: AT, contentBlocks: [{ type: 'tool_result', tool_use_id: `btu${i}`, content: `result-${i}-` + 'x'.repeat(8000) } as ContentBlock] },
    ]
  }
  const asciiCycles = (n: number): AgentMessage[] => Array.from({ length: n }, (_, i) => asciiCycle(i)).flat()

  it('a small target (26K) lands just under it — the transcript keeps most of its bulk', () => {
    const msgs = asciiCycles(20) // ~40K tokens, target 26K
    const { compactor } = makeCompactor(msgs)
    const compacted = compactor.lightCompact(msgs, 26_000, 0)
    const keptH = estimateMessagesTokens(compacted)
    // 落在目标下、一轮之内；旧形态在此会删到当时的老保护线（M3 前是
    // 「最后文本 + 3 条 + 8K」，现在是共享热区预算）。
    expect(keptH).toBeLessThanOrEqual(26_000)
    expect(keptH).toBeGreaterThan(20_000)
    // The walk still drops the oldest cycles — the mechanism, just proportional.
    expect(compacted.length).toBeLessThan(msgs.length)
  })

  it('a caller-computed depth (29K on a 50K window) is honored as-is', () => {
    // 0.58×50K 那类「一次丢够一段」的目标由 `epochLines` 算，light 不再自己
    // 托底/加 margin：给 29K 就落 29K，而不是被 0.5×窗抬回 25K。
    const msgs = asciiCycles(30) // ~60K tokens
    const { compactor } = makeCompactor(msgs)
    const compacted = compactor.lightCompact(msgs, 29_000, 0)
    const keptH = estimateMessagesTokens(compacted)
    expect(keptH).toBeLessThanOrEqual(29_000)
    expect(keptH).toBeGreaterThan(21_000)
  })
})

// ── G：累积摘要封顶，超限滚动（review_20260929 低3）──
// 摘要消息注入在 hardTruncate 之后，任何压缩层都压不到它——无上限的累积线性
// 吃窗口。超限后对整篇（旧文 + 新扩展）重摘要一次；滚动失败保持旧文与旧账，
// 新片不盖戳（中3 纪律），留待后续 pass 重试。

describe('history-summary cache: the accumulated text is capped and rolled (低3)', () => {
  function pair(i: number): AgentMessage[] {
    return [
      { id: `ru${i}`, role: 'user', createdAt: AT, contentBlocks: [text(`用户指令 MARKER-${i}。` + '言'.repeat(2400))] },
      { id: `ra${i}`, role: 'assistant', createdAt: AT, contentBlocks: [text(`回复 MARKER-${i}。` + '述'.repeat(2400))] },
    ]
  }
  const build = (n: number): AgentMessage[] => Array.from({ length: n }, (_, i) => pair(i)).flat()

  it('a merged text past the cap is re-summarized (rolled), not concatenated forever', async () => {
    const msgs = build(20)
    // Every summary call returns 12.5K chars: the first pass lands under the
    // cap; the extension's merge (25K) crosses it → exactly one roll.
    const runHistorySummary = vi.fn(async () => '滚'.repeat(12_500))
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => msgs })

    await compactor.injectHistorySummary(msgs, [])
    expect(runHistorySummary).toHaveBeenCalledTimes(1)
    expect(compactor.getHistorySummary()!.text).toBe('滚'.repeat(12_500))

    await compactor.injectHistorySummary(msgs, [])
    // Call 2 = the extension (the newly-uncovered slice), call 3 = the roll.
    expect(runHistorySummary).toHaveBeenCalledTimes(3)
    expect(runHistorySummary.mock.calls[2][0]).toBe('滚'.repeat(12_500) + '\n\n' + '滚'.repeat(12_500))
    // The cache holds the ROLLED text, never the merge.
    expect(compactor.getHistorySummary()!.text).toBe('滚'.repeat(12_500))
    // The roll saw the whole merge → the ledger absorbed everything → a third
    // pass is a pure cache hit.
    await compactor.injectHistorySummary(msgs, [])
    expect(runHistorySummary).toHaveBeenCalledTimes(3)
  })

  it('a failed roll keeps the old text and the old coverage — the new slice is not stamped covered', async () => {
    const msgs = build(20)
    const runHistorySummary = vi.fn()
      .mockResolvedValueOnce('滚'.repeat(12_500)) // pass 1: the first summary
      .mockResolvedValueOnce('滚'.repeat(12_500)) // pass 2: the extension…
      .mockResolvedValueOnce('')                  // …whose roll fails
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => msgs })

    await compactor.injectHistorySummary(msgs, [])
    await compactor.injectHistorySummary(msgs, [])
    // The merge never landed: the cache keeps the pass-1 state untouched.
    expect(compactor.getHistorySummary()!.text).toBe('滚'.repeat(12_500))
    expect(compactor.getHistorySummary()!.firstKeptId).toBe(msgs[39].id)

    // The tail's ids were never covered — a third pass retries the extension.
    // D9 failure arm: a failed region call is retried up to 3 times, each
    // attempt dropping the oldest rounds by token gap (the ledger follows the
    // smaller build), so the exhausted mock yields calls 4..6.
    await compactor.injectHistorySummary(msgs, [])
    const extCalls = runHistorySummary.mock.calls.slice(3)
    expect(extCalls).toHaveLength(3)
    expect(extCalls[0][0]).toContain('MARKER-10')
    // The retries shrink the input instead of re-sending the same oversized one.
    expect(extCalls[1][0].length).toBeLessThan(extCalls[0][0].length)
    expect(extCalls[2][0].length).toBeLessThan(extCalls[1][0].length)
  })

  it('an oversized FIRST summary is rolled before landing too', async () => {
    const msgs = build(8) // 16 messages — the whole region fits inside one 40K build
    const runHistorySummary = vi.fn()
      .mockResolvedValueOnce('滚'.repeat(25_000)) // the first pass returns over the cap
      .mockResolvedValueOnce('滚'.repeat(12_500)) // the roll
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => msgs })

    await compactor.injectHistorySummary(msgs, [])
    expect(runHistorySummary).toHaveBeenCalledTimes(2)
    expect(runHistorySummary.mock.calls[1][0]).toBe('滚'.repeat(25_000))
    expect(compactor.getHistorySummary()!.text).toBe('滚'.repeat(12_500))
    // Coverage complete → the next pass is a pure cache hit.
    await compactor.injectHistorySummary(msgs, [])
    expect(runHistorySummary).toHaveBeenCalledTimes(2)
  })
})
