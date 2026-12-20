import { describe, expect, it } from 'vitest'
import { collectLazyCandidates, type LazyCandidateSet } from '../src/renderer/src/agent/engine/lazy-candidates'
import {
  LAZY_CALL_TOOL_NAME,
  buildLazyCallTool,
  projectToolUseForWire,
  unwrapLazyCalls,
  validateArgsAgainstSchema,
} from '../src/renderer/src/agent/engine/lazy-call'
import { openaiAdapter } from '../src/renderer/src/llm/OpenAIAdapter'
import { anthropicAdapter } from '../src/renderer/src/llm/AnthropicAdapter'
import type { AgentMessage, ToolUseBlock } from '../src/renderer/src/types/agent'

/**
 * `call` 的两端（PLAN-lazy-tool-call §5.3 / §5.4 / C6）。
 *
 * 模型只看得到 `call`，引擎只看得到内层工具；包装只存在于线上边界的两处——
 * 入站拆包（执行器按内层名派发）与出站回包（历史按模型当初发出的形态重放）。
 * 这里钉的是这两处的纯逻辑；执行流的接线（换块对象、合成拒绝、混批）钉在
 * execution-flow.test.ts，tools 数组的形状钉在 toolset-stability.test.ts。
 */

const GIT_SCHEMA = {
  type: 'object',
  properties: { repo_path: { type: 'string', description: 'repo' }, verbose: { type: 'boolean' }, mode: { type: 'string', enum: ['short', 'long'] }, paths: { type: 'array', items: { type: 'string' } } },
  required: ['repo_path'],
}

function candidateSet(): LazyCandidateSet {
  return collectLazyCandidates({
    enabledTools: [
      { definition: { name: 'git_status', availability: 'gated', category: 'git', description: 'git status', input_schema: GIT_SCHEMA, instructions: '## git_status' } as never },
      { definition: { name: 'read', availability: 'always', category: 'file', description: 'read', input_schema: { type: 'object' }, instructions: '' } as never },
    ],
    mcpServers: [{ id: 'srv', name: 'Srv', status: 'connected', tools: [{ name: 'mcp_one', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } }] }],
  })
}

function call(id: string, input: Record<string, unknown>): ToolUseBlock {
  return { type: 'tool_use', id, name: LAZY_CALL_TOOL_NAME, input, status: 'pending' }
}

describe('validateArgsAgainstSchema — what it catches, and what it refuses to guess at', () => {
  it('required keys, top-level types, enums and array item types', () => {
    expect(validateArgsAgainstSchema({ verbose: 'yes' }, GIT_SCHEMA)).toEqual([
      'missing required `repo_path`',
      '`verbose` must be boolean',
    ])
    expect(validateArgsAgainstSchema({ repo_path: '.', mode: 'huge' }, GIT_SCHEMA)).toEqual(['`mode` must be one of short | long'])
    expect(validateArgsAgainstSchema({ repo_path: '.', paths: ['a', 3] }, GIT_SCHEMA)).toEqual(['`paths` items must be string'])
    expect(validateArgsAgainstSchema({ repo_path: '.', paths: ['a'], mode: 'short', verbose: false }, GIT_SCHEMA)).toEqual([])
  })

  it('integer is stricter than number; null is not "missing"', () => {
    const schema = { type: 'object', properties: { n: { type: 'integer' }, s: { type: ['string', 'null'] } }, required: ['s'] }
    expect(validateArgsAgainstSchema({ n: 1.5, s: null }, schema)).toEqual(['`n` must be integer'])
    expect(validateArgsAgainstSchema({ s: 'x' }, schema)).toEqual([])
  })

  it('anything it does not model passes — a lazy validator, never a false rejection', () => {
    expect(validateArgsAgainstSchema({ a: 1 }, undefined)).toEqual([])
    expect(validateArgsAgainstSchema({ a: 1 }, { oneOf: [{ type: 'object' }, { type: 'array' }] })).toEqual([])
    expect(validateArgsAgainstSchema({ a: { b: 5 } }, { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } } } } })).toEqual([])
    // Extra keys are not rejected: built-in schemas do not close them.
    expect(validateArgsAgainstSchema({ repo_path: '.', extra: true }, GIT_SCHEMA)).toEqual([])
  })
})

describe('unwrapLazyCalls — ingest', () => {
  const set = candidateSet()

  it('a batch without `call` blocks comes back untouched, same objects, same order', () => {
    const read: ToolUseBlock = { type: 'tool_use', id: 'a', name: 'read', input: {} }
    const git: ToolUseBlock = { type: 'tool_use', id: 'b', name: 'git_status', input: { repo_path: '.' } }
    const out = unwrapLazyCalls([read, git], set)
    expect(out).toEqual([{ block: read }, { block: git }])
    expect(out[0]!.block).toBe(read)
  })

  it('an accepted call becomes the inner tool: same id, inner name + input, via + rawInput kept', () => {
    const raw = { name: 'git_status', arguments: { repo_path: '.' }, note: 'extra key the model added' }
    const [outcome] = unwrapLazyCalls([call('t1', raw)], set)
    expect(outcome!.error).toBeUndefined()
    const inner = outcome!.inner!
    expect(inner.id).toBe('t1')
    expect(inner.name).toBe('git_status')
    expect(inner.input).toEqual({ repo_path: '.' })
    expect(inner.via).toBe('call')
    expect(inner.rawInput).toBe(raw) // the very object the stream parsed
    expect(inner).not.toBe(outcome!.block)
  })

  it('a lazily-reached MCP tool unwraps the same way', () => {
    const [outcome] = unwrapLazyCalls([call('t1', { name: 'mcp_one', arguments: { q: 'x' } })], set)
    expect(outcome!.inner!.name).toBe('mcp_one')
    expect(outcome!.error).toBeUndefined()
  })

  it('an unknown name is rejected and the rejection lists what IS reachable', () => {
    const [outcome] = unwrapLazyCalls([call('t1', { name: 'git_rebase', arguments: {} })], set)
    expect(outcome!.inner).toBeUndefined()
    expect(outcome!.error).toContain('call("git_rebase") was rejected: that tool is not available in this session.')
    expect(outcome!.error).toContain('git: git_status')
    expect(outcome!.error).toContain('srv: mcp_one')
    expect(outcome!.error).toContain('Load a tool\'s schema with pick_tool')
  })

  it('a DIRECT tool named through `call` is told to call it directly — not sent hunting', () => {
    const [outcome] = unwrapLazyCalls([call('t1', { name: 'read', arguments: { file_path: '/x' } })], set)
    expect(outcome!.inner).toBeUndefined()
    expect(outcome!.error).toContain('that tool is in your tool list — call it directly, not through `call`')
  })

  it('wrong arguments come back with the schema (no "help before call" gate — a wrong call still teaches)', () => {
    const [outcome] = unwrapLazyCalls([call('t1', { name: 'git_status', arguments: { verbose: 'yes' } })], set)
    expect(outcome!.inner).toBeUndefined()
    expect(outcome!.error).toContain('call("git_status") was rejected — missing required `repo_path`; `verbose` must be boolean.')
    expect(outcome!.error).toContain(`Schema: ${JSON.stringify(GIT_SCHEMA)}`)
  })

  it('`arguments` must be an object — a string is forgiven when it parses, rejected otherwise', () => {
    const parsed = unwrapLazyCalls([call('t1', { name: 'git_status', arguments: '{"repo_path":"."}' })], set)[0]!
    expect(parsed.inner!.input).toEqual({ repo_path: '.' })
    const broken = unwrapLazyCalls([call('t2', { name: 'git_status', arguments: '{not json' })], set)[0]!
    expect(broken.error).toContain('`arguments` must be an object')
    expect(broken.error).toContain('Schema: ')
    const array = unwrapLazyCalls([call('t3', { name: 'git_status', arguments: ['.'] })], set)[0]!
    expect(array.inner).toBeUndefined()
  })

  it('no candidate set = nothing is callable — a call is rejected, never guessed', () => {
    const [outcome] = unwrapLazyCalls([call('t1', { name: 'git_status', arguments: { repo_path: '.' } })], null)
    expect(outcome!.inner).toBeUndefined()
    expect(outcome!.error).toContain('no lazy tools are available')
  })

  it('the whitelist is the permission: what the candidate set cut away, `call` cannot reach', () => {
    // The explore preset keeps office_read but not git — the same single source.
    const explore = collectLazyCandidates({
      enabledTools: [
        { definition: { name: 'git_status', availability: 'gated', category: 'git', description: 'd', input_schema: GIT_SCHEMA, instructions: '' } as never },
        { definition: { name: 'office_read', availability: 'gated', category: 'office', description: 'd', input_schema: { type: 'object', required: ['file_path'], properties: { file_path: { type: 'string' } } }, instructions: '' } as never },
        { definition: { name: 'read', availability: 'always', category: 'file', description: 'd', input_schema: { type: 'object' }, instructions: '' } as never },
      ],
      mcpServers: [{ id: 'srv', name: 'Srv', status: 'connected', tools: [{ name: 'mcp_one' }] }],
      allowedToolsSet: new Set(['read', 'office_read']),
      mcpDiscovery: false,
    })
    const [git, office, mcp] = unwrapLazyCalls([
      call('a', { name: 'git_status', arguments: { repo_path: '.' } }),
      call('b', { name: 'office_read', arguments: { file_path: '/a.docx' } }),
      call('c', { name: 'mcp_one', arguments: {} }),
    ], explore)
    expect(git!.error).toContain('not available')
    expect(office!.inner!.name).toBe('office_read')
    expect(mcp!.error).toContain('not available')
  })

  it('a malformed wrapper (no name, non-object input) is rejected, not thrown', () => {
    const [noName] = unwrapLazyCalls([{ type: 'tool_use', id: 't1', name: 'call', input: { arguments: {} } }], set)
    expect(noName!.error).toContain('was rejected')
    const [badInput] = unwrapLazyCalls([{ type: 'tool_use', id: 't2', name: 'call' } as ToolUseBlock], set)
    expect(badInput!.error).toContain('was rejected')
  })
})

describe('projectToolUseForWire — outbound (C6)', () => {
  const names = new Set(['git_status', 'mcp_one'])

  it('a via:call block replays its ORIGINAL wrapper input — not a re-serialization of the inner input', () => {
    const raw = { arguments: { repo_path: '.' }, name: 'git_status' } // the model wrote arguments first
    const block: ToolUseBlock = { type: 'tool_use', id: 't1', name: 'git_status', input: { repo_path: '.' }, via: 'call', rawInput: raw }
    const wire = projectToolUseForWire(block, names)
    expect(wire.name).toBe('call')
    expect(wire.input).toBe(raw)
    // Even after an executor rewrote the inner input, the wire is what the model wrote.
    block.input = { repo_path: '/elsewhere', normalized: true }
    expect(projectToolUseForWire(block, names).input).toBe(raw)
  })

  it('a native block of a tool that is lazy in THIS session is wrapped (history written before the flip)', () => {
    const wire = projectToolUseForWire({ type: 'tool_use', id: 't1', name: 'git_status', input: { repo_path: '.' } }, names)
    expect(wire).toEqual({ name: 'call', input: { name: 'git_status', arguments: { repo_path: '.' } } })
  })

  it('everything else is untouched — direct tools, unknown names, a rejected `call` block, no set', () => {
    const read = { type: 'tool_use', id: 'a', name: 'read', input: { file_path: '/x' } } as ToolUseBlock
    expect(projectToolUseForWire(read, names)).toEqual({ name: 'read', input: read.input })
    const rejected = call('b', { name: 'nope', arguments: {} })
    expect(projectToolUseForWire(rejected, names)).toEqual({ name: 'call', input: rejected.input })
    const native = { type: 'tool_use', id: 'c', name: 'git_status', input: { repo_path: '.' } } as ToolUseBlock
    expect(projectToolUseForWire(native).name).toBe('git_status') // no set → no projection (one-shot callers)
    expect(projectToolUseForWire(read, new Set()).name).toBe('read')
  })

  it('a via:call block without rawInput (a stripped persistence copy) still replays as the wrapper', () => {
    const wire = projectToolUseForWire({ type: 'tool_use', id: 't1', name: 'git_status', input: { repo_path: '.' }, via: 'call' }, names)
    expect(wire).toEqual({ name: 'call', input: { name: 'git_status', arguments: { repo_path: '.' } } })
  })
})

describe('the adapters put the wrapper on the wire', () => {
  const names = new Set(['git_status'])
  const raw = { name: 'git_status', arguments: { repo_path: '.' } }
  const inner: ToolUseBlock = { type: 'tool_use', id: 't1', name: 'git_status', input: { repo_path: '.' }, via: 'call', rawInput: raw, status: 'completed' }
  const history: AgentMessage[] = [
    { id: 'm1', role: 'assistant', createdAt: '2026-12-20T00:00:00.000Z', contentBlocks: [inner] },
    { id: 'm2', role: 'user', createdAt: '2026-12-20T00:00:00.000Z', contentBlocks: [{ type: 'tool_result', tool_use_id: 't1', tool_result_id: 'r1', content: 'ok' }] },
  ]

  it('OpenAI: tool_calls[].function is `call` with the wrapper as its arguments string — byte-stable across requests', () => {
    const { apiMessages } = openaiAdapter.buildMessages(history, '', names)
    const fn = (apiMessages[0] as { tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> }).tool_calls[0]!
    expect(fn.id).toBe('t1')
    expect(fn.function.name).toBe('call')
    expect(fn.function.arguments).toBe('{"name":"git_status","arguments":{"repo_path":"."}}')
    expect(JSON.parse(fn.function.arguments)).toEqual(raw)
    // The next request serialises the same bytes.
    expect(openaiAdapter.buildMessages(history, '', names).apiMessages).toEqual(apiMessages)
    // …and the pair with the result survives by id.
    expect((apiMessages[1] as { role: string; tool_call_id: string }).tool_call_id).toBe('t1')
  })

  it('Anthropic: the tool_use block is `call` with the wrapper as its input object', () => {
    const { apiMessages } = anthropicAdapter.buildMessages(history, '', names)
    const block = (apiMessages[0] as { content: Array<Record<string, unknown>> }).content[0]!
    expect(block).toEqual({ type: 'tool_use', id: 't1', name: 'call', input: raw })
  })

  it('without the set the adapters are pass-through — one-shot callers and lazy-free sessions are unaffected', () => {
    const direct: AgentMessage[] = [
      { id: 'm1', role: 'assistant', createdAt: '2026-12-20T00:00:00.000Z', contentBlocks: [{ type: 'tool_use', id: 't1', name: 'read', input: { file_path: '/x' } }] },
      { id: 'm2', role: 'user', createdAt: '2026-12-20T00:00:00.000Z', contentBlocks: [{ type: 'tool_result', tool_use_id: 't1', tool_result_id: 'r1', content: 'ok' }] },
    ]
    const fn = (openaiAdapter.buildMessages(direct, '').apiMessages[0] as { tool_calls: Array<{ function: { name: string; arguments: string } }> }).tool_calls[0]!
    expect(fn.function).toEqual({ name: 'read', arguments: '{"file_path":"/x"}' })
    const block = (anthropicAdapter.buildMessages(direct, '').apiMessages[0] as { content: Array<Record<string, unknown>> }).content[0]!
    expect(block).toEqual({ type: 'tool_use', id: 't1', name: 'read', input: { file_path: '/x' } })
  })
})

describe('buildLazyCallTool', () => {
  it('is the small, closed contract: two required fields, no manual, outside the registry', () => {
    const tool = buildLazyCallTool()
    expect(tool.name).toBe('call')
    expect(tool.input_schema.required).toEqual(['name', 'arguments'])
    expect(Object.keys(tool.input_schema.properties)).toEqual(['name', 'arguments'])
    expect(tool.instructions).toBe('')
    expect(tool).not.toHaveProperty('availability')
    // Short on purpose: it sits in every request of every session with lazy tools.
    expect(tool.description.length).toBeLessThan(400)
    expect(tool.description).toContain('pick_tool')
  })
})
