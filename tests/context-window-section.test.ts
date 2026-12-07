import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { contextTokensOf, copyTokensOf } from '../src/renderer/src/agent/engine/context-estimate'
import { COPY_CALIBRATION_MAX } from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

/**
 * 上下文使用情况已从组装上下文里退役（user 2026-12-06：「组装上下文时，
 * 不要拼接上下文使用情况了」）。
 *
 * 退役的是 state block 的 `## Context Window` 节（连同 CONTEXT_GAUGE_SENTINEL
 * 与引擎的管线后替换臂）。**保留**：
 *   · composer 的上下文圆环（界面读数，与提示词无关）；
 *   · `copyTokensOf` / `priceFullCopy` / 校准回路（触发线、max_tokens 钳制与
 *     CompactionEvent 的 before/after 仍读它们）。
 *
 * 当年这一节的存在理由（user 2026-10-10）：context_compact 的守卫让模型对窗口
 * 占用全盲。工具退役后该理由消失，节随之下线——提示词里不再有「用了百分之
 * 多少」的自我暗示，模型靠自动压缩的提醒与工具回执判断节奏。
 */

const ROOT = join(__dirname, '..')
const read = (p: string) => readFileSync(join(ROOT, p), 'utf-8')

describe('copyTokensOf：copy 自身的诚实价（锚点毒化不可回归）', () => {
  const text = (t: string): ContentBlock => ({ type: 'text', text: t })
  const msg = (over: Partial<AgentMessage> & { role: 'user' | 'assistant' }): AgentMessage => ({
    id: `m${Math.random().toString(36).slice(2, 8)}`,
    contentBlocks: [text('答')],
    createdAt: '2026-11-21T16:24:00.000Z',
    ...over
  })

  it('压缩后的 copy 按 copy 内容计价，不被骑在消息上的旧 wire 报告抬高', () => {
    // conv_20261120152212 的 00:24 形状：上次请求真发 110,535（报告骑在末条
    // assistant 上），随后压缩刀把 160K 字符的工具结果换成占位载体——copy
    // 实载 ~54K，锚点读数却仍 ≥110,535。
    const big = 'x'.repeat(160_000)
    const api = [
      msg({ role: 'user' }),
      msg({ role: 'assistant' }),
      msg({ role: 'user', contentBlocks: [{ type: 'tool_result', tool_use_id: 't1', content: big } as ContentBlock] }),
      msg({ role: 'assistant', inputTokens: 110_535, outputTokens: 2_305 })
    ]
    const final = [
      api[0],
      api[1],
      msg({ role: 'user', contentBlocks: [{ type: 'tool_result', tool_use_id: 't1', content: '⟨archived: t1⟩' } as ContentBlock] }),
      api[3]
    ]
    const OVH = 12_000
    // copy 价读 copy：压缩后 ≈ 内容小头 + overhead，与 54K 同量级。
    const after = copyTokensOf(final, OVH)
    expect(after).toBeLessThan(30_000)
    // 切割前 > 切割后（CompactionEvent 的 before/after 语义成立）。
    expect(copyTokensOf(api, OVH)).toBeGreaterThan(after)
    // overhead 计入（fixedOverhead = 系统提示 + 工具 + state block）。
    expect(copyTokensOf([], 5_000)).toBe(5_000)
    // 负向对照：这正是换 reader 的理由——锚点读数被 110,535 的旧报告钉死，
    // 触发链要的就是这个转写压力（契约不动），但上限钳制/事件不能读它。
    expect(contextTokensOf(final, OVH)).toBeGreaterThanOrEqual(110_535)
  })

  it('copyTokens 按上次实测 wire 校准，钳制住离群请求', async () => {
    // conv_20261120152212 的残差形状：启发式报 ~112K，供应商实测 117,168——
    // 一次校准后刻度价落在实测 ±1%，而不是永久差着 2–5% 的 tokenizer 斜差。
    const { ContextCompactor } = await import('../src/renderer/src/agent/engine/context-compactor')
    const compactor = new ContextCompactor({ runHistorySummary: async () => '摘要', getMessages: () => [] })
    // copy 内容 ≈ 100K 估算（400K 非中文字符，无报告的消息按块计价）+ overhead 12K。
    const copy = [msg({ role: 'user', contentBlocks: [text('x'.repeat(400_000))] })]
    const raw = copyTokensOf(copy, 12_000)
    const uncalibrated = compactor.copyTokens(copy, 12_000)
    expect(uncalibrated).toBe(raw) // 校准因子初值 1
    compactor.setCopyCalibration(117_168 / raw)
    const calibrated = compactor.copyTokens(copy, 12_000)
    expect(Math.abs(calibrated - 117_168)).toBeLessThanOrEqual(117_168 * 0.01)
    // 离群请求（一张启发式计 0 的大图把比值顶上天）不得把刻度甩上天。
    // 2026-11-22：上限由 1.6 放宽到 2.5（实测 raw/wire 下探到 0.42，
    // 旧上限会少报 → D12 超窗方向），断言跟着常量走，不再复制字面量。
    compactor.setCopyCalibration(9.7)
    expect(compactor.copyTokens(copy, 12_000)).toBeLessThan(raw * COPY_CALIBRATION_MAX + 1)
    // 无效报告（0/负/NaN）不碰已学因子。
    compactor.setCopyCalibration(117_168 / raw)
    const learned = compactor.copyTokens(copy, 12_000)
    compactor.setCopyCalibration(0)
    compactor.setCopyCalibration(Number.NaN)
    expect(compactor.copyTokens(copy, 12_000)).toBe(learned)
  })
})

describe('上下文使用情况的退役面（user 2026-12-06）', () => {
  const BUILDER = 'src/renderer/src/agent/system-prompt-builder.ts'
  const ENGINE = 'src/renderer/src/agent/AgentEngine.ts'

  it('builder 不再有刻度节、哨兵与 contextUsage 参数', () => {
    const src = read(BUILDER)
    expect(src).not.toContain('## Context Window')
    expect(src).not.toContain('CONTEXT_GAUGE_SENTINEL')
    expect(src).not.toContain('buildContextWindowSection')
    expect(src).not.toContain('contextUsage')
  })

  it('引擎不再传哨兵、不再做管线后替换', () => {
    const src = read(ENGINE)
    expect(src).not.toContain('CONTEXT_GAUGE_SENTINEL')
    expect(src).not.toContain('buildContextWindowSection')
    expect(src).not.toContain('contextUsage')
    expect(src).not.toContain('## Context Window')
  })

  it('真调用：state block 不含上下文使用情况，钟仍是最后一节', async () => {
    const { buildSystemPrompt } = await import('../src/renderer/src/agent/system-prompt-builder')
    const { systemPrompt, stateBlock } = await buildSystemPrompt({
      opts: {},
      messages: [],
      plan: null,
    })
    expect(systemPrompt.length).toBeGreaterThan(0)
    expect(stateBlock).not.toContain('## Context Window')
    expect(stateBlock).not.toContain('% used')
    expect(stateBlock).toContain('## Current Date')
    // 钟恒最后（state-block 契约）。
    expect(stateBlock.trimEnd().endsWith('</session-state>')).toBe(true)
    const body = stateBlock!.slice(0, stateBlock!.lastIndexOf('## Current Date'))
    expect(body).not.toContain('tokens)')
  })

  it('校准回路没有跟着退役：requestPrice 与 lastBuildCopyEstimate 仍由引擎写入', () => {
    const src = read(ENGINE)
    expect(src).toContain('const requestPrice = this.compactor.priceFullCopy(finalMessages, fixedOverhead)')
    expect(src).toContain('this.lastBuildCopyEstimate = copyTokensOf(finalMessages, fixedOverhead)')
    expect(src).toContain('const wanted = measuredTokens / raw')
    expect(src).toContain('this.compactor.setCopyCalibration(wanted)')
    expect(src).toContain('[ContextCalibration]')
  })

  it('CompactionEvent 的 before/after 同一口径（锚定 copy 价），锚点毒化不可回归', () => {
    const src = read(ENGINE)
    const compactor = read('src/renderer/src/agent/engine/context-compactor.ts')
    // 请求路径两处（refill_breaker + 主事件）的 before/after 走锚定读数
    // priceFullCopy：位置有效性（报告只在 epochBase.length 之上的活尾可锚）
    // 结构性排除「用切前报告给切后副本定价」的毒化（conv_20261120152212）。
    expect(src.match(/tokensBefore: this\.compactor\.priceFullCopy\(apiMessages, fixedOverhead\)/g)?.length).toBe(2)
    expect(src.match(/tokensAfter: this\.compactor\.priceFullCopy\(finalMessages, fixedOverhead\)/g)?.length).toBe(2)
    // 2026-11-21 epoch：prewarm 的事件数字直接从 directCut 的 copy 与 priceAfter
    // 取（同一口径；original/final 两个中间量已随四门流水线退役）。
    expect(compactor).toContain('const tokensBefore = this.priceFullCopy(copy, overhead)')
    expect(compactor).toContain('tokensAfter: result.priceAfter')
    // 事件取数位不得残留锚点读法。
    expect(src).not.toContain('contextTokensOf(apiMessages')
    expect(src).not.toContain('contextTokensOf(finalMessages')
    expect(compactor).not.toMatch(/contextTokensOf\((original|final)\)/)
  })

  it('校准器语义在位：钳制与纯函数包装', () => {
    const src = read(ENGINE)
    const runner = read('src/renderer/src/agent/engine/stream-runner.ts')
    const compactor = read('src/renderer/src/agent/engine/context-compactor.ts')
    // 构建时记下 RAW 价（校准分母——标定比继续学 raw→wire、只乘锚后缀）。
    expect(src).toContain('this.lastBuildCopyEstimate = copyTokensOf(finalMessages, fixedOverhead)')
    // usage 落地即喂校准（stream-runner 主回合路径；旁路 one-shot 不经此）。
    expect(runner).toContain('this.engine.noteCopyCalibration(usage.inputTokens)')
    expect(src).toContain('getHost().logDiagnostic?.(\'ContextCalibration\', line)')
    expect(compactor).toContain('private copyCalibration = 1')
    expect(compactor).toContain('Math.min(COPY_CALIBRATION_MAX, Math.max(COPY_CALIBRATION_MIN, ratio))')
    expect(compactor).toContain('copyTokensOf(messages, fixedOverhead) * this.copyCalibration')
  })
})
