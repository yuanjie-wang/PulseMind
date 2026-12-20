// 丢弃区读取重注（PLAN-context-zcode-benchmarks P0，2026-09-29）。
// 病灶：conv_20260927170026 —— light 丢掉的工具循环里成功 read 过的文件，
// 摘要只留 400 字符转述、replays 只保用户的话，模型隔 100 分钟对同一批
// 对象原样重探。修复：丢弃区里「结果已不在保留尾段」的 read 以指针提醒
// 回注（路径 + tool_result_id），取回走既有 tool_result_search + 全量持久化
// 的 tool_results 表——ZCode 的 inline 重注（5 文件/50K token）在 PulseMind
// 不需要，窗口留给工作区。
import { describe, expect, it, vi } from 'vitest'
import {
  buildDroppedReadReminder,
  buildForensicManifest,
  collectCompactedReadPaths,
  ContextCompactor,
  forensicManifestTextOf,
  mergeForensicManifest,
} from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock, ToolResultBlock, ToolUseBlock } from '../src/renderer/src/types/agent'

const AT = '2026-09-29T00:00:00.000Z'
let seq = 0

const text = (t: string): ContentBlock => ({ type: 'text', text: t })

function readCycle(i: number, opts: {
  resultContent: string
  isError?: boolean
  noResultId?: boolean
  toolName?: string
}): AgentMessage[] {
  const tu: ToolUseBlock = {
    type: 'tool_use', id: `tu${i}`, name: opts.toolName ?? 'read',
    input: { file_path: `f-${i}.txt` },
  }
  const tr: ToolResultBlock = {
    type: 'tool_result', tool_use_id: `tu${i}`, content: opts.resultContent,
    ...(opts.isError ? { is_error: true } : {}),
    ...(opts.noResultId ? {} : { tool_result_id: `rid-${i}` }),
  }
  return [
    { id: `a${++seq}`, role: 'assistant', createdAt: AT, contentBlocks: [tu] },
    { id: `u${++seq}`, role: 'user', createdAt: AT, contentBlocks: [tr] },
  ]
}

/**
 * D12（2026-11-28）：passive 摘要有叙事门槛（SUMMARY_NARRATIVE_MIN_CHARS = 4000，
 * 只数助手正文）。纯 tool_use/tool_result 的丢弃区叙事字符恒为 0，摘要永远不开门——
 * 这几条用例钉的是「提醒骑在补偿块里」的形状，所以丢弃区必须带够助手叙述。
 * 它不进 replays（不是用户话）、也不在保留尾段（不改变 kinds 形状）。
 */
const narration = (i: number): AgentMessage => ({
  id: `nar${++seq}`, role: 'assistant', createdAt: AT,
  contentBlocks: [text(`第${i}批读取已逐条核对字段口径与单位，与上游约定一致，未发现冲突。`.repeat(10).padEnd(4_200, '核'))],
})

describe('buildDroppedReadReminder: pure function', () => {
  it('lists dropped successful reads newest-first with their tool_result_id', () => {
    const dropped = [
      ...readCycle(0, { resultContent: 'a'.repeat(100) }),
      ...readCycle(1, { resultContent: 'b'.repeat(100) }),
    ]
    const reminder = buildDroppedReadReminder(dropped, [])
    expect(reminder).not.toBeNull()
    expect(reminder).toContain('tool_result_search')
    const ids = (reminder as string).match(/rid-\d/g)
    expect(ids).toEqual(['rid-1', 'rid-0']) // newest first
    expect(reminder).toContain('f-0.txt')
    expect(reminder).toContain('f-1.txt')
  })

  it('skips error results, placeholder contents, and results without a persisted id', () => {
    const dropped = [
      ...readCycle(0, { resultContent: 'boom', isError: true }),
      ...readCycle(1, { resultContent: '[tool_result_id: rid-old] — nano already pointed here' }),
      ...readCycle(2, { resultContent: 'no id minted', noResultId: true }),
      ...readCycle(3, { resultContent: 'good content' }),
    ]
    const reminder = buildDroppedReadReminder(dropped, [])
    expect(reminder).not.toBeNull()
    expect(reminder).toContain('rid-3')
    expect(reminder).not.toContain('rid-0')
    expect(reminder).not.toContain('rid-1')
    expect(reminder).not.toContain('rid-2')
  })

  it('skips reads whose result is still visible in the kept tail — full or nano-placeholder form', () => {
    const dropped = [
      ...readCycle(0, { resultContent: 'kept whole in the tail' }),
      ...readCycle(1, { resultContent: 'x'.repeat(100) }),
      ...readCycle(2, { resultContent: 'kept as a placeholder in the tail' }),
    ]
    const tu2: ToolUseBlock = { type: 'tool_use', id: 'tu9', name: 'read', input: { file_path: 'other.txt' } }
    const truncated: AgentMessage[] = [
      { id: `k0${seq}`, role: 'user', createdAt: AT, contentBlocks: [
        { type: 'tool_result', tool_use_id: 'tu0', content: 'kept whole in the tail', tool_result_id: 'rid-0' },
        { type: 'tool_result', tool_use_id: 'tu2', content: '[tool_result_id: rid-2] (nano placeholder)', tool_result_id: 'rid-2' },
      ] as ContentBlock[] },
      { id: `k1${seq}`, role: 'assistant', createdAt: AT, contentBlocks: [tu2] },
    ]
    const reminder = buildDroppedReadReminder(dropped, truncated)
    expect(reminder).not.toBeNull()
    expect(reminder).toContain('rid-1')
    expect(reminder).not.toContain('rid-0') // full content visible → no reminder needed
    expect(reminder).not.toContain('rid-2') // the placeholder IS its own pointer
  })

  it('dedupes by call identity keeping the newest, and caps at 20 with an overflow note', () => {
    const dropped: AgentMessage[] = []
    for (let i = 0; i < 13; i++) {
      // same path f-dup.txt read three times (i = 2, 7, 12) — newest wins
      dropped.push(...readCycle(i, { resultContent: 'c'.repeat(50) }))
      if (i === 2 || i === 7 || i === 12) {
        dropped.pop()
        dropped.pop()
        dropped.push(
          { id: `da${++seq}`, role: 'assistant', createdAt: AT, contentBlocks: [{ type: 'tool_use', id: `tu${i}`, name: 'read', input: { file_path: 'f-dup.txt' } } as ContentBlock] },
          { id: `du${++seq}`, role: 'user', createdAt: AT, contentBlocks: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: `dup-${i}`, tool_result_id: `rid-${i}` } as ContentBlock] },
        )
      }
    }
    // Unique paths: the replaced reads (i=2,7,12) removed f-2/f-7/f-12, so
    // f-0,f-1,f-3..f-6,f-8..f-11 (10) + f-dup (1) = 11 — under the 20 cap.
    const reminder = buildDroppedReadReminder(dropped, []) as string
    const pathLines = reminder.split('\n').filter((l) => l.startsWith('- '))
    expect(pathLines).toHaveLength(11)
    const dupMatches = reminder.match(/f-dup\.txt（tool_result_id: rid-\d+）/g)
    expect(dupMatches).toHaveLength(1)
    expect(dupMatches![0]).toContain('rid-12') // the newest dup read wins
    expect(reminder).not.toContain('另有')
  })

  it('caps the all-tool list at 20 and counts the rest in one overflow line', () => {
    const dropped: AgentMessage[] = []
    for (let i = 0; i < 25; i++) {
      dropped.push(...readCycle(i, { resultContent: 'x'.repeat(20) }))
    }
    const reminder = buildDroppedReadReminder(dropped, []) as string
    const lines = reminder.split('\n').filter((l) => l.startsWith('- '))
    expect(lines).toHaveLength(20)
    expect(lines[0]).toContain('rid-24') // newest first
    expect(reminder).toContain('另有 5 个更早的已归档工具调用未列出')
  })

  it('lists non-read tools too — light drops whole cycles, so exec/search need pointers', () => {
    const dropped = [
      ...readCycle(0, { resultContent: 'ok', toolName: 'exec' }),
      ...readCycle(1, { resultContent: 'ok', toolName: 'search' }),
    ]
    // Search/exec calls carry their identifying argument in the input.
    ;(dropped[0].contentBlocks[0] as ToolUseBlock).input = { command: 'grep -rn "甲方" src/' }
    ;(dropped[2].contentBlocks[0] as ToolUseBlock).input = { query: '违约金 条款' }
    const reminder = buildDroppedReadReminder(dropped, []) as string
    expect(reminder).toContain('- search 违约金 条款（tool_result_id: rid-1）')
    expect(reminder).toContain('- exec grep -rn "甲方" src/（tool_result_id: rid-0）')
  })

  it('returns null when nothing qualifies (no persisted id, error, placeholder or visible result)', () => {
    expect(buildDroppedReadReminder([], [])).toBeNull()
    expect(buildDroppedReadReminder(readCycle(0, { resultContent: 'ok', noResultId: true }), [])).toBeNull()
    expect(buildDroppedReadReminder(readCycle(0, { resultContent: 'boom', isError: true }), [])).toBeNull()
    expect(buildDroppedReadReminder(
      readCycle(0, { resultContent: '[tool_result_id: rid-old] — nano already pointed here' }),
      [],
    )).toBeNull()
  })
})

describe('injectHistorySummaryInto: the reminder rides the compensation region', () => {
  function makeCompactor(messages: AgentMessage[]) {
    const runHistorySummary = vi.fn(async () => '摘要内容')
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })
    return { compactor, runHistorySummary }
  }

  it('places the reminder after the summary and before the kept tail', async () => {
    const dropped = [
      ...readCycle(0, { resultContent: 'a'.repeat(300) }),
      narration(0),
      ...readCycle(1, { resultContent: 'b'.repeat(300) }),
    ]
    const tail: AgentMessage[] = [
      { id: 'tail-user', role: 'user', createdAt: AT, contentBlocks: [text('当前指令')] },
    ]
    const original = [...dropped, ...tail]
    const { compactor } = makeCompactor(original)

    const final = await compactor.injectHistorySummary(original, tail)
    const kinds = final.map((m) => {
      const b0 = m.contentBlocks[0]
      const t = b0 && 'text' in b0 ? (b0 as { text: string }).text : ''
      if (t.includes('【任务契约·钉住】')) return 'contract'
      if (t.includes('【历史对话摘要】')) return 'summary'
      if (t.includes('【已归档工具提醒】')) return 'reminder'
      if (t.includes('当前指令')) return 'tail'
      return 'replay-or-other'
    })
    expect(kinds).toEqual(['contract', 'summary', 'reminder', 'tail'])
    expect(compactor.lastReminderCount).toBe(1)
  })

  it('emits no reminder message when nothing qualifies — the copy shape is unchanged', async () => {
    const dropped: AgentMessage[] = [
      { id: `x${++seq}`, role: 'user', createdAt: AT, contentBlocks: [text('用户指令 MARKER')] },
    ]
    const tail: AgentMessage[] = [
      { id: 'tail-user', role: 'user', createdAt: AT, contentBlocks: [text('当前指令')] },
    ]
    const original = [...dropped, ...tail]
    const { compactor } = makeCompactor(original)

    const final = await compactor.injectHistorySummary(original, tail)
    expect(final.some((m) => (m.contentBlocks[0] as { text?: string }).text?.includes('【已归档工具提醒】'))).toBe(false)
    expect(compactor.lastReminderCount).toBe(0)
  })

  it('the request path tags read_reminder into strategies, excluding the reminder message from the summary flag', async () => {
    // Wire-level shape check: the engine's strategy derivation is
    //   summary iff final.length > truncated.length + (reminder ? 1 : 0).
    // Replayed user messages also add length, so build a case with BOTH:
    // one replayed user message + one reminder.
    const dropped = [
      { id: `rp${++seq}`, role: 'user', createdAt: AT, contentBlocks: [text('被丢的用户意图')] },
      ...readCycle(0, { resultContent: 'c'.repeat(200) }),
      narration(1),
    ]
    const tail: AgentMessage[] = [{ id: 'tail-user', role: 'user', createdAt: AT, contentBlocks: [text('当前指令')] }]
    const original = [...dropped, ...tail]
    const { compactor } = makeCompactor(original)

    const final = await compactor.injectHistorySummary(original, tail)
    const replays = compactor.lastInjectReplayCount // 1
    const reminders = compactor.lastReminderCount // 1
    expect(replays).toBe(1)
    expect(replays + reminders).toBe(2)
    // +1 the summary message, +1 the pinned task contract.
    expect(final.length).toBe(tail.length + replays + reminders + 2)
    // The reminder line carries the retrieval pointer contract.
    const reminder = final.find((m) => (m.contentBlocks[0] as { text?: string }).text?.includes('【已归档工具提醒】'))
    expect((reminder!.contentBlocks[0] as { text: string }).text).toContain('rid-0')
  })
})

describe('forensic manifest: durable read inventory + failed calls', () => {
  function makeCompactor(messages: AgentMessage[]) {
    const runHistorySummary = vi.fn(async () => '摘要内容')
    const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })
    return { compactor, runHistorySummary }
  }

  it('builds reads and errors newest-first and keeps failure evidence despite is_error', () => {
    const dropped = [
      ...readCycle(0, { resultContent: 'first file' }),
      ...readCycle(1, { resultContent: 'ENOENT: no such file', isError: true }),
      ...readCycle(2, { resultContent: 'second file' }),
    ]
    const manifest = buildForensicManifest(dropped, [])
    expect(manifest).not.toBeNull()
    expect(manifest).toContain('【压缩取证清单】')
    expect(manifest).toContain('- f-2.txt（tool_result_id: rid-2）')
    expect(manifest).toContain('- f-0.txt（tool_result_id: rid-0）')
    expect(manifest).not.toContain('- f-1.txt（tool_result_id: rid-1）')
    expect(manifest).toContain('失败调用：')
    expect(manifest).toContain('- f-1.txt → ENOENT: no such file（tool_result_id: rid-1）')
    expect(manifest!.indexOf('f-2.txt')).toBeLessThan(manifest!.indexOf('f-0.txt'))
  })

  it('skips results still visible in the kept tail and collects only successful read paths', () => {
    const kept = readCycle(0, { resultContent: 'keep' })
    const dropped = [ ...kept, ...readCycle(1, { resultContent: 'dropped' }) ]
    const manifest = buildForensicManifest(dropped, [kept[1]])
    expect(manifest).not.toContain('f-0.txt')
    expect(manifest).toContain('f-1.txt')
    expect(collectCompactedReadPaths([...readCycle(2, { resultContent: 'bad', isError: true }), ...dropped], [])).toEqual(['f-0.txt', 'f-1.txt'])
  })

  it('merges carried and fresh manifests without duplicating entries', () => {
    const fresh = buildForensicManifest(readCycle(2, { resultContent: 'fresh' }), [])
    const carried = buildForensicManifest(readCycle(0, { resultContent: 'old' }), [])
    const merged = mergeForensicManifest(carried, fresh)
    expect(merged).toContain('f-0.txt')
    expect(merged).toContain('f-2.txt')
    const again = mergeForensicManifest(carried, merged)
    expect(again!.match(/f-0\.txt/g)?.length).toBe(1)
  })

  it('carries the forensic inventory inside the summary message across a cut', async () => {
    const dropped = [
      ...readCycle(0, { resultContent: 'old content' }),
      narration(1),
    ]
    const tail: AgentMessage[] = [{ id: 'tail-user', role: 'user', createdAt: AT, contentBlocks: [text('当前指令')] }]
    const original = [...dropped, ...tail]
    const { compactor } = makeCompactor(original)
    const final = await compactor.injectHistorySummary(original, tail)
    const summary = final.find((m) => m.id.startsWith('summary_'))
    expect(summary).toBeTruthy()
    const summaryText = (summary!.contentBlocks[0] as { text: string }).text
    expect(summaryText).toContain('【压缩取证清单】')
    expect(summaryText).toContain('f-0.txt')
    expect(forensicManifestTextOf(final)).toContain('f-0.txt')
  })

  it('marks is_error results as 工具失败 in summarizer input', async () => {
    const dropped = [
      ...readCycle(0, { resultContent: 'failed hard', isError: true }),
      narration(1),
    ]
    const tail: AgentMessage[] = [{ id: 'tail-user', role: 'user', createdAt: AT, contentBlocks: [text('当前指令')] }]
    const original = [...dropped, ...tail]
    const seen: string[] = []
    const compactor = new ContextCompactor({
      runHistorySummary: async (regionText) => { seen.push(regionText); return '摘要正文' },
      getMessages: () => original,
    })
    await compactor.injectHistorySummary(original, tail)
    expect(seen[0]).toContain('[工具失败] failed hard')
  })

  it('reconciles the read ledger after a real cut and wires the engine dep', async () => {
    const dropped = [
      ...readCycle(0, { resultContent: 'x'.repeat(60000) }),
      ...readCycle(1, { resultContent: 'y'.repeat(200) }),
      narration(2),
    ]
    const tail: AgentMessage[] = [{ id: 'tail-user', role: 'user', createdAt: AT, contentBlocks: [text('当前指令')] }]
    const original = [...dropped, ...tail]
    const reconciled: string[][] = []
    const compactor = new ContextCompactor({
      runHistorySummary: async () => '摘要',
      getMessages: () => original,
      reconcileReadLedger: (paths) => { reconciled.push(paths) },
    })
    const cut = await compactor.directCut(1000, { allowHard: true, source: 'manual', copy: original })
    expect(cut.cut).toBe(true)
    expect(reconciled.some((paths) => paths.includes('f-0.txt'))).toBe(true)
    const engine = await import('node:fs').then((fs) =>
      fs.readFileSync('src/renderer/src/agent/AgentEngine.ts', 'utf-8'))
    expect(engine).toContain('reconcileReadLedger: (paths) => this.toolExecutor.noteCompactionReadPaths(paths)')
  })
})
