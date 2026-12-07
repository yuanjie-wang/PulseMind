// 上下文压缩管线压力测试（2026-09-29 形状回放；2026-11-21 随 epoch 重写；
// 2026-11-28 随 fit line 重写；2026-12-06 随 bands floor 落地重写）。驱动真实
// ContextCompactor 按 prepareLoopRequest 现在的三步（assembleCopy → priceRequest
// → 越线才 directCut）连跑 60 轮请求，转写每轮增长两个工具循环（3-19K 中文
// 工具结果 + 3K 思考 + 一段助手叙述）。旧形状的 applyPersistedDrops → nano →
// light → hard → injectHistorySummary 五段式随账本/四门一起退役；2026-12-06 起
// 触发线是 `fitLineOf(y, maxTokens)`（y − ask − 5K），落点是 `floorLineOf(y)`
// （20K + 0.40×(y−20K)），阶梯 thinking → nano → images → light → hard。钉住
// 四个性质：
//   1. 放行前拟合：每一轮发货副本（含摘要/重放/固定开销）≤ 窗口；
//   2. 窗口利用率：转写越过窗口后副本 ≥ 40% 窗口——清仓时代是 11-18%；
//   3. 摘要一次切割至多一次（epoch 契约 + 批量门），且丢弃区的覆盖跟随前沿推进；
//   4. 冻结性：切割刚落盘的副本就是下一次组装的那份（同一数组对象），未切轮
//      的基段逐条复用基对象；无增长时谓词不再开门、摘要零新增调用。
import { describe, expect, it, vi } from 'vitest'
import { ContextCompactor } from '../src/renderer/src/agent/engine/context-compactor'
import { estimateMessagesTokens, copyTokensOf } from '../src/renderer/src/agent/engine/context-estimate'
import { fitLineOf, floorLineOf } from '../src/renderer/src/agent/engine/window-budget'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const WINDOW = 200_000
const MAX_TOKENS = 16_384
const OVERHEAD = 15_000 // system prompt + tool schemas + state block（实测 ≈15K）
const LINE = fitLineOf(WINDOW, MAX_TOKENS)
const FLOOR = floorLineOf(WINDOW)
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
    let noops = 0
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

      // prepareLoopRequest 的三步：组副本 → 定价 → 越线才切。触发线与渲染端
      // 环刻度同源（fitLineOf），落点是 floor（bands D1/D3）。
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
      if (price > LINE) {
        const cut = await compactor.directCut(FLOOR, {
          overhead: OVERHEAD, copy, triggerTokens: LINE, source: 'passive',
        })
        if (cut.cut) {
          // 落点承诺：摘要/提醒块骑在承诺线之上，但不得回头越过触发线。
          expect(cut.priceAfter, `pass ${pass}: landed at ${cut.priceAfter}, floor ${FLOOR}`)
            .toBeLessThanOrEqual(FLOOR + 5_000)
          shipped = cut.messages
          cuts++
          // 冻结：切割刚落盘，下一次组装必须逐字节就是这份（同一数组对象）。
          expect(compactor.assembleCopy()).toBe(shipped)
          epochBase = shipped
        } else {
          // 一刀也动不了（理论上不该出现：这条形状总有 thinking 可剥）——
          // 真出现时断言字节未动，避免把「重建副本」当成 ride 放行。
          expect(cut.messages, `pass ${pass}: a no-op cut returned a rebuilt copy`).toBe(copy)
          expect(cut.priceAfter).toBe(cut.priceBefore)
          noops++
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
    // 这条形状每一刀都有东西可拿（thinking/工具周期），no-op 不该出现；
    // 真出现就是阶梯空转，先在这里看见。
    expect(noops, 'a cut found nothing to take on a tool+thinking transcript').toBe(0)
    expect(frozenPasses, 'every request cut its head — the epoch amortization is gone').toBeGreaterThan(5)

    // 3. 摘要一次切割至多一次，且覆盖跟随前沿推进。下界不是 2：骨架带
    //    （M3）保留全部 assistant 散文，丢掉的多是工具半边，叙事门槛因此
    //    能开的窗口更少——「至少发生过一次」才是这条回归的承重断言
    //    （旧代码是 0：light 丢掉的区域从不进摘要）。
    const calls = runHistorySummary.mock.calls.map((c) => c[0] as string)
    expect(calls.length, 'summary LLM calls must happen (old code: 0 — the light-dropped region was never summarized)').toBeGreaterThanOrEqual(1)
    expect(calls.length, `summary calls (${calls.length}) must not exceed the ${cuts} cuts — one per epoch`).toBeLessThanOrEqual(cuts)
    const allInput = calls.join('\n')
    expect(allInput).toContain('result-0-') // 最早丢弃区被覆盖
    expect(allInput).toMatch(/result-[3-9]\d-/) // 覆盖跟随前沿推进到后期丢弃区

    // 4. 无增长轮次：头不再移动。末轮可能落在线内（副本还带着活尾，组装会重铸
    // 边界），所以先喂到线上、再补一刀 floor 落点把活尾吃进基里。
    let guard = 0
    while (compactor.copyTokens(compactor.assembleCopy(), OVERHEAD) <= LINE && guard < 8) {
      messages.push(...makeRound(PASSES * 2 + guard++))
    }
    const forced = await compactor.directCut(FLOOR, {
      overhead: OVERHEAD, source: 'passive', triggerTokens: LINE,
    })
    expect(forced.cut, 'a cut above the trigger must land at the floor').toBe(true)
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
