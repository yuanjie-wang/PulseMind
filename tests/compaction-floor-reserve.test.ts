// Floor 是承诺，不是阶梯自己的目标（PLAN-compaction-bands D3）。
//
// 这条用例钉住 2026-12-06 验收时抓到的真 bug：`stepTarget` 只预留了
// replays / contract / backfill，没把**摘要块**和**提醒块**算进去，于是
// 阶梯把副本切到 floor，补偿块一贴上去落点就高出 5–6K（真实回放：200K
// 窗 97.8K、120K 窗 63.8K）。修法是把 summary（cached 文本 contribution +
// 2K 增长）、reminder 与 512 的补偿家具全部先从目标里扣掉。
//
// 这里的 fixture 刻意让「不预留就会超」：6K 字摘要 + 约 1K 字提醒都骑在补偿块
// 上，叙事很薄所以摘要不会在本刀更新（块大小稳定）。断言 `priceAfter` 仍落在
// floor + 1K 以内；把这组摘要/提醒预留归零，反事实实测 42.7K > 41K，用例即红。
import { describe, expect, it, vi } from 'vitest'
import { ContextCompactor } from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-12-06T00:00:00.000Z'
const text = (t: string): ContentBlock => ({ type: 'text', text: t })

function readCycle(i: number): AgentMessage[] {
  const useId = `tu${i}`
  return [
    {
      id: `a${i}`, role: 'assistant', createdAt: AT,
      contentBlocks: [
        // Assistant prose is what nano can never archive: it is the weight the
        // ladder's light layer can only shell, so the drop has to come from
        // hard — which is exactly the cut shape that re-prepends compensation.
        text(`第 ${i} 轮：正在核对 src/f-${i}.ts 的字段口径与接口约定。` + '述'.repeat(2_000)),
        { type: 'tool_use', id: useId, name: 'read', input: { file_path: `src/f-${i}.ts` } },
      ],
    },
    {
      id: `u${i}`, role: 'user', createdAt: AT,
      contentBlocks: [{
        type: 'tool_result', tool_use_id: useId, tool_result_id: `tr-${i}`,
        content: '结果' + '果'.repeat(4_000),
      }],
    },
  ]
}

describe('the floor reserves the compensation block it will re-prepend', () => {
  it('lands within floor + 1K with a large cached summary and a carried reminder', async () => {
    const live: AgentMessage[] = [
      { id: 'u-goal', role: 'user', createdAt: AT, contentBlocks: [text('目标：核对全部接口的字段口径。')] },
    ]
    for (let i = 0; i < 12; i++) live.push(...readCycle(i))
    // A frozen base already carried a pointer reminder; the next cut carries it
    // verbatim (this is the block whose weight the old stepTarget forgot).
    live.push({
      id: 'read_reminder_seed', role: 'user', createdAt: AT,
      contentBlocks: [text(
        '【已归档工具提醒】以下工具调用此前成功执行，输出原文已随旧上下文归档。需要内容时用 tool_result_search 按 tool_result_id 取回，不要重新执行或重复 read：\n' +
        Array.from({ length: 80 }, (_, i) => `- read src/old-${i}.ts（tool_result_id: tr-old-${i}）`).join('\n'),
      )],
    })

    const runHistorySummary = vi.fn(async () => '不应调用：叙事门未开')
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => live })
    // 6K 字摘要 ≈ 6K token，远超 plan 的 2K 预算——正是旧版会超标的形状。
    const summaryText = '【任务执行情况】\n' + '摘'.repeat(6_000)
    compactor.seedHistorySummary(summaryText, live[live.length - 1].id)

    const cut = await compactor.directCut(40_000, {
      overhead: 0,
      triggerTokens: 60_000,
      allowHard: true,
      source: 'passive',
    })

    expect(cut.cut).toBe(true)
    // The landing promise: floor + at most the measured 360-token furniture
    // plus rounding. Without the summary/reminder reserves this was ~48K.
    expect(cut.priceAfter).toBeLessThanOrEqual(40_000 + 1_000)
    expect(cut.priceAfter).toBeGreaterThan(25_000)
    // The cached text was stable (the ledger already covers the whole live
    // transcript), so no summary call happened and the block is the seeded one.
    expect(runHistorySummary).not.toHaveBeenCalled()
    const summary = cut.messages.find((m) => m.id.startsWith('summary_'))
    expect(summary).toBeDefined()
    expect((summary!.contentBlocks[0] as { text: string }).text).toContain(summaryText)
    // The reminder rides the compensation block: the seed's pointer lines are
    // carried (merged ahead of this cut's fresh pointers), which is exactly the
    // weight the old stepTarget did not reserve.
    const reminder = cut.messages.find((m) => m.id.startsWith('read_reminder_'))
    expect(reminder).toBeDefined()
    const reminderText = (reminder!.contentBlocks[0] as { text: string }).text
    expect(reminderText).toContain('src/old-0.ts')
  })
})
