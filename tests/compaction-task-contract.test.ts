// 任务契约钉住块（PLAN-compaction-bands 4.9 / M5）。
//
// 摘要会重写、回放只保留最新 10K 用户原话、hard 会把最老的前缀整段截掉——
// 「最初的任务是什么、验收标准是什么」因此在长会话里反复失传。契约块把
// **首条用户消息的头部（≤2K 字符）**逐字钉在补偿块最前面，并且从 LIVE 转写
// 派生（不是从副本）：light 的文本壳、hard 的前缀截断、甚至旧的 epoch 基都
// 可能不再包含那条消息，但转写永远有它；同一会话里字节确定不变，缓存前缀
// 因此不被抖动。
import { describe, expect, it, vi } from 'vitest'
import {
  ContextCompactor,
  isSyntheticMessage,
  TASK_CONTRACT_MAX_CHARS,
} from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-12-06T00:00:00.000Z'
const text = (t: string): ContentBlock => ({ type: 'text', text: t })

function makeCompactor(live: AgentMessage[]) {
  const runHistorySummary = vi.fn(async () => '摘要内容')
  const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => live })
  return { compactor, runHistorySummary }
}

/** 首条消息 = 契约；其后 20 对「用户追问 + 助手叙述」，足够越线。 */
function transcript(first: string, pairs = 20): AgentMessage[] {
  const out: AgentMessage[] = [
    { id: 'u-first', role: 'user', createdAt: AT, contentBlocks: [text(first)] },
  ]
  for (let i = 0; i < pairs; i++) {
    out.push({ id: `u${i}`, role: 'user', createdAt: AT, contentBlocks: [text(`第${i}轮追问：继续。`.padEnd(1_000, '续'))] })
    out.push({ id: `a${i}`, role: 'assistant', createdAt: AT, contentBlocks: [text(`第${i}轮叙述。`.padEnd(400, '述'))] })
  }
  return out
}

const contractOf = (messages: AgentMessage[]): AgentMessage | undefined =>
  messages.find((m) => m.id === 'task_contract_pinned')

describe('the task contract pins the first user message head', () => {
  it('rides the compensation block verbatim, capped at 2K chars with an ellipsis', async () => {
    const first = '目标：把合同译本逐条核对，验收标准是术语与数字零偏差。' + '补'.repeat(TASK_CONTRACT_MAX_CHARS + 500)
    const live = transcript(first)
    const { compactor } = makeCompactor(live)
    const cut = await compactor.directCut(20_000, { source: 'manual' })
    expect(cut.cut).toBe(true)

    const contract = contractOf(cut.messages)
    expect(contract).toBeDefined()
    expect(isSyntheticMessage(contract!)).toBe(true)
    const body = (contract!.contentBlocks[0] as { text: string }).text
    expect(body).toContain('【任务契约·钉住】')
    // 头部 2K 逐字 + 省略号；超过的部分不进来。
    expect(body).toContain(first.slice(0, TASK_CONTRACT_MAX_CHARS))
    expect(body).not.toContain('补'.repeat(TASK_CONTRACT_MAX_CHARS + 1))
    expect(body.endsWith('…')).toBe(true)
  })

  it('survives a cut whose kept tail no longer holds the first message', async () => {
    // hard 截前缀会把 u-first 整条截掉；契约从 LIVE 转写派生，仍在副本里。
    const live = transcript('目标：整理 12 份尽调材料，输出对比表。', 30)
    const { compactor } = makeCompactor(live)
    const cut = await compactor.directCut(12_000, { source: 'manual' })
    expect(cut.cut).toBe(true)
    expect(cut.messages.some((m) => m.id === 'u-first')).toBe(false) // 前提自证：原文已被截掉
    const contract = contractOf(cut.messages)
    expect(contract).toBeDefined()
    expect((contract!.contentBlocks[0] as { text: string }).text).toContain('12 份尽调材料')
  })

  it('is deterministic across cuts — same text, same fixed id', async () => {
    const live = transcript('目标：写一份周报，覆盖三个项目的进展与风险。', 30)
    const { compactor } = makeCompactor(live)
    const first = await compactor.directCut(20_000, { source: 'manual' })
    const textA = (contractOf(first.messages)!.contentBlocks[0] as { text: string }).text
    const second = await compactor.directCut(15_000, { source: 'manual' })
    const textB = (contractOf(second.messages)!.contentBlocks[0] as { text: string }).text
    expect(textB).toBe(textA)
  })

  it('is not droppable material: a synthetic contract in the base is re-derived, never summarized', async () => {
    const live = transcript('目标：核对发票金额。', 30)
    const { compactor, runHistorySummary } = makeCompactor(live)
    await compactor.directCut(20_000, { source: 'manual' })
    const callsBefore = runHistorySummary.mock.calls.length
    const second = await compactor.directCut(15_000, { source: 'manual' })
    expect(contractOf(second.messages)).toBeDefined()
    // 契约文本不得成为摘要输入的一部分（它是钉住的原文，不是丢弃区材料）。
    for (const call of runHistorySummary.mock.calls.slice(callsBefore)) {
      expect(String(call[0])).not.toContain('【任务契约·钉住】')
    }
  })

  it('reserves its own weight: the landing promise stays at or below the target', async () => {
    // 首条消息接近 2K 字符（≈2K token）；若不计入预留，落点必然越线。
    const live = transcript('验'.repeat(TASK_CONTRACT_MAX_CHARS), 30)
    const { compactor } = makeCompactor(live)
    const cut = await compactor.directCut(20_000, { source: 'manual' })
    expect(cut.cut).toBe(true)
    expect(cut.priceAfter).toBeLessThanOrEqual(20_000)
  })
})
