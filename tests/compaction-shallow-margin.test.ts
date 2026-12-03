// 浅档落点余量 δ（2026-12-01）：
// 现网日志的三份长会话显示浅切落点只在线下 629–703 token，而每请求增长中位
// 1.0–1.4K —— 浅切基本每 1–2 个请求补一刀。δ 让占位族多压几条旧结果（占位仍
// 可 tool_result_search 取回），把微切摊薄成「每几个请求一刀」。
//
// 本文件钉四件事：
//   1. pure 口径：2 × 下中位增长，上钳 min(8K, 0.1×T)，空样本 = 0（冷启动保持
//      旧行为）；
//   2. 真切割：有样本时浅档落在 T − δ 之下（以「一个候选的重量」为粒度），无
//      样本时与旧行为一致；
//   3. 触发与升格门不动：早退仍是 `price > T`，升格门仍是 `overshoot vs T`；
//   4. 单档切割（manual / overflow）不吃 δ。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ContextCompactor,
  SHALLOW_MARGIN_LINE_RATIO,
  SHALLOW_MARGIN_MAX,
  shallowMarginOf,
} from '../src/renderer/src/agent/engine/context-compactor'
import { EPOCH_DEEP_BAR, fitLineOf } from '../src/renderer/src/agent/engine/window-budget'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-12-01T00:00:00.000Z'
const WINDOW = 200_000
const MAX_TOKENS = 16_000
const LINE = fitLineOf(WINDOW, MAX_TOKENS) // 200_000 − 24_000 − 5_000 = 171_000
const DEPTH = Math.round(WINDOW * 0.12) // 冷启动 Δ 地板

/** 工具转写：每轮一个 5K 字左右的 tool_result —— 占位族有真候选可归档。 */
function toolTranscript(rounds: number, chars: number): AgentMessage[] {
  const out: AgentMessage[] = []
  for (let i = 0; i < rounds; i++) {
    out.push({
      id: `ta${i}`, role: 'assistant', createdAt: AT,
      contentBlocks: [{ type: 'tool_use', id: `tu${i}`, name: 'read', input: { file_path: `f-${i}.txt` } }],
    })
    out.push({
      id: `tr${i}`, role: 'user', createdAt: AT,
      contentBlocks: [{
        type: 'tool_result', tool_use_id: `tu${i}`, tool_result_id: `rid-${i}`,
        content: `结果${i}：` + '果'.repeat(chars),
      }],
    })
  }
  return out
}

/** 纯文本转写：nano 候选集为空，walk 恒等 —— 用来证明 δ 不碰升格门。 */
function proseTranscript(rounds: number, chars: number): AgentMessage[] {
  const text = (t: string): ContentBlock => ({ type: 'text', text: t })
  const out: AgentMessage[] = [
    { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('初始任务：逐条核对。')] },
  ]
  for (let i = 0; i < rounds; i++) {
    out.push({ id: `pa${i}`, role: 'assistant', createdAt: AT, contentBlocks: [text(`第${i}轮核对。`.padEnd(chars, '文'))] })
    out.push({ id: `pu${i}`, role: 'user', createdAt: AT, contentBlocks: [text(`第${i}轮追问。`.padEnd(chars, '继'))] })
  }
  return out
}

function makeCompactor(messages: AgentMessage[]) {
  const runHistorySummary = vi.fn(async () => '摘要内容')
  const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })
  return { compactor, runHistorySummary }
}

/** δ 的观测输入就是 priceRequest 记账的那条序列；测试直接注入等价样本。 */
function seedGrowth(compactor: ContextCompactor, samples: number[]): void {
  ;(compactor as unknown as { growthSamples: number[] }).growthSamples = [...samples]
}

describe('shallowMarginOf：2 × 下中位增长，上钳 min(8K, 0.1×T)', () => {
  it('no growth samples means no margin — a cold curve keeps the old behavior', () => {
    expect(shallowMarginOf(LINE, [])).toBe(0)
  })

  it('doubles the lower median (the conservative side on an even count)', () => {
    expect(shallowMarginOf(LINE, [1_000])).toBe(2_000)
    expect(shallowMarginOf(LINE, [1_000, 3_000])).toBe(2_000)
    expect(shallowMarginOf(LINE, [1_000, 3_000, 9_000])).toBe(6_000)
  })

  it('caps at SHALLOW_MARGIN_MAX and at 0.1 × the shallow line, whichever is lower', () => {
    // LINE 171,000 → 0.1×LINE = 17,100 > 8,000 ⇒ the absolute cap bites.
    expect(shallowMarginOf(LINE, [50_000])).toBe(SHALLOW_MARGIN_MAX)
    // A small window: 0.1×20,000 = 2,000 < 8,000 ⇒ the ratio cap bites.
    expect(shallowMarginOf(20_000, [50_000])).toBe(Math.round(20_000 * SHALLOW_MARGIN_LINE_RATIO))
    // A zero line (degenerate) never produces a negative or non-zero margin.
    expect(shallowMarginOf(0, [50_000])).toBe(0)
  })
})

describe('directCut：δ 只移动占位族的停点', () => {
  it('with growth samples the shallow cut lands BELOW T − δ (one candidate weight of grain)', async () => {
    const messages = toolTranscript(25, 5_000)
    const { compactor } = makeCompactor(messages)
    seedGrowth(compactor, [2_000]) // δ = 4,000
    const copy = compactor.assembleCopy()
    // 把 priceBefore 钉到 T + 1,000（严格可加：copyTokens = 启发式 + overhead）。
    const overhead = LINE + 1_000 - compactor.copyTokens(copy, 0)
    expect(overhead).toBeGreaterThan(0)
    expect(compactor.copyTokens(copy, overhead)).toBe(LINE + 1_000)

    const result = await compactor.directCut(LINE - DEPTH, {
      overhead, shallowTokens: LINE, record: false,
    })
    expect(result.cut).toBe(true)
    expect(result.deep).toBe(false) // 占位族已经把 T−δ 也吃掉了
    expect(result.shallowMargin).toBe(4_000)
    expect(result.strategies).toContain('nano')
    expect(result.strategies).not.toContain('hard')
    // 落点是「≤ T − δ」的带：walk 逐个候选归档，最后一个候选会越过目标。
    expect(result.priceAfter).toBeLessThanOrEqual(LINE - 4_000)
    expect(result.priceAfter).toBeGreaterThan(LINE - 4_000 - 10_000)
    // 物化：切割刚落盘的副本就是下一次组装的那份（同一数组对象）。
    expect(compactor.assembleCopy()).toBe(result.messages)
  })

  it('without growth samples the same fixture lands in the old T band', async () => {
    const messages = toolTranscript(25, 5_000)
    const { compactor } = makeCompactor(messages)
    const copy = compactor.assembleCopy()
    const overhead = LINE + 1_000 - compactor.copyTokens(copy, 0)

    const result = await compactor.directCut(LINE - DEPTH, {
      overhead, shallowTokens: LINE, record: false,
    })
    expect(result.shallowMargin).toBe(0)
    expect(result.deep).toBe(false)
    // 旧行为：刚回线内，最多低一个候选的重量。
    expect(result.priceAfter).toBeLessThanOrEqual(LINE)
    expect(result.priceAfter).toBeGreaterThan(LINE - 10_000)
  })

  it('the trigger is untouched: a copy exactly AT T does not cut even with a margin available', async () => {
    const messages = toolTranscript(25, 5_000)
    const { compactor } = makeCompactor(messages)
    seedGrowth(compactor, [2_000])
    const copy = compactor.assembleCopy()
    const overhead = LINE - compactor.copyTokens(copy, 0)
    expect(compactor.copyTokens(copy, overhead)).toBe(LINE)

    const result = await compactor.directCut(LINE - DEPTH, {
      overhead, shallowTokens: LINE, record: false,
    })
    expect(result.cut).toBe(false)
    expect(result.messages).toBe(copy)
    // δ 被算出来了（诊断字段），但不构成切割触发。
    expect(result.shallowMargin).toBe(4_000)
  })

  it('the upgrade gate still speaks T: δ cannot suppress a real head move', async () => {
    const messages = proseTranscript(10, 5_000)
    const { compactor } = makeCompactor(messages)
    seedGrowth(compactor, [2_000]) // δ = 4,000 —— 但文本副本上占位族恒等
    const copy = compactor.assembleCopy()
    const overhead = LINE + EPOCH_DEEP_BAR + 1 - compactor.copyTokens(copy, 0)
    expect(overhead).toBeGreaterThan(0)
    expect(compactor.copyTokens(copy, overhead)).toBe(LINE + EPOCH_DEEP_BAR + 1)

    const result = await compactor.directCut(LINE - DEPTH, {
      overhead, shallowTokens: LINE, record: false,
    })
    expect(result.shallowMargin).toBe(4_000)
    // overshoot 仍是相对 T 量的（4,001 > 4,000）⇒ 照旧下潜。
    expect(result.cut).toBe(true)
    expect(result.deep).toBe(true)
    expect(result.strategies).toContain('hard')
    expect(result.priceAfter).toBeLessThanOrEqual(LINE)
  })

  it('single-tier cuts (manual / overflow) do not consume δ', async () => {
    const messages = toolTranscript(20, 5_000)
    const { compactor } = makeCompactor(messages)
    seedGrowth(compactor, [2_000])
    const result = await compactor.directCut(80_000, { source: 'manual', record: false })
    expect(result.cut).toBe(true)
    expect(result.shallowMargin).toBe(0)
    expect(result.priceAfter).toBeLessThanOrEqual(80_000)
  })
})

describe('接线：δ 只出现在 directCut 的浅档目标里', () => {
  const stripComments = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
  const compactor = stripComments(
    readFileSync(join(__dirname, '..', 'src/renderer/src/agent/engine/context-compactor.ts'), 'utf8'),
  )

  it('computes the margin from the growth samples and applies it to the shallow step only', () => {
    expect(compactor).toContain('shallowMarginOf(shallow, this.growthSamples)')
    expect(compactor).toContain('Math.max(0, shallow - shallowMargin)')
    // 单档的 aim 仍是 target − replayReserve。
    expect(compactor).toContain('const deepStepTarget = Math.max(0, target - this.replayReserveTokens(copy))')
  })

  it('leaves the trigger and the upgrade gate on T', () => {
    expect(compactor).toContain('if (priceBefore <= (shallow ?? target))')
    expect(compactor).toContain('const overshoot = this.copyTokens(working, overhead) - shallow')
    expect(compactor).toContain('deep = overshoot > EPOCH_DEEP_BAR')
  })
})
