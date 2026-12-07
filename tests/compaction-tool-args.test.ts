// tool_use 参数归档 + 全工具指针（PLAN-compaction-bands 4.4 / 4.8 / M4）。
//
// light 的骨架带会把整个旧工具周期删掉（叙述留壳），所以「调用做了什么」在
// 上下文里只剩摘要叙事。M4 补两条恢复路径：
//   1. 参数侧：write.content / edit.new_str / edit.diff 这些大参数在
//      **调用已执行之后**只是回显——文件在工作区（read 可取回）、结果在
//      tool_result 里，所以超过阈值就换成「路径 + 字节数 + 指针」。
//      edit.old_str 是唯一不可逆的（盘上已经是新文本），只留开头并明说。
//   2. 结果侧：丢弃区的指针提醒从「只列 read」扩成全工具，每条 ≤50 token，
//      最多 20 条 —— 被 light 真删掉的 exec/search 也能按 tool_result_id
//      用 tool_result_search 找回。
//
// 钉住的性质：阈值边界、只动 write/edit、当前回合/失败调用/未执行调用不受
// 影响、从最老端推进到 target 就停、阶梯里参数归档排在整周期删除之前、
// 验收口径（tool_use 字节降 ≥50%、丢弃的 exec/search 有可检索指针）。
import { describe, expect, it, vi } from 'vitest'
import {
  archivedToolUseInput,
  ContextCompactor,
  TOOL_USE_ARG_ARCHIVE_CHARS,
  TOOL_USE_ARG_HEAD_CHARS,
} from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock, ToolUseBlock } from '../src/renderer/src/types/agent'

const AT = '2026-12-06T00:00:00.000Z'

function makeCompactor(messages: AgentMessage[]) {
  const runHistorySummary = vi.fn(async () => '摘要内容')
  const compactor = new ContextCompactor({ runHistorySummary, getMessages: () => messages })
  return { compactor, runHistorySummary }
}

const text = (t: string): ContentBlock => ({ type: 'text', text: t })

interface CycleOpts {
  tool?: string
  input?: Record<string, unknown>
  result?: string
  isError?: boolean
  noResult?: boolean
  prose?: number
}

function cycle(i: number, opts: CycleOpts = {}): AgentMessage[] {
  const tool = opts.tool ?? 'write'
  const useId = `tu${i}`
  const input = opts.input ?? { file_path: `src/f-${i}.txt`, content: '稿'.repeat(4_000) }
  const assistant: AgentMessage = {
    id: `a${i}`, role: 'assistant', createdAt: AT,
    contentBlocks: [
      ...(opts.prose === 0 ? [] : [text(`第${i}轮：准备写入。`)]),
      { type: 'tool_use', id: useId, name: tool, input },
    ] as ContentBlock[],
  }
  if (opts.noResult) return [assistant]
  const result: AgentMessage = {
    id: `u${i}`, role: 'user', createdAt: AT,
    contentBlocks: [{
      type: 'tool_result',
      tool_use_id: useId,
      tool_result_id: `rid-${i}`,
      content: opts.result ?? '已写入',
      ...(opts.isError ? { is_error: true } : {}),
    }] as ContentBlock[],
  }
  return [assistant, result]
}

/** 摘要里的 tool_use JSON 字节量（验收口径：归档后降 ≥50%）。 */
function toolUseBytes(messages: AgentMessage[]): number {
  let total = 0
  for (const m of messages) {
    for (const b of m.contentBlocks) {
      if (b.type === 'tool_use') total += JSON.stringify((b as ToolUseBlock).input ?? {}).length
    }
  }
  return total
}

const inputOf = (messages: AgentMessage[], useId: string): Record<string, unknown> | undefined => {
  for (const m of messages) {
    for (const b of m.contentBlocks) {
      if (b.type === 'tool_use' && (b as ToolUseBlock).id === useId) return (b as ToolUseBlock).input
    }
  }
  return undefined
}

describe('archivedToolUseInput: what a big argument echo becomes', () => {
  it('write.content over the line → path + size + read pointer (other keys kept)', () => {
    const tu: ToolUseBlock = {
      type: 'tool_use', id: 't1', name: 'write',
      input: { file_path: 'src/big.md', content: '稿'.repeat(TOOL_USE_ARG_ARCHIVE_CHARS + 1), append: true },
    }
    const archived = archivedToolUseInput(tu)!
    expect(archived).toBeTruthy()
    expect(archived.file_path).toBe('src/big.md')
    expect(archived.append).toBe(true) // non-archived keys survive
    const content = String(archived.content)
    expect(content).toContain(`${TOOL_USE_ARG_ARCHIVE_CHARS + 1} 字符`)
    expect(content).toContain('src/big.md')
    expect(content).toContain('read')
    expect(content.length).toBeLessThan(200)
    // Exactly at the line is not over it — the threshold is strict.
    const exact: ToolUseBlock = {
      type: 'tool_use', id: 't2', name: 'write',
      input: { file_path: 'x', content: '稿'.repeat(TOOL_USE_ARG_ARCHIVE_CHARS) },
    }
    expect(archivedToolUseInput(exact)).toBeNull()
  })

  it('edit.old_str keeps a head and says the original is gone; new_str/diff point at the file', () => {
    const oldStr = '原'.repeat(TOOL_USE_ARG_ARCHIVE_CHARS + 500)
    const fromOld = archivedToolUseInput({
      type: 'tool_use', id: 't1', name: 'edit',
      input: { file_path: 'src/f.txt', old_str: oldStr, new_str: '新文本' },
    })!
    expect(String(fromOld.old_str)).toContain(oldStr.slice(0, TOOL_USE_ARG_HEAD_CHARS))
    expect(String(fromOld.old_str)).toContain('原文已不在上下文中')
    expect(String(fromOld.old_str).length).toBeLessThan(TOOL_USE_ARG_HEAD_CHARS + 100)
    expect(fromOld.new_str).toBe('新文本') // small sibling param untouched

    const fromNew = archivedToolUseInput({
      type: 'tool_use', id: 't2', name: 'edit',
      input: { file_path: 'src/f.txt', old_str: '旧', new_str: '新'.repeat(5_000) },
    })!
    expect(String(fromNew.new_str)).toContain('5000 字符')
    expect(String(fromNew.new_str)).toContain('src/f.txt')

    const fromDiff = archivedToolUseInput({
      type: 'tool_use', id: 't3', name: 'edit',
      input: { diff: 'd'.repeat(4_000) }, // multi-file form: no file_path
    })!
    expect(String(fromDiff.diff)).toContain('涉及文件在工作区')

    const singleDiff = archivedToolUseInput({
      type: 'tool_use', id: 't4', name: 'edit',
      input: { file_path: 'src/f.txt', diff: 'd'.repeat(4_000) },
    })!
    expect(String(singleDiff.diff)).toContain('文件 src/f.txt')
  })

  it('read/exec/search/other tools are never archived here (their results are the record)', () => {
    expect(archivedToolUseInput({ type: 'tool_use', id: 't', name: 'read', input: { file_path: 'x'.repeat(9_000) } })).toBeNull()
    expect(archivedToolUseInput({ type: 'tool_use', id: 't', name: 'exec', input: { command: 'x'.repeat(9_000) } })).toBeNull()
    expect(archivedToolUseInput({ type: 'tool_use', id: 't', name: 'search', input: { query: 'x'.repeat(9_000) } })).toBeNull()
  })
})

describe('archiveToolUseArgs: the oldest argument echoes go first', () => {
  it('archives until the target, leaves the rest and EVERY result byte-intact', () => {
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('开始写十个文件')] },
    ]
    for (let i = 0; i < 10; i++) messages.push(...cycle(i))
    messages.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [text('写完了吗？')] })

    const { compactor } = makeCompactor(messages)
    const before = compactor.copyTokens(messages, 0)
    expect(before).toBeGreaterThan(30_000)
    const out = compactor.archiveToolUseArgs(messages, 20_000)
    expect(out).not.toBe(messages)
    expect(compactor.copyTokens(out, 0)).toBeLessThanOrEqual(20_000)

    // 从最老端起：前 6 条归档，后 4 条原样（第 10 条另受「最新一次调用」保护）。
    for (let i = 0; i < 6; i++) {
      expect(String(inputOf(out, `tu${i}`)!.content)).toContain('⟨archived:')
    }
    for (let i = 6; i < 10; i++) {
      expect(String(inputOf(out, `tu${i}`)!.content)).toBe('稿'.repeat(4_000))
    }
    // 结果与配对不动：tool_use id 全在、结果全在。
    const results = out.flatMap((m) => m.contentBlocks).filter((b) => b.type === 'tool_result')
    expect(results).toHaveLength(10)
    for (let i = 0; i < 10; i++) expect(inputOf(out, `tu${i}`)).toBeDefined()
  })

  it('drops the copy\'s tool_use JSON bytes by at least half on a write-heavy transcript', () => {
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('写')] },
    ]
    for (let i = 0; i < 10; i++) messages.push(...cycle(i))
    const { compactor } = makeCompactor(messages)
    const beforeBytes = toolUseBytes(messages)
    const out = compactor.archiveToolUseArgs(messages, 20_000)
    const afterBytes = toolUseBytes(out)
    expect(afterBytes / beforeBytes, `${beforeBytes} → ${afterBytes}`).toBeLessThanOrEqual(0.5)
  })

  it('protects the argument hot zone, failed results and calls that never executed', () => {
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('开始')] },
      ...cycle(0, { isError: true, result: '写入失败：权限不足' }), // failed: the arg is retry material
      ...cycle(1, { noResult: true }), // never executed: no outcome to justify the pointer
    ]
    for (let i = 2; i < 10; i++) messages.push(...cycle(i))
    messages.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [text('继续')] })
    const { compactor } = makeCompactor(messages)
    const out = compactor.archiveToolUseArgs(messages, 0) // force the whole band
    expect(String(inputOf(out, 'tu0')!.content)).toBe('稿'.repeat(4_000))
    expect(String(inputOf(out, 'tu1')!.content)).toBe('稿'.repeat(4_000))
    expect(String(inputOf(out, 'tu2')!.content)).toContain('⟨archived:')
    expect(String(inputOf(out, 'tu7')!.content)).toContain('⟨archived:')
    // 参数侧热区（12K 预算）保护最新两次调用——当前回合的工作材料。
    expect(String(inputOf(out, 'tu8')!.content)).toBe('稿'.repeat(4_000))
    expect(String(inputOf(out, 'tu9')!.content)).toBe('稿'.repeat(4_000))
  })

  it('a copy already under the target rides untouched (same array object)', () => {
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('hi')] },
      ...cycle(0),
    ]
    const { compactor } = makeCompactor(messages)
    expect(compactor.archiveToolUseArgs(messages, 1_000_000)).toBe(messages)
  })
})

describe('the ladder archives arguments BEFORE it deletes whole cycles', () => {
  it('a write-heavy copy lands via tool_args with every call still in context', async () => {
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('开始写十个文件')] },
    ]
    for (let i = 0; i < 10; i++) messages.push(...cycle(i))
    messages.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [text('写完了吗？')] })
    const { compactor } = makeCompactor(messages)

    const result = await compactor.directCut(20_000, { allowHard: false })
    expect(result.cut).toBe(true)
    expect(result.strategies).toContain('tool_args')
    // light 没被需要：参数归档已经把价格带到目标（骨架带只会删得更狠）。
    expect(result.strategies).not.toContain('light')
    expect(result.strategies).not.toContain('hard')

    // 调用还在上下文里（只是参数回显换了指针），结果与 id 一个不少。
    const uses = result.messages.flatMap((m) => m.contentBlocks).filter((b) => b.type === 'tool_use')
    expect(uses).toHaveLength(10)
    const archived = uses.filter((b) => String((b as ToolUseBlock).input.content).includes('⟨archived:'))
    expect(archived.length).toBeGreaterThanOrEqual(5)
    const results = result.messages.flatMap((m) => m.contentBlocks).filter((b) => b.type === 'tool_result')
    expect(results).toHaveLength(10)
  })
})

describe('all-tool pointer lines make light-dropped exec/search results retrievable', () => {
  it('lists the light-dropped cycles by tool name + argument + tool_result_id', async () => {
    const messages: AgentMessage[] = [
      { id: 'u-intent', role: 'user', createdAt: AT, contentBlocks: [text('开始检查')] },
    ]
    // 20 个工具周期：偶数 exec、奇数 search，各 1K 结果 + 100 字叙述。
    for (let i = 0; i < 20; i++) {
      messages.push(...cycle(i, {
        tool: i % 2 === 0 ? 'exec' : 'search',
        input: i % 2 === 0
          ? { command: `grep -rn "条目${i}" src/` }
          : { query: `条款 ${i} 的违约约定` },
        result: `结果${i}：` + '果'.repeat(1_000),
      }))
    }
    messages.push({ id: 'u-final', role: 'user', createdAt: AT, contentBlocks: [text('现在汇总')] })

    const { compactor } = makeCompactor(messages)
    const kept = compactor.lightCompact(messages, 8_000)
    expect(kept).not.toBe(messages) // light 真的删了整周期
    // 骨架带保留了 assistant 的 text 壳且 id 不变——指针提醒必须经真实注入
    // 路径（候选池 = 切割前的整份副本）才能看见被壳化的 tool_use。
    const final = await compactor.injectHistorySummary(messages, kept)
    const reminderMsg = final.find((m) =>
      (m.contentBlocks[0] as { text?: string }).text?.includes('【已归档工具提醒】'))
    expect(reminderMsg).toBeDefined()
    const reminder = (reminderMsg!.contentBlocks[0] as { text: string }).text
    expect(reminder).toMatch(/- exec grep -rn "条目0" src\/（tool_result_id: rid-0）/)
    expect(reminder).toMatch(/- search 条款 1 的违约约定（tool_result_id: rid-1）/)
    // 被保留尾段覆盖的周期不得出现在提醒里（它们本来就是可见的）。
    const lastKeptIndex = 19
    expect(reminder).not.toContain(`rid-${lastKeptIndex}`)
    // 每条指针行都短（≤50 token 的刻度：80 字符截断 + 前缀）。
    for (const line of reminder.split('\n').filter((l) => l.startsWith('- '))) {
      expect(line.length).toBeLessThanOrEqual(180)
    }
    // 提醒最多 20 行（DROPPED_READ_REMINDER_CAP）。
    expect(reminder.split('\n').filter((l) => l.startsWith('- ')).length).toBeLessThanOrEqual(20)
  })
})
