// copyCalibration 的收敛域（2026-11-22 回放之后放宽双端钳）。
//
// 取证 _review/review_20261122.md：两个真实会话的 `raw/wire` 合起来落在
// [0.42, 4.25]（主会话 p50 3.08、40/40 钉在旧钳 0.60 下限；第二会话 p50
// 0.74、13/40 钉在旧钳 1.60 上限且有 7/40 少报）。旧 [0.6, 1.6] 只能收敛
// raw/wire ∈ [0.625, 1.667]，两个方向都被真实内容击穿。
//
// 本组用真函数驱动 `setCopyCalibration` → `copyTokens`，钉的是：实测域内一次
// 回灌即收敛到 wire；域外仍限幅；非法读数不重置已学到的因子。常量本身也钉住
// 「覆盖实测域」，避免哪天把边界收窄回去而测试还在按比例断言。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ContextCompactor,
  COPY_CALIBRATION_MIN,
  COPY_CALIBRATION_MAX,
} from '../src/renderer/src/agent/engine/context-compactor'
import { copyTokensOf } from '../src/renderer/src/agent/engine/context-estimate'
import type { AgentMessage } from '../src/renderer/src/types/agent'

const AT = '2026-11-22T00:00:00.000Z'
/** 1 CJK char ≈ 1 token；240 chars 让 round() 的 ±1 误差可忽略。 */
const MSG: AgentMessage[] = [{
  id: 'u0', role: 'user', createdAt: AT,
  contentBlocks: [{ type: 'text', text: '文'.repeat(240) }],
}]

function compactor(): ContextCompactor {
  return new ContextCompactor({
    runHistorySummary: async () => '摘要',
    getMessages: () => MSG,
  })
}

/** One usage report against a request whose raw heuristic price was `raw`. */
function absorb(comp: ContextCompactor, raw: number, wire: number): void {
  // The engine computes the ratio from lastBuildCopyEstimate (= raw) and the
  // provider's measured wire; the compactor only ever sees their quotient.
  expect(raw).toBeGreaterThan(0)
  comp.setCopyCalibration(wire / raw)
}

describe('copyCalibration 边界覆盖实测域', () => {
  it('converges over the whole measured raw/wire range with margin', () => {
    // Measured extremes across both sessions (review_20261122.md §1).
    const measuredLow = 0.42
    const measuredHigh = 4.25
    expect(1 / COPY_CALIBRATION_MAX).toBeLessThanOrEqual(measuredLow)
    expect(1 / COPY_CALIBRATION_MIN).toBeGreaterThanOrEqual(measuredHigh)
    expect(COPY_CALIBRATION_MIN).toBeLessThan(0.6)   // both ends really widened
    expect(COPY_CALIBRATION_MAX).toBeGreaterThan(1.6)
  })
})

describe('setCopyCalibration → copyTokens（真函数，一轮回灌）', () => {
  // r = raw/wire. Both extremes broke the old clamp in OPPOSITE directions:
  // r=4.25 (raw over-reads → cut far too early), r=0.42 (raw under-reads →
  // D12's overflow direction).
  const cases: Array<{ r: number; label: string }> = [
    { r: 4.25, label: 'raw 高估上界（旧钳 0.60 下限）' },
    { r: 3.08, label: '主会话 p50' },
    { r: 1.0, label: '估计器准确' },
    { r: 0.74, label: '第二会话 p50' },
    { r: 0.42, label: 'raw 低估下界（旧钳 1.60 上限）' },
  ]

  for (const { r, label } of cases) {
    it(`${label}: raw/wire=${r} 一次回灌后 price ≈ wire`, () => {
      const comp = compactor()
      const raw = copyTokensOf(MSG)
      const wire = raw / r
      absorb(comp, raw, wire)

      expect(comp.copyCalibrationFactor).toBeCloseTo(wire / raw, 6)
      // ±1 is copyTokens' Math.round, not a residual clamp.
      expect(Math.abs(comp.copyTokens(MSG) - wire)).toBeLessThanOrEqual(1)
    })
  }

  it('a ratio outside the widened domain is still bounded, not dropped', () => {
    const comp = compactor()
    comp.setCopyCalibration(0.01)
    expect(comp.copyCalibrationFactor).toBe(COPY_CALIBRATION_MIN)
    comp.setCopyCalibration(100)
    expect(comp.copyCalibrationFactor).toBe(COPY_CALIBRATION_MAX)
  })

  it('a non-finite / non-positive report leaves the learned factor alone', () => {
    const comp = compactor()
    const raw = copyTokensOf(MSG)
    absorb(comp, raw, raw / 2)
    const learned = comp.copyCalibrationFactor
    expect(learned).toBeCloseTo(0.5, 6)

    for (const bad of [NaN, Infinity, -Infinity, 0, -1]) comp.setCopyCalibration(bad)
    expect(comp.copyCalibrationFactor).toBe(learned)
  })

  it('starts uncalibrated at 1 and re-learns in one round after an outlier', () => {
    const comp = compactor()
    expect(comp.copyCalibrationFactor).toBe(1)
    const raw = copyTokensOf(MSG)
    comp.setCopyCalibration(100)                       // one absurd report
    expect(comp.copyCalibrationFactor).toBe(COPY_CALIBRATION_MAX)
    absorb(comp, raw, raw / 3.08)                     // next request's usage
    expect(comp.copyCalibrationFactor).toBeCloseTo(1 / 3.08, 6)
  })
})

// ── wire anchor（priceFullCopy，PLAN-compaction-fit-line M1）──────────────
// 启发式 + 标定比的误差是「逐请求方差」：内容混合度对着一个滞后全局比摆动
// （review_20261122：一个会话 40/40 钉在旧钳下限、切在真实窗口 ~47%，另一个
// 13/40 钉上限且 7/40 少报）。供应商自己的 input_tokens 报告把已发货前缀
// 定价到精确值——epoch 内已发货前缀字节稳定（冻结 base + append-only 尾），
// 所以副本里最后一条报告锚定它覆盖的整段，只有锚后的后缀走启发式 × 标定比。
//
// 有效性是**位置性**的：报告必须落在 epochBase.length 之上（base 物化之后
// append 进活尾的消息）。base 内的报告覆盖的是切割/回灌前的前缀（已不存在），
// 一律拒绝；每次切割把 epochStart 推过所有带报告的消息，所以切割后的首个
// 构建找不到可锚对象、回落启发式，直到自己的响应给新 base 授信。
function anchorCompactor(initial: AgentMessage[]) {
  const live = [...initial]
  const comp = new ContextCompactor({
    runHistorySummary: async () => '摘要',
    getMessages: () => live,
  })
  return { comp, live }
}

describe('wire anchor：priceFullCopy 锚定读数', () => {
  it('base 内的旧报告不可作锚（rehydrate 形态）→ 回落启发式 + overhead', () => {
    const { comp } = anchorCompactor([
      { id: 'u0', role: 'user', createdAt: AT, inputTokens: 9000, contentBlocks: [{ type: 'text', text: '文'.repeat(240) }] },
      { id: 'a0', role: 'assistant', createdAt: AT, contentBlocks: [{ type: 'text', text: '答'.repeat(100) }] },
    ])
    const copy = comp.assembleCopy()       // base 覆盖全部 live，报告全在 base 内
    expect(comp.priceFullCopy(copy, 1234)).toBe(comp.copyTokens(copy, 1234))
  })

  it('尾消息带报告 → price = report + cal × 后缀启发式；overhead 不重复加', () => {
    const { comp, live } = anchorCompactor([
      { id: 'u0', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '文'.repeat(240) }] },
    ])
    comp.assembleCopy()                    // 物化 base，epochStart = 1
    live.push({ id: 'a0', role: 'assistant', createdAt: AT, inputTokens: 5000, contentBlocks: [{ type: 'text', text: '答'.repeat(80) }] })
    live.push({ id: 'u1', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '问'.repeat(40) }] })
    const copy = comp.assembleCopy()
    const suffix = copyTokensOf([copy[copy.length - 1]], 0)   // 锚后只剩 u1
    // 未标定（cal = 1）；overhead=1234 不出现——它在报告里
    expect(comp.priceFullCopy(copy, 1234)).toBe(5000 + suffix)
    // 标定比只乘启发式段，报告段保持精确
    comp.setCopyCalibration(0.5)
    expect(comp.priceFullCopy(copy, 1234)).toBe(5000 + Math.round(suffix * 0.5))
  })

  it('尾内多条报告取最新一条（它覆盖的前缀最长）', () => {
    const { comp, live } = anchorCompactor([
      { id: 'u0', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '文'.repeat(240) }] },
    ])
    comp.assembleCopy()
    live.push({ id: 'a1', role: 'assistant', createdAt: AT, inputTokens: 3000, contentBlocks: [{ type: 'text', text: '答'.repeat(10) }] })
    live.push({ id: 'u2', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '问'.repeat(10) }] })
    live.push({ id: 'a2', role: 'assistant', createdAt: AT, inputTokens: 7000, contentBlocks: [{ type: 'text', text: '答'.repeat(10) }] })
    live.push({ id: 'u3', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '问'.repeat(40) }] })
    const copy = comp.assembleCopy()
    const suffix = copyTokensOf([copy[copy.length - 1]], 0)
    expect(comp.priceFullCopy(copy, 0)).toBe(7000 + suffix)
  })

  it('clearEpoch 重建 base 后回落，直到首个新报告给新 base 授信', () => {
    const { comp, live } = anchorCompactor([
      { id: 'u0', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '文'.repeat(240) }] },
    ])
    comp.assembleCopy()
    live.push({ id: 'a0', role: 'assistant', createdAt: AT, inputTokens: 5000, contentBlocks: [{ type: 'text', text: '答'.repeat(10) }] })
    const anchoredCopy = comp.assembleCopy()
    expect(comp.priceFullCopy(anchoredCopy, 0)).toBe(5000)
    comp.clearEpoch()
    const rebuilt = comp.assembleCopy()    // base 重新覆盖全部 live，报告全在 base 内
    expect(comp.priceFullCopy(rebuilt, 999)).toBe(comp.copyTokens(rebuilt, 999))
  })

  it('priceRequest 与触发判据共用锚定读数（growth 样本已退役）', () => {
    const { comp, live } = anchorCompactor([
      { id: 'u0', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '文'.repeat(240) }] },
    ])
    const p1 = comp.priceRequest(comp.assembleCopy(), 0)   // 回落（base 内无可锚报告）
    live.push({ id: 'a0', role: 'assistant', createdAt: AT, inputTokens: 5000, contentBlocks: [{ type: 'text', text: '答'.repeat(10) }] })
    const p2 = comp.priceRequest(comp.assembleCopy(), 0)   // 锚定 = 5000（后缀为空）
    live.push({ id: 'u1', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '问'.repeat(40) }] })
    const p3 = comp.priceRequest(comp.assembleCopy(), 0)   // 锚定 = 5000 + 40
    expect(p2).toBe(5000)
    expect(p3).toBe(5040)
    expect(p2).toBeGreaterThan(p1)
    // bands 之后没有增长曲线可记：落点是 y 的闭式函数，请求路径只负责读数。
    expect((comp as unknown as { growthSamples?: number[] }).growthSamples).toBeUndefined()
  })
})

describe('wire anchor 接线扫描', () => {
  const compactorSrc = readFileSync('src/renderer/src/agent/engine/context-compactor.ts', 'utf8')
  const engineSrc = readFileSync('src/renderer/src/agent/AgentEngine.ts', 'utf8')

  it('priceCopy（触发判据）走锚定读数', () => {
    expect(compactorSrc).toContain('return this.priceFullCopy(copy, overhead)')
  })

  it('prewarm 门 / 事件载荷走锚定读数', () => {
    // schedulePostTurnCompaction 的 prewarm 门是该形态的唯一调用点（手动压缩
    // 工具的预检已随工具退役）。
    expect(engineSrc.match(/this\.compactor\.priceFullCopy\(this\.compactor\.assembleCopy\(\), this\.compactor\.lastRequestOverhead\)/g)?.length).toBe(1)
    // 日志行 + 两处 tokensBefore + 两处 tokensAfter 等
    expect(engineSrc.match(/priceFullCopy/g)?.length).toBeGreaterThanOrEqual(6)
  })

  it('步进执行器保持启发式 copyTokens——工作列表前缀已被改写，报告会高估推着过切', () => {
    expect(compactorSrc).toContain('this.copyTokens(working, overhead)')
  })
})
