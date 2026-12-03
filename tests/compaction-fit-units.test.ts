// 单位一致性（2026-09-30 sub_1790690362913 模块11 回放钉死；2026-11-21 随 epoch
// 重写；2026-11-28 随 fit-line 重写）：触发读的是**副本价**（`copyTokens`，块价
// 直计），执行器落点也用同一单位度量 —— 一个 completion_tokens 不含 reasoning 的
// 网关不能把副本偷过目标线。
//
// 历史形状（四门时代）是「light 的触发用锚点单位、fits() 用启发式单位」，于是连续
// 多个触发轮零丢弃、真实 wire 一路爬到 161K。epoch 下触发与执行是同一个读数器，
// 本文件钉的就是这件事在真实管线上成立：
//   1. 块价不被 outputTokens 顶替（126 vs ~2.3K/轮）——副本价必须等于真块价；
//   2. 落点有承诺：切完的副本不得超过「本档上限」——浅档 ≤ T + Δbar（骑乘量由
//      5K 垫兜住，仍是可发货的），深档 ≤ T；且真实块价 + 固定开销同样落在承诺内
//      （摘要落在承诺线之上，留 7K 宽容）；
//   3. 越线不空转：`cut:false` 只允许出现在「骑乘」区间（越线量 ≤ Δbar）——占位
//      族没有可归档对象时不许假报切割，也不许把整个窗口骑过界；
//   4. 利用率：浅档拿够就停 —— 停点从 T 移到 T − δ（δ = 落点余量，2026-12-01；
//      δ=0 时与旧版逐字节一致），常规粒度仍是一个候选的重量；深切可以远低于 T
//      （剥思考是整批动作）但不许清仓；整轮里冻结 / 浅切 / 深切三条路径都真跑过。
//
// 为什么不再钉「越线必切」：fit-line 把落点分成两档，浅档只动占位族（tool_result
// 归档 / 过期图片），**没有可归档对象时它什么也拿不回来**；此时若越线量仍在升格
// 门（Δbar = 4K）以下，产品承诺就是「骑着走」（5K 垫保证还能发货），`cut:false`
// 是承诺而不是死区。旧断言在 pass 20 撞上的正是这一条：20 个 tool_result 恰好等于
// tier-2 配额（NANO_TIER_SIZES[2] = 20），capLeft = count − size = 0，一个批都放不
// 进缺口 —— 裁剪在数（cap 守着「最新一批保持完整」），断言却把它当死区。
import { describe, expect, it, vi } from 'vitest'
import { ContextCompactor } from '../src/renderer/src/agent/engine/context-compactor'
import { estimateTextTokens } from '../src/renderer/src/agent/engine/context-estimate'
import { EPOCH_DEEP_BAR, fitLineOf } from '../src/renderer/src/agent/engine/window-budget'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const WINDOW = 200_000
// 引擎的单一铸点（PLAN-compaction-fit-line，D11）：T = y − ask − 5K。
// 16K 配置 → ask 24K → T = 171,000（85.5%）。
const MAX_TOKENS = 16_000
const LINE = fitLineOf(WINDOW, MAX_TOKENS) // 171,000
const OVERHEAD = 26_000 // 子代理真实固定开销（spawn 提示词 + 精简工具集 + state block）
// 25 个工具回合（≈120K）之后切到 35 个纯推理回合：归档前沿先被子撑满、再耗尽，
// 后面那段只有 thinking + 正文在长 —— 这条形状才能把「浅档够不到 → 升格门下潜」
// 这一段真跑出来（纯工具回合的形状永远停在浅档：每轮都送新的可归档对象）。
const TOOL_ROUNDS = 25
const PASSES = 60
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
      // 有指针兜底），薄叙事的深切永远换不到一次 summary —— 300 字 × 25 个工
      // 具回合刚好能过 4K 线，深切的 dropped region 才真的值得一次电话。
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
  it('a reasoning-excluded gateway cannot smuggle the copy past the fit target', async () => {
    const runHistorySummary = vi.fn(async (region: string) => `摘要(${region.length}字)`)
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '初始任务：全量审查 shared 目录。' }] },
    ]
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })

    let crossed = 0
    let cutPasses = 0
    let deepPasses = 0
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

      // 生产的两档形态：浅档目标 T，升格门自己决定是否下潜到 T − Δ。
      const result = await compactor.directCut(LINE, { overhead: OVERHEAD, shallowTokens: LINE })
      const after = compactor.copyTokens(result.messages, OVERHEAD)
      expect(result.priceAfter).toBe(after)

      if (!result.cut) {
        // 骑乘：占位族没有可归档对象（前沿耗尽 / 保护窗 / 配额批），而此时越线量
        // 仍在升格门以下 —— 5K 垫保证这一版请求还能发货，不许假报切割。
        expect(price - LINE, `pass ${pass}: rode ${price - LINE} over T, past the deep bar`).toBeLessThanOrEqual(EPOCH_DEEP_BAR)
        expect(after, `pass ${pass}: a no-op cut must ship the same bytes`).toBe(price)
        continue
      }
      cutPasses++
      if (result.deep) deepPasses++

      // 承诺上限：浅档 = T + Δbar（骑乘量由垫兜住），深档 = T。
      const ceiling = result.deep ? LINE : LINE + EPOCH_DEEP_BAR
      expect(after, `pass ${pass}: copy ${after} past the ${result.deep ? 'deep' : 'shallow'} ceiling ${ceiling}`).toBeLessThanOrEqual(ceiling + 1_000)

      // 真块价（不理 outputTokens 顶替）+ 固定开销同样在目标内。
      const realWire = trueTokens(result.messages) + OVERHEAD
      expect(realWire, `pass ${pass}: real wire ${realWire} leaked past ${ceiling}`).toBeLessThanOrEqual(ceiling + 7_000)
      // 利用率分两档看：
      //  - 浅档的停点是 T − δ（δ = 落点余量，SHALLOW_MARGIN_*：把「每回合微切」
      //    摊薄成「每几个请求一刀」），走的是逐候选归档，最多再低一个候选的重量
      //    （本 fixture 一个候选 ~2.5K，4K 宽容足够）；δ=0 时这条退化成原来的
      //    「不许下潜到骑乘带以下」。
      //  - 深切可以远低于 T：它第一步是**剥过期思考**，整批动作、没有目标瞄准
      //    （实测这条形状 177K → 61K，纯思考被整批剥掉）。这一档只守「不许清仓」，
      //    旧的 `≥ 0.5y` 兜的是目标瞄准式的执行器（light/hard），不适用于这一档。
      if (!result.deep) {
        expect(after, `pass ${pass}: shallow cut dove to ${after}, below T − δ − grain`)
          .toBeGreaterThanOrEqual(LINE - result.shallowMargin - EPOCH_DEEP_BAR)
      }
      expect(realWire, `pass ${pass}: copy collapsed to ${realWire}`).toBeGreaterThanOrEqual(WINDOW * 0.25)

      // 下一轮锚点 = 本轮请求的真实报告（网关形态不变）。
      const tail = messages[messages.length - 1]
      ;(tail as AgentMessage & { inputTokens?: number }).inputTokens = Math.round(trueTokens(result.messages) + OVERHEAD)
    }

    // 压力是真的：转写远超窗口，冻结 / 浅切 / 深切三条路径都真跑过。
    // 摘要不在这一格里：本轮深切落在「剥过期思考」那一步（dropped 0 messages），
    // 没有任何 region 被丢下 —— D12 的准入与自愈由 compaction-epoch / fit-gate
    // 那两组直驱（那里才有真的丢弃）。
    expect(runHistorySummary.mock.calls.length, 'nothing was dropped, so no summary is due').toBe(0)
    expect(trueTokens(messages)).toBeGreaterThan(WINDOW)
    expect(frozen, 'cuts must not fire every round').toBeGreaterThan(0)
    expect(crossed, 'the run must actually cross the trigger line').toBeGreaterThan(1)
    expect(cutPasses, 'real cuts must happen').toBeGreaterThanOrEqual(2)
    expect(deepPasses, 'the archive frontier must run dry and admit a deep cut').toBeGreaterThanOrEqual(1)
  })

  it('the ride regime ships the same bytes instead of faking a cut', async () => {
    // 纯文本副本（没有 tool_result 可归档）越线 2K：占位族一步也拿不回来，越线量
    // 又在升格门以下 —— 5K 垫保证这一版请求还能发货，报告 `cut:true` 才是谎话。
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
    const ride = LINE + EPOCH_DEEP_BAR - 1
    // 把开销调到「越线量恰好落在骑乘区间」：price = LINE + Δbar − 1。
    const overhead = OVERHEAD + (ride - price)
    expect(compactor.copyTokens(copy, overhead)).toBe(ride)

    const result = await compactor.directCut(LINE, { overhead, shallowTokens: LINE })
    expect(result.cut).toBe(false)
    expect(result.deep).toBe(false)
    expect(result.strategies).toEqual([])
    expect(result.priceAfter).toBe(ride)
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
