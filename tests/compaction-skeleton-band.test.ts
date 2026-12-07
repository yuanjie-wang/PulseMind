// 骨架带（PLAN-compaction-bands M3 / D7 / 4.5）的行为钉子。
//
// 旧 light 的保护是三个局部常数（最后文本消息 + 3 条 + 8K），本波整体换成
// 「共享热区（nano 的 token 预算）+ 当前诉求（最后一条带文本的 user 消息）」，
// 并把策略改成**骨架带**：整条旧年龄带的工具周期丢工具半边，全部非工具文本
// （assistant 叙述、用户原话）抽成 text-only 壳留下。
//
// 这里直接驱动公开的 `lightCompact`（copyTokens 无 usage 报告时是严格可加的
// 启发式，夹具权重可以精确算），钉七件事：
//   1. assistant 叙述变壳：tool_use 走了、文本逐字留下；
//   2. user 消息里的手打文本留下、tool_result 走了；
//   3. light 之后没有孤立的 tool_use / tool_result（成对删除）；
//   4. 从最老端连续推进，够到 target 就停——更年轻的周期原样；
//   5. exec 失败周期 promotion：即使落在丢弃前缀里也整周期保留；
//   6. 共享热区：最新满结果恒受保护（target=0 也不动），占位符不算热区、
//      不会把已归档周期重新冻住；
//   7. 当前诉求：最后一条带文本的 user 消息所在的工具周期永不进骨架带。
import { describe, expect, it, vi } from 'vitest'
import {
  ContextCompactor,
  hotToolResultTokens,
} from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock, ToolResultBlock } from '../src/renderer/src/types/agent'

const AT = '2026-12-06T00:00:00.000Z'

function makeCompactor(messages: AgentMessage[]) {
  const runHistorySummary = vi.fn(async () => '摘要内容')
  return new ContextCompactor({ runHistorySummary, getMessages: () => messages })
}

/** 中文夹具：`'果'.repeat(n)` ≈ n tokens（estimateTextTokens 按 CJK 逐字计价）。
 *  每条 user 消息只有 tool_result（真实形态）；需要混合文本的用例单独拼。 */
function cycle(
  i: number,
  resultChars: number,
  opts: { tool?: string; prose?: number; userText?: string; isError?: boolean; placeholder?: boolean } = {},
): [AgentMessage, AgentMessage] {
  const tool = opts.tool ?? 'read'
  const prose = opts.prose ?? 100
  const useId = `tu${i}`
  const blocks: ContentBlock[] = []
  if (prose > 0) blocks.push({ type: 'text', text: `第${i}轮叙述：` + '文'.repeat(prose) })
  blocks.push({ type: 'tool_use', id: useId, name: tool, input: { file_path: `f-${i}.txt` } })
  const userBlocks: ContentBlock[] = []
  if (opts.userText) userBlocks.push({ type: 'text', text: opts.userText })
  userBlocks.push({
    type: 'tool_result',
    tool_use_id: useId,
    tool_result_id: `tr${i}`,
    content: opts.placeholder
      ? `⟨archived: f-${i}.txt (${resultChars} chars) — use tool_result_search id=tr${i}⟩`
      : `结果${i}：` + '果'.repeat(resultChars),
    ...(opts.isError ? { is_error: true } : {}),
  })
  return [
    { id: `a${i}`, role: 'assistant', createdAt: AT, contentBlocks: blocks },
    { id: `u${i}`, role: 'user', createdAt: AT, contentBlocks: userBlocks },
  ]
}

function resultsByUseId(messages: AgentMessage[]): Map<string, ToolResultBlock> {
  const out = new Map<string, ToolResultBlock>()
  for (const m of messages) {
    for (const b of m.contentBlocks) {
      if (b.type === 'tool_result') out.set(b.tool_use_id, b)
    }
  }
  return out
}

function messageById(messages: AgentMessage[], id: string): AgentMessage | undefined {
  return messages.find((m) => m.id === id)
}

/** 骨架带之后不许出现孤儿：每个 tool_use 都有结果，每个结果都有来源。 */
function expectNoOrphans(messages: AgentMessage[]): void {
  const useIds = new Set<string>()
  const resultIds = new Set<string>()
  for (const m of messages) {
    for (const b of m.contentBlocks) {
      if (b.type === 'tool_use') useIds.add(b.id)
      if (b.type === 'tool_result') resultIds.add(b.tool_use_id)
    }
  }
  for (const id of useIds) expect(resultIds.has(id), `orphan tool_use ${id}`).toBe(true)
  for (const id of resultIds) expect(useIds.has(id), `orphan tool_result ${id}`).toBe(true)
}

describe('the skeleton band keeps the narrative and drops the actions', () => {
  it('assistant prose becomes a text-only shell; the tool half is gone', () => {
    // 30 轮 × (106 助手 + 1004 结果) ≈ 33.3K，target 20K ⇒ 丢最老 14 轮。
    // 共享热区 12K 保护最新 11 个满结果，候选足够。
    const messages = Array.from({ length: 30 }, (_, i) => cycle(i, 1_000)).flat()
    const compactor = makeCompactor(messages)
    const before = compactor.copyTokens(messages, 0)
    expect(before).toBeGreaterThan(30_000)

    const out = compactor.lightCompact(messages, 20_000)

    // 落点：走到 target 就停，且真的动了消息。
    expect(compactor.copyTokens(out, 0)).toBeLessThanOrEqual(20_000)
    expect(out).not.toBe(messages)

    // 最老端的周期进了骨架带：叙述逐字留下、tool_use 消失。
    const shell = messageById(out, 'a0')
    expect(shell).toBeDefined()
    expect(shell!.contentBlocks).toHaveLength(1)
    expect(shell!.contentBlocks[0]).toEqual({ type: 'text', text: `第0轮叙述：` + '文'.repeat(100) })

    // 纯结果 user 消息整条删除（没有可留的文本）——孤儿检查从两个方向兜住。
    expect(messageById(out, 'u0')).toBeUndefined()
    expectNoOrphans(out)

    // 前缀性质：丢的是连续最老端，不是随意的中间带。
    const results = resultsByUseId(out)
    for (let i = 0; i < 30; i++) {
      if (i < 14) expect(results.has(`tu${i}`), `old cycle ${i} still present`).toBe(false)
      else expect(results.has(`tu${i}`), `young cycle ${i} was eaten`).toBe(true)
    }
  })

  it('user-typed text survives while its tool_result goes', () => {
    // 20 轮，第 6 轮 user 消息同时带手打文本与结果；最后一条是独立的用户
    // 追问（lastTextUser）。target 15K ⇒ 丢最老 8 轮，混合消息在其中。
    const parts: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '初始需求：'.padEnd(100, '求') }] },
    ]
    for (let i = 0; i < 20; i++) {
      parts.push(...cycle(i, 1_000, {
        userText: i === 6 ? '口径备注：'.padEnd(200, '注') : undefined,
      }))
    }
    parts.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [{ type: 'text', text: '现在继续，给我结论。' }] })

    const compactor = makeCompactor(parts)
    const out = compactor.lightCompact(parts, 15_000)
    expect(compactor.copyTokens(out, 0)).toBeLessThanOrEqual(15_000)

    // 混合消息在骨架带里：文本原样、tool_result 消失。
    const mixed = messageById(out, 'u6')
    expect(mixed).toBeDefined()
    expect(mixed!.contentBlocks).toEqual([{ type: 'text', text: '口径备注：'.padEnd(200, '注') }])
    expect(resultsByUseId(out).has('tu6')).toBe(false)

    // 当前诉求与它的前一条助手消息不进骨架带。
    expect(messageById(out, 'u-final')).toBeDefined()
    expect(resultsByUseId(out).has('tu19')).toBe(true)
    expectNoOrphans(out)
  })

  it('never leaves an orphan tool_use/tool_result, even when only some cycles carry text', () => {
    // 交替形状：奇数轮 assistant 只有 tool_use（无叙述），偶数轮有叙述。
    const messages: AgentMessage[] = []
    for (let i = 0; i < 24; i++) {
      const [a, u] = cycle(i, 800, { prose: i % 2 === 0 ? 100 : 0 })
      messages.push(a, u)
    }
    const compactor = makeCompactor(messages)
    const out = compactor.lightCompact(messages, 12_000)
    expectNoOrphans(out)
    // 无叙述的助手消息整条删除，而不是留下一个裸的 tool_use 或空壳。
    const keptIds = new Set(out.map((m) => m.id))
    expect(keptIds.has('a1')).toBe(false)
  })

  it('a copy already under the target rides untouched (same array object)', () => {
    const messages = Array.from({ length: 4 }, (_, i) => cycle(i, 500)).flat()
    const compactor = makeCompactor(messages)
    expect(compactor.lightCompact(messages, 1_000_000)).toBe(messages)
  })
})

describe('shared protections: hot zone, placeholders and the current ask', () => {
  it('the newest full result is protected even at target 0', () => {
    // 6 轮 × 3K 结果 ≈ 18.7K。target=0 的 hot 预算取最小值 12K ⇒ 最新 3 个
    // 满结果受保护；sawAny 再保证「最新一个永远进热区」。
    const messages = Array.from({ length: 6 }, (_, i) => cycle(i, 3_000)).flat()
    const compactor = makeCompactor(messages)
    const out = compactor.lightCompact(messages, 0)
    const results = resultsByUseId(out)
    expect(results.get('tu5')!.content).toBe(`结果5：` + '果'.repeat(3_000))
    expect(results.has('tu4')).toBe(true)
    expect(results.has('tu0')).toBe(false) // 老端照删
    expectNoOrphans(out)
  })

  it('archived placeholders are not heat: they cannot re-freeze already-dropped cycles', () => {
    // 8 个占位周期 + 最新 2 个满结果。旧热区把便宜的占位符也塞进 hotIds，
    // 于是每条已归档周期的周期壳都被重新保护、light 整轮空转；占位符跳过
    // 之后，老端 8 条必须能进骨架带（叙述留下、占位结果与 tool_use 走）。
    const messages: AgentMessage[] = []
    for (let i = 0; i < 8; i++) messages.push(...cycle(i, 1_000, { placeholder: true }))
    messages.push(...cycle(8, 2_000))
    messages.push(...cycle(9, 2_000))

    const compactor = makeCompactor(messages)
    const out = compactor.lightCompact(messages, 2_000)
    expectNoOrphans(out)

    // 老端全部变壳：占位 user 消息（只有 tool_result）整条删除。
    for (let i = 0; i < 8; i++) {
      const shell = messageById(out, `a${i}`)
      expect(shell, `cycle ${i} still whole`).toBeDefined()
      expect(shell!.contentBlocks.every((b) => b.type === 'text')).toBe(true)
      expect(messageById(out, `u${i}`)).toBeUndefined()
    }
    // 最新两个满结果一字未动。
    const results = resultsByUseId(out)
    expect(results.get('tu8')!.content).toBe(`结果8：` + '果'.repeat(2_000))
    expect(results.get('tu9')!.content).toBe(`结果9：` + '果'.repeat(2_000))
  })

  it('the pair containing the current ask is never skeleton material', () => {
    // 20 轮普通周期 + 一个「提问轮」：user 消息同时带文本与 2K 结果，它就是
    // 最后一条带文本的 user 消息。target=0 迫使 light 吃光所有可吃的老端。
    const messages: AgentMessage[] = []
    for (let i = 0; i < 20; i++) messages.push(...cycle(i, 1_000))
    messages.push(...cycle(20, 2_000, { userText: '最后的问题：差值是多少？' }))

    const compactor = makeCompactor(messages)
    const out = compactor.lightCompact(messages, 0)
    const results = resultsByUseId(out)
    expect(results.get('tu20')!.content).toBe(`结果20：` + '果'.repeat(2_000))
    expect(messageById(out, 'u20')!.contentBlocks.some((b) => b.type === 'text')).toBe(true)
    expect(messageById(out, 'a20')).toBeDefined()
    expectNoOrphans(out)
  })
})

describe('exec failure promotion: the failure trail outlives successes at the light layer', () => {
  it('a failed exec cycle inside the dropped prefix stays whole', () => {
    // 24 轮 × ~1.1K ≈ 26.6K，target 18K ⇒ 丢最老 9 个候选。第 2 轮是 exec
    // 失败（promotion），第 5 轮是 exec 成功：同一前缀里，成功被删、失败留下。
    const messages: AgentMessage[] = []
    for (let i = 0; i < 24; i++) {
      messages.push(...cycle(i, 1_000, {
        tool: i === 2 || i === 5 ? 'exec' : 'read',
        isError: i === 2,
      }))
    }
    const compactor = makeCompactor(messages)
    const out = compactor.lightCompact(messages, 18_000)
    expect(compactor.copyTokens(out, 0)).toBeLessThanOrEqual(18_000)

    const results = resultsByUseId(out)
    expect(results.has('tu2'), 'failed exec must survive').toBe(true)
    expect(results.get('tu2')!.content).toBe(`结果2：` + '果'.repeat(1_000))
    expect(messageById(out, 'a2')!.contentBlocks.some((b) => b.type === 'tool_use')).toBe(true)
    expect(results.has('tu5'), 'successful exec in the same prefix is ordinary material').toBe(false)
    expect(results.has('tu0')).toBe(false)
    expectNoOrphans(out)
  })
})

describe('wiring: the retired local protections are gone, the shared facts are used', () => {
  it('lightCompact reads hotToolResultTokens and the last text user, not local count/char constants', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const source = readFileSync(
      join(__dirname, '..', 'src/renderer/src/agent/engine/context-compactor.ts'),
      'utf8',
    )
    const start = source.indexOf('lightCompact(messages: AgentMessage[]')
    expect(start).toBeGreaterThan(-1)
    const body = source.slice(start, source.indexOf('/** Upper bound', start))
    expect(body).toContain('this.protectedToolResultIds(messages, targetTokens)')
    expect(body).toContain('lastTextUser')
    // 共享热区只有一份读数：helper 自己读 token 预算，light 不另算。
    const helperAt = source.indexOf('protectedToolResultIds(messages: AgentMessage[]')
    expect(helperAt).toBeGreaterThan(-1)
    const helperBody = source.slice(helperAt, helperAt + 1_200)
    expect(helperBody).toContain('hotToolResultTokens(targetTokens)')
    // 保留表不进 light（指针是恢复路径）：只共享热区，不共享按工具配额。
    expect(body).not.toContain('NANO_NEVER_ARCHIVE')
    // 旧局部常数（3 条 / 8K）不得回到函数体。
    expect(body).not.toMatch(/\b8_000\b/)
    expect(body).not.toContain('LIGHT_')
  })

  it('hot budget is a real token budget with a floor and a ceiling', () => {
    expect(hotToolResultTokens(undefined)).toBe(28_000)
    expect(hotToolResultTokens(0)).toBe(12_000)
    expect(hotToolResultTokens(50_000)).toBe(14_000) // 0.28 × 50K
    expect(hotToolResultTokens(400_000)).toBe(32_000) // 帽
  })
})
