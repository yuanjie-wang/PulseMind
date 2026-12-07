// 压缩总控：单决策点 + 冻结 epoch（PLAN-compaction-epoch，2026-11-21；
// 触发线与落点在 PLAN-compaction-fit-line 2026-11-28、PLAN-compaction-bands
// 2026-12-06 重写）。
//
// 取证：conv_20261117170141 的回放里，现行四门（strip/nano/light/hard 各自
// 带比例门）命中率 62.7%，冻结 epoch 形态 82.1%——差别不在「切得多狠」，而在
// 「切的次数」与「切完副本多小」。本套钉子钉的就是这两条杠杆的实现面：
//
//   1. 落点 floor = 20K + 0.40×(y−20K)（bands D3），触发线 T 不在这里——它是
//      引擎的 fitLineOf(y, maxTokens)（D11）；一次切割跑到 price ≤ floor 或刀尽；
//   2. 冻结：base 是物化数组，同一 epoch 内 assembleCopy 返回同一个数组（引用恒等），
//      追加只动尾部、前缀逐字节不变；转录位移（rewind）由 id 锚点抓住并重铸；
//   3. 阶梯顺序：thinking 先跑（每次切割全量、整块删），nano/images/light/hard
//      依次只在仍高于 floor 时参与；
//   4. 每 epoch 至多一次摘要（且通过 8K 批量门）：nano-only 的切割不调摘要，
//      第二次切割复用 base 里的摘要；
//   5. 从副本切不回填：上一 epoch 的占位符在下一刀里仍是占位符；薄叙事 slice 进
//      carrier，由下一次越过门槛（D12 + D9 批量）的摘要一并吸收，no-op 不记账；
//   6. 四类强制源：manual / post-turn / tool 都落在 floor（manual 无独立触发），
//      tool 只关 hard；
//   7. provider-400 重铸 base 后下一请求按引用发货（不再二次切）；
//   8. 重启：clearEpoch 回到全价。
//
// 另附接线扫描（AgentEngine.ts）：读数器唯一、日志行、重置点、退役符号负扫。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ContextCompactor,
  type DirectCutResult,
} from '../src/renderer/src/agent/engine/context-compactor'
import { fitLineOf, floorLineOf } from '../src/renderer/src/agent/engine/window-budget'
import { estimateMessagesTokens } from '../src/renderer/src/agent/engine/context-estimate'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-11-21T00:00:00.000Z'
const WINDOW = 100_000
// 引擎的单一铸点：T = y − ask − 5K。16K 配置 → ask 24K → T = 71,000。
const MAX_TOKENS = 16_000
const LINE = fitLineOf(WINDOW, MAX_TOKENS) // 71,000
// floor = 20K + 0.40 × (100K − 20K) = 52,000。
const FLOOR = floorLineOf(WINDOW)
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

// ── 1. 冻结：base 是物化数组 ───────────────────────────────────────────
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

// ── 3. 一次切割 = floor 落点 ──────────────────────────────────────────
describe('directCut：触发看 T，阶梯一路压到 floor', () => {
  it('a cold 90K tool copy lands at the floor — one head move, no summary', async () => {
    // 60×1.5K rounds = 90,120; T = 71,000; floor = 52,000.
    const { live, calls, compactor } = harness(rounds(60, 1_500))
    expect(cutPrice(live)).toBe(90_120)
    expect(LINE).toBe(71_000)
    expect(FLOOR).toBe(52_000)

    const result = await compactor.directCut(FLOOR, { triggerTokens: LINE, source: 'passive' })
    expect(result.cut).toBe(true)
    expect(result.deep).toBe(false) // placeholder tier only
    expect(result.strategies).toEqual(['nano', 'epoch'])
    expect(result.priceBefore).toBe(90_120)
    expect(result.priceAfter).toBeLessThanOrEqual(FLOOR)
    // The placeholder tier is the whole cut: no head byte moved, so nothing
    // was dropped and no summary call happened. 27 archivals close the 38,120
    // gap (each 1,500-char result reclaims 1,455).
    expect(archivedIds(result.messages).length).toBe(27)
    expect(calls.length).toBe(0)
    expect(result.droppedMessages).toBe(0)
    // The base IS the product: the next assembly is the same array.
    expect(compactor.assembleCopy()).toBe(result.messages)
  })

  it('a copy already under the trigger is not cut', async () => {
    const { compactor } = harness(rounds(40, 1_500)) // 60,080 < 71,000
    const result = await compactor.directCut(FLOOR, { triggerTokens: LINE, source: 'passive' })
    expect(result.cut).toBe(false)
    expect(result.strategies).toEqual([])
    expect(result.priceAfter).toBe(result.priceBefore)
  })

  it('the ladder descends when the placeholder tier runs dry', async () => {
    // A text-only copy: nano/thinking no-op, light no-op, so hard is what
    // closes the gap. Hard off proves the cheaper steps cannot.
    const { calls, compactor } = harness(textPairs(30, 3_000)) // 90,300
    const noKnives = await compactor.directCut(FLOOR, {
      triggerTokens: LINE, source: 'passive', allowHard: false,
    })
    expect(noKnives.cut).toBe(false)
    expect(calls.length).toBe(0)

    // Hard on: the ladder reaches the floor; the summary needs the manual
    // bypass because the assistant prose here is 10 chars per pair (D12).
    const deep = await compactor.directCut(FLOOR, { source: 'manual' })
    expect(deep.cut).toBe(true)
    expect(deep.deep).toBe(true)
    expect(deep.strategies).toContain('hard')
    expect(deep.priceAfter).toBeLessThanOrEqual(FLOOR)
  })

  it('steps that free nothing do not report a cut (the no-op gate)', async () => {
    // 90K of pure text with hard OFF: nano/thinking/light all no-op.
    const { calls, compactor } = harness(textPairs(30, 3_000))
    const result = await compactor.directCut(FLOOR, { allowHard: false })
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
    // The compensation block (contract + replays + summary + kept tail) is
    // the new base. The contract reserve shaves the step target below the
    // replay reserve alone, so hard keeps 17 messages instead of 19.
    expect(compactor.assembleCopy()).toBe(result.messages)
    expect(result.messages.length).toBe(10 + 1 + 17 + 1)
  })

  it('a second nano-only cut on that base reuses the summary — no second call', async () => {
    const { live, calls, compactor } = harness(textPairs(30, 1_000))
    const first = await compactor.directCut(20_000, { source: 'manual' })
    expect(calls.length).toBe(1)

    // 50 tool rounds land on the tail: 19,135 + 50×1,002 ≈ 69.2K.
    for (let i = 0; i < 50; i++) live.push(...round(1_000))
    const before = compactor.copyTokens(compactor.assembleCopy(), 0)
    expect(before).toBeGreaterThan(60_000)

    // The floor reserve now also carries the summary block (cached text + its
    // 2K growth) and the reminder, so the same cut target leaves nano ~2K less
    // room; ask for 15.5K instead of 18K to keep this arm nano-only.
    const second = await compactor.directCut(before - 15_500)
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
    // first base (29: contract + 10 replays + summary + 17 kept) + the 100
    // appended messages come back whole — modulo the seam: the wedge regroups
    // the boundary assistant text with the first tool round into one carrier.
    expect(second.messages.length).toBe(128)
  })
})

// ── 5. 从副本切：已归档不回填 ─────────────────────────────────────────
describe('从副本切不回填（D5）', () => {
  it('placeholders from the first cut survive the second one', async () => {
    const { live, compactor } = harness(rounds(60, 1_500))
    const first = await compactor.directCut(FLOOR, { triggerTokens: LINE, source: 'passive' })
    const firstArchived = archivedIds(first.messages)
    expect(firstArchived.length).toBe(27)

    for (let i = 0; i < 20; i++) live.push(...round(1_500)) // +20×1,502
    const before = compactor.copyTokens(compactor.assembleCopy(), 0)
    expect(before).toBe(first.priceAfter + 20 * 1_502)

    const second = await compactor.directCut(FLOOR, { triggerTokens: LINE, source: 'passive' })
    expect(second.cut).toBe(true)
    const contents = resultContentById(second.messages)
    for (const id of firstArchived) {
      expect(contents.get(id)?.startsWith(ARCHIVED_PREFIX)).toBe(true)
    }
    expect(archivedIds(second.messages).length).toBeGreaterThan(firstArchived.length)
    expect(second.priceAfter).toBeLessThanOrEqual(FLOOR)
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
describe('强制源：manual / post-turn / tool 都落在 floor', () => {
  it('/compact lands at the floor (no separate manual target)', async () => {
    const { compactor } = harness(rounds(60, 1_500))
    const event = await compactor.prewarm({ contextLength: WINDOW, source: 'manual' })
    expect(event).not.toBeNull()
    expect(event!.source).toBe('manual')
    expect(event!.tokensBefore).toBe(90_120)
    expect(event!.tokensAfter).toBeLessThanOrEqual(FLOOR)
    expect(event!.strategies).toEqual(['nano', 'epoch'])
  })

  it('post-turn stays silent below T and fires above it', async () => {
    const small = harness(rounds(40, 1_500)) // 60,080 < 71,000
    expect(await small.compactor.prewarm({ contextLength: WINDOW, source: 'post-turn', fitLine: LINE })).toBeNull()

    const big = harness(rounds(60, 1_500)) // 90,120 > 71,000
    const event = await big.compactor.prewarm({ contextLength: WINDOW, source: 'post-turn', fitLine: LINE })
    expect(event).not.toBeNull()
    // The floor is the landing, not T.
    expect(event!.tokensAfter).toBeLessThanOrEqual(FLOOR)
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
  it('drops the base and its placeholders', async () => {
    const { live, compactor } = harness(rounds(60, 1_500))
    const cut = await compactor.directCut(FLOOR, { triggerTokens: LINE, source: 'passive' })
    expect(archivedIds(cut.messages).length).toBeGreaterThan(0)

    compactor.clearEpoch()
    const copy = compactor.assembleCopy()
    expect(archivedIds(copy)).toEqual([])
    expect(copy.length).toBe(live.length)
    expect(compactor.copyTokens(copy, 0)).toBe(90_120)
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

  it('logs the trigger and the floor, and casts the floor in ONE place', () => {
    expect(engine).toContain('[AgentEngine] fit price=')
    expect(engine).toContain('floor=${Math.round(floor)}')
    // The lines are cast in one place each — the engine's fitLineOf/floorLineOf.
    expect(engine).toContain('fitLineOf(totalWindow, opts.maxTokens)')
    expect(engine).toContain('floorLineOf(totalWindow)')
    // Manual/tool/passive all aim at the same floor.
    expect(engine).not.toMatch(/EPOCH_MANUAL_TARGET_RATIO/)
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
      // PLAN-compaction-bands retirements: the δ runway margin, the Δ depth and
      // the shallow/deep upgrade gate.
      'SHALLOW_MARGIN', 'shallowMarginOf', 'epochDepth', 'depthFor', 'EPOCH_DEEP_BAR',
      'EPOCH_DEPTH_', 'EPOCH_MANUAL_TARGET_RATIO', 'shallowTokens', 'growthSamples',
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
