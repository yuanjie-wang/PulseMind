// 单位一致性（2026-09-30 sub_1790690362913 模块11 回放钉死；2026-11-21 随 epoch
// 重写；2026-11-28 随 fit-line 重写；2026-12-06 随 bands floor 落地重写）：
// 触发读的是**副本价**（`copyTokens`，块价直计），执行器落点也用同一单位度量
// —— 一个 completion_tokens 不含 reasoning 的网关不能把副本偷过目标线。
//
// 历史形状（四门时代）是「light 的触发用锚点单位、fits() 用启发式单位」，于是连续
// 多个触发轮零丢弃、真实 wire 一路爬到 161K。epoch 下触发与执行是同一个读数器，
// 本文件钉的就是这件事在真实管线上成立：
//   1. 块价不被 outputTokens 顶替（126 vs ~2.3K/轮）——副本价必须等于真块价；
//   2. 落点有承诺：触发看 T，切完的副本不得超过 floor（+ 一个候选/回放的粒度）；
//      真实块价 + 固定开销同样落在承诺内（摘要落在承诺线之上，留 7K 宽容）；
//   3. 不空转：`cut:false` 只允许出现在「一刀也动不了」的形状（无 thinking、无
//      可归档对象、allowHard=false）——不许假报切割；
//   4. 阶梯顺序：thinking 先跑（整批剥过期推理，可能一越过 floor 就停），
//      nano/light/hard 只在仍高于 floor 时参与；整轮里冻结 / 切割 / 阶梯头段
//      三条路径都真跑过。
import { describe, expect, it, vi } from 'vitest'
import { ContextCompactor } from '../src/renderer/src/agent/engine/context-compactor'
import { estimateTextTokens } from '../src/renderer/src/agent/engine/context-estimate'
import { fitLineOf, floorLineOf } from '../src/renderer/src/agent/engine/window-budget'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const WINDOW = 200_000
// 引擎的单一铸点（PLAN-compaction-fit-line，D11）：T = y − ask − 5K。
// 16K 配置 → ask 24K → T = 171,000（85.5%）。落点 floor = 20K + 0.4×180K = 92K。
const MAX_TOKENS = 16_000
const LINE = fitLineOf(WINDOW, MAX_TOKENS) // 171,000
const FLOOR = floorLineOf(WINDOW) // 92,000
const OVERHEAD = 26_000 // 子代理真实固定开销（spawn 提示词 + 精简工具集 + state block）
// 25 个工具回合（≈120K）之后切到 35 个纯推理回合：归档前沿先被子撑满、再耗尽，
// 后面那段只有 thinking + 正文在长 —— 这条形状才能把「thinking 先跑、nano 不够
// 再往下走」这一段真跑出来（纯工具回合的形状永远停在 nano：每轮都送新的可归档
// 对象）。
const TOOL_ROUNDS = 25
// floor 落点把两次切割之间的距离拉长到 ~79K（floor 92K → T 171K）；每轮
// ≈4.8K 的增长要 ~17 轮才能重新越线，60 轮只够跨一次。120 轮给出 4 次左右
// 的完整周期 —— 冻结 / 切割 / 阶梯头段三条路径都真跑过。
const PASSES = 120
// 网关排除 reasoning 时的汇报形状（模块11 实测：output=126）
const REPORTED_OUTPUT_TOKENS = 126

const AT = '2026-09-30T00:00:00.000Z'
let seq = 0

/** 真实块价：每块直接计价，绝不用 outputTokens 顶替 —— 这才是线上 wire 的单位。 */
function trueTokens(messages: AgentMessage[]): number {
  let total = 0
  for (const msg of messages) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'text') total += estimateTextTokens(block.text)
      else if (block.type === 'tool_use') total += estimateTextTokens(JSON.stringify(block.input) + block.name)
      else if (block.type === 'tool_result') total += estimateTextTokens((block as { content: string }).content)
      else if (block.type === 'thinking') total += estimateTextTokens((block as { thinking: string }).thinking)
    }
  }
  return total
}

function makeRound(pass: number): AgentMessage[] {
  const withTool = pass < TOOL_ROUNDS
  const id = ++seq
  const assistant: AgentMessage = {
    id: `a${id}`, role: 'assistant', createdAt: AT,
    // 注意：outputTokens 只报 126，块里实际扛着 ~2K 思考 + 正文
    outputTokens: REPORTED_OUTPUT_TOKENS,
    contentBlocks: [
      { type: 'thinking', thinking: `第${id}轮推理。`.padEnd(2000, '思') },
      // 正文不是装饰：D12 的叙事门槛只数 assistant 散文（thinking 与工具回执都
      // 有指针兜底），300 字 × 25 个工具回合刚好能过 4K 线。
      { type: 'text', text: `第${id}轮结论：` + '文'.repeat(300) },
      ...(withTool ? [{ type: 'tool_use', id: `tu${id}`, name: 'probe_tool', input: { path: `f-${id}.txt` } }] : []),
    ] as ContentBlock[],
  }
  const user: AgentMessage = {
    id: `u${id}`, role: 'user', createdAt: AT,
    contentBlocks: withTool
      ? [{ type: 'tool_result', tool_use_id: `tu${id}`, content: `result-${id}-` + '果'.repeat(2500) }]
      : [{ type: 'text', text: `继续第${id}轮：` + '续'.repeat(200) }] as ContentBlock[],
  }
  return [assistant, user]
}

describe('单位一致性：触发与执行共用一个读数器', () => {
  it('a reasoning-excluded gateway cannot smuggle the copy past the floor', async () => {
    const runHistorySummary = vi.fn(async (region: string) => `摘要(${region.length}字)`)
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '初始任务：全量审查 shared 目录。' }] },
    ]
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })

    let crossed = 0
    let cutPasses = 0
    let headPasses = 0
    let frozen = 0

    for (let pass = 0; pass < PASSES; pass++) {
      messages.push(...makeRound(pass))

      // 触发读副本价（生产：prepareLoopRequest 的 assembleCopy → priceCopy）。
      const copy = compactor.assembleCopy()
      const price = compactor.copyTokens(copy, OVERHEAD)

      if (price <= LINE) {
        // 未越线：引擎不调用切割，请求原样发货 —— 头段字节与上一请求相同。
        frozen++
        continue
      }
      crossed++

      // 生产的形态：触发看 T，落点看 floor。
      const result = await compactor.directCut(FLOOR, { overhead: OVERHEAD, triggerTokens: LINE })
      const after = compactor.copyTokens(result.messages, OVERHEAD)
      expect(result.priceAfter).toBe(after)

      if (!result.cut) {
        // 一刀也动不了：这条形状在触发后总有 thinking 可剥，所以 only a shape
        // with nothing to take may no-op — 断言它确实一字未动。
        expect(after, `pass ${pass}: a no-op cut must ship the same bytes`).toBe(price)
        continue
      }
      cutPasses++
      if (result.deep) headPasses++

      // 承诺上限：切完不得超过 floor（逐候选归档会越过目标一个候选的重量，
      // 摘要/回放落在承诺线之上，统一留 1K 粒度）。
      expect(after, `pass ${pass}: copy ${after} past the floor ${FLOOR}`).toBeLessThanOrEqual(FLOOR + 1_000)

      // 真块价（不理 outputTokens 顶替）+ 固定开销同样在目标内。
      const realWire = trueTokens(result.messages) + OVERHEAD
      expect(realWire, `pass ${pass}: real wire ${realWire} leaked past ${FLOOR}`).toBeLessThanOrEqual(FLOOR + 7_000)
      // thinking 整批剥离可以一越过 floor 就停（实测这条形状 177K → ~90K），
      // 只守「不许清仓」。
      expect(realWire, `pass ${pass}: copy collapsed to ${realWire}`).toBeGreaterThanOrEqual(WINDOW * 0.25)

      // 下一轮锚点 = 本轮请求的真实报告（网关形态不变）。
      const tail = messages[messages.length - 1]
      ;(tail as AgentMessage & { inputTokens?: number }).inputTokens = Math.round(trueTokens(result.messages) + OVERHEAD)
    }

    // 压力是真的：转写远超窗口，冻结 / 切割 / 阶梯真跑过。
    // 120 轮里 floor 落点会把阶梯推过「只剥 thinking」那一刀：工具回合耗尽
    // 后，light/hard 真的会丢消息、真会买摘要。这一格只守「一次切割至多一次」
    // 的上限；D12 的准入门与 region 归属由 compaction-epoch /
    // compaction-summary-region 直驱。
    expect(runHistorySummary.mock.calls.length, 'one summary per cut at most')
      .toBeLessThanOrEqual(cutPasses)
    expect(trueTokens(messages)).toBeGreaterThan(WINDOW)
    expect(frozen, 'cuts must not fire every round').toBeGreaterThan(0)
    expect(crossed, 'the run must actually cross the trigger line').toBeGreaterThan(1)
    expect(cutPasses, 'real cuts must happen').toBeGreaterThanOrEqual(2)
    expect(headPasses, 'the ladder must run its head steps').toBeGreaterThanOrEqual(1)
  })

  it('a shape with nothing to take ships the same bytes instead of faking a cut', async () => {
    // 纯文本副本 + allowHard=false：没有 thinking、没有可归档对象、没有工具周期，
    // 硬截又是模型不持有的权限 —— 一刀也动不了，报告 `cut:true` 才是谎话。
    const runHistorySummary = vi.fn(async () => '摘要')
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '初始任务。' }] },
    ]
    for (let i = 0; i < 6; i++) {
      messages.push(
        { id: `a${++seq}`, role: 'assistant', createdAt: AT, contentBlocks: [{ type: 'text', text: '文'.repeat(5000) }] },
        { id: `u${++seq}`, role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '继'.repeat(5000) }] },
      )
    }
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })
    const copy = compactor.assembleCopy()
    const price = compactor.copyTokens(copy, OVERHEAD)
    const near = LINE + 2_000
    const overhead = OVERHEAD + (near - price)
    expect(compactor.copyTokens(copy, overhead)).toBe(near)

    const result = await compactor.directCut(FLOOR, { overhead, triggerTokens: LINE, allowHard: false })
    expect(result.cut).toBe(false)
    expect(result.deep).toBe(false)
    expect(result.strategies).toEqual([])
    expect(result.priceAfter).toBe(near)
    expect(result.messages).toBe(copy)
    expect(runHistorySummary).not.toHaveBeenCalled()
  })

  it('the copy price never defers to an under-reported completion count', () => {
    // 顶替只在「块估算 ≤ 报告 × 1.5」时生效（REPORT_UNDERPRICE_FACTOR）——
    // 每轮 ~2.3K 块价 vs 126 报告，副本价必须等于真块价，否则触发线永远读不到。
    const messages: AgentMessage[] = []
    for (let i = 0; i < 10; i++) messages.push(...makeRound(i))
    const compactor = new ContextCompactor({ runHistorySummary: async () => '摘要', getMessages: () => messages })

    expect(compactor.copyTokens(messages, 0)).toBe(trueTokens(messages))
    expect(compactor.copyTokens(messages, 0)).toBeGreaterThan(REPORTED_OUTPUT_TOKENS * 10)
  })
})
