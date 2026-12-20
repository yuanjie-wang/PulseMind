import { describe, expect, it, vi } from 'vitest'
import { ToolExecutor } from '../src/renderer/src/agent/tool-executors'
import { setHost } from '../src/renderer/src/agent/host'
import type { PulseHost } from '../src/renderer/src/agent/host/types'
import type { ToolUseBlock } from '../src/renderer/src/types/agent'

/** tool_result_search keyword/path/tool mode: when the model loses the exact
 *  uuid after compaction it can still locate archived results in the current
 *  conversation, then fetch full content by the returned ids. */

function makeHarness(rows: Array<{ ref_id: string; tool_name: string | null; is_error: number; content: string }>) {
  const results: Array<{ id: string; content: string; isError: boolean }> = []
  const searchToolResults = vi.fn(async (_conversationId: string, _filters: Record<string, unknown>) => rows)
  setHost({ searchToolResults } as unknown as PulseHost)
  const executor = new ToolExecutor(
    { apiKey: 'k', baseURL: 'https://x', model: 'm', maxTokens: 10, adapter: {} as never, conversationId: 'c1' } as never,
    new Map(),
    {} as never,
    {} as never,
    (id: string, content: string, isError: boolean) => { results.push({ id, content, isError }) },
    () => {},
  )
  const call = (input: Record<string, unknown>) =>
    ({ type: 'tool_use', id: 't1', name: 'tool_result_search', input, status: 'pending' }) as unknown as ToolUseBlock
  return { executor, searchToolResults, results, call }
}

describe('tool_result_search: keyword / path / tool lookup', () => {
  it('searches archived results scoped to the conversation and returns ids for full fetch', async () => {
    const { executor, searchToolResults, results, call } = makeHarness([
      { ref_id: 'arch-1', tool_name: 'read', is_error: 0, content: 'function compute() {\n  return 42\n}' },
    ])
    await executor.execOtherTool(call({ query: 'compute', path: 'src', tool: 'read', limit: 5 }))
    expect(searchToolResults).toHaveBeenCalledWith('c1', { query: 'compute', path: 'src', tool: 'read', limit: 5 })
    expect(results[0].isError).toBe(false)
    expect(results[0].content).toContain('Matched 1 archived tool result(s)')
    expect(results[0].content).toContain('arch-1')
    expect(results[0].content).toContain('function compute() { return 42 }')
  })

  it('marks error archives in the match list', async () => {
    const { executor, results, call } = makeHarness([
      { ref_id: 'arch-err', tool_name: 'exec', is_error: 1, content: 'ENOENT: no such file' },
    ])
    await executor.execOtherTool(call({ path: 'missing.ts' }))
    expect(results[0].isError).toBe(false)
    expect(results[0].content).toContain('[archived error tool result · exec · arch-err]')
  })

  it('no match is an honest success explaining the current-session scope', async () => {
    const { executor, results, call } = makeHarness([])
    await executor.execOtherTool(call({ query: 'nothing' }))
    expect(results[0].isError).toBe(false)
    expect(results[0].content).toContain('CURRENT session only')
  })

  it('neither ids nor any filter is an error', async () => {
    const { executor, results, call, searchToolResults } = makeHarness([])
    await executor.execOtherTool(call({}))
    expect(searchToolResults).not.toHaveBeenCalled()
    expect(results[0].isError).toBe(true)
    expect(results[0].content).toContain('query / path / tool')
  })

  it('search failure surfaces as an error result', async () => {
    const { executor, results, call } = makeHarness([])
    const failing = vi.fn(async () => { throw new Error('db locked') })
    setHost({ searchToolResults: failing } as unknown as PulseHost)
    await executor.execOtherTool(call({ query: 'x' }))
    expect(results[0].isError).toBe(true)
    expect(results[0].content).toContain('db locked')
  })
})
