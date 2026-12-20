// nano 的热区 + 按工具保留表（PLAN-compaction-bands M2，D5 / 4.2）。
//
// 旧实现按「消息条数」保护（最近 4 条消息）并按 tier 的 count 配额归档；
// M2 换成两条独立、都以 TOKEN 计量的保护带：
//   1. 热区：最新 tool_result 自新向旧累加到 `hotToolResultTokens(target)`；
//      一条消息可携带多个结果，预算按块算，绝不按消息算；
//   2. 保留表：热区之外按工具名保留最新 N 条（exec 成功 3 / 失败 8、read 8、
//      search 3 …），另有单工具 tokenCap 16K 与全局 tokenCap 32K，read 还按
//      路径只留最新 2 条。
// `protectedIds` 是热区 ∪ 保留表，`nanoProtectedIds` 把它交给引擎的
// free_results 解析 —— 两层的「什么不能动」必须同源。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ContextCompactor,
  NANO_READ_SAME_PATH_KEEP,
  NANO_RETAINED_TOKENS_CAP,
  NANO_TIER3_NAMES,
  nanoProtectedIds,
} from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

const AT = '2026-12-06T00:00:00.000Z'
const ARCHIVED_PREFIX = '⟨archived: '
let seq = 0

function newCompactor(): ContextCompactor {
  return new ContextCompactor({ runHistorySummary: async () => '摘要', getMessages: () => [] })
}

function assistant(blocks: ContentBlock[]): AgentMessage {
  return { id: `a${++seq}`, role: 'assistant', createdAt: AT, contentBlocks: blocks }
}

function user(blocks: ContentBlock[]): AgentMessage {
  return { id: `u${++seq}`, role: 'user', createdAt: AT, contentBlocks: blocks }
}

/** One tool cycle with a unique id. `'果'.repeat(n)` prices at exactly n
 *  tokens (CJK ≈ 1 token/char), so every protection boundary is arithmetic. */
function cycle(tool: string, chars: number, opts: { isError?: boolean; path?: string } = {}): AgentMessage[] {
  const n = ++seq
  const id = `tu${n}`
  return [
    assistant([{ type: 'tool_use', id, name: tool, input: opts.path ? { file_path: opts.path } : {} }]),
    user([{
      type: 'tool_result', tool_use_id: id, tool_result_id: `tr${n}`,
      content: '果'.repeat(chars), ...(opts.isError ? { is_error: true } : {}),
    }]),
  ]
}

function cycles(tool: string, count: number, chars: number, opts: { isError?: boolean; path?: string } = {}): AgentMessage[] {
  const out: AgentMessage[] = []
  for (let i = 0; i < count; i++) out.push(...cycle(tool, chars, opts))
  return out
}

function archivedIds(messages: AgentMessage[]): string[] {
  const ids: string[] = []
  for (const msg of messages) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result' && (block.content || '').startsWith(ARCHIVED_PREFIX)) ids.push(block.tool_use_id)
    }
  }
  return ids
}

/** tool_result ids in document order (oldest first), independent of whether
 *  the load was one multi-block message or many single-block messages. */
function resultIds(messages: AgentMessage[]): string[] {
  const ids: string[] = []
  for (const msg of messages) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result') ids.push(block.tool_use_id)
    }
  }
  return ids
}

describe('热区按 token 预算，不按消息条数', () => {
  it('one user message carrying ten results is only partially protected', () => {
    // 10 × 3K = 30K，target 12K → hot = 12K（保护最新 4 条）；read 的
    // tokenCap 16K 再保 5 条（15K），只剩最老一条是候选。
    const n = ++seq
    const uses: ContentBlock[] = []
    const results: ContentBlock[] = []
    for (let i = 0; i < 10; i++) {
      const id = `multi${n}-${i}`
      uses.push({ type: 'tool_use', id, name: 'read', input: { file_path: `f${i}.txt` } })
      results.push({ type: 'tool_result', tool_use_id: id, tool_result_id: `tr${n}-${i}`, content: '果'.repeat(3_000) })
    }
    const messages = [assistant(uses), user(results)]
    const out = newCompactor().nanoCompact(messages, 12_000, 0)
    // The single user message is NOT a protection unit: exactly its oldest
    // block is archivable, the nine newer blocks survive.
    expect(archivedIds(out)).toEqual([`multi${n}-0`])
  })
})

describe('保留表：按工具、按成功/失败分级', () => {
  it('exec keeps 3 successes but 8 failures — older successes are the candidates', () => {
    // 布局（oldest → newest）：S0..S9, F0..F7, S10..S21。
    // 热区（target 0 → 12K）保护最新 12 条 S10..S21；保留表再保 3 条成功
    // （S9..S7）与全部 8 条失败；候选 = 最老的 7 条成功 S0..S6。
    const sOld = cycles('exec', 10, 1_000)
    const failed = cycles('exec', 8, 1_000, { isError: true })
    const sNew = cycles('exec', 12, 1_000)
    const messages = [...sOld, ...failed, ...sNew]
    const out = newCompactor().nanoCompact(messages, 0, 0)
    expect(archivedIds(out)).toEqual(resultIds(sOld).slice(0, 7))
    // Every failed result survives, and so do the newest 3 successes.
    for (const id of resultIds(failed)) expect(archivedIds(out)).not.toContain(id)
    for (const id of resultIds(sOld).slice(-3)) expect(archivedIds(out)).not.toContain(id)
  })

  it('read keeps only the newest two results per path outside the hot zone', () => {
    // 12 条 exec 吃掉热区（12K），4 条同路径 read 全部落在保留带：
    // 只保最新 2 条，最老 2 条成候选。
    const hot = cycles('exec', 12, 1_000)
    const reads = cycles('read', 4, 1_000, { path: 'src/one.ts' })
    const messages = [...reads, ...hot]
    const out = newCompactor().nanoCompact(messages, 0, 0)
    const ids = resultIds(reads)
    expect(NANO_READ_SAME_PATH_KEEP).toBe(2)
    expect(archivedIds(out)).toEqual(ids.slice(0, 2))
    for (const id of ids.slice(-2)) expect(archivedIds(out)).not.toContain(id)
  })

  it('read per-tool token cap trims below its count quota', () => {
    // 4K × 5 条 read（保留表 count 是 8，但 tokenCap 16K 只容 4 条）。
    const hot = cycles('exec', 12, 1_000)
    const reads = cycles('read', 5, 4_000)
    const out = newCompactor().nanoCompact([...reads, ...hot], 0, 0)
    expect(archivedIds(out)).toEqual(resultIds(reads).slice(0, 1))
  })

  it('the global 32K cap stops the retention walk even when both tools are under their own limits', () => {
    // 3 × 8K webfetch + 3 × 8K spawn_agent（都没有 per-tool tokenCap）：
    // 新 → 旧先保 spawn 三条（24K），再保最新 webfetch（32K），其余两条
    // webfetch 被全局帽拦下。
    const hot = cycles('exec', 12, 1_000)
    const fetch = cycles('webfetch', 3, 8_000)
    const spawn = cycles('spawn_agent', 3, 8_000)
    const out = newCompactor().nanoCompact([...fetch, ...spawn, ...hot], 0, 0)
    expect(NANO_RETAINED_TOKENS_CAP).toBe(32_000)
    expect(archivedIds(out)).toEqual(resultIds(fetch).slice(0, 2))
    for (const id of resultIds(spawn)) expect(archivedIds(out)).not.toContain(id)
  })
})

describe('help 结果的钉住（PLAN-lazy-tool-call C5）', () => {
  it('keeps the newest 4 pick_tool results outside the hot zone; the fifth is a candidate', () => {
    // 懒加载工具的 schema 只活在 help 结果里：压缩后丢了就得重取一遍。
    const hot = cycles('exec', 12, 1_000)
    const helps = cycles('pick_tool', 5, 1_000)
    const out = newCompactor().nanoCompact([...helps, ...hot], 0, 0)
    expect(archivedIds(out)).toEqual(resultIds(helps).slice(0, 1))
    for (const id of resultIds(helps).slice(1)) expect(archivedIds(out)).not.toContain(id)
  })

  it('the per-tool 12K cap trims below the count quota — a whole-server help cannot eat the floor', () => {
    // 3 × 5K = 15K > 12K：最新两条（10K）留下，最老一条归档成指针。
    const hot = cycles('exec', 12, 1_000)
    const helps = cycles('pick_tool', 3, 5_000)
    const out = newCompactor().nanoCompact([...helps, ...hot], 0, 0)
    expect(archivedIds(out)).toEqual(resultIds(helps).slice(0, 1))
  })
})

describe('永不归档：交互本身与写入回执', () => {
  it('write / edit / tier3 results are not candidates, even with an unlimited budget', () => {
    const hot = cycles('exec', 12, 1_000)
    const writes = cycles('write', 5, 5_000)
    const edits = cycles('edit', 5, 5_000)
    const asks = cycles('ask_user', 5, 5_000)
    const messages = [...writes, ...edits, ...asks, ...hot]
    // No candidates at all ⇒ nanoCompact returns the SAME array (identity).
    expect(newCompactor().nanoCompact(messages, 0, 0)).toBe(messages)
  })

  it('the tier3 names are exported from the ONE shared set', () => {
    expect([...NANO_TIER3_NAMES].sort()).toEqual(['advance_plan', 'ask_user', 'create_plan'])
  })
})

describe('protectedIds 与 nanoCompact / free_results 同源', () => {
  it('protected ∪ archived is exactly every result — no overlap, no orphan', () => {
    // 30 × 2K：target 0 → hot 12K（6 条），read tokenCap 16K（8 条），
    // 候选 16 条。投影/引擎用的 nanoProtectedIds 与真归档必须互补。
    const messages = cycles('read', 30, 2_000)
    const protectedIds = nanoProtectedIds(messages, 0)
    const archived = archivedIds(newCompactor().nanoCompact(messages, 0, 0))
    const all = resultIds(messages)
    expect(protectedIds.size + archived.length).toBe(all.length)
    for (const id of archived) expect(protectedIds.has(id)).toBe(false)
    for (const id of all) expect(protectedIds.has(id) || archived.includes(id)).toBe(true)
  })

  it('a mandate cannot take a hot-zone result, but may take an old candidate', () => {
    // 20 × 2K，target 60K（预算为负）→ 只有点名能动手。热区 16.8K 保护最新
    // 8 条，保留表再保 8 条；最老 4 条可归档。
    const messages = cycles('read', 20, 2_000)
    const all = resultIds(messages)
    const compactor = newCompactor()
    compactor.mandateToolResultIds([all.at(-1)!, all[0]!])
    const out = compactor.nanoCompact(messages, 60_000, 0)
    expect(archivedIds(out)).toEqual([all[0]])
  })

  it('the shared helper is the only protection source (the model-facing tool is retired)', () => {
    // The engine-side `free_results` resolution lived in `compactForTool`, which
    // left with the `context_compact` tool (user 2026-12-06) — nothing resolves
    // protection at the engine any more; the compactor's own helper is the one
    // source, and the retired count-based symbols must not come back.
    const root = join(__dirname, '..')
    const compactor = readFileSync(join(root, 'src/renderer/src/agent/engine/context-compactor.ts'), 'utf8')
    // The retired count-based protection must not come back. Strip comments:
    // the retirement note next to nanoProtectedIds NAMES the dead symbols, and
    // a comment saying "retired" is not a re-introduction.
    const code = compactor.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
    expect(code).not.toContain('NANO_PROTECTION_WINDOW')
    expect(code).not.toContain('NANO_TIER_SIZES')
    expect(compactor).toContain('export function nanoProtectedIds')
  })
})
