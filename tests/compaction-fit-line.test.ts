// fit line 的四个未覆盖面（PLAN-compaction-fit-line M6，2026-11-28）。
//
// 这里刻意**不重复**已有的钉子：纯函数与线值在 window-budget.test.ts，分层落点与
// 三强制源在 compaction-epoch.test.ts，nano 候选判据在 compaction-fit-gate.test.ts，
// ride 区间扫在 compaction-fit-units.test.ts，wire 锚覆盖在
// compaction-copy-calibration.test.ts，D12 的 passive 两臂在
// compaction-summary-region.test.ts，环刻度在 context-ring-input-budget.test.ts。
// 本文件补的是它们之间的缝：
//   1. 升格门的**严格不等号**：overshoot 恰等于 EPOCH_DEEP_BAR 时仍是 ride，
//      多 1 才深潜 —— D2/D3 的边界，此前没有任何用例坐在这一点上；
//   2. 浅档真的会落盘（占位族改写后 cut:true、物化成下一 epoch 的基）；
//   3. D12 的五档 source 矩阵（manual / tool±instruction / passive / overflow）；
//   4. 日志行的字段集合（`[AgentEngine] fit …`，D10）；
//   5. D4 红线：bar 只许在切割时刻被读，逐请求路径与 prewarm 都不许碰它。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  ContextCompactor,
  narrativeCharsOf,
  SUMMARY_NARRATIVE_MIN_CHARS,
} from '../src/renderer/src/agent/engine/context-compactor'
import { EPOCH_DEEP_BAR, fitLineOf } from '../src/renderer/src/agent/engine/window-budget'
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
const DEPTH = Math.round(WINDOW * 0.12) // 冷启动 Δ 地板（epochDepth 无样本臂）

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

/** 工具转写：每轮一个 5K 字的 tool_result —— 占位族有真候选可归档。 */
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

function makeCompactor(messages: AgentMessage[]) {
  const runHistorySummary = vi.fn(async () => '摘要内容')
  const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })
  return { compactor, runHistorySummary }
}

// ── 1. 升格门的严格不等号 + 浅档物化 ───────────────────────────────────────
//
// 价格算式是精确可调的：copyCalibration 缺省 1（无 usage 报告时没有锚），
// copyTokens = estimateMessagesTokens + overhead 严格可加 —— 所以
// `overhead = 目标价 − copyTokens(copy, 0)` 能把 priceBefore 钉到任意整数。
describe('the upgrade gate is strict: overshoot === EPOCH_DEEP_BAR still rides', () => {
  it('price at exactly T + bar ships the copy untouched; one token more dives to T − Δ', async () => {
    const messages = proseTranscript(10, 5_000)
    const { compactor, runHistorySummary } = makeCompactor(messages)
    const copy = compactor.assembleCopy()
    const seam = LINE + EPOCH_DEEP_BAR
    const overhead = seam - compactor.copyTokens(copy, 0)
    expect(overhead, 'fixture too large for the additive seam trick').toBeGreaterThan(0)
    // 前提自证：调好的开销让 priceBefore 恰好落在门上（不是「大概在附近」）。
    expect(compactor.copyTokens(copy, overhead)).toBe(seam)

    const ride = await compactor.directCut(LINE, { overhead, shallowTokens: LINE, copy, record: false })
    // 占位族在纯文本上是恒等 ⇒ 没有任何策略跑过 ⇒ 不是切割、字节不动、头不动。
    expect(ride.cut).toBe(false)
    expect(ride.deep).toBe(false)
    expect(ride.strategies).toEqual([])
    expect(ride.messages).toBe(copy)
    expect(ride.priceAfter).toBe(ride.priceBefore)
    expect(runHistorySummary).not.toHaveBeenCalled()

    // 同一份转写、多 1 token：overshoot 4001 > 4000 ⇒ 升格门放行 head 改写族。
    const { compactor: diver, runHistorySummary: diveSummary } = makeCompactor(messages)
    const dive = await diver.directCut(LINE - DEPTH, {
      overhead: overhead + 1, shallowTokens: LINE, record: false,
    })
    expect(dive.cut).toBe(true)
    expect(dive.deep).toBe(true)
    // 落点约定：深度切把价格带回触发线以下；精确位置由 hardTruncate 的
    // MIN_KEEP 地板决定，所以是带而不是点。
    expect(dive.priceAfter).toBeLessThanOrEqual(LINE)
    expect(dive.priceAfter).toBeLessThan(dive.priceBefore)
    expect(dive.strategies).toContain('hard')
    expect(dive.strategies.at(-1)).toBe('epoch')
    // 丢弃区带 50K 字助手正文 ⇒ 过 D12 叙事门，这次深潜该买一次摘要。
    expect(diveSummary).toHaveBeenCalledTimes(1)
  })

  it('a shallow landing is a REAL cut: nano archives, price returns under T, and the copy freezes', async () => {
    const messages = toolTranscript(25, 5_000)
    const { compactor } = makeCompactor(messages)
    const copy = compactor.assembleCopy()
    // 浅档只把价格压回 T，所以开销按 T + 1000 调：越线 1K ≪ 门。
    const overhead = LINE + 1_000 - compactor.copyTokens(copy, 0)
    expect(overhead).toBeGreaterThan(0)
    expect(compactor.copyTokens(copy, overhead)).toBe(LINE + 1_000)

    const result = await compactor.directCut(LINE - DEPTH, {
      overhead, shallowTokens: LINE, record: false,
    })
    expect(result.cut).toBe(true)
    expect(result.deep).toBe(false)                  // 占位族已经够到线内
    expect(result.strategies).toContain('nano')
    expect(result.strategies).not.toContain('hard')  // 头一个字节都没动
    expect(result.strategies.at(-1)).toBe('epoch')
    // 落点：walk 逐个候选归档、没有单候选预算帽，所以下探量以「一个候选的重量」
    // 为粒度（5K），带上下沿都留足；上限才是契约。
    expect(result.priceAfter).toBeLessThanOrEqual(LINE)
    expect(result.priceAfter).toBeGreaterThan(LINE - 10_000)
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
    const result = await compactor.directCut(20_000, { record: false, source, instruction })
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

// ── 3. 日志行的字段集合（D10） ─────────────────────────────────────────────
//
// 日志是线上复盘唯一的证据面（本仓没有 typecheck/调试器）；字段缺一个，事后
// 就只能猜这一刀为什么没切。此前只有 `[AgentEngine] fit price=` 这个前缀被钉。
describe('the [AgentEngine] fit log line carries the whole predicate', () => {
  const engine = stripComments(src('src/renderer/src/agent/AgentEngine.ts'))

  it('prints price/line/y/ask, the overshoot and Δ, the deep verdict, the force tag, the target and the strategies', () => {
    const markers = [
      '[AgentEngine] fit price=${Math.round(price)} line=${Math.round(line)}',
      'y=${totalWindow} ask=${outputAsk(opts.maxTokens)}',
      'overshoot=${overshoot} Δ=${Math.round(this.compactor.depthFor(totalWindow))}',
      "deep=${cut?.cut ? (cut.deep ? 'yes' : 'no') : '-'}",
      "cut=${cut?.cut ? 'yes' : 'no'}${manualForce ? '(manual)' : toolForce ? '(tool)' : overflowLimit != null ? '(overflow)' : ''}",
      'target=${Math.round(cutTarget ?? line)} → ${Math.round(this.compactor.priceFullCopy(pipelineMessages, fixedOverhead))}',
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

// ── 4. D4 红线：bar 只在切割时刻被读 ───────────────────────────────────────
//
// 「bar 绝不进逐请求路径」是这份设计最容易被后人破坏的性质：把 overshoot 判定
// 挪到 prepareLoopRequest 里读起来「更省一次 directCut」，但那会让 ride 区间
// 的字节每请求抖动（前缀缓存全灭）。所以钉的是位置，不是措辞。
describe('EPOCH_DEEP_BAR is a cut-time decision only', () => {
  it('never appears in the engine (the per-request path)', () => {
    expect(stripComments(src('src/renderer/src/agent/AgentEngine.ts'))).not.toContain('EPOCH_DEEP_BAR')
  })

  it('the compactor reads it exactly once, inside directCut — never in prewarm', () => {
    const compactor = stripComments(src('src/renderer/src/agent/engine/context-compactor.ts'))
    const hits = [...compactor.matchAll(/EPOCH_DEEP_BAR/g)].map((m) => m.index!)
    expect(hits).toHaveLength(2) // import + 唯一判断点
    const code = hits[1]
    expect(code).toBeGreaterThan(compactor.indexOf('async directCut('))
    expect(code).toBeLessThan(compactor.indexOf('async prewarm('))
  })

  it('the accrued region is capped so a prose-free session cannot grow it without bound', () => {
    const compactor = stripComments(src('src/renderer/src/agent/engine/context-compactor.ts'))
    expect(compactor).toContain('next.length > SUMMARY_ACCRUED_MESSAGES_CAP')
    expect(compactor).toContain('next.slice(-SUMMARY_ACCRUED_MESSAGES_CAP)')
  })
})
