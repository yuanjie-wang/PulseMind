// 触发线与落点的未覆盖面（PLAN-compaction-fit-line M6，2026-11-28；
// 2026-12-06 随 PLAN-compaction-bands 改为「触发看 T、落点看 floor」）。
//
// 这里刻意**不重复**已有的钉子：纯函数与线值在 window-budget.test.ts，落点与
// 三强制源在 compaction-epoch.test.ts，nano 候选判据在 compaction-fit-gate.test.ts，
// 阶梯扫描在 compaction-fit-units.test.ts，wire 锚覆盖在
// compaction-copy-calibration.test.ts，D12 的 passive 两臂在
// compaction-summary-region.test.ts，环刻度在 context-ring-input-budget.test.ts。
// 本文件补的是它们之间的缝：
//   1. 触发的**严格不等号**：price 恰等于 T 时不切，多 1 才切；切则落到 floor；
//   2. 占位族与 light 真的会落盘（改写后 cut:true、物化成下一 epoch 的基）；
//   3. D12 的五档 source 矩阵（manual / tool±instruction / passive / overflow）；
//   4. 日志行的字段集合（`[AgentEngine] fit …`，D10）；
//   5. bands 的退役面：δ/Δ/升格门不再有任何读取点。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ContextCompactor,
  narrativeCharsOf,
  SUMMARY_NARRATIVE_MIN_CHARS,
} from '../src/renderer/src/agent/engine/context-compactor'
import { fitLineOf, floorLineOf } from '../src/renderer/src/agent/engine/window-budget'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const root = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(root, p), 'utf8')
/** 只说「代码里没有」：注释特意点名退役/红线的机制不该被当成回潮的证据。 */
const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

const AT = '2026-11-28T00:00:00.000Z'
const WINDOW = 200_000
const MAX_TOKENS = 16_000
const LINE = fitLineOf(WINDOW, MAX_TOKENS) // 200_000 − 24_000 − 5_000
const FLOOR = floorLineOf(WINDOW) // 20_000 + 0.40 × 180_000 = 92_000

const text = (t: string): ContentBlock => ({ type: 'text', text: t })

/** 纯文本转写：每轮一段助手正文 + 一段用户追问。不含 tool_result，所以 nano
 *  的候选集为空、walk 是恒等 —— 用来把「占位族是否改动了字节」变成可读断言。 */
function proseTranscript(rounds: number, chars: number): AgentMessage[] {
  const out: AgentMessage[] = [
    { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('初始任务：逐条核对并汇总。')] },
  ]
  for (let i = 0; i < rounds; i++) {
    out.push({
      id: `a${i}`, role: 'assistant', createdAt: AT,
      contentBlocks: [text(`第${i}轮核对完毕。`.padEnd(chars, '文'))],
    })
    out.push({
      id: `u${i}`, role: 'user', createdAt: AT,
      contentBlocks: [text(`第${i}轮追问：继续。`.padEnd(chars, '继'))],
    })
  }
  return out
}

/** 工具转写：每轮一个 5K 字的 tool_result —— 占位族有真候选可归档。
 *  `toolName` 决定保留表行为（`write` 属 NANO_NEVER_ARCHIVE，只有 light
 *  的整周期删除能动它）。 */
function toolTranscript(rounds: number, chars: number, toolName = 'read'): AgentMessage[] {
  const out: AgentMessage[] = []
  for (let i = 0; i < rounds; i++) {
    out.push({
      id: `${toolName}-ta${i}`, role: 'assistant', createdAt: AT,
      contentBlocks: [{ type: 'tool_use', id: `${toolName}-tu${i}`, name: toolName, input: { file_path: `f-${i}.txt` } }],
    })
    out.push({
      id: `${toolName}-tr${i}`, role: 'user', createdAt: AT,
      contentBlocks: [{
        type: 'tool_result', tool_use_id: `${toolName}-tu${i}`, tool_result_id: `${toolName}-rid-${i}`,
        content: `结果${i}：` + '果'.repeat(chars),
      }],
    })
  }
  return out
}

function makeCompactor(messages: AgentMessage[]) {
  const runHistorySummary = vi.fn(async () => '摘要内容')
  const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })
  return { compactor, runHistorySummary }
}

// ── 1. 触发严格不等号 + floor 落点 ─────────────────────────────────────────
//
// 价格算式是精确可调的：copyCalibration 缺省 1（无 usage 报告时没有锚），
// copyTokens = estimateMessagesTokens + overhead 严格可加 —— 所以
// `overhead = 目标价 − copyTokens(copy, 0)` 能把 priceBefore 钉到任意整数。
describe('the trigger is strict: price AT T rides, one token more cuts to the floor', () => {
  it('price exactly T ships the copy untouched; one token more descends the ladder', async () => {
    // 17 轮 × 2 条 × 5K ≈ 170K：转写本身就该把 T 顶住，加性开销缝只是把
    // price 精确钉在 T / T+1 上。轮数必须让 MIN_KEEP（10 条）之外的余量足够
    // 走完「租满 92K」那一步——10 轮只有 21 条消息，hard 最多丢 11 条，
    // 落点会停在 121K（这条夹具曾在旧 δ 设计下工作，因为落点不在 floor）。
    const messages = proseTranscript(17, 5_000)
    const { compactor } = makeCompactor(messages)
    const copy = compactor.assembleCopy()
    const overhead = LINE - compactor.copyTokens(copy, 0)
    expect(overhead, 'fixture too large for the additive seam trick').toBeGreaterThan(0)
    // 前提自证：调好的开销让 priceBefore 恰好落在 T 上（不是「大概在附近」）。
    expect(compactor.copyTokens(copy, overhead)).toBe(LINE)

    const ride = await compactor.directCut(FLOOR, { overhead, triggerTokens: LINE, copy })
    expect(ride.cut).toBe(false)
    expect(ride.deep).toBe(false)
    expect(ride.strategies).toEqual([])
    expect(ride.messages).toBe(copy)
    expect(ride.priceAfter).toBe(ride.priceBefore)

    // 同一份转写、多 1 token：触发（price > T）⇒ 阶梯一路压到 floor。
    const { compactor: diver, runHistorySummary: diveSummary } = makeCompactor(messages)
    const dive = await diver.directCut(FLOOR, { overhead: overhead + 1, triggerTokens: LINE })
    expect(dive.cut).toBe(true)
    expect(dive.deep).toBe(true)
    expect(dive.priceAfter).toBeLessThanOrEqual(FLOOR)
    expect(dive.priceAfter).toBeLessThan(dive.priceBefore)
    expect(dive.strategies).toContain('hard')
    expect(dive.strategies.at(-1)).toBe('epoch')
    // 丢弃区带 45K 字助手正文 ⇒ 过 D12 叙事门与 8K 批量门，这次切割买一次摘要。
    expect(diveSummary).toHaveBeenCalledTimes(1)
  })

  it('a tool-heavy copy descends through nano + light and freezes the base', async () => {
    // 12 轮 read（可归档，但保留表只放 4 个候选≈20K）+ 24 轮 write
    // （NANO_NEVER_ARCHIVE：nano 一条不动）≈ 180K，越过 T=171K。nano 之后
    // 仍剩 ~160K，缺口 ~69K 只能由 light 的整周期删除补齐 —— 这正是「一次
    // 切割里所有刀按损失排序参与」的形状。纯 read 转写在保留表下 nano 独自
    // 就能落到 floor（light 是 depth 0，合法但不是本用例要钉的形状）。
    const messages = [...toolTranscript(12, 5_000), ...toolTranscript(24, 5_000, 'write')]
    const { compactor } = makeCompactor(messages)
    const copy = compactor.assembleCopy()
    expect(compactor.copyTokens(copy, 0)).toBeGreaterThan(LINE + 1_000)

    const result = await compactor.directCut(FLOOR, { triggerTokens: LINE, allowHard: false })
    expect(result.cut).toBe(true)
    expect(result.deep).toBe(true)                    // light 动过消息
    expect(result.strategies).toContain('nano')
    expect(result.strategies).toContain('light')
    expect(result.strategies).not.toContain('hard')   // hard 关着，阶梯就停在这里
    expect(result.strategies.at(-1)).toBe('epoch')
    // 落点：上限是 floor（逐候选归档以「一个候选的重量」为粒度）。
    expect(result.priceAfter).toBeLessThanOrEqual(FLOOR)
    // 物化：切割刚落盘的副本就是下一次组装的那份（同一数组对象）。
    expect(compactor.assembleCopy()).toBe(result.messages)
  })
})

// ── 2. D12 的五档 source 矩阵 ──────────────────────────────────────────────
//
// compaction-summary-region.test.ts 钉了 passive 的两端（薄叙事 0 次 / 厚叙事 1
// 次），但 source 的另外三档此前没有用例。丢弃区这里刻意写成「叙事字符 250 ≪
// 4000」：谁能绕过叙事门、谁被体积以外的理由短路，就在这一张表上分开。
describe('D12 source tiering: who may skip the narrative gate', () => {
  function thinRegion(): AgentMessage[] {
    const out: AgentMessage[] = []
    for (let i = 0; i < 30; i++) {
      out.push({ id: `u${i}`, role: 'user', createdAt: AT, contentBlocks: [text('文'.repeat(1_000))] })
      out.push({ id: `a${i}`, role: 'assistant', createdAt: AT, contentBlocks: [text('好'.repeat(10))] })
    }
    return out
  }

  async function callsFor(source: 'passive' | 'manual' | 'tool' | 'overflow', instruction?: string) {
    const messages = thinRegion()
    const { compactor, runHistorySummary } = makeCompactor(messages)
    const result = await compactor.directCut(20_000, { source, instruction })
    expect(result.cut, `${source}: the single-tier cut must land`).toBe(true)
    return { calls: runHistorySummary.mock.calls.length, narrative: narrativeCharsOf(messages) }
  }

  it('passive rides the accrued region past the gate instead of paying', async () => {
    const { calls, narrative } = await callsFor('passive')
    expect(narrative).toBeLessThan(SUMMARY_NARRATIVE_MIN_CHARS) // 前提自证
    expect(calls).toBe(0)
  })

  it('/compact bypasses the gate — the user asked for the rewrite', async () => {
    expect((await callsFor('manual')).calls).toBe(1)
  })

  it('the compact tool bypasses it only when it carries an instruction', async () => {
    expect((await callsFor('tool', '压成要点')).calls).toBe(1)
    expect((await callsFor('tool')).calls).toBe(0)
  })

  it('overflow never calls the summarizer — the request is already failing', async () => {
    expect((await callsFor('overflow')).calls).toBe(0)
  })

  it('narrativeCharsOf counts assistant prose only (user/thinking/tool_use are pointers)', () => {
    const messages: AgentMessage[] = [
      { id: 'u', role: 'user', createdAt: AT, contentBlocks: [text('用'.repeat(500))] },
      { id: 't', role: 'assistant', createdAt: AT, contentBlocks: [{ type: 'thinking', thinking: '思'.repeat(500) }] },
      { id: 'tu', role: 'assistant', createdAt: AT, contentBlocks: [{ type: 'tool_use', id: 'x', name: 'read', input: {} }] },
      { id: 'a', role: 'assistant', createdAt: AT, contentBlocks: [text('正'.repeat(100))] },
    ]
    expect(narrativeCharsOf(messages)).toBe(100)
  })
})

// ── 3. 日志行的字段集合（D10 / D14） ───────────────────────────────────────
//
// 日志是线上复盘唯一的证据面（本仓没有 typecheck/调试器）；字段缺一个，事后
// 就只能猜这一刀为什么没切。此前只有 `[AgentEngine] fit price=` 这个前缀被钉。
describe('the [AgentEngine] fit log line carries the whole predicate', () => {
  const engine = stripComments(src('src/renderer/src/agent/AgentEngine.ts'))

  it('prints price/line/floor/y/ask, the overshoot, the deep verdict, the force tag, the target and the strategies', () => {
    const markers = [
      '[AgentEngine] fit price=${Math.round(price)} line=${Math.round(line)} floor=${Math.round(floor)}',
      'y=${totalWindow} ask=${outputAsk(opts.maxTokens)}',
      'overshoot=${overshoot}',
      "deep=${cut?.cut ? (cut.deep ? 'yes' : 'no') : '-'}",
      "cut=${cut?.cut ? 'yes' : 'no'}${manualForce ? '(manual)' : overflowLimit != null ? '(overflow)' : ''}",
      'target=${Math.round(cutTarget ?? floor)} → ${Math.round(this.compactor.priceFullCopy(pipelineMessages, fixedOverhead))}',
      "${cut.strategies.join('+')}",
    ]
    let cursor = -1
    for (const marker of markers) {
      const at = engine.indexOf(marker)
      expect(at, `missing log field: ${marker}`).toBeGreaterThan(-1)
      expect(at, `log fields out of order at: ${marker}`).toBeGreaterThan(cursor)
      cursor = at
    }
    // 唯一性：同一个请求只该有一条 fit 行（两条就会互相覆盖读数）。
    expect(engine.match(/\[AgentEngine\] fit price=/g)).toHaveLength(1)
  })
})

// ── 4. bands 的退役面：δ/Δ/升格门没有读取点 ────────────────────────────────
describe('the retired δ/Δ/upgrade-gate machinery has no reader left', () => {
  it('neither the engine nor the compactor names the retired symbols in code', () => {
    const retired = ['EPOCH_DEEP_BAR', 'EPOCH_DEPTH_', 'epochDepth', 'depthFor', 'SHALLOW_MARGIN', 'shallowMarginOf', 'shallowTokens']
    for (const file of ['src/renderer/src/agent/AgentEngine.ts', 'src/renderer/src/agent/engine/context-compactor.ts']) {
      const code = stripComments(src(file))
      for (const symbol of retired) expect(code, `${file} still reads ${symbol}`).not.toContain(symbol)
    }
  })

  it('the engine passes the trigger and the floor, and the compactor early-outs on the trigger', () => {
    const engine = stripComments(src('src/renderer/src/agent/AgentEngine.ts'))
    const compactor = stripComments(src('src/renderer/src/agent/engine/context-compactor.ts'))
    expect(engine).toContain('floorLineOf(totalWindow)')
    expect(engine).toContain('triggerTokens: line')
    expect(compactor).toContain('const trigger = opts.triggerTokens == null ? target')
    expect(compactor).toContain('if (priceBefore <= trigger)')
  })

  it('the accrued region is capped so a prose-free session cannot grow it without bound', () => {
    const compactor = stripComments(src('src/renderer/src/agent/engine/context-compactor.ts'))
    expect(compactor).toContain('next.length > SUMMARY_ACCRUED_MESSAGES_CAP')
    expect(compactor).toContain('next.slice(-SUMMARY_ACCRUED_MESSAGES_CAP)')
  })
})
