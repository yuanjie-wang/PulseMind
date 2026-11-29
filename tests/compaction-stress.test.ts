// 上下文压缩管线压力测试（2026-09-29 形状回放；2026-11-21 随 epoch 重写；
// 2026-11-28 随 fit line 重写）。驱动真实 ContextCompactor 按 prepareLoopRequest
// 现在的三步（assembleCopy → priceRequest → 越线才 directCut）连跑 60 轮请求，
// 转写每轮增长两个工具循环（3-19K 中文工具结果 + 3K 思考 + 一段助手叙述）。
// 旧形状的 applyPersistedDrops → nano → light → hard → injectHistorySummary
// 五段式随账本/四门一起退役；2026-11-28 起触发线是 `fitLineOf(y, maxTokens)`
// （y − ask − 5K），落点两档（占位族落 T，靠升级门再下潜 T − Δ）。钉住四个性质：
//   1. 放行前拟合：每一轮发货副本（含摘要/重放/固定开销）≤ 窗口；
//   2. 窗口利用率：转写越过窗口后副本 ≥ 40% 窗口——清仓时代是 11-18%；
//   3. 摘要一次切割至多一次（epoch 契约），且丢弃区的覆盖跟随前沿推进；
//   4. 冻结性：切割刚落盘的副本就是下一次组装的那份（同一数组对象），未切轮
//      的基段逐条复用基对象；无增长时谓词不再开门、摘要零新增调用。
import { describe, expect, it, vi } from 'vitest'
import { ContextCompactor } from '../src/renderer/src/agent/engine/context-compactor'
import { estimateMessagesTokens, copyTokensOf } from '../src/renderer/src/agent/engine/context-estimate'
import { fitLineOf } from '../src/renderer/src/agent/engine/window-budget'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const WINDOW = 200_000
const MAX_TOKENS = 16_384
const OVERHEAD = 15_000 // system prompt + tool schemas + state block（实测 ≈15K）
const PASSES = 60
// DeepSeek 实测密度（回归斜率 0.972，conv_20260927170026 的 39 个请求样本）。
// 它模拟 provider 的 usage 报告（raw 启发式 × 密度落回 assistant 行）——M1 起
// 触发链经 priceFullCopy 在活尾报告上位置性锚定：报告喂锚、密度定报告刻度。
const DENSITY = 0.972

const AT = '2026-09-29T00:00:00.000Z'
let seq = 0

function makeRound(i: number): AgentMessage[] {
  const resultChars = 3000 + (i % 9) * 2000 // 3K-19K，确定性
  const assistant: AgentMessage = {
    id: `a${++seq}`, role: 'assistant', createdAt: AT,
    contentBlocks: [
      // D12 叙事门（SUMMARY_NARRATIVE_MIN_CHARS = 4000）只数助手正文：没有这段
      // 叙述的 fixture 会让每个丢弃区的叙事字符恒为 0，passive 摘要永远不开门。
      // 约 600 字/轮：单刀未覆盖区可能不够，跨刀 accrual 累积足够时才买一次摘要。
      { type: 'text', text: `第${i}轮：核对 ${i} 号文件的字段口径与单位，「${i}」这一处按上游约定保持原样，其余逐条复核。`.repeat(12) },
      { type: 'thinking', thinking: `第${i}轮推理。`.padEnd(3000, '思') },
      { type: 'tool_use', id: `tu${i}`, name: 'read', input: { file_path: `f-${i}.txt` } },
    ] as ContentBlock[],
  }
  return [assistant, {
    id: `u${++seq}`, role: 'user', createdAt: AT,
    contentBlocks: [{
      type: 'tool_result',
      tool_use_id: `tu${i}`,
      // DB 往返带来的稳定 id：nano 的占位符复用它，因此「同一源同一目标 ⇒
      // 同一字节」在这个 fixture 里成立（不靠 uuid 的偶然性）。
      tool_result_id: `tr${i}`,
      content: `result-${i}-` + '果'.repeat(resultChars),
    }] as ContentBlock[],
  }]
}

describe('compaction epoch stress: a marathon-shaped session stays fitted, utilized and covered', () => {
  it('60 request passes over an ever-growing transcript', async () => {
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '初始任务：打开在线文档并取数。' }] },
    ]
    const runHistorySummary = vi.fn(async (region: string) => `摘要(${region.length}字)`)
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })

    let cuts = 0
    let rides = 0
    let frozenPasses = 0
    let lastShipped: AgentMessage[] = []
    // 当前 epoch 的基（切割落盘的副本）与它的长度：未切轮要证明基段没被重建。
    let epochBase: AgentMessage[] = []

    for (let pass = 0; pass < PASSES; pass++) {
      if (pass % 15 === 0) {
        // 独立的用户文本轮（真实形态）：切割不丢用户原话（重放臂兜住）。
        messages.push({
          id: `u-text-${pass}`, role: 'user', createdAt: AT,
          contentBlocks: [{ type: 'text', text: `用户新指令-${pass}：继续推进。` }],
        })
      }
      messages.push(...makeRound(pass * 2))
      messages.push(...makeRound(pass * 2 + 1))

      // prepareLoopRequest 的三步：组副本 → 定价（每个请求都记账，曲线是 Δ 的
      // 依据）→ 越线才切。触发线与渲染端环刻度同源（fitLineOf），落点是两档：
      // shallowTokens = T 让占位族先落 T，overshoot 超过 EPOCH_DEEP_BAR 才下潜
      // 到 T − Δ（D2）。
      const line = fitLineOf(WINDOW, MAX_TOKENS)
      const depth = compactor.depthFor(WINDOW)
      const copy = compactor.assembleCopy()
      const price = compactor.priceRequest(copy, OVERHEAD)

      let shipped = copy
      const frozen = (): void => {
        // 头没动：副本的基段逐条复用基对象（基没有被从全量转写重建）。
        for (let i = 0; i < epochBase.length - 1; i++) {
          if (copy[i] !== epochBase[i]) {
            throw new Error(`pass ${pass}: base element ${i} (${epochBase[i]?.id}) was rebuilt inside a frozen epoch`)
          }
        }
      }
      if (price > line) {
        const target = line - depth
        const cut = await compactor.directCut(target, {
          overhead: OVERHEAD, copy, shallowTokens: line, source: 'passive',
        })
        if (cut.cut) {
          // 落点承诺：摘要/提醒块骑在承诺线之上，但不得回头越过触发线。
          expect(cut.priceAfter, `pass ${pass}: landed at ${cut.priceAfter}, target ${target}`)
            .toBeLessThanOrEqual(target + 5_000)
          shipped = cut.messages
          cuts++
          // 冻结：切割刚落盘，下一次组装必须逐字节就是这份（同一数组对象）。
          expect(compactor.assembleCopy()).toBe(shipped)
          epochBase = shipped
        } else {
          // D3 ride 区间 [T, T + bar]：占位族改写已经把它压回 bar 以内 ⇒ 请求
          // 照发、头不动、字节不变（这里必须仍是 walk 出来的同一副本）。
          expect(cut.messages, `pass ${pass}: a no-op cut returned a rebuilt copy`).toBe(copy)
          expect(cut.priceAfter).toBe(cut.priceBefore)
          rides++
          frozenPasses++
          frozen()
        }
      } else {
        frozenPasses++
        frozen()
      }

      // 1. 放行前拟合——发货价（wire 刻度：锚定读数，未授信轮回落启发式）
      //    在窗口内。未切轮它就是 price（同一读数函数）。
      const shippedPrice = compactor.priceFullCopy(shipped, OVERHEAD)
      expect(shippedPrice, `pass ${pass}: shipped copy ${shippedPrice} exceeds the window`).toBeLessThanOrEqual(WINDOW)
      if (shipped === copy) expect(shippedPrice).toBe(price)

      // 真实请求的 usage 落回最新 assistant 行（DB 往返形态）：报告按 raw
      // 启发式 × 密度模拟——报告必须保持 raw 键，用锚定价键会让报告逐轮
      // 复利缩水（锚读报告、报告再乘密度）。
      const newest = [...messages].reverse().find((m) => m.role === 'assistant')
      if (newest) newest.inputTokens = Math.round(DENSITY * copyTokensOf(shipped, OVERHEAD))

      lastShipped = shipped
    }

    // 2. 窗口利用率：转写远超窗口后，副本不再是热区塌缩
    const transcriptH = estimateMessagesTokens(messages)
    expect(transcriptH).toBeGreaterThan(WINDOW * 2) // 确实是马拉松形状
    const keptH = estimateMessagesTokens(lastShipped)
    expect(keptH, `kept copy collapsed to ${keptH} (the old wipe lands ~30-50K)`).toBeGreaterThanOrEqual(WINDOW * 0.4)
    // epoch 真的摊薄了头移动：大多数请求原样发货，且确实切过。
    expect(cuts).toBeGreaterThanOrEqual(2)
    // D3：占位族把轻微超线整个吞掉的请求真的出现过（ride 区间不是纸面条款）。
    expect(rides, 'no request ever rode inside [T, T + bar] — the shallow tier absorbed nothing').toBeGreaterThanOrEqual(1)
    expect(frozenPasses, 'every request cut its head — the epoch amortization is gone').toBeGreaterThan(5)

    // 3. 摘要一次切割至多一次，且覆盖跟随前沿推进
    const calls = runHistorySummary.mock.calls.map((c) => c[0] as string)
    expect(calls.length, 'summary LLM calls must happen (old code: 0 — the light-dropped region was never summarized)').toBeGreaterThanOrEqual(2)
    expect(calls.length, `summary calls (${calls.length}) must not exceed the ${cuts} cuts — one per epoch`).toBeLessThanOrEqual(cuts)
    const allInput = calls.join('\n')
    expect(allInput).toContain('result-0-') // 最早丢弃区被覆盖
    expect(allInput).toMatch(/result-[3-9]\d-/) // 覆盖跟随前沿推进到后期丢弃区

    // 4. 无增长轮次：头不再移动。末轮可能落在 ride 区间或线内（副本还带着活尾，
    // 组装会重铸边界），所以先喂到线上、再补一刀**单档**深切把活尾吃进基里——
    // 双档的浅档可能又把超线部分整个吞掉（D3 ride ⇒ cut:false），单档从小
    // 于触发线的目标起步必然要真的丢东西。
    const line = fitLineOf(WINDOW, MAX_TOKENS)
    let guard = 0
    while (compactor.copyTokens(compactor.assembleCopy(), OVERHEAD) <= line && guard < 8) {
      messages.push(...makeRound(PASSES * 2 + guard++))
    }
    const forced = await compactor.directCut(line - compactor.depthFor(WINDOW), {
      overhead: OVERHEAD, source: 'passive',
    })
    expect(forced.cut, 'a single-tier cut below the line must land').toBe(true)
    const frozen = compactor.assembleCopy()
    expect(compactor.assembleCopy()).toBe(frozen) // 两次组装是同一数组
    const frozenPrice = compactor.copyTokens(frozen, OVERHEAD)
    const callsBefore = runHistorySummary.mock.calls.length
    const again = await compactor.directCut(frozenPrice, { overhead: OVERHEAD })
    expect(again.cut).toBe(false)
    expect(again.messages).toBe(frozen)
    expect(again.priceAfter).toBe(again.priceBefore)
    expect(again.droppedMessages).toBe(0)
    expect(runHistorySummary.mock.calls.length).toBe(callsBefore)

    // 最近的工作逐字保留；跨丢弃区的用户意图以重放形式在场
    const tailResults = lastShipped.flatMap((m) => m.contentBlocks)
      .filter((b): b is Extract<ContentBlock, { type: 'tool_result' }> => b.type === 'tool_result')
    expect(tailResults.some((b) => b.content.startsWith(`result-${PASSES * 2 - 1}-`))).toBe(true)
    expect(lastShipped.some((m) =>
      m.contentBlocks.some((b) => b.type === 'text' && (b as { text: string }).text.includes('初始任务')))).toBe(true)
    expect(lastShipped.some((m) =>
      m.contentBlocks.some((b) => b.type === 'text' && (b as { text: string }).text.includes('用户新指令-45')))).toBe(true)
  })
})
