// D15 有界文件回填（PLAN-compaction-bands 吸收清单 / M5）。
//
// 长工具会话里最常见的浪费不是「摘要没记住」，而是**模型自己刚写过的文件
// 又被 read 一遍**：light 把写过的周期删了、tool_args 把参数回显归档了，
// 文件正文只存在于磁盘。D15 在每次切割的补偿块里按预算回填「最近 write/edit
// 过的文件当前磁盘内容」，已被保留尾段逐字覆盖的文件跳过——目的只是省掉
// 一轮发现，不替代 tool_result 指针。
//
// 钉住的性质：
//   · 预算公式：clamp(12% × target, 2K, 12K)，无 target 为 0；
//   · 候选：最新优先、按路径去重、失败调用不参与、只认 write/edit；
//   · 适配：整文件放得下就逐字，放不下载头部 + 截断标记，太小的头放弃；
//   · 覆盖：保留尾段仍有逐字正文的文件跳过（写回显还在 = 不必重复）；
//   · 接线：回填骑补偿块（提醒之后、尾段之前）、synthetic、预算内、
//     overflow 臂不读盘、宿主缺席时整臂不参与。
import { describe, expect, it, vi } from 'vitest'
import {
  backfillCandidates,
  ContextCompactor,
  fileBackfillTokens,
  fileCoveredInMessages,
  fitBackfillText,
  isSyntheticMessage,
} from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-12-06T00:00:00.000Z'
const text = (t: string): ContentBlock => ({ type: 'text', text: t })

interface CycleOpts {
  tool?: string
  input?: Record<string, unknown>
  result?: string
  isError?: boolean
}

function cycle(i: number, opts: CycleOpts = {}): AgentMessage[] {
  const useId = `tu${i}`
  const input = opts.input ?? { file_path: `src/f-${i}.txt`, content: `F${i}:` + '稿'.repeat(4_000) }
  return [
    {
      id: `a${i}`, role: 'assistant', createdAt: AT,
      contentBlocks: [{ type: 'tool_use', id: useId, name: opts.tool ?? 'write', input }] as ContentBlock[],
    },
    {
      id: `u${i}`, role: 'user', createdAt: AT,
      contentBlocks: [{
        type: 'tool_result', tool_use_id: useId, tool_result_id: `rid-${i}`,
        content: opts.result ?? '已写入',
        ...(opts.isError ? { is_error: true } : {}),
      }] as ContentBlock[],
    },
  ]
}

function writeTranscript(count: number): AgentMessage[] {
  const messages: AgentMessage[] = [
    { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('开始写这些文件')] },
  ]
  for (let i = 0; i < count; i++) messages.push(...cycle(i))
  messages.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [text('写完了吗？')] })
  return messages
}

const backfillMessages = (messages: AgentMessage[]): AgentMessage[] =>
  messages.filter((m) => m.id.startsWith('file_backfill_'))

describe('fileBackfillTokens: the budget scales with the landing', () => {
  it('clamps 12% of the target into [2K, 12K] and is 0 without a target', () => {
    expect(fileBackfillTokens(200_000)).toBe(12_000)
    expect(fileBackfillTokens(120_000)).toBe(12_000) // 14.4K → ceiling
    expect(fileBackfillTokens(64_000)).toBe(7_680)
    expect(fileBackfillTokens(8_000)).toBe(2_000) // 960 → floor
    expect(fileBackfillTokens(0)).toBe(0)
    expect(fileBackfillTokens(undefined)).toBe(0)
    expect(fileBackfillTokens(Number.NaN)).toBe(0)
  })
})

describe('backfillCandidates: newest write/edit paths, deduped, failures skipped', () => {
  it('walks newest-first, dedupes by path and caps at 10', () => {
    const messages: AgentMessage[] = []
    for (let i = 0; i < 12; i++) messages.push(...cycle(i, {
      input: { file_path: `src/f-${i}.txt`, content: 'x' },
    }))
    // Re-write an old path at the end: the newest call wins the slot.
    messages.push(...cycle(99, { input: { file_path: 'src/f-0.txt', content: 'y' } }))
    const paths = backfillCandidates(messages)
    expect(paths).toHaveLength(10)
    expect(paths[0]).toBe('src/f-0.txt') // newest call
    expect(paths[1]).toBe('src/f-11.txt')
    expect(paths).not.toContain('src/f-1.txt') // squeezed out by the cap
    // No duplicate path lines.
    expect(new Set(paths).size).toBe(paths.length)
  })

  it('skips failed calls, non-write/edit tools and calls without a path', () => {
    const messages: AgentMessage[] = [
      ...cycle(0, { isError: true }),
      ...cycle(1, { tool: 'read', input: { file_path: 'src/read-only.txt' } }),
      ...cycle(2, { input: { content: 'no path here' } }),
      ...cycle(3, { input: { file_path: 'src/ok.txt', content: 'x' } }),
    ]
    expect(backfillCandidates(messages)).toEqual(['src/ok.txt'])
  })
})

describe('fitBackfillText: verbatim when it fits, honest head when it does not', () => {
  it('passes a whole file through and marks a truncated one', () => {
    const small = '小文件内容'.repeat(10)
    const fitted = fitBackfillText(small, 1_000)!
    expect(fitted.text).toBe(small)

    const big = '长'.repeat(10_000)
    const cut = fitBackfillText(big, 500)!
    expect(cut.tokens).toBeLessThanOrEqual(500)
    expect(cut.text.length).toBeLessThan(big.length)
    expect(cut.text).toContain('文件回填截断')
    expect(cut.text).toContain('read')

    // Not even a minimal head fits → null (the caller moves on).
    expect(fitBackfillText('长'.repeat(10_000), 50)).toBeNull()
  })
})

describe('fileCoveredInMessages: the kept tail already shows the body', () => {
  it('matches a still-visible write echo and misses a dropped one', () => {
    const body = `正文开头：${'稿'.repeat(500)}`
    const visible = cycle(0, { input: { file_path: 'src/f.txt', content: body } })
    expect(fileCoveredInMessages(visible, body)).toBe(true)
    expect(fileCoveredInMessages([], body)).toBe(false)
    // A different body is not covered just because the path matches.
    expect(fileCoveredInMessages(visible, '另一份正文'.repeat(100))).toBe(false)
  })
})

describe('directCut carries the backfill in the compensation block', () => {
  it('re-injects current on-disk bodies, stays within the budget, and rides before the tail', async () => {
    const live = writeTranscript(12)
    const runHistorySummary = vi.fn(async () => '摘要内容')
    const readWorkspaceFile = vi.fn(async (path: string) =>
      `【磁盘最新】${path}\n` + '新'.repeat(2_000))
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => live, readWorkspaceFile })

    const cut = await compactor.directCut(20_000, { allowHard: false })
    expect(cut.cut).toBe(true)
    expect(cut.strategies).toContain('tool_args')
    expect(cut.strategies).toContain('backfill')

    const backfill = backfillMessages(cut.messages)
    expect(backfill.length).toBeGreaterThan(0)
    for (const msg of backfill) {
      expect(isSyntheticMessage(msg)).toBe(true)
      expect((msg.contentBlocks[0] as { text: string }).text).toContain('【磁盘最新】')
    }
    // Newest file first, and the reader saw only write/edit paths.
    expect(readWorkspaceFile.mock.calls[0][0]).toBe('src/f-11.txt')
    // Budget respected (the fitted bodies, not the whole disk contents).
    const budget = fileBackfillTokens(20_000)
    const tokens = compactor.estimateTokens(backfill)
    expect(tokens).toBeLessThanOrEqual(budget + 50) // + message wrapper slop
    // Order inside the compensation region: reminder? backfill, then the tail.
    const tailStart = cut.messages.findIndex((m) => m.id === 'a11')
    expect(tailStart).toBeGreaterThan(-1)
    for (const msg of backfill) {
      expect(cut.messages.indexOf(msg)).toBeLessThan(tailStart)
    }
  })

  it('skips files whose body the surviving tail still shows verbatim', async () => {
    const live = writeTranscript(12)
    // Disk content == the write echo for every file: the newest writes keep
    // their arguments (argument hot zone), so nothing needs a second copy.
    const readWorkspaceFile = vi.fn(async (path: string) => {
      const i = Number(path.match(/f-(\d+)\.txt/)?.[1] ?? -1)
      return `F${i}:` + '稿'.repeat(4_000)
    })
    const compactor = new ContextCompactor({
      runHistorySummary: async () => '摘要内容', getMessages: () => live, readWorkspaceFile,
    })
    const cut = await compactor.directCut(20_000, { allowHard: false })
    expect(cut.cut).toBe(true)
    expect(backfillMessages(cut.messages)).toHaveLength(0)
    expect(cut.strategies).not.toContain('backfill')
  })

  it('does not read the disk on the overflow arm and skips failed writes', async () => {
    const live = writeTranscript(12)
    const readWorkspaceFile = vi.fn(async (path: string) => `disk:${path}`)
    const compactor = new ContextCompactor({
      runHistorySummary: async () => '摘要内容', getMessages: () => live, readWorkspaceFile,
    })
    const overflow = await compactor.directCut(20_000, { allowHard: false, source: 'overflow' })
    expect(overflow.strategies).not.toContain('backfill')
    expect(readWorkspaceFile).not.toHaveBeenCalled()

    // Failed write: the newest call errors, so its path is not a candidate even
    // though the older successful writes are.
    const failed: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('开始')] },
      ...cycle(0, { input: { file_path: 'src/ok.txt', content: 'o'.repeat(4_000) } }),
      ...cycle(1, { isError: true, input: { file_path: 'src/failed.txt', content: 'f'.repeat(4_000) } }),
    ]
    for (let i = 2; i < 12; i++) failed.push(...cycle(i))
    failed.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [text('继续')] })
    const reader = vi.fn(async (path: string) => `disk:${path}`)
    const second = new ContextCompactor({
      runHistorySummary: async () => '摘要内容', getMessages: () => failed, readWorkspaceFile: reader,
    })
    await second.directCut(20_000, { allowHard: false })
    expect(reader.mock.calls.map((c) => c[0])).not.toContain('src/failed.txt')
  })

  it('the arm is inert without a host reader', async () => {
    const live = writeTranscript(12)
    const compactor = new ContextCompactor({
      runHistorySummary: async () => '摘要内容', getMessages: () => live,
    })
    const cut = await compactor.directCut(20_000, { allowHard: false })
    expect(cut.cut).toBe(true)
    expect(cut.strategies).not.toContain('backfill')
    expect(backfillMessages(cut.messages)).toHaveLength(0)
  })
})
