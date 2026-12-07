// D14 观测（PLAN-compaction-bands 吸收清单 / M5）：每次切割的日志与事件要能
// 回答「窗口去哪了」——ladder 只切到多少（post）、补偿块又放回多少（true
// post/priceAfter）、留下了几条、哪些四带在吃 token、以及这刀是否根本没把
// 副本压到触发线以下（retrigger=yes ⇒ 下一请求马上再切）。
//
// 这里钉：计数算术、占位/骨架/补偿带的归类、willRetriggerNextTurn 的定义
// （priceAfter > trigger，仅此一条）、切割日志的字段形状，以及 prewarm 事件
// 把这些字段原样带上线（旧事件缺字段 = 兼容）。
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ContextCompactor, isSyntheticMessage } from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-12-06T00:00:00.000Z'
const text = (t: string): ContentBlock => ({ type: 'text', text: t })

function cycle(i: number, opts: { result?: string; prose?: number; tool?: string; input?: Record<string, unknown> } = {}): AgentMessage[] {
  const useId = `tu${i}`
  return [
    {
      id: `a${i}`, role: 'assistant', createdAt: AT,
      contentBlocks: [
        ...(opts.prose === 0 ? [] : [text(`第${i}轮叙述。` + '述'.repeat(opts.prose ?? 200))]),
        { type: 'tool_use', id: useId, name: opts.tool ?? 'write', input: opts.input ?? { file_path: `src/f-${i}.txt`, content: `F${i}:` + '稿'.repeat(4_000) } },
      ] as ContentBlock[],
    },
    {
      id: `u${i}`, role: 'user', createdAt: AT,
      contentBlocks: [{
        type: 'tool_result', tool_use_id: useId, tool_result_id: `rid-${i}`,
        content: opts.result ?? 'ok',
      }] as ContentBlock[],
    },
  ]
}

function makeCompactor(live: AgentMessage[]) {
  const runHistorySummary = vi.fn(async () => '【任务执行情况】\n- 下一步：继续')
  return { compactor: new ContextCompactor({ runHistorySummary, getMessages: () => live }), runHistorySummary }
}

describe('directCut reports what the cut did', () => {
  it('kept + summarized cover the pre-ladder transcript; post ≤ final price', async () => {
    const live: AgentMessage[] = [{ id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('开始写十个文件')] }]
    for (let i = 0; i < 12; i++) live.push(...cycle(i))
    live.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [text('写完了吗？')] })
    const { compactor } = makeCompactor(live)

    const cut = await compactor.directCut(20_000, { allowHard: false })
    expect(cut.cut).toBe(true)
    // Every transcript message is either kept after the ladder or summarized
    // away by it (synthetics are not transcript material). tool_args is 1:1 —
    // no message leaves, so summarized is honestly 0 here.
    const transcriptCount = live.filter((m) => !isSyntheticMessage(m)).length
    expect(cut.keptMessages + cut.summarizedMessages).toBe(transcriptCount)
    expect(cut.summarizedMessages).toBe(0)
    // The ladder-only price sits at or below what ships after compensation.
    expect(cut.tokensPostCut).toBeLessThanOrEqual(cut.priceAfter)
    expect(cut.tokensPostCut).toBeGreaterThan(0)
  })

  it('counts messages when the ladder really removes some (light/hard)', async () => {
    const live: AgentMessage[] = [{ id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('开始检查')] }]
    for (let i = 0; i < 20; i++) {
      live.push(...cycle(i, { tool: 'read', input: { file_path: `src/f-${i}.txt` }, result: '果'.repeat(1_500), prose: 300 }))
    }
    live.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [text('汇总')] })
    const { compactor } = makeCompactor(live)
    const cut = await compactor.directCut(8_000, { allowHard: false })
    expect(cut.strategies).toContain('light')
    const transcriptCount = live.filter((m) => !isSyntheticMessage(m)).length
    expect(cut.keptMessages + cut.summarizedMessages).toBe(transcriptCount)
    expect(cut.summarizedMessages).toBeGreaterThan(0)
  })

  it('willRetriggerNextTurn is exactly "priceAfter still above the trigger"', async () => {
    const live: AgentMessage[] = [{ id: 'u0', role: 'user', createdAt: AT, contentBlocks: [text('长任务')] }]
    for (let i = 0; i < 6; i++) live.push(...cycle(i, { result: '果'.repeat(2_000), prose: 200 }))
    live.push({ id: 'u-end', role: 'user', createdAt: AT, contentBlocks: [text('继续')] })

    const normal = makeCompactor(live).compactor
    const landed = await normal.directCut(20_000, { allowHard: false })
    expect(landed.willRetriggerNextTurn).toBe(landed.priceAfter > 20_000)

    // target 0 with a text-only tail can only hard-truncate to MIN_KEEP; the
    // landing stays above the trigger and honestly says the next request cuts.
    const stuck = makeCompactor(live).compactor
    const unable = await stuck.directCut(0, { allowHard: true })
    expect(unable.cut).toBe(true)
    expect(unable.priceAfter).toBeGreaterThan(0)
    expect(unable.willRetriggerNextTurn).toBe(true)
  })
})

describe('the four bands classify the landed copy', () => {
  it('summary / compensation / verbatim are populated when hard drops prose', async () => {
    // No tools: every message is text, hard truncation is the only ladder step
    // that can move the price. The dropped prefix carries prose, so the passive
    // summary arm opens; the dropped user words replay (compensation).
    const live: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('目标：核对合同条款。')] },
    ]
    for (let i = 0; i < 12; i++) {
      live.push(
        { id: `iu${i}`, role: 'user', createdAt: AT, contentBlocks: [text(`第${i}轮指令：` + '言'.repeat(1_000))] },
        { id: `ia${i}`, role: 'assistant', createdAt: AT, contentBlocks: [text(`第${i}轮小结：` + '述'.repeat(800))] },
      )
    }
    const { compactor } = makeCompactor(live)

    const cut = await compactor.directCut(5_000, { allowHard: true })
    expect(cut.cut).toBe(true)
    expect(cut.strategies).toContain('hard')
    expect(cut.strategies).toContain('summary')
    expect(cut.bands.summary).toBeGreaterThan(0)
    expect(cut.bands.compensation).toBeGreaterThan(0) // contract + user replays
    expect(cut.bands.placeholder).toBe(0) // no archived material in this transcript
    expect(cut.bands.verbatim).toBeGreaterThan(0)
  })

  it('light text shells land in the skeleton band', async () => {
    const live: AgentMessage[] = [{ id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('开始检查')] }]
    // Every cycle carries assistant prose + a read result: light replaces the
    // assistant with a text-only shell (id preserved) instead of deleting it.
    for (let i = 0; i < 20; i++) {
      live.push(...cycle(i, {
        tool: 'read',
        input: { file_path: `src/f-${i}.txt` },
        result: '结果' + '果'.repeat(1_500),
        prose: 300,
      }))
    }
    live.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [text('现在汇总')] })
    const { compactor } = makeCompactor(live)

    const cut = await compactor.directCut(8_000, { allowHard: false })
    expect(cut.strategies).toContain('light')
    expect(cut.bands.skeleton).toBeGreaterThan(0)
  })
})

describe('the observation rides the prewarm event and the production log', () => {
  it('prewarm returns bands / kept / summarized / post / retrigger on its event', async () => {
    const live: AgentMessage[] = [{ id: 'u0', role: 'user', createdAt: AT, contentBlocks: [text('长任务')] }]
    for (let i = 0; i < 12; i++) live.push(...cycle(i, { result: '果'.repeat(1_500), prose: 300 }))
    const { compactor } = makeCompactor(live)

    const event = await compactor.prewarm({ contextLength: 30_000, source: 'post-turn', fitLine: 4_000, floorLine: 2_000 })
    expect(event).not.toBeNull()
    expect(event!.tokensPostCut).toBeDefined()
    expect(event!.willRetriggerNextTurn).toBe(event!.tokensAfter! > 4_000)
    expect(event!.keptMessages).toBeGreaterThan(0)
    expect(event!.summarizedMessages).toBeGreaterThan(0)
    expect(event!.bands).toBeDefined()
    expect(Object.keys(event!.bands!)).toEqual(['summary', 'compensation', 'skeleton', 'placeholder', 'verbatim'])
  })

  it('the cut log carries the D14 fields and the engine copies them into request events', () => {
    const compactor = readFileSync(
      join(process.cwd(), 'src', 'renderer', 'src', 'agent', 'engine', 'context-compactor.ts'),
      'utf-8',
    )
    for (const field of [
      'kept ${keptMessages}, summarized ${summarizedMessages}',
      'post ${Math.round(postCutTokens)}, retrigger=${willRetriggerNextTurn ? \'yes\' : \'no\'}',
      'summaryUpdated=${strategies.includes(\'summary\') ? \'yes\' : \'no\'}',
      'bands={summary:${bands.summary}',
    ]) {
      expect(compactor).toContain(field)
    }
    const engine = readFileSync(
      join(process.cwd(), 'src', 'renderer', 'src', 'agent', 'AgentEngine.ts'),
      'utf-8',
    )
    expect(engine).toContain('tokensPostCut: cut.tokensPostCut')
    expect(engine).toContain('willRetriggerNextTurn: cut.willRetriggerNextTurn')
    expect(engine).toContain('bands: cut.bands')
  })
})
