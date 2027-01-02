import { describe, expect, it } from 'vitest'
import { collectLazyCandidates, lazyMcpOwnerMap, sessionDiscoversMcp, type LazyMcpServer } from '../src/renderer/src/agent/engine/lazy-candidates'
import { BUILT_IN_TOOLS } from '../src/renderer/src/tools/built-in-tools'
import { PAGE_SESSION_ALLOWED_TOOLS } from '../src/shared/agent-protocol/page-tools'
import type { ToolDefinition } from '../src/renderer/src/tools/types'

/**
 * 懒加载候选单源（PLAN-lazy-tool-call 波次 0）。
 *
 * pick_tool（help）与 call（执行）共用这一份：help 列不出的，call 也调不到。
 * 这里钉的是每一条权限面各自的效果——它们叠加在同一个函数上，任何一条
 * 漏了都是一个绕过口子。
 */

const def = (name: string, availability: ToolDefinition['availability'] = 'gated', category = 'git'): { definition: ToolDefinition } => ({
  definition: {
    name,
    availability,
    category,
    description: `${name} description`,
    input_schema: { type: 'object', properties: {} },
    instructions: '',
  } as ToolDefinition,
})

const server = (id: string, tools: string[], status = 'connected'): LazyMcpServer => ({
  id,
  name: id.toUpperCase(),
  status,
  tools: tools.map(name => ({ name, description: `${name} desc`, inputSchema: { type: 'object' } })),
})

describe('collectLazyCandidates — built-ins', () => {
  it('yields gated built-ins only; always-on tools never become candidates', () => {
    const set = collectLazyCandidates({ enabledTools: [def('read', 'always', 'file'), def('git_status'), def('office_read', 'gated', 'office')], mcpServers: [] })
    expect(set.builtin.map(c => c.name)).toEqual(['git_status', 'office_read'])
    expect(set.byName.has('read')).toBe(false)
  })

  it('groups by category and stamps the builtin:<category> pseudo-server id', () => {
    const set = collectLazyCandidates({ enabledTools: [def('git_status'), def('git_diff'), def('office_read', 'gated', 'office')], mcpServers: [] })
    expect([...set.byCategory.keys()]).toEqual(['git', 'office'])
    expect(set.byCategory.get('git')!.map(c => c.name)).toEqual(['git_status', 'git_diff'])
    expect(set.byName.get('office_read')!.serverId).toBe('builtin:office')
  })

  it('carries the manual and schema the help result needs', () => {
    const withManual = def('office_edit')
    withManual.definition.instructions = '## office_edit\n\nmanual body'
    const set = collectLazyCandidates({ enabledTools: [withManual], mcpServers: [] })
    expect(set.builtin[0]!.instructions).toContain('manual body')
    expect(set.builtin[0]!.inputSchema).toEqual({ type: 'object', properties: {} })
  })

  it('a spawned sub-agent keeps the plan/delegation trio in the shared table', () => {
    // M1 shared prefix: the schema/table is byte-identical across roles; the
    // boundary is execution-time capabilityRejection, not source filtering.
    const enabledTools = [def('git_status'), def('create_plan', 'gated', 'plan'), def('spawn_agent', 'gated', 'plan'), def('advance_plan', 'gated', 'plan')]
    const top = collectLazyCandidates({ enabledTools, mcpServers: [] })
    const spawned = collectLazyCandidates({ enabledTools, mcpServers: [], spawnedToolset: true })
    expect(top.builtin.map(c => c.name)).toEqual(['git_status', 'create_plan', 'spawn_agent', 'advance_plan'])
    expect(spawned.builtin.map(c => c.name)).toEqual(['git_status', 'create_plan', 'spawn_agent', 'advance_plan'])
  })

  it('the tool whitelist is matched on the inner name — and an EMPTY whitelist means none', () => {
    const enabledTools = [def('git_status'), def('office_read', 'gated', 'office')]
    const unrestricted = collectLazyCandidates({ enabledTools, mcpServers: [] })
    const narrowed = collectLazyCandidates({ enabledTools, mcpServers: [], allowedToolsSet: new Set(['read', 'office_read']) })
    const empty = collectLazyCandidates({ enabledTools, mcpServers: [], allowedToolsSet: new Set() })
    expect(unrestricted.builtin.map(c => c.name)).toEqual(['git_status', 'office_read'])
    expect(narrowed.builtin.map(c => c.name)).toEqual(['office_read'])
    expect(empty.builtin).toEqual([])
  })
})

describe('collectLazyCandidates — MCP', () => {
  const servers = [server('a', ['t_a1', 't_a2']), server('b', ['t_b1']), server('c', ['t_c1'], 'connecting')]

  it('takes connected servers only, keeps server ownership, and exposes the owner map', () => {
    const set = collectLazyCandidates({ enabledTools: [], mcpServers: servers })
    expect(set.mcp.map(c => c.name)).toEqual(['t_a1', 't_a2', 't_b1'])
    expect(set.byServer.get('a')!.tools.map(c => c.name)).toEqual(['t_a1', 't_a2'])
    expect(set.byServer.has('c')).toBe(false)
    expect(lazyMcpOwnerMap(set)).toEqual(new Map([['t_a1', 'a'], ['t_a2', 'a'], ['t_b1', 'b']]))
  })

  it('the server whitelist: undefined = unrestricted, empty = none, names = only those', () => {
    const all = collectLazyCandidates({ enabledTools: [], mcpServers: servers })
    const none = collectLazyCandidates({ enabledTools: [], mcpServers: servers, allowedMcpServersSet: new Set() })
    const onlyA = collectLazyCandidates({ enabledTools: [], mcpServers: servers, allowedMcpServersSet: new Set(['a']) })
    expect(all.mcp).toHaveLength(3)
    expect(none.mcp).toEqual([])
    expect(onlyA.mcp.map(c => c.serverId)).toEqual(['a', 'a'])
  })

  it('a pinned toolset (mcpDiscovery=false) discovers no MCP at all', () => {
    const set = collectLazyCandidates({ enabledTools: [def('git_status')], mcpServers: servers, mcpDiscovery: false })
    expect(set.mcp).toEqual([])
    expect(set.byServer.size).toBe(0)
    expect(set.builtin.map(c => c.name)).toEqual(['git_status']) // built-ins are unaffected
  })

  it('a built-in name is never shadowed: an MCP tool reusing it is not a candidate', () => {
    const clash = [server('x', ['read', 'git_status', 'fresh'])]
    const set = collectLazyCandidates({ enabledTools: [def('read', 'always', 'file'), def('git_status')], mcpServers: clash })
    expect(set.mcp.map(c => c.name)).toEqual(['fresh'])
    expect(set.byName.has('read')).toBe(false) // always-on: not a candidate, and the MCP `read` did not take its place
    expect(set.byName.get('git_status')!.kind).toBe('builtin')
    expect(lazyMcpOwnerMap(set).has('read')).toBe(false)
  })

  it('an MCP name collision keeps the first server (collection rule)', () => {
    const set = collectLazyCandidates({ enabledTools: [], mcpServers: [server('first', ['dup']), server('second', ['dup'])] })
    expect(set.mcp).toHaveLength(1)
    expect(set.byName.get('dup')!.serverId).toBe('first')
    expect(set.byServer.get('second')!.tools).toEqual([])
  })
})

describe('collectLazyCandidates — the surfaces combine', () => {
  it('explore preset: whitelist ∩ lazy is exactly what an explore sub-agent may reach', () => {
    // EXPLORE_TOOLSET carries office_read / office_inspect — both gated built-ins.
    const enabledTools = BUILT_IN_TOOLS.map(definition => ({ definition }))
    const set = collectLazyCandidates({
      enabledTools,
      mcpServers: [server('w', ['update_object', 'create_text'])],
      spawnedToolset: true,
      allowedToolsSet: new Set(['search', 'find', 'read', 'list_dir', 'office_read', 'office_inspect', 'recall']),
      mcpDiscovery: false,
    })
    expect(set.builtin.map(c => c.name).sort()).toEqual(['office_inspect', 'office_read'])
    expect(set.mcp).toEqual([])
  })

  it('extension session: whitelisted lazy reads and office_edit/office_export pass, MCP passes by server whitelist', () => {
    const enabledTools = BUILT_IN_TOOLS.map(definition => ({ definition }))
    const set = collectLazyCandidates({
      enabledTools,
      mcpServers: [server('ok', ['t_ok']), server('nope', ['t_nope'])],
      allowedToolsSet: new Set(PAGE_SESSION_ALLOWED_TOOLS),
      allowedMcpServersSet: new Set(['ok']),
    })
    const names = set.builtin.map(c => c.name).sort()
    expect(names).toEqual([
      'git_diff', 'git_log', 'git_status', 'git_worktree_list', 'ocr',
      'office_edit', 'office_export', 'office_inspect', 'office_read', 'office_search', 'webfetch',
    ])
    expect(set.mcp.map(c => c.name)).toEqual(['t_ok'])
    // recall stays always-on: not a candidate; write/edit are also always-on
    // and never candidates, while excluded write tools stay out.
    expect(set.byName.has('write')).toBe(false)
    expect(set.byName.has('edit')).toBe(false)
    expect(set.byName.has('recall')).toBe(false)
    expect(set.byName.has('git_worktree_list')).toBe(true)
    expect(set.byName.has('git_commit')).toBe(false)
    // memory_save is lazy but outside this session's whitelist — the single source cut it.
    expect(set.byName.has('memory_save')).toBe(false)
  })
})

describe('sessionDiscoversMcp — ONE rule for the collection and pick_tool', () => {
  const decides = (pinnedPrompt: boolean, tools: boolean, servers: boolean): boolean =>
    sessionDiscoversMcp({ pinnedPrompt, hasToolWhitelist: tools, hasServerWhitelist: servers })

  it('no tool whitelist → discover: a plain session and a plain spawned sub-agent inherit the connectors', () => {
    expect(decides(false, false, false)).toBe(true)
    expect(decides(true, false, false)).toBe(true)
    expect(decides(true, false, true)).toBe(true)
  })

  it('tool whitelist + pinned prompt → none: explore sub-agent, tool studio (toolset pinned wholesale)', () => {
    expect(decides(true, true, false)).toBe(false)
    expect(decides(true, true, true)).toBe(false)
  })

  it('tool whitelist + server whitelist → the named servers only (an expert\'s 可用连接器)', () => {
    expect(decides(false, true, true)).toBe(true)
  })

  it('tool whitelist ALONE → none: the extension session must not reach MCP through the injected door', () => {
    // Before the lazy door this case discovered servers and merely could not
    // call them (pick_tool sat outside its whitelist). With pick_tool + call
    // auto-injected, this flag is what keeps MCP out.
    expect(decides(false, true, false)).toBe(false)
  })
})
