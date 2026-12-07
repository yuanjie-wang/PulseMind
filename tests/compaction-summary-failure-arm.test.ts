// 摘要扩容与失败臂（D9，PLAN-compaction-bands 吸收清单 / M5）。
//
// 两件事：
//   1. 扩容——三节模板里【任务执行情况】显式要求「错误与修复」「下一步」，
//      消费端上限 2K → 3K 字符（HistorySummaryAgent 的 history-summary-structure
//      组钉模板；这里钉引擎侧的接线与重试语义）。
//   2. 失败臂——摘要输入超长/调用失败时，按 token gap 丢最旧轮次后重试，
//      最多 3 次；三次连续失败只熔断**这一刀**（旧摘要原样保留、下刀再试）。
//      重试的覆盖账必须跟着「真的发出去的那份更小输入」走：没被摘要器看过的
//      消息绝不能盖章 covered。
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildRegionSuffix,
  ContextCompactor,
} from '../src/renderer/src/agent/engine/context-compactor'
import { HISTORY_SUMMARY_BODY_MAX_CHARS } from '../src/renderer/src/agent/one-shot-agent/HistorySummaryAgent'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-12-06T00:00:00.000Z'
const text = (t: string): ContentBlock => ({ type: 'text', text: t })

/** One turn pair with plenty of assistant prose (the narrative gate counts
 *  assistant text only — 600 chars per pair). */
function pair(i: number): AgentMessage[] {
  return [
    { id: `u${i}`, role: 'user', createdAt: AT, contentBlocks: [text(`第${i}轮指令 MARKER-${i}。` + '言'.repeat(1_000))] },
    { id: `a${i}`, role: 'assistant', createdAt: AT, contentBlocks: [text(`第${i}轮小结。` + '述'.repeat(600))] },
  ]
}

function transcript(n: number): AgentMessage[] {
  return Array.from({ length: n }, (_, i) => pair(i)).flat()
}

/** A newly-dropped turn whose narrative alone clears the 4K passive gate. */
function bigPair(i: number): AgentMessage[] {
  return [
    { id: `bu${i}`, role: 'user', createdAt: AT, contentBlocks: [text(`第${i}轮新指令。`)] },
    { id: `ba${i}`, role: 'assistant', createdAt: AT, contentBlocks: [text('新进展。' + '述'.repeat(4_500))] },
  ]
}

const summaryMessageOf = (messages: AgentMessage[]): AgentMessage | undefined =>
  messages.find((m) => m.id.startsWith('summary_'))

describe('the summary failure arm retries with a smaller input', () => {
  it('drops the oldest rounds by token gap and lands the coverage of the SMALLER build', async () => {
    const live = transcript(12)
    const calls: string[] = []
    const runHistorySummary = vi.fn(async (regionText: string) => {
      calls.push(regionText)
      return calls.length < 3 ? '' : '【任务执行情况】\n- 下一步：继续核对'
    })
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => live })

    const final = await compactor.injectHistorySummary(live, [])
    expect(runHistorySummary).toHaveBeenCalledTimes(3)
    // Every retry carries strictly less input (the oldest rounds are dropped).
    expect(calls[1].length).toBeLessThan(calls[0].length)
    expect(calls[2].length).toBeLessThan(calls[1].length)
    // The landed text is the third attempt's answer.
    expect(compactor.getHistorySummary()!.text).toBe('【任务执行情况】\n- 下一步：继续核对')

    // Honest ledger: the coverage line names exactly the messages the accepted
    // build carried (one "role:" paragraph per message), not the full region.
    const summary = summaryMessageOf(final)!
    const body = (summary.contentBlocks[0] as { text: string }).text
    const carried = calls[2].split('\n\n').filter((p) => p.trim()).length
    expect(body).toContain(`已压缩 ${carried} 条消息`)
    expect(carried).toBeLessThan(live.length)
    // The frontier is still the newest dropped message — the suffix runs to it.
    expect(compactor.getHistorySummary()!.firstKeptId).toBe(live[live.length - 1].id)
  })

  it('treats a thrown call as a failure and still retries', async () => {
    const live = transcript(12)
    const calls: string[] = []
    const runHistorySummary = vi.fn(async (regionText: string) => {
      calls.push(regionText)
      if (calls.length === 1) throw new Error('context length exceeded')
      return '【任务执行情况】\n- 已完成'
    })
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => live })
    await compactor.injectHistorySummary(live, [])
    expect(runHistorySummary).toHaveBeenCalledTimes(2)
    expect(calls[1].length).toBeLessThan(calls[0].length)
    expect(compactor.getHistorySummary()!.text).toBe('【任务执行情况】\n- 已完成')
  })

  it('three consecutive failures fuse this cut, keep the old summary, and the next cut retries', async () => {
    const live = transcript(10)
    let mode: 'ok' | 'fail' = 'ok'
    const runHistorySummary = vi.fn(async () => (mode === 'ok' ? '旧摘要正文' : ''))
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => live })

    await compactor.injectHistorySummary(live, [])
    expect(compactor.getHistorySummary()!.text).toBe('旧摘要正文')
    const frontier = compactor.getHistorySummary()!.firstKeptId
    const callsBefore = runHistorySummary.mock.calls.length

    // A new dropped slice (eight new messages excluded from the kept tail)
    // whose summary calls all fail: three attempts (each drops the oldest
    // rounds), then the cut keeps the old state.
    const grown = [...live, ...bigPair(99), ...bigPair(100), ...bigPair(101), ...bigPair(102)]
    const kept = grown.slice(0, grown.length - 8)
    mode = 'fail'
    const cut = await compactor.injectHistorySummary(grown, kept)
    expect(runHistorySummary.mock.calls.length - callsBefore).toBe(3)
    expect(compactor.getHistorySummary()!.text).toBe('旧摘要正文')
    expect(compactor.getHistorySummary()!.firstKeptId).toBe(frontier)
    // The old summary still rode the compensation block.
    expect(summaryMessageOf(cut)).toBeDefined()

    // The next cut retries from scratch and succeeds.
    mode = 'ok'
    const retry = await compactor.injectHistorySummary(grown, kept)
    expect(compactor.getHistorySummary()!.text).toContain('旧摘要正文')
    expect(compactor.getHistorySummary()!.text).toContain('旧摘要正文\n\n旧摘要正文')
    expect(summaryMessageOf(retry)).toBeDefined()
  })
})

describe('buildRegionSuffix: the retry input is the newest suffix that fits', () => {
  it('keeps only the newest messages and reports exactly their ids', () => {
    const region = transcript(6)
    const firstId = region[0].id
    const lastId = region[region.length - 1].id
    // Small budget: only the newest pair fits.
    const suffix = buildRegionSuffix(region, 2_500)
    expect(suffix.text.trim()).not.toBe('')
    expect(suffix.text).toContain('MARKER-5')
    expect(suffix.text).not.toContain('MARKER-0')
    expect(suffix.coveredIds).toContain(lastId)
    expect(suffix.coveredIds).not.toContain(firstId)
    // The covered set is exactly the messages present in the built text.
    for (const id of suffix.coveredIds) expect(region.some((m) => m.id === id)).toBe(true)
  })
})

describe('the D9 wiring is the production shape', () => {
  it('the engine raises the one-shot budget to 1200 and the consumer cap is 3K', () => {
    const engine = readFileSync(
      join(process.cwd(), 'src', 'renderer', 'src', 'agent', 'AgentEngine.ts'),
      'utf-8',
    )
    expect(engine).toContain('maxOutputTokens: 1200')
    expect(HISTORY_SUMMARY_BODY_MAX_CHARS).toBe(3_000)
    // One summarize entry point, three attempts, ledger from the smaller build.
    const compactor = readFileSync(
      join(process.cwd(), 'src', 'renderer', 'src', 'agent', 'engine', 'context-compactor.ts'),
      'utf-8',
    )
    expect(compactor).toContain('for (let attempt = 0; attempt < 3; attempt++)')
    expect(compactor).toContain('buildRegionSuffix(region, Math.max(500, cap))')
    expect(compactor).toContain('runHistorySummary(built.text, instruction, \'region\')')
  })
})
