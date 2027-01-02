import { readFileSync } from 'node:fs'
import { describe, expect, it, beforeEach } from 'vitest'
import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { setHost } from '../src/renderer/src/agent/host'
import { ToolManager } from '../src/renderer/src/tools/ToolManager'
import { BUILT_IN_TOOLS } from '../src/renderer/src/tools/built-in-tools'
import { PAGE_SESSION_ALLOWED_TOOLS } from '../src/shared/agent-protocol/page-tools'
import type { ToolManager as ToolManagerType } from '../src/renderer/src/tools/ToolManager'
import { collectLazyCandidates, type LazyCandidateSet, type LazyMcpServer } from '../src/renderer/src/agent/engine/lazy-candidates'
import { collectEnabledTools, buildToolProtocols, lazyIndexRows } from '../src/renderer/src/agent/engine/tool-collection'
import type { ToolCollectionDeps } from '../src/renderer/src/agent/engine/tool-collection'
import type { AgentEngineOptions } from '../src/renderer/src/agent/AgentEngine'

/**
 * 懒加载与主干（PLAN-lazy-tool-call，2026-12-20；前史是 2026-09-26 的两轮裁定）。
 *
 * tools 数组是【会话常量】（约束 C1）：懒加载工具（gated 内建 + 全部 MCP）的
 * schema 永远不进数组——help 过、选中过、对话里出现过关键词，都不进。模型经
 * 一扇门够到它们：`pick_tool`（索引行挂在它的 description 上，结果带 schema 与
 * 手册）+ `call`（入站拆包成内层工具）。本文件钉的是形状：
 *   1. 任意「激活」状态下 tools 数组与 Tool Protocols 逐字节相同；
 *   2. 关键词触发确已退役（`triggers` 字段与扫描水位线都不复存在）；
 *   3. 受限会话（白名单 ∩ 懒加载非空）自动拿到 pick_tool + call，候选限于交集；
 *      白名单里没有懒加载工具的会话不多出这扇门。
 * 拆包/回包本身的行为钉在 lazy-call.test.ts。
 */

const GATED_NAMES = BUILT_IN_TOOLS.filter((t) => t.availability === 'gated').map((t) => t.name)

function makeMockHost(): PulseHost {
  const noop = () => Promise.resolve([] as unknown[])
  return {
    onApiStreamChunk: () => () => {},
    onApiStreamError: () => () => {},
    onApiStreamDone: () => () => {},
    onApiStreamRetry: () => () => {},
    onTerminalOutput: () => () => {},
    onTerminalExit: () => () => {},
    onTerminalError: () => () => {},
    onMcpServersChanged: () => () => {},
    onSkillsChanged: () => () => {},
    mcpListServers: noop,
    expertList: noop,
    getSkillPreferences: () => Promise.resolve({}),
    getSettings: () => Promise.resolve({ locale: 'zh' }),
    saveConversation: noop,
    appendConversationMessages: noop,
  } as unknown as PulseHost
}

/** A host whose MCP list holds the given servers. `mcpListServers` is the
 *  only call collectEnabledTools makes through the host for this. */
function hostWithServers(servers: LazyMcpServer[]): PulseHost {
  const base = makeMockHost() as unknown as Record<string, unknown>
  return { ...base, mcpListServers: () => Promise.resolve(servers) } as unknown as PulseHost
}

beforeEach(() => {
  setHost(makeMockHost())
})

function fullToolManager(): ToolManagerType {
  // 生产里 tool_preferences 表的缺省 = 全部内建（DEFAULT_ENABLED_TOOLS）。
  const tm = new ToolManager() as ToolManagerType
  tm.applyPreferences({ enabledTools: BUILT_IN_TOOLS.map((t) => t.name) })
  return tm
}

function deps(patch: Partial<ToolCollectionDeps> = {}): ToolCollectionDeps {
  return {
    mcpToolOwner: new Map(),
    selectedBuiltinTools: [],
    selectedMcpTools: [],
    opts: { toolManager: fullToolManager(), skillManager: undefined } as unknown as AgentEngineOptions,
    ...patch,
  }
}

const namesOf = (tools: Array<{ name: string }>): string[] => tools.map((t) => t.name)
/** The whole tools block as the wire would serialise it — one byte of
 *  difference anywhere is a cold prefix for the provider. */
const wireOf = (tools: unknown[]): string => JSON.stringify(tools)

const toolsOfPick = (tools: Array<{ name: string; description: string }>): { description: string } => tools.find((t) => t.name === 'pick_tool')!

const GIT_ROW = '| tools(7): git_status, git_diff, git_log, git_commit, git_restore, git_worktree_list, git_worktree_add'

describe('lazy built-ins never enter the tools array', () => {
  it('dormant: the gated names are absent, the door (pick_tool + call) is present', async () => {
    const names = namesOf(await collectEnabledTools(deps(), fullToolManager()))
    expect(names).toContain('read')
    expect(names).toContain('pick_tool')
    expect(names).toContain('call')
    for (const gated of GATED_NAMES) expect(names).not.toContain(gated)
  })

  it('help loaded this conversation (selectedBuiltinTools) changes NOTHING in the tools block', async () => {
    const tm = fullToolManager()
    const loaded = await collectEnabledTools(deps({ selectedBuiltinTools: [...GATED_NAMES] }), tm)
    const dormant = await collectEnabledTools(deps(), tm)
    expect(wireOf(loaded)).toBe(wireOf(dormant))
  })

  it('MCP tools ride the same rule: selected or not, the array is byte-identical', async () => {
    setHost(hostWithServers([{
      id: 'srv_a', name: 'Alpha', status: 'connected',
      tools: [{ name: 'a_one', inputSchema: { type: 'object' } }, { name: 'a_two', inputSchema: { type: 'object' } }],
    }]))
    const tm = fullToolManager()
    const selected = deps({ selectedMcpTools: ['a_one'] })
    const picked = await collectEnabledTools(selected, tm)
    const plain = await collectEnabledTools(deps(), tm)
    expect(namesOf(picked)).not.toContain('a_one')
    expect(wireOf(picked)).toBe(wireOf(plain))
    // …while dispatch still knows the name is an MCP call:
    expect(selected.mcpToolOwner.get('a_one')).toBe('srv_a')
    const set = selected.lazyCandidates as LazyCandidateSet
    expect(set.mcp.map((c) => c.name)).toEqual(['a_one', 'a_two'])
    expect(set.byName.get('a_one')!.serverId).toBe('srv_a')
  })

  it('the trunk does not move when a server connects mid-conversation — only the index row does', async () => {
    const tm = fullToolManager()
    const before = await collectEnabledTools(deps(), tm)
    setHost(hostWithServers([{ id: 'srv_a', name: 'Alpha', status: 'connected', tools: [{ name: 'a_one' }] }]))
    const after = await collectEnabledTools(deps(), tm)
    const door = (t: { name: string }): boolean => t.name !== 'pick_tool'
    // Every schema the model already had is byte-identical…
    expect(wireOf(after.filter(door))).toBe(wireOf(before.filter(door)))
    // …and the whole difference is exactly one index row.
    const pick = toolsOfPick(after).description.replace('\n- [srv_a] Alpha | tools(1): a_one', '')
    expect(pick).toBe(toolsOfPick(before).description)
    expect(before.at(-1)!.name).toBe('call') // `call` was already there for the built-in lazy set
  })
})

describe('the resident index (pick_tool.description)', () => {
  it('one row per lazy unit: category summary + names, server name + names', () => {
    const set = collectLazyCandidates({
      enabledTools: BUILT_IN_TOOLS.map((definition) => ({ definition })),
      mcpServers: [{ id: 'srv_a', name: 'Alpha', status: 'connected', tools: [{ name: 'a_one' }] }],
    })
    const rows = lazyIndexRows(set)
    expect(rows.some((r) => r.startsWith('- [builtin:git] Git operations: ') && r.endsWith(GIT_ROW))).toBe(true)
    expect(rows).toContain('- [srv_a] Alpha | tools(1): a_one')
    // The index lists exactly the candidates: one row per category that has
    // gated members, one per server that contributed — nothing else.
    const categories = [...set.byCategory.keys()]
    expect(rows.filter((r) => r.startsWith('- [builtin:'))).toHaveLength(categories.length)
    expect(rows).toHaveLength(categories.length + 1)
    // Every category with a gated member has its summary (no `${cat} (N tools)` fallback).
    expect(rows.filter((r) => r.startsWith('- [builtin:') && /\] \w+ \(\d+ tools\)/.test(r))).toEqual([])
    expect(categories.sort()).toEqual(['browser', 'file', 'git', 'memory', 'office', 'skills', 'web'])
    // The behavior-constraint tools carry their one line next to the name (§5.8).
    expect(rows.find((r) => r.startsWith('- [builtin:browser]'))).toContain('browser (only for login state, multi-step interaction or pixel judgment')
    expect(rows.find((r) => r.startsWith('- [builtin:memory]'))).toContain('memory_save (about the user only, never a task recap')
    expect(rows.find((r) => r.startsWith('- [builtin:file]'))).toContain('ocr (only when exact text, tables or coordinates matter')
    // …and nothing else grows a note. (render_ui 退役 2026-12-29 第二形态：正文
    // ```ui 围栏取代工具组卡，ui 分类随工具一并撤出索引。)
    expect(rows.join('\n').match(/ \(only | \(about /g)).toHaveLength(3)
  })

  it('rides the description and never the system prompt: protocols do not mention a lazy tool', async () => {
    setHost(hostWithServers([{ id: 'srv_a', name: 'Alpha', status: 'connected', tools: [{ name: 'a_one' }] }]))
    const tools = await collectEnabledTools(deps(), fullToolManager())
    const pick = tools.find((t) => t.name === 'pick_tool')!
    expect(pick.description).toContain('invoke it with `call`')
    expect(pick.description).toContain(GIT_ROW)
    expect(pick.description).toContain('- [srv_a] Alpha | tools(1): a_one')
    const protocols = buildToolProtocols(tools)
    expect(protocols).not.toContain('## git_status')
    expect(protocols).not.toContain('a_one')
    expect(protocols).not.toContain('srv_a')
  })

  it('rows carry no volatile field: no connection tag, no server summary, no connecting server', () => {
    const set = collectLazyCandidates({
      enabledTools: [],
      mcpServers: [
        { id: 'srv_a', name: 'Alpha', status: 'connected', summary: 'LLM summary that arrives late', tools: [{ name: 'a_one' }] },
        { id: 'srv_b', name: 'Beta', status: 'connecting', tools: [] },
      ],
    })
    const rows = lazyIndexRows(set).join('\n')
    expect(rows).toBe('- [srv_a] Alpha | tools(1): a_one')
  })
})

describe('restricted sessions get the door exactly when their whitelist keeps a lazy tool', () => {
  const explore = ['search', 'find', 'read', 'list_dir', 'office_read', 'office_inspect', 'recall']

  it('explore preset: pick_tool + call are injected, the lazy two stay out of the array', async () => {
    const base = deps().opts as object
    const d = deps({
      allowedToolsSet: new Set(explore),
      spawnSystemPrompt: 'explore',
      opts: { ...base, spawnedToolset: true } as unknown as AgentEngineOptions,
    })
    const tools = await collectEnabledTools(d, fullToolManager())
    const names = namesOf(tools)
    expect(names.slice(0, -2).sort()).toEqual(['find', 'list_dir', 'read', 'recall', 'search'])
    expect(names.slice(-2)).toEqual(['pick_tool', 'call']) // the door rides at the end, in this order
    // Candidates are cut to the intersection — the index row names exactly the two.
    const set = d.lazyCandidates as LazyCandidateSet
    expect(set.builtin.map((c) => c.name).sort()).toEqual(['office_inspect', 'office_read'])
    expect(set.mcp).toEqual([])
    const pick = tools.find((t) => t.name === 'pick_tool')!
    expect(pick.description).toContain('- [builtin:office] ')
    expect(pick.description).toContain('tools(2): office_inspect, office_read') // registry order, like every other row
    expect(pick.description).not.toContain('[builtin:git]')
  })

  it('extension session (whitelist alone): whitelisted lazy reads and office_edit/office_export are the candidates, and MCP is not discovered', async () => {
    setHost(hostWithServers([{ id: 'srv_a', name: 'Alpha', status: 'connected', tools: [{ name: 'a_one' }] }]))
    const whitelist = new Set(PAGE_SESSION_ALLOWED_TOOLS)
    const d = deps({ allowedToolsSet: whitelist }) // no spawn prompt, no server whitelist
    const tools = await collectEnabledTools(d, fullToolManager())
    expect(namesOf(tools).slice(-2)).toEqual(['pick_tool', 'call'])
    const set = d.lazyCandidates as LazyCandidateSet
    // Derived from the registry so the pin survives a tool turning lazy later.
    const expected = BUILT_IN_TOOLS.filter((t) => whitelist.has(t.name) && t.availability === 'gated').map((t) => t.name).sort()
    expect(set.builtin.map((c) => c.name).sort()).toEqual(expected)
    expect(expected).toContain('git_status')
    expect(expected).toEqual(expect.arrayContaining(['office_edit', 'office_export']))
    expect(set.builtin.some((c) => c.name === 'write' || c.name === 'edit')).toBe(false)
    expect(set.mcp).toEqual([])
    expect(d.mcpToolOwner.size).toBe(0)
  })

  it('a whitelist without lazy tools gets no door at all', async () => {
    const names = namesOf(await collectEnabledTools(deps({ allowedToolsSet: new Set(['read', 'exec']) }), fullToolManager()))
    expect([...names].sort()).toEqual(['exec', 'read'])
  })

  it('a whitelist that names pick_tool keeps the door and nothing outside the whitelist', async () => {
    const names = namesOf(await collectEnabledTools(deps({ allowedToolsSet: new Set(['read', 'pick_tool', 'git_status']) }), fullToolManager()))
    expect(names).toEqual(['read', 'pick_tool', 'call'])
  })
})

describe('the trunk: activation must not move the shared prefix', () => {
  it('Tool Protocols are byte-identical with and without activation (gated manuals excluded)', async () => {
    const activated = await collectEnabledTools(
      deps({ selectedBuiltinTools: GATED_NAMES }),
      fullToolManager(),
    )
    const dormant = await collectEnabledTools(deps(), fullToolManager())

    // 若 gated 手册进了 protocols，这两个串会在手册处不同 —— 主干就此断裂
    expect(buildToolProtocols(activated)).toBe(buildToolProtocols(dormant))
    expect(buildToolProtocols(activated).length).toBeGreaterThan(0) // 基础手册仍在
  })

  it('the exclusion is load-bearing: gated definitions really do carry manuals', () => {
    const docx = BUILT_IN_TOOLS.find((t) => t.name === 'office_edit')
    expect(docx?.instructions?.trim().length ?? 0).toBeGreaterThan(100)
  })

  it('two back-to-back dormant collections are deep-equal — the WHOLE definitions, not just names', async () => {
    const first = await collectEnabledTools(deps(), fullToolManager())
    const second = await collectEnabledTools(deps(), fullToolManager())
    expect(wireOf(second)).toBe(wireOf(first))
  })

  it('a spawned-agent whitelist still filters built-ins', async () => {
    const names = namesOf(await collectEnabledTools(
      deps({ allowedToolsSet: new Set(['read', 'exec']) }),
      fullToolManager(),
    ))
    expect(names).toContain('read')
    expect(names).not.toContain('git_status')
    expect(names).not.toContain('write')
  })
})

describe('source shape', () => {
  it('the lazy door is wired through the single candidate source; the keyword scan is gone', () => {
    const src = readFileSync('src/renderer/src/agent/engine/tool-collection.ts', 'utf-8')
    expect(src).toContain('collectLazyCandidates(')
    expect(src).toContain("availability !== 'gated'")
    expect(src).toContain('buildLazyCallTool()')
    expect(src).toContain('lazyIndexRows(')
    expect(src).toContain('lazyMcpOwnerMap(')
    // 关键词触发退役（第一批裁定 2）：扫描水位线与触发词读取都不复存在。
    for (const gone of ['.triggers', 'gatedScan', 'hitCategories', 'deps.messages']) expect(src).not.toContain(gone)
  })

  it('no tool definition carries trigger keywords any more — the field left the type', () => {
    for (const def of BUILT_IN_TOOLS) expect(def, def.name).not.toHaveProperty('triggers')
    const types = readFileSync('src/renderer/src/tools/types.ts', 'utf-8')
    expect(types).not.toContain('triggers?: string[]')
    // …and nothing in the agent layer scans user text for them.
    const engine = readFileSync('src/renderer/src/agent/AgentEngine.ts', 'utf-8')
    expect(engine).not.toContain('gatedScan')
    expect(engine).toContain('lazyCandidates')
  })
})

describe('recall 读直出、memory_save 写转懒加载（PLAN-recall-unification → PLAN-lazy-tool-call 第一批裁定 5）', () => {
  it('recall is always + memory; memory_save is gated + memory (both stay in the memory category)', () => {
    const recall = BUILT_IN_TOOLS.find((t) => t.name === 'recall')!
    const save = BUILT_IN_TOOLS.find((t) => t.name === 'memory_save')!
    expect(recall.availability).toBe('always')
    expect(save.availability).toBe('gated')
    expect(recall.category).toBe('memory')
    expect(save.category).toBe('memory')
    // 三旧检索工具确已退役（回归守卫）
    for (const retired of ['memory_search', 'conversation_search', 'knowledge_search']) {
      expect(BUILT_IN_TOOLS.find((t) => t.name === retired), retired).toBeUndefined()
    }
  })

  it('recall ships in the base toolset with its manual in the trunk; memory_save ships in neither', async () => {
    const tools = await collectEnabledTools(deps(), fullToolManager())
    const names = namesOf(tools)
    expect(names).toContain('recall')
    expect(names).not.toContain('memory_save')
    const protocols = buildToolProtocols(tools)
    expect(protocols).toContain('## recall')
    // 「only view」教学迁去了 schema description（2026-10-25 瘦身，schema 同请求
    // 在场）；手册侧钉 query 实操教学仍在主干。
    expect(protocols).toContain('2-4 char terms work')
    expect(protocols).not.toContain('## memory_save')
    // Its manual rides the help result instead, and its one constraint line
    // is default-visible on the index row.
    expect(BUILT_IN_TOOLS.find((t) => t.name === 'memory_save')!.instructions).toContain('at most 100 characters')
    expect(tools.find((t) => t.name === 'pick_tool')!.description).toContain('memory_save (about the user only, never a task recap')
  })

  it('the manual is byte-stable across activation states (it sits in the shared trunk)', async () => {
    const activated = await collectEnabledTools(deps({ selectedBuiltinTools: GATED_NAMES }), fullToolManager())
    const dormant = await collectEnabledTools(deps(), fullToolManager())
    expect(buildToolProtocols(activated)).toBe(buildToolProtocols(dormant))
  })
})

describe('context_compact is retired (user 2026-12-06)', () => {
  it('no longer ships in the built-in registry or the dormant toolset', async () => {
    expect(BUILT_IN_TOOLS.find((t) => t.name === 'context_compact')).toBeUndefined()
    const names = namesOf(await collectEnabledTools(deps(), fullToolManager()))
    expect(names).not.toContain('context_compact')
    const protocols = buildToolProtocols(await collectEnabledTools(deps(), fullToolManager()))
    expect(protocols).not.toContain('## context_compact')
  })

  it('tool_result_search stays direct (第二批裁定 ①) in the memory category; the only gated memory tool is memory_save', () => {
    const cat = (n: string): string | undefined => BUILT_IN_TOOLS.find((t) => t.name === n)?.category
    expect(cat('tool_result_search')).toBe('memory')
    expect(BUILT_IN_TOOLS.find((t) => t.name === 'tool_result_search')!.availability).toBe('always')
    const memoryGated = BUILT_IN_TOOLS.filter((t) => t.category === 'memory' && t.availability === 'gated').map((t) => t.name)
    expect(memoryGated).toEqual(['memory_save'])
  })

  it('the tail shape: `call` rides last, and it is the only non-registry entry', async () => {
    const tools = await collectEnabledTools(deps({ selectedBuiltinTools: ['git_status'] }), fullToolManager())
    expect(tools.at(-1)!.name).toBe('call')
    expect(BUILT_IN_TOOLS.some((t) => t.name === 'call')).toBe(false) // not a registry tool: never user-toggleable
    expect(tools.filter((t) => t.name === 'call')).toHaveLength(1)
  })
})
