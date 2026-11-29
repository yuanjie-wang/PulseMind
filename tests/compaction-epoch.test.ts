// 压缩总控：单决策点 + 冻结 epoch（PLAN-compaction-epoch，2026-11-21；
// 触发线与切深在 PLAN-compaction-fit-line 2026-11-28 重写）。
//
// 取证：conv_20261117170141 的回放里，现行四门（strip/nano/light/hard 各自
// 带比例门）命中率 62.7%，冻结 epoch 形态 82.1%——差别不在「切得多狠」，而在
// 「切的次数」与「切完副本多小」。本套钉子钉的就是这两条杠杆的实现面：
//
//   1. 切深 Δ = clamp(1.5·p75(增量), 0.12y, 0.25y)，<4 样本取下钳（冷启动）；
//      触发线 T 不在这里——它是引擎的 fitLineOf(y, maxTokens)（D11）；
//   2. 冻结：base 是物化数组，同一 epoch 内 assembleCopy 返回同一个数组（引用恒等），
//      追加只动尾部、前缀逐字节不变；转录位移（rewind）由 id 锚点抓住并重铸；
//   3. 切割落点：两档落点——占位族在 T 落地（浅），升格门（越线 > EPOCH_DEEP_BAR）
//      才下潜到 T − Δ（深）；
//   4. 每 epoch 至多一次摘要：nano-only 的切割不调摘要，第二次浅切复用 base 里的摘要；
//   5. 从副本切不回填：上一 epoch 的占位符在下一刀里仍是占位符；薄叙事 slice 进
//      carrier，由下一次越过叙事门槛（D12）的摘要一并吸收，no-op 不记账；
//   6. 四类强制源：manual 0.60y / post-turn 在 T 触发 / tool 只到浅档（hard 关）；
//   7. provider-400 重铸 base 后下一请求按引用发货（不再二次切）；
//   8. 重启：clearEpoch 回到全价与冷启动深度；
//   9. 增量样本按请求记账、帽 8、深切清空。
//
// 另附接线扫描（AgentEngine.ts）：读数器唯一、日志行、重置点、退役符号负扫。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ContextCompactor,
  EPOCH_MANUAL_TARGET_RATIO,
  epochDepth,
  type DirectCutResult,
} from '../src/renderer/src/agent/engine/context-compactor'
import { fitLineOf } from '../src/renderer/src/agent/engine/window-budget'
import { estimateMessagesTokens } from '../src/renderer/src/agent/engine/context-estimate'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-11-21T00:00:00.000Z'
const WINDOW = 100_000
// 引擎的单一铸点：T = y − ask − 5K。16K 配置 → ask 24K → T = 71,000。
const MAX_TOKENS = 16_000
const LINE = fitLineOf(WINDOW, MAX_TOKENS) // 71,000
// 冷启动 Δ = round(0.12 × 100,000) = 12,000 → 深档落点 59,000。
const COLD_DEPTH = epochDepth(WINDOW, []) // 12,000
const COLD_TARGET = LINE - COLD_DEPTH // 59,000
const ARCHIVED_PREFIX = '⟨archived: '

let seq = 0

interface Harness {
  live: AgentMessage[]
  calls: string[]
  compactor: ContextCompactor
}

function harness(initial: AgentMessage[]): Harness {
  const live = [...initial]
  const calls: string[] = []
  const compactor = new ContextCompactor({
    runHistorySummary: async (text: string) => { calls.push(text); return '摘要' },
    getMessages: () => live,
  })
  return { live, calls, compactor }
}

/** One tool round: assistant tool_use + the user message carrying its result.
 *  `'果'.repeat(n)` prices at exactly n tokens (CJK ≈ 1 token/char) and the
 *  tool_use prices at ceil('{}read'.length / 4) = 2, so a round weighs n + 2. */
function round(chars: number): AgentMessage[] {
  const n = ++seq
  const id = `tu${n}`
  return [
    {
      id: `a${n}`, role: 'assistant', createdAt: AT,
      contentBlocks: [{ type: 'tool_use', id, name: 'read', input: {} }] as ContentBlock[],
    },
    {
      id: `u${n}`, role: 'user', createdAt: AT,
      contentBlocks: [{ type: 'tool_result', tool_use_id: id, content: '果'.repeat(chars) }] as ContentBlock[],
    },
  ]
}

function rounds(count: number, chars: number): AgentMessage[] {
  const out: AgentMessage[] = []
  for (let i = 0; i < count; i++) out.push(...round(chars))
  return out
}

/** One text turn: user text (n tokens) + a 10-token assistant reply. Weighs
 *  n + 10, carries no tool block — the shape that exercises hard truncation
 *  and the replay arm. The 10-char reply is DELIBERATELY thin narrative: a
 *  passive cut over these pairs must NOT fire a summary (D12). */
function textPair(chars: number): AgentMessage[] {
  const n = ++seq
  return [
    { id: `pu${n}`, role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '文'.repeat(chars) }] },
    { id: `pa${n}`, role: 'assistant', createdAt: AT, contentBlocks: [{ type: 'text', text: '好'.repeat(10) }] },
  ]
}

function textPairs(count: number, chars: number): AgentMessage[] {
  const out: AgentMessage[] = []
  for (let i = 0; i < count; i++) out.push(...textPair(chars))
  return out
}

function archivedIds(messages: AgentMessage[]): string[] {
  const ids: string[] = []
  for (const msg of messages) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result' && (block.content || '').startsWith(ARCHIVED_PREFIX)) {
        ids.push(block.tool_use_id)
      }
    }
  }
  return ids
}

/** What a tool_result still holds: its placeholder id, or null when the full
 *  text is still there. */
function resultContentById(messages: AgentMessage[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const msg of messages) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result') out.set(block.tool_use_id, block.content || '')
    }
  }
  return out
}

function cutPrice(messages: AgentMessage[]): number {
  // The compactor's own units (heuristic + calibration 1.0 here).
  return estimateMessagesTokens(messages)
}

// ── 1. Δ 推导 ─────────────────────────────────────────────────────────
describe('epochDepth：Δ 由实测增量定位（触发线不在这里）', () => {
  it('cold start (<4 samples) is the 0.12y floor', () => {
    expect(epochDepth(WINDOW, [])).toBe(12_000)
  })

  it('a slow curve keeps the 0.12y floor', () => {
    // 4×5K → 1.5·p75 = 7.5K < 12K floor.
    expect(epochDepth(WINDOW, [5_000, 5_000, 5_000, 5_000])).toBe(12_000)
  })

  it('a fast curve hits the 0.25y ceiling', () => {
    // 1.5·40K = 60K > 25K ceiling.
    expect(epochDepth(WINDOW, [40_000, 40_000, 40_000, 40_000])).toBe(25_000)
  })

  it('three samples is still a cold start — the p75 needs four', () => {
    expect(epochDepth(WINDOW, [40_000, 40_000, 40_000])).toBe(12_000)
  })

  it('p75 is nearest-rank, not the max: [1,2,3,4,100] → 4', () => {
    // On the real window the floor swallows both readings — which is why the
    // shape is pinned on a window small enough for the ratio clamps to move
    // aside: floor round(0.12×40) = 5, ceiling 10, 1.5×4 = 6.
    expect(epochDepth(40, [1, 2, 3, 4, 100])).toBe(6)
    // Reading the max instead would give 1.5×100 = 150 → clamped to 10.
    expect(epochDepth(40, [1, 2, 3, 4, 100])).not.toBe(10)
  })

  it('an outlier-dominated tail still reads the bulk (the 8-sample cap shape)', () => {
    // p75 (nearest rank, rank 6 of 8) = 1,002 → 1,503 < floor.
    expect(epochDepth(WINDOW, [1_002, 1_002, 1_002, 1_002, 1_002, 1_002, 50_002, 50_002])).toBe(12_000)
    // The same tail uncapped reads 50,002 → 0.25y ceiling. The cap is what keeps
    // a couple of giant landings from pinning the depth at the ceiling forever.
    expect(epochDepth(WINDOW, [1_002, 50_002, 50_002, 50_002])).toBe(25_000)
  })

  it('the instance reader uses the samples the request path booked', () => {
    const { live, compactor } = harness(rounds(10, 1_000))
    expect(compactor.depthFor(WINDOW)).toBe(12_000)
    // Five 1K rounds: the first pricing only sets the baseline (`lastCopyPrice`
    // starts at 0), so four deltas are booked — the p75's minimum sample count.
    for (let i = 0; i < 5; i++) {
      live.push(...round(1_000))
      compactor.priceRequest(compactor.assembleCopy(), 0)
    }
    // 1.5×1,002 = 1,503 < 0.12y floor — the labels differ but the value is the
    // floor, so assert the underlying samples instead of a line shape.
    const samples = (compactor as unknown as { growthSamples: number[] }).growthSamples
    expect(samples.length).toBe(4)
    expect(samples.every(s => s === 1_002)).toBe(true)
    expect(compactor.depthFor(WINDOW)).toBe(12_000)
    // A curve above the floor does move the reader — but only once the p75's
    // rank lands on the big samples: one 20K landing among four 1Ks still
    // reads 1,002 (rank 4 of 5).
    live.push(...round(20_000))
    compactor.priceRequest(compactor.assembleCopy(), 0)
    expect(compactor.depthFor(WINDOW)).toBe(12_000)
    // Two of them make the bulk: rank 5 of 6 = 20,002 → 1.5× > 25K ceiling.
    live.push(...round(20_000))
    compactor.priceRequest(compactor.assembleCopy(), 0)
    expect(compactor.depthFor(WINDOW)).toBe(25_000)
  })
})

// ── 2. 冻结：base 是物化数组 ───────────────────────────────────────────
describe('assembleCopy：同一 epoch 内前缀逐字节不变', () => {
  it('is identity when nothing was appended — the same array, not a copy', () => {
    const { compactor } = harness(textPairs(5, 100))
    const first = compactor.assembleCopy()
    expect(compactor.assembleCopy()).toBe(first)
  })

  it('an append only moves the tail: the head objects survive by reference', () => {
    const { live, compactor } = harness(textPairs(5, 100))
    const first = compactor.assembleCopy()
    live.push(...textPair(100))
    const second = compactor.assembleCopy()
    expect(second).not.toBe(first)
    expect(second.length).toBe(first.length + 2)
    expect(second[0]).toBe(first[0])
    expect(second.slice(0, first.length - 1).map(m => m.id))
      .toEqual(first.slice(0, -1).map(m => m.id))
  })

  it('a shifted transcript breaks the id anchor and rebuilds from the live list', () => {
    const { live, compactor } = harness(textPairs(5, 100))
    const first = compactor.assembleCopy()
    const droppedId = live[0].id
    // Same LENGTH after the shift — only the id anchor can notice.
    live.shift()
    live.push(...textPair(100))
    const rebuilt = compactor.assembleCopy()
    expect(rebuilt.length).toBe(live.length)
    expect(rebuilt[0].id).toBe(live[0].id)
    expect(rebuilt[0].id).not.toBe(droppedId)
    expect(rebuilt).not.toBe(first)
  })
})

// ── 3. 两档落点 ───────────────────────────────────────────────────────
describe('directCut：占位族在 T 落地，升格门才下潜到 T − Δ', () => {
  it('a cold 90K tool copy lands SHALLOW at T — one head move, no summary', async () => {
    // 60×1.5K rounds = 90,120; T = 71,000 (overshoot 19,120 > bar, but nano
    // closes it in place, so the upgrade gate sees a copy AT the line).
    const { live, calls, compactor } = harness(rounds(60, 1_500))
    expect(cutPrice(live)).toBe(90_120)
    expect(LINE).toBe(71_000)
    expect(compactor.depthFor(WINDOW)).toBe(COLD_DEPTH)

    const result = await compactor.directCut(LINE, { shallowTokens: LINE, source: 'passive' })
    expect(result.cut).toBe(true)
    expect(result.deep).toBe(false) // placeholder tier only
    expect(result.strategies).toEqual(['nano', 'epoch'])
    expect(result.priceBefore).toBe(90_120)
    expect(result.priceAfter).toBeLessThanOrEqual(LINE)
    // The placeholder tier is the whole cut: no head byte moved, so nothing
    // was dropped and no summary call happened.
    expect(archivedIds(result.messages).length).toBe(14)
    expect(calls.length).toBe(0)
    expect(result.droppedMessages).toBe(0)
    // The base IS the product: the next assembly is the same array.
    expect(compactor.assembleCopy()).toBe(result.messages)
  })

  it('a copy already under the line is not cut', async () => {
    const { compactor } = harness(rounds(40, 1_500)) // 60,080 < 71,000
    const result = await compactor.directCut(LINE, { shallowTokens: LINE, source: 'passive' })
    expect(result.cut).toBe(false)
    expect(result.strategies).toEqual([])
    expect(result.priceAfter).toBe(result.priceBefore)
  })

  it('an overshoot past the bar dives to T − Δ (the upgrade gate)', async () => {
    // A text-only copy: nano/thinking no-op, light no-op, so the head tier is
    // what closes the gap. Hard off proves the placeholder tier alone cannot.
    const { calls, compactor } = harness(textPairs(30, 3_000)) // 90,300
    const shallowOnly = await compactor.directCut(LINE, {
      shallowTokens: LINE, source: 'passive', allowHard: false,
    })
    expect(shallowOnly.cut).toBe(false)
    expect(calls.length).toBe(0)

    // Hard on: the deep tier admits (overshoot 19.3K > 4K bar) and lands at
    // T − Δ minus the replay reserve; the summary needs the manual bypass
    // because the assistant prose here is 300 chars (D12).
    const deep = await compactor.directCut(COLD_TARGET, { source: 'manual' })
    expect(deep.cut).toBe(true)
    expect(deep.deep).toBe(true)
    expect(deep.strategies).toContain('hard')
    expect(deep.priceAfter).toBeLessThanOrEqual(COLD_TARGET)
  })

  it('steps that free nothing do not report a cut (the no-op gate)', async () => {
    // 90K of pure text with hard OFF: nano/thinking/light all no-op.
    const { calls, compactor } = harness(textPairs(30, 3_000))
    const result = await compactor.directCut(COLD_TARGET, { allowHard: false })
    expect(result.cut).toBe(false)
    expect(result.strategies).toEqual([])
    expect(calls.length).toBe(0)
    // Nothing was frozen: a later copy is still assembled from the transcript.
    expect(result.messages.length).toBe(60)
  })
})

// ── 4. 每 epoch ≤ 1 次摘要 ────────────────────────────────────────────
describe('摘要预算：每 epoch 至多一次，且烘进 base', () => {
  it('a text-heavy cut runs exactly one summary and bakes the block', async () => {
    // 30×(1K+10) = 30,300; cut at 20K. Replay reserve = 10K (capped), so the
    // steps aim at 10K: hard keeps 19 messages (9,100), replays take 10×1K,
    // the summary rides on top → ~19.1K ≤ 20K. The assistant prose is thin
    // (300 chars), so this is the MANUAL arm — a passive cut would correctly
    // skip the call (D12; guarded in compaction-fit-line).
    const { calls, compactor } = harness(textPairs(30, 1_000))
    const result = await compactor.directCut(20_000, { source: 'manual' })

    expect(result.cut).toBe(true)
    expect(result.strategies).toContain('hard')
    expect(result.strategies).toContain('summary')
    expect(result.strategies[result.strategies.length - 1]).toBe('epoch')
    expect(calls.length).toBe(1)
    expect(compactor.lastInjectReplayCount).toBe(10)
    expect(result.priceAfter).toBeLessThanOrEqual(20_000)
    expect(result.priceAfter).toBeLessThan(result.priceBefore)
    // The compensation block (replays + summary + kept tail) is the new base.
    expect(compactor.assembleCopy()).toBe(result.messages)
    expect(result.messages.length).toBe(10 + 1 + 19)
  })

  it('a second nano-only cut on that base reuses the summary — no second call', async () => {
    const { live, calls, compactor } = harness(textPairs(30, 1_000))
    const first = await compactor.directCut(20_000, { source: 'manual' })
    expect(calls.length).toBe(1)

    // 50 tool rounds land on the tail: 19,135 + 50×1,002 ≈ 69.2K.
    for (let i = 0; i < 50; i++) live.push(...round(1_000))
    const before = compactor.copyTokens(compactor.assembleCopy(), 0)
    expect(before).toBeGreaterThan(60_000)

    const second = await compactor.directCut(before - 18_000, { shallowTokens: before - 18_000 })
    expect(second.cut).toBe(true)
    expect(second.strategies).toEqual(['nano', 'epoch'])
    // The old summary rode back as the SAME object (Fix A) — the base carries
    // its own compensation block, so nothing was re-summarized. (The 18K was
    // closed by the placeholder tier, so no head byte moved and the region —
    // 50 tool results with zero prose — could not clear the narrative bar.)
    expect(calls.length).toBe(1)
    const bakedSummary = first.messages.find(m => m.id.startsWith('summary_'))
    expect(bakedSummary).toBeDefined()
    expect(second.messages.find(m => m.id.startsWith('summary_'))).toBe(bakedSummary)
    // Nothing of the transcript left the copy (nano archives in place), so the
    // base + the 100 appended messages come back whole — modulo the seam: the
    // wedge regroups the boundary assistant text with the first tool round into
    // one carrier, which is why the count is 129 and not 130.
    expect(second.messages.length).toBe(129)
  })
})

// ── 5. 从副本切：已归档不回填 ─────────────────────────────────────────
describe('从副本切不回填（D5）', () => {
  it('placeholders from the first cut survive the second one', async () => {
    const { live, compactor } = harness(rounds(60, 1_500))
    const first = await compactor.directCut(LINE, { shallowTokens: LINE, source: 'passive' })
    const firstArchived = archivedIds(first.messages)
    expect(firstArchived.length).toBe(14)

    for (let i = 0; i < 20; i++) live.push(...round(1_500)) // +20×1,502
    const before = compactor.copyTokens(compactor.assembleCopy(), 0)
    expect(before).toBe(first.priceAfter + 20 * 1_502)

    const second = await compactor.directCut(LINE, { shallowTokens: LINE, source: 'passive' })
    expect(second.cut).toBe(true)
    const contents = resultContentById(second.messages)
    for (const id of firstArchived) {
      expect(contents.get(id)?.startsWith(ARCHIVED_PREFIX)).toBe(true)
    }
    expect(archivedIds(second.messages).length).toBeGreaterThan(firstArchived.length)
    expect(second.priceAfter).toBeLessThanOrEqual(LINE)
  })
})

// ── 5b. 跨刀记账（D6） ────────────────────────────────────────────────
describe('跨刀记账（D6）：吸收不掉的丢弃进下一刀的区域', () => {
  /** A text turn whose assistant reply ends with its own id. The region text a
   *  summarizer sees (`buildDroppedRegionText`) carries no ids, so baking one
   *  into the text is the only way to prove a LATER summary absorbed THIS
   *  message — a substring search over the shipped prompt.
   *
   *  `prose` sizes the assistant reply: D12's bar measures assistant TEXT, so
   *  the first cut's region must clear 4K chars to earn a call while a 3-pair
   *  slice (3×400 = 1.2K) stays under it and accrues. */
  function tracePair(marker: string, chars: number, prose = 400): AgentMessage[] {
    const n = ++seq
    const id = `ta${n}`
    return [
      { id: `tu${n}`, role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: marker.repeat(chars) }] },
      { id, role: 'assistant', createdAt: AT, contentBlocks: [{ type: 'text', text: `好`.repeat(prose) + id }] },
    ]
  }

  function tracePairs(marker: string, count: number, chars: number): AgentMessage[] {
    const out: AgentMessage[] = []
    for (let i = 0; i < count; i++) out.push(...tracePair(marker, chars))
    return out
  }

  const carrierOf = (c: ContextCompactor): AgentMessage[] =>
    (c as unknown as { droppedSinceSummary: AgentMessage[] }).droppedSinceSummary

  const textOf = (m: AgentMessage): string =>
    m.contentBlocks.map(b => ('text' in b ? b.text : '')).join('')

  it('a slice below the narrative line accrues; the next crossing cut absorbs it', async () => {
    const { live, calls, compactor } = harness([
      ...tracePairs('文', 20, 1_000), // 20 pairs of 8K prose
      ...tracePairs('庚', 10, 1_000),
    ])

    // C1 (paste 30 pairs → 20K): the whole region clears D12's 4K narrative
    // bar, so one summary lands and every drop is covered by it.
    const first = await compactor.directCut(20_000)
    expect(first.strategies).toContain('summary')
    expect(calls.length).toBe(1)
    expect(carrierOf(compactor)).toEqual([])

    // C2: the seam moves again, but the three new pairs' prose (1.2K) is below
    // the bar — the summary is NOT re-run, and the drops accrue in the carrier.
    live.push(...tracePairs('甲', 3, 1_000))
    const second = await compactor.directCut(20_000)
    expect(second.cut).toBe(true)
    expect(second.strategies).toEqual(['hard', 'epoch'])
    expect(calls.length).toBe(1)
    const accrued = carrierOf(compactor)
    expect(accrued.length).toBeGreaterThan(0)
    // Dropped, yet never summarized: the only summary call shipped without them.
    const accruedTexts = accrued.map(textOf)
    expect(accruedTexts.length).toBe(accrued.length) // every one is searchable
    for (const t of accruedTexts) expect(calls[0].includes(t)).toBe(false)

    // A cut that frees nothing must not touch the carrier — `directCut` returns
    // before the commit arm, so an over-target no-op is not an accrual event.
    const frozen = carrierOf(compactor).map(m => m.id)
    const noop = await compactor.directCut(20_000, { allowHard: false })
    expect(noop.cut).toBe(false)
    expect(noop.strategies).toEqual([])
    expect(carrierOf(compactor).map(m => m.id)).toEqual(frozen)
    expect(calls.length).toBe(1)

    // Walk on: each cut drops its own small slice (still under the bar, still no
    // second call) and the carrier keeps every one of them — until the accrued
    // prose crosses 4K and one extension absorbs the whole hole.
    let absorbing: DirectCutResult | null = null
    const markers = '乙丙丁戊己庚辛'
    for (let i = 0; i < 6; i++) {
      const before = carrierOf(compactor).length
      live.push(...tracePairs(markers[i], 3, 1_000))
      const cut = await compactor.directCut(20_000)
      expect(cut.cut).toBe(true)
      if (calls.length === 2) { absorbing = cut; break }
      expect(calls.length).toBe(1)
      expect(carrierOf(compactor).length).toBeGreaterThan(before)
    }
    expect(absorbing, 'the accrued prose must cross SUMMARY_NARRATIVE_MIN_CHARS within a few cuts').not.toBeNull()
    expect(absorbing!.strategies).toContain('summary')

    // The extension shipped the carrier's texts — the hole "dropped here,
    // never summarized" is closed at the next crossing.
    for (const t of accruedTexts) expect(calls[1].includes(t)).toBe(true)
    expect(carrierOf(compactor)).toEqual([])
  })

  it('seedHistorySummary adopts the new frontier and drops the carrier', async () => {
    const { live, compactor } = harness([...tracePairs('文', 20, 1_000), ...tracePairs('庚', 10, 1_000)])
    await compactor.directCut(20_000)
    live.push(...tracePairs('甲', 3, 1_000))
    await compactor.directCut(20_000)
    expect(carrierOf(compactor).length).toBeGreaterThan(0)

    // A fresh summary (restart / persisted-history adoption) already speaks for
    // everything before its frontier — replaying the carrier would duplicate it.
    compactor.seedHistorySummary('种子', 'x1')
    expect(carrierOf(compactor)).toEqual([])
    expect(compactor.getHistorySummary()?.text).toBe('种子')
  })
})

// ── 6. 四类强制源 ──────────────────────────────────────────────────────
describe('强制源：manual / post-turn / tool', () => {
  it('/compact lands at 0.60y and does not book a growth sample', async () => {
    const { compactor } = harness(rounds(60, 1_500))
    const event = await compactor.prewarm({ contextLength: WINDOW, source: 'manual' })
    expect(event).not.toBeNull()
    expect(event!.source).toBe('manual')
    expect(event!.tokensBefore).toBe(90_120)
    expect(event!.tokensAfter).toBeLessThanOrEqual(WINDOW * EPOCH_MANUAL_TARGET_RATIO)
    expect(event!.strategies).toEqual(['nano', 'epoch'])
    // record=false: the curve belongs to the request path.
    expect(compactor.depthFor(WINDOW)).toBe(COLD_DEPTH)
  })

  it('post-turn stays silent below T and fires above it', async () => {
    const small = harness(rounds(40, 1_500)) // 60,080 < 71,000
    expect(await small.compactor.prewarm({ contextLength: WINDOW, source: 'post-turn', fitLine: LINE })).toBeNull()

    const big = harness(rounds(60, 1_500)) // 90,120 > 71,000
    const event = await big.compactor.prewarm({ contextLength: WINDOW, source: 'post-turn', fitLine: LINE })
    expect(event).not.toBeNull()
    // The placeholder tier closes the whole overshoot, so the prewarm lands at
    // the SHALLOW line — the upgrade gate saw nothing to dive for.
    expect(event!.tokensAfter).toBeLessThanOrEqual(LINE)
  })

  it('context_compact gets light depth only: a text-only copy cannot be cut', async () => {
    const { calls, compactor } = harness(textPairs(30, 3_000)) // 90,300
    const event = await compactor.prewarm({ contextLength: WINDOW, source: 'tool', fitLine: LINE })
    // hard is off, nano/strip/light no-op on text → nothing to freeze.
    expect(event).toBeNull()
    expect(calls.length).toBe(0)
  })
})

// ── 7. provider-400 重铸 ───────────────────────────────────────────────
describe('provider-400：首次重铸 base，下一请求按引用发货', () => {
  it('a recast under the named limit ships without a second cut', async () => {
    const { compactor } = harness(rounds(60, 1_500))
    const recast = await compactor.directCut(50_000)
    expect(recast.cut).toBe(true)
    expect(recast.priceAfter).toBeLessThanOrEqual(50_000)

    const copy = compactor.assembleCopy()
    expect(copy).toBe(recast.messages)
    const price = compactor.priceRequest(copy, 0)
    expect(price).toBe(recast.priceAfter)
    // Well under the trigger line: the next request does not cut again.
    expect(price).toBeLessThan(LINE)
  })

  it('a limit above the current price is a no-op', async () => {
    const { compactor } = harness(rounds(60, 1_500))
    const result = await compactor.directCut(200_000)
    expect(result.cut).toBe(false)
    expect(result.priceBefore).toBe(90_120)
  })
})

// ── 8. 重启：clearEpoch ───────────────────────────────────────────────
describe('clearEpoch：重启后首个请求从全价起步', () => {
  it('drops the base, the placeholders and the growth curve', async () => {
    const { live, compactor } = harness(rounds(60, 1_500))
    const cut = await compactor.directCut(LINE, { shallowTokens: LINE, source: 'passive' })
    expect(archivedIds(cut.messages).length).toBeGreaterThan(0)

    compactor.clearEpoch()
    const copy = compactor.assembleCopy()
    expect(archivedIds(copy)).toEqual([])
    expect(copy.length).toBe(live.length)
    expect(compactor.copyTokens(copy, 0)).toBe(90_120)
    expect(compactor.depthFor(WINDOW)).toBe(COLD_DEPTH)
    expect((compactor as unknown as { growthSamples: number[] }).growthSamples).toEqual([])
  })
})

// ── 9. 增量样本记账 ───────────────────────────────────────────────────
describe('growth 样本：按请求记账、帽 8、深切清空', () => {
  const samplesOf = (c: ContextCompactor): number[] =>
    (c as unknown as { growthSamples: number[] }).growthSamples

  it('books the positive delta and caps at 8 (oldest evicted)', () => {
    const { live, compactor } = harness(rounds(10, 1_000))
    compactor.priceRequest(compactor.assembleCopy(), 0) // baseline, no sample
    expect(samplesOf(compactor)).toEqual([])

    for (let i = 0; i < 8; i++) {
      live.push(...round(1_000))
      compactor.priceRequest(compactor.assembleCopy(), 0)
    }
    expect(samplesOf(compactor)).toEqual(Array(8).fill(1_002))

    // Two 50K landings: with the cap, the p75 still reads the bulk (1,002); an
    // uncapped ten-sample p75 would read 50,002 and pin Δ at its ceiling.
    for (let i = 0; i < 2; i++) {
      live.push(...round(50_000))
      compactor.priceRequest(compactor.assembleCopy(), 0)
    }
    const capped = samplesOf(compactor)
    expect(capped.length).toBe(8)
    expect(epochDepth(WINDOW, capped)).toBe(12_000) // 1.5×1,002 < floor
    // The shape the cap protects against: a majority-giant tail pins the ceiling.
    expect(epochDepth(WINDOW, [1_002, 50_002, 50_002, 50_002])).toBe(25_000)
  })

  // 2026-11-22 深挖时推演过的极端边界：深切会清空 growthSamples，p75 至少需要
  // 4 个样本才脱离冷启动。一个「切完攒不满 4 个请求就又切」的高增长会话理论上
  // 永远钉在 0.12y。回放学证据把「普遍缺陷」降级成边界（真实增长 ~0.8K/请求，
  // 40 请求只切 1 次），但边界本身没有钉子，这里用真 directCut + 真 priceRequest
  // 把它固定下来。
  it('a deep cut before 4 fresh samples falls back to the cold depth', async () => {
    const { live, compactor } = harness(textPairs(8, 5_000))
    compactor.priceRequest(compactor.assembleCopy(), 0) // baseline, no sample
    // 4 个 20K 增量 → 1.5·p75 = 30K > 0.25y 上钳 → Δ = 25K（热态，明显深于
    // 冷启动）。
    for (let i = 0; i < 4; i++) {
      live.push(...textPair(20_000))
      compactor.priceRequest(compactor.assembleCopy(), 0)
    }
    expect(compactor.depthFor(WINDOW)).toBe(25_000)

    const cut = await compactor.directCut(LINE - 25_000, { record: false })
    expect(cut.cut).toBe(true)
    // 深切把曲线清空。
    expect(samplesOf(compactor)).toEqual([])
    expect(compactor.depthFor(WINDOW)).toBe(COLD_DEPTH)

    // 只有 3 个新样本：p75 的门还没开，Δ 仍是冷启动。
    for (let i = 0; i < 3; i++) {
      live.push(...textPair(20_000))
      compactor.priceRequest(compactor.assembleCopy(), 0)
    }
    expect(compactor.depthFor(WINDOW)).toBe(COLD_DEPTH)

    // 第 4 个样本一到就翻回热态 —— 证明上面是「样本数不够」，不是别的机制。
    live.push(...textPair(20_000))
    compactor.priceRequest(compactor.assembleCopy(), 0)
    expect(compactor.depthFor(WINDOW)).toBe(25_000)
  })

  it('a session that re-cuts every 3 requests never escapes the cold depth', async () => {
    const { live, compactor } = harness(textPairs(8, 5_000))
    for (let cycle = 0; cycle < 3; cycle++) {
      for (let i = 0; i < 3; i++) {
        live.push(...textPair(20_000))
        compactor.priceRequest(compactor.assembleCopy(), 0)
      }
      expect(compactor.depthFor(WINDOW)).toBe(COLD_DEPTH)
      const cut = await compactor.directCut(LINE - COLD_DEPTH, { record: false })
      expect(cut.cut).toBe(true)
      expect(compactor.depthFor(WINDOW)).toBe(COLD_DEPTH)
    }
  })
})

// ── 10. 接线扫描 ──────────────────────────────────────────────────────
describe('接线：读数器唯一、重置点两处、退役符号不长回来', () => {
  const engine = readFileSync('src/renderer/src/agent/AgentEngine.ts', 'utf8')
  const compactor = readFileSync('src/renderer/src/agent/engine/context-compactor.ts', 'utf8')

  it('waits out a running prewarm BEFORE assembling the copy', () => {
    const wait = engine.indexOf('await this.compactor.awaitPrewarm()')
    const assemble = engine.indexOf('const apiMessages = this.compactor.assembleCopy()')
    expect(wait).toBeGreaterThan(0)
    expect(assemble).toBeGreaterThan(wait)
  })

  it('logs the fit line and routes the manual force through the 0.60y ratio', () => {
    expect(engine).toContain('[AgentEngine] fit price=')
    expect(engine).toContain('totalWindow * EPOCH_MANUAL_TARGET_RATIO')
    // The line is cast in ONE place — the engine's fitLineOf call.
    expect(engine).toContain('fitLineOf(totalWindow, opts.maxTokens)')
  })

  it('feeds the refill breaker the "new base materialized" signal', () => {
    expect(engine).toContain('cut?.cut === true')
  })

  it('clears the epoch at exactly the two conversation reset points', () => {
    expect(engine.match(/this\.compactor\.clearEpoch\(\)/g)?.length).toBe(2)
  })

  it('no retired gate/ledger/latch/line symbol survives in either file', () => {
    const retired = [
      'FIT_GATE_USED_RATIO', 'FIT_ARCHIVE_TARGET_RATIO', 'THINKING_STRIP_USED_RATIO',
      'POST_TURN_COMPACT_USED_RATIO', 'clearGateState', 'gateArchivedIds',
      'thinkingStripLatched', 'lastLightDropRounds', 'lightDroppedIds',
      'lightStrippedIds', 'applyPersistedDrops', 'compensationMemo',
      'LIGHT_RECLAIM_MARGIN_RATIO', 'LIGHT_MIN_RECLAIM_RATIO', 'LIGHT_REMAIN_HEADROOM_RATIO',
      'LIGHT_COMPACT_MIN_REMAINING',
      // PLAN-compaction-fit-line retirements: the ratio gate, the two-line
      // derivation, and the volume bar the narrative gate replaced.
      'effectiveInputWindow', 'epochLines', 'inputBudget', 'SUMMARY_EXTEND_MIN_CHARS',
    ]
    // Code only: the doc comments deliberately name their retired mechanisms
    // to explain why there is no latch/ledger to restore — prose is the guard
    // against a return, not a return. Strip block comments and whole-line `//`
    // comments (leading-whitespace form only, so `http://` in strings survives).
    const stripProse = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
    const engineCode = stripProse(engine)
    const compactorCode = stripProse(compactor)
    for (const symbol of retired) {
      expect(engineCode).not.toContain(symbol)
      expect(compactorCode).not.toContain(symbol)
    }
  })

  it('the trigger chain no longer reads requestTokensOf', () => {
    expect(engine).not.toContain('requestTokensOf')
  })

  it('the cut materializes the epoch, and the event vocabulary keeps `epoch` a strategy', () => {
    expect(compactor).toContain("strategies.push('epoch')")
    // CompactionEvent.source vocabulary is unchanged (StateStrip's landed
    // logic and the ring's pending tiers key on it).
    expect(compactor).not.toContain("source: 'epoch'")
  })
})

// A typed alias so an unused-import lint never fires on DirectCutResult.
export type EpochCut = DirectCutResult
