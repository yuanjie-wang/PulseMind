import { describe, expect, it, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { setHost } from '../src/renderer/src/agent/host'
import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { buildSystemPrompt } from '../src/renderer/src/agent/system-prompt-builder'
import { ToolManager } from '../src/renderer/src/tools/ToolManager'
import { BUILT_IN_TOOLS } from '../src/renderer/src/tools/built-in-tools'
import { collectEnabledTools } from '../src/renderer/src/agent/engine/tool-collection'
import { capabilityRejection, EXPLORE_ALLOWED_TOOLS, MAIN_ONLY_TOOLS } from '../src/renderer/src/agent/engine/tool-policy'
import { AgentEngine } from '../src/renderer/src/agent/AgentEngine'
import { SkillManager } from '../src/renderer/src/skills/SkillManager'
import { activeSubAgentCount, resetSubAgentLimiter } from '../src/renderer/src/agent/engine/subagent-limiter'
import { execSpawnAgent } from '../src/renderer/src/agent/executors/spawn-tool'
import type { ToolUseBlock } from '../src/renderer/src/types/agent'
import type { ToolExecContext } from '../src/renderer/src/agent/executors/context'

/**
 * PLAN-subagent-unification M1 prefix/role contract:
 *  - main and sub-agent ship byte-identical systemPrompt + tool table (cache
 *    prefix), role differences live only in <session-state>;
 *  - the three delegation tools stay visible to the sub-agent schema but
 *    calling one fails with a reason and zero side effects.
 */

function makeHost(): PulseHost {
  const noop = () => Promise.resolve([] as unknown[])
  return {
    onApiStreamChunk: () => () => {}, onApiStreamError: () => () => {}, onApiStreamDone: () => () => {}, onApiStreamRetry: () => () => {},
    onTerminalOutput: () => () => {}, onTerminalExit: () => () => {}, onTerminalError: () => () => {},
    onMcpServersChanged: () => () => {}, onSkillsChanged: () => () => {},
    mcpListServers: noop, expertList: noop,
    getSkillPreferences: () => Promise.resolve({}),
    getSettings: () => Promise.resolve({}),
    readFile: async () => { throw new Error('ENOENT') },
    getFileStat: async () => null,
    getConversationPlan: async () => null,
    saveConversationPlan: async () => {},
  } as unknown as PulseHost
}

beforeEach(() => {
  resetSubAgentLimiter()
  setHost(makeHost())
})

const baseOpts = {
  apiKey: '', baseURL: 'https://example.invalid', model: 'test-model', maxTokens: 512,
  myName: '', soul: '', yourName: '', locale: 'zh' as const,
  conversationId: 'conv_prefix',
  workspaceDir: '/tmp/pm-prefix-ws',
  platformInfo: { platform: 'darwin', platformName: 'macOS', release: 'test', arch: 'arm64' },
  toolManager: new ToolManager(),
}

const fullToolManager = (): ToolManager => {
  const tm = new ToolManager()
  tm.applyPreferences({ enabledTools: BUILT_IN_TOOLS.map((t) => t.name) })
  return tm
}

const subSeed = {
  id: 'sub_seed',
  role: 'user' as const,
  contentBlocks: [{ type: 'text' as const, text: 'hello' }],
  createdAt: '2027-01-01T00:00:00.000Z',
}

describe('unified prefix contract — byte-identical S/T across main and sub-agent', () => {
  it('buildSystemPrompt yields the exact same systemPrompt bytes for main and sub-agent', async () => {
    const main = await buildSystemPrompt({ opts: { ...baseOpts, messages: [] } as never, messages: [], plan: null })
    const sub = await buildSystemPrompt({ opts: { ...baseOpts, sessionRole: 'subagent' } as never, messages: [], plan: null })
    expect(sub.systemPrompt).toBe(main.systemPrompt)
    expect(sub.systemPrompt).toContain('## Engineering Workflow')
    expect(sub.systemPrompt).not.toContain('## Agent Role')
  })

  it('role lives in <session-state> and the sub-agent block teaches the three forbidden tools', async () => {
    const main = await buildSystemPrompt({ opts: baseOpts as never, messages: [], plan: null })
    const sub = await buildSystemPrompt({ opts: { ...baseOpts, sessionRole: 'subagent' } as never, messages: [subSeed], plan: null })
    expect(main.stateBlock).toContain('You are the main agent')
    expect(sub.stateBlock).toContain('You are a sub-agent')
    expect(sub.stateBlock).toContain('cannot use spawn_agent / create_plan / advance_plan')
    expect(sub.stateBlock).toContain('tools stay in your list but calling them fails with no side effects')
    expect(sub.sessionContext).not.toBeNull()
    // Prefix bytes never carry the role line.
    expect(sub.systemPrompt).not.toContain(sub.stateBlock!.replace(/<\/?session-state>/g, '').trim())
  })

  it('the tool table is byte-identical and still visibly carries spawn_agent / create_plan / advance_plan', async () => {
    const mainDeps = {
      mcpToolOwner: new Map(), selectedBuiltinTools: [], selectedMcpTools: [],
      opts: { ...baseOpts, toolManager: fullToolManager() } as never,
    }
    const subDeps = {
      mcpToolOwner: new Map(), selectedBuiltinTools: [], selectedMcpTools: [],
      opts: { ...baseOpts, sessionRole: 'subagent', toolManager: fullToolManager() } as never,
    }
    const main = await collectEnabledTools(mainDeps, mainDeps.opts.toolManager)
    const sub = await collectEnabledTools(subDeps, subDeps.opts.toolManager)
    const wire = (t: (typeof main)[number]) => JSON.stringify({ name: t.name, description: t.description, input_schema: t.input_schema })
    expect(sub.map(wire)).toEqual(main.map(wire))
    const subNames = sub.map((t) => t.name)
    for (const name of MAIN_ONLY_TOOLS) expect(subNames).toContain(name)
    expect(subNames).toContain('create_sub_plan')
  })
})

describe('visible-but-refused delegation tools: reason + zero side effects', () => {
  it('capabilityRejection refuses all three for a sub-agent and explains why', () => {
    for (const name of MAIN_ONLY_TOOLS) {
      const reason = capabilityRejection(name, { sessionRole: 'subagent' })
      expect(reason).toContain(`${name} is not available to a sub-agent`)
      expect(reason).toContain('report back')
      expect(capabilityRejection(name, { sessionRole: 'main' })).toBeNull()
    }
  })

  it('execSpawnAgent on a sub-agent fails without touching spawnSubAgent', async () => {
    let spawned = 0
    const results: Array<{ content: string; isError: boolean }> = []
    const ex = {
      opts: { conversationId: 'conv_guard_prefix', sessionRole: 'subagent' },
      notify: () => {},
      addToolResult: (_id: string, content: string, isError: boolean) => { results.push({ content, isError }) },
      spawnSubAgent: () => { spawned++; throw new Error('must not spawn') },
    } as unknown as ToolExecContext
    const t = { id: 't1', type: 'tool_use', name: 'spawn_agent', input: { task: 'nested' }, status: 'pending' } as ToolUseBlock
    await execSpawnAgent(ex, t)
    expect(spawned).toBe(0)
    expect(t.exitCode).toBe(-1)
    expect(results).toHaveLength(1)
    expect(results[0].isError).toBe(true)
    expect(results[0].content).toContain('spawn_agent is not available to a sub-agent')
  })
})


describe('refused tools have zero side effects at the dispatch gate', () => {
  it('a sub-agent batch calling create_plan / advance_plan / create_sub_plan / spawn_agent mutates nothing', async () => {
    const engine = new AgentEngine({
      apiKey: '', baseURL: 'https://example.invalid', model: 'test-model', maxTokens: 512,
      myName: '', soul: '', yourName: '', adapter: {} as never,
      toolManager: new ToolManager(), skillManager: new SkillManager(),
      conversationId: 'conv_guard_zero', sessionRole: 'subagent',
    })
    let spawnCalls = 0
    engine.toolExecutor.spawnSubAgent = async () => {
      spawnCalls++
      throw new Error('must not spawn')
    }
    const existingPlan = {
      id: 'plan_existing', objective: 'keep me', version: 2, mode: 'delegated' as const, completed: false,
      nodes: [{ id: 'n1', description: 'node', status: 'pending' as const, dependsOn: [] }],
    }
    engine.planManager.plan = existingPlan
    engine.planScheduler.kick = () => false
    engine.continueLoopDetached = () => {}
    const beforePlan = JSON.stringify(engine.planManager.plan)

    const mk = (id: string, name: string, input: Record<string, unknown>): ToolUseBlock => ({
      type: 'tool_use', id, name, input, status: 'pending',
    })
    const blocks = [
      mk('tu_cp', 'create_plan', { objective: 'new plan', steps: [{ description: 'x' }] }),
      mk('tu_ap', 'advance_plan', { action: 'complete', node: 1 }),
      mk('tu_cs', 'create_sub_plan', { steps: [{ description: 'child' }] }),
      mk('tu_sa', 'spawn_agent', { task: 'nested' }),
    ]
    await engine.handleToolUseResponse(blocks)

    const results = engine.messages.flatMap((m) => m.contentBlocks)
      .filter((b) => b.type === 'tool_result') as Array<{ tool_use_id: string; content: string; is_error?: boolean }>
    expect(results.map((r) => r.tool_use_id).sort()).toEqual(['tu_ap', 'tu_cp', 'tu_cs', 'tu_sa'])
    expect(results.every((r) => r.is_error === true)).toBe(true)
    expect(results.find((r) => r.tool_use_id === 'tu_cp')?.content).toContain('create_plan is not available to a sub-agent')
    expect(results.find((r) => r.tool_use_id === 'tu_ap')?.content).toContain('advance_plan is not available to a sub-agent')
    expect(results.find((r) => r.tool_use_id === 'tu_cs')?.content).toContain('create_sub_plan is only available')
    expect(results.find((r) => r.tool_use_id === 'tu_sa')?.content).toContain('spawn_agent is not available to a sub-agent')

    // Zero side effects: plan untouched, no spawn, no slot consumed, no pending tool ids.
    expect(JSON.stringify(engine.planManager.plan)).toBe(beforePlan)
    expect(engine.planManager.plan?.id).toBe('plan_existing')
    expect(spawnCalls).toBe(0)
    expect(activeSubAgentCount('conv_guard_zero')).toBe(0)
    expect(engine.pendingToolIds.size).toBe(0)
  })

  it('explore policy allow-set is read-only and refuses every write/exec family by name', () => {
    // The allow-set is the single source: READ_TIER plus recall and lazy discovery.
    expect(EXPLORE_ALLOWED_TOOLS.has('read')).toBe(true)
    expect(EXPLORE_ALLOWED_TOOLS.has('search')).toBe(true)
    expect(EXPLORE_ALLOWED_TOOLS.has('office_read')).toBe(true)
    expect(EXPLORE_ALLOWED_TOOLS.has('recall')).toBe(true)
    const forbidden = [
      'write', 'edit', 'office_edit', 'office_export', 'exec', 'script', 'browser', 'install',
      'memory_save', 'page_click', 'page_execute_js', 'mcp__server__write', 'create_plan',
      'spawn_agent', 'advance_plan', 'todo_write', 'git_commit', 'webfetch',
    ]
    for (const name of forbidden) {
      expect(EXPLORE_ALLOWED_TOOLS.has(name), `${name} must not be in explore allow-set`).toBe(false)
      const reason = capabilityRejection(name, { policy: { explore: true } })
      expect(reason).toBeTruthy()
      expect(reason).toContain('Explore mode is read-only')
    }
    expect(capabilityRejection('read', { policy: { explore: true } })).toBeNull()
    // Without the explore policy the same write is not blocked by this gate.
    expect(capabilityRejection('write', { sessionRole: 'main' })).toBeNull()
  })
})


describe('hook prefix consistency (PLAN risk 2)', () => {
  it('sub-agents inherit only beforeLlmCall and the engine no longer skips it for spawned agents', () => {
    const spawn = readFileSync('src/renderer/src/agent/engine/spawn-manager.ts', 'utf-8')
    expect(spawn).toContain('hooks: this.engine.opts.hooks?.beforeLlmCall')
    expect(spawn).toContain('{ beforeLlmCall: this.engine.opts.hooks.beforeLlmCall }')
    const engine = readFileSync('src/renderer/src/agent/AgentEngine.ts', 'utf-8')
    expect(engine).toContain("if (!this.spawnSystemPrompt) {\n      const beforeLlmCallCtx = await safeInvoke(opts.hooks?.beforeLlmCall")
    expect(engine).not.toContain('// beforeLlmCall hook (skip for spawned agents)')
    // The main-process llm-request script runs for every proxy request, not only main agents.
    const proxy = readFileSync('src/main/ipc/api-proxy.handler.ts', 'utf-8')
    expect(proxy).toContain('applyLlmRequestHook(url, mergedHeaders')
  })
})
