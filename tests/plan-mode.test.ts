// ── 计划模式（只读规划，2026-12-31）──
//
// 计划模式是用户可切换的只读档：开启后写/执行类工具在执行层被拦下并以带
// 指引的错误 tool_result 立即结算（不进入审批梯子、不 park），模型只读调研
// 并在回复正文给出计划；用户点「按此计划执行」后切回执行模式并续发。
//
// 本文件覆盖四块纯逻辑：
//  1. 白名单谓词（默认拦截未知/MCP；page 只读放行、page 写与 JS 拦截）；
//  2. 系统提示：协议只进逐回合 state block（core prompt 字节不变），spawn 分支同享；
//  3. 真实执行流：always-ask + planMode 下写调用立即错误结算、不 park；
//  4. 工具 schema 不变：collectEnabledTools 不随 planMode 变。

import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The engine import chain touches real stores; keep it off the user's ~/.pulsemind.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-plan-mode-'))

const {
  PLAN_MODE_ALLOWED_TOOLS,
  PLAN_MODE_PROMPT_SECTION,
  isPlanModeBlockedTool,
  planModeBlockedToolMessage,
} = await import('../src/renderer/src/agent/engine/plan-mode')
const { READ_TIER_TOOLS } = await import('../src/renderer/src/agent/engine/tool-tiers')
const { PAGE_READ_TOOL_NAMES, PAGE_TOOL_NAMES } = await import('../src/shared/agent-protocol/page-tools')
const { buildSystemPrompt } = await import('../src/renderer/src/agent/system-prompt-builder')
const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')
const { collectEnabledTools } = await import('../src/renderer/src/agent/engine/tool-collection')
const { BUILT_IN_TOOLS } = await import('../src/renderer/src/tools/built-in-tools')
const { resetSubAgentLimiter } = await import('../src/renderer/src/agent/engine/subagent-limiter')
const { setHost } = await import('../src/renderer/src/agent/host')

import type { AgentEngineOptions } from '../src/renderer/src/agent/AgentEngine'
import type { AgentMessage, ContentBlock, ToolResultBlock, ToolUseBlock } from '../src/renderer/src/types/agent'

function makeMockHost(): typeof import('../src/renderer/src/agent/host/types').PulseHost {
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
    saveConversationPlan: noop,
    getConversationPlan: noop,
  } as unknown as typeof import('../src/renderer/src/agent/host/types').PulseHost
}

beforeEach(() => {
  setHost(makeMockHost())
  resetSubAgentLimiter()
})

const NOW = '2026-12-31T10:00:00.000Z'
const userMsg = (text: string): AgentMessage => ({
  id: `u_${text}`,
  role: 'user',
  contentBlocks: [{ type: 'text', text } as ContentBlock],
  createdAt: NOW,
})
const assistantWith = (blocks: ToolUseBlock[]): AgentMessage => ({
  id: 'a1',
  role: 'assistant',
  contentBlocks: blocks,
  createdAt: NOW,
})
const toolResult = (id: string): ToolResultBlock | undefined => {
  for (const msg of engineRef.messages) {
    for (const b of msg.contentBlocks) {
      if (b.type === 'tool_result' && b.tool_use_id === id) return b
    }
  }
  return undefined
}
let engineRef: InstanceType<typeof AgentEngine>

const baseOpts = (patch: Partial<AgentEngineOptions> = {}): AgentEngineOptions =>
  ({
    apiKey: 'test-key',
    baseURL: 'https://example.invalid',
    model: 'test-model',
    maxTokens: 2048,
    myName: 'tester',
    soul: '',
    yourName: 'user',
    adapter: {} as never,
    toolManager: new ToolManager() as never,
    skillManager: new SkillManager() as never,
    conversationId: 'conv_plan_mode',
    approvalMode: 'always-ask',
    ...patch,
  }) as unknown as AgentEngineOptions

function makeEngine(patch: Partial<AgentEngineOptions> = {}): InstanceType<typeof AgentEngine> {
  const engine = new AgentEngine(baseOpts(patch))
  engine.continueLoop = async (): Promise<void> => {}
  engineRef = engine
  return engine
}

const writeCall = (id = 't_write', path = 'a.txt'): ToolUseBlock => ({
  type: 'tool_use',
  id,
  name: 'write',
  input: { path, content: 'x' },
  status: 'pending',
})

describe('plan mode read-only allowlist', () => {
  it('allows every read-tier tool and every read-only page tool', () => {
    expect(isPlanModeBlockedTool('read')).toBe(false)
    expect(isPlanModeBlockedTool('list_dir')).toBe(false)
    expect(isPlanModeBlockedTool('search')).toBe(false)
    expect(isPlanModeBlockedTool('code_index')).toBe(false)
    expect(isPlanModeBlockedTool('webfetch')).toBe(false)
    expect(isPlanModeBlockedTool('ask_user')).toBe(false)
    expect(isPlanModeBlockedTool('todo_write')).toBe(false)
    for (const t of READ_TIER_TOOLS) expect(isPlanModeBlockedTool(t)).toBe(false)
    for (const t of PAGE_READ_TOOL_NAMES) {
      expect(PLAN_MODE_ALLOWED_TOOLS.has(t)).toBe(true)
      expect(isPlanModeBlockedTool(t)).toBe(false)
    }
  })

  it('blocks file writes, shell/script, git writes, office writes, page writes/JS, install, browser, spawn and memory_save', () => {
    const blocked = [
      'write', 'edit', 'office_edit', 'office_export',
      'exec', 'script', 'git_commit', 'git_restore', 'git_worktree_add',
      'page_click', 'page_input', 'page_select', 'page_navigate', 'page_back', 'page_execute_js',
      'install', 'memory_save', 'browser', 'spawn_agent',
    ]
    for (const name of blocked) expect(isPlanModeBlockedTool(name)).toBe(true)
    // page 读放行 / 非读 page 一律拦截（防止新 page 工具静默混入白名单）
    for (const name of PAGE_TOOL_NAMES) {
      expect(isPlanModeBlockedTool(name)).toBe(!PAGE_READ_TOOL_NAMES.has(name))
    }
  })

  it('blocks unknown/MCP tools by default (closed allowlist, not a denylist)', () => {
    expect(isPlanModeBlockedTool('mcp__github__create_pull_request')).toBe(true)
    expect(isPlanModeBlockedTool('mcp__anything__read_file')).toBe(true)
    expect(isPlanModeBlockedTool('some_future_tool')).toBe(true)
    expect(isPlanModeBlockedTool('')).toBe(true)
  })

  it('names the tool and tells the model not to retry or bypass, and to keep planning read-only', () => {
    const msg = planModeBlockedToolMessage('write')
    expect(msg).toContain('Plan mode is active')
    expect(msg).toContain('"write"')
    expect(msg).toContain('Do not retry')
    expect(msg).toContain('read-only')
    expect(msg).toContain('plan')
    expect(planModeBlockedToolMessage('exec')).toContain('"exec"')
  })

  it('state-block protocol names the read-only boundary and the plan hand-off', () => {
    expect(PLAN_MODE_PROMPT_SECTION).toContain('## Plan Mode (Read-only)')
    expect(PLAN_MODE_PROMPT_SECTION).toContain('Plan mode is ON')
    expect(PLAN_MODE_PROMPT_SECTION).toContain('Do not make changes yet')
  })
})

describe('plan mode prompt injection keeps the cached core byte-stable', () => {
  const promptOpts = (patch: Partial<AgentEngineOptions> = {}): AgentEngineOptions =>
    ({
      apiKey: null,
      baseURL: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      maxTokens: 4096,
      myName: 'Yuanjie',
      soul: 'terse, technical',
      yourName: 'Pulse',
      locale: 'en',
      adapter: {} as never,
      toolManager: undefined as never,
      skillManager: undefined as never,
      ...patch,
    }) as unknown as AgentEngineOptions

  it('puts the protocol in the per-turn state block only, before the clock, and leaves systemPrompt byte-identical', async () => {
    const off = await buildSystemPrompt({ opts: promptOpts({ planMode: false }), messages: [userMsg('hello')], plan: null })
    const on = await buildSystemPrompt({ opts: promptOpts({ planMode: true }), messages: [userMsg('hello')], plan: null })

    expect(on.systemPrompt).toBe(off.systemPrompt)
    expect(off.stateBlock).not.toContain('## Plan Mode (Read-only)')
    expect(on.stateBlock).toContain(PLAN_MODE_PROMPT_SECTION)
    // clock stays last: plan section precedes the clock section
    expect(on.stateBlock!.indexOf('## Plan Mode (Read-only)')).toBeLessThan(on.stateBlock!.indexOf('## Current Date'))
  })

  it('spawned sub-agents inherit the protocol through their minimal state block', async () => {
    const off = await buildSystemPrompt({
      opts: promptOpts({ planMode: false }),
      spawnSystemPrompt: 'SPAWN PROMPT',
      messages: [],
      plan: null,
    })
    const on = await buildSystemPrompt({
      opts: promptOpts({ planMode: true }),
      spawnSystemPrompt: 'SPAWN PROMPT',
      messages: [],
      plan: null,
    })
    expect(off.stateBlock).toBeNull()
    expect(on.systemPrompt).toBe('SPAWN PROMPT')
    expect(on.stateBlock).toContain(PLAN_MODE_PROMPT_SECTION)
    expect(on.stateBlock).toContain('<session-state>')
  })
})

describe('execution flow enforces plan mode without parking on the approval ladder', () => {
  it('always-ask + planMode: a write call settles immediately as a blocked error result and never parks', async () => {
    const engine = makeEngine({ approvalMode: 'always-ask', planMode: true })
    const block = writeCall()
    engine.messages = [userMsg('plan this'), assistantWith([block])]
    let executed = 0
    engine.toolExecutor.execWorkspaceTool = async () => { executed++ }

    await engine.handleToolUseResponse([block])

    expect(executed).toBe(0)
    expect(block.status).toBe('completed')
    expect(block.exitCode).toBe(-1)
    const result = toolResult('t_write')
    expect(result).toBeDefined()
    expect(result!.is_error).toBe(true)
    expect(String(result!.content)).toContain('Plan mode is active')
    expect(String(result!.content)).toContain('"write"')
    expect(engine.agentStatus.status).not.toBe('awaiting_approval')
    expect(engine.agentStatus.status).not.toBe('executing')
    expect(engine.pendingToolIds.size).toBe(0)
  })

  it('control: the same write at always-ask WITHOUT plan mode is still held for approval', async () => {
    const engine = makeEngine({ approvalMode: 'always-ask', planMode: false })
    const block = writeCall()
    engine.messages = [userMsg('write it'), assistantWith([block])]
    let executed = 0
    engine.toolExecutor.execWorkspaceTool = async () => { executed++ }

    await engine.handleToolUseResponse([block])

    expect(executed).toBe(0)
    expect(block.status).toBe('pending')
    expect(engine.agentStatus.status).toBe('awaiting_approval')
    expect(toolResult('t_write')).toBeUndefined()
  })

  it('mixed batch: reads still run while the write is blocked, and the batch never parks', async () => {
    const engine = makeEngine({ approvalMode: 'always-ask', planMode: true })
    const read: ToolUseBlock = { type: 'tool_use', id: 't_read', name: 'read', input: { path: 'a.txt' }, status: 'pending' }
    const write = writeCall()
    engine.messages = [userMsg('look then plan'), assistantWith([read, write])]
    let reads = 0
    let writes = 0
    engine.toolExecutor.execReadOnlyTools = async (tools: ToolUseBlock[]) => {
      reads += tools.length
      for (const t of tools) {
        t.status = 'completed'
        t.exitCode = 0
        engine.addToolResult(t.id, 'file body', false)
      }
    }
    engine.toolExecutor.execWorkspaceTool = async () => { writes++ }

    await engine.handleToolUseResponse([read, write])

    expect(reads).toBe(1)
    expect(writes).toBe(0)
    expect(read.status).toBe('completed')
    expect(write.status).toBe('completed')
    expect(write.exitCode).toBe(-1)
    expect(toolResult('t_read')?.is_error).toBe(false)
    expect(toolResult('t_write')?.is_error).toBe(true)
    expect(engine.agentStatus.status).not.toBe('awaiting_approval')
    expect(engine.pendingToolIds.size).toBe(0)
  })

  it('toggling planMode off flips the same write call back to the normal approval hold', async () => {
    const engine = makeEngine({ approvalMode: 'always-ask', planMode: true })
    const first = writeCall('t_first')
    engine.messages = [userMsg('turn 1'), assistantWith([first])]
    let executed = 0
    engine.toolExecutor.execWorkspaceTool = async () => { executed++ }
    await engine.handleToolUseResponse([first])
    expect(toolResult('t_first')?.is_error).toBe(true)
    expect(engine.agentStatus.status).not.toBe('awaiting_approval')

    engine.opts.planMode = false
    const second = writeCall('t_second')
    engine.messages = [...engine.messages, userMsg('turn 2'), assistantWith([second])]
    await engine.handleToolUseResponse([second])
    expect(second.status).toBe('pending')
    expect(executed).toBe(0)
    expect(engine.agentStatus.status).toBe('awaiting_approval')
  })

  it('approveTool refuses a call released from the ladder after plan mode was switched on', async () => {
    const engine = makeEngine({ approvalMode: 'always-ask', planMode: false })
    const block = writeCall()
    engine.messages = [userMsg('write it'), assistantWith([block])]
    let executed = 0
    engine.toolExecutor.execWorkspaceTool = async () => { executed++ }
    await engine.handleToolUseResponse([block])
    expect(engine.agentStatus.status).toBe('awaiting_approval')

    engine.opts.planMode = true
    await engine.approveTool('t_write')

    expect(executed).toBe(0)
    expect(block.status).toBe('completed')
    expect(block.exitCode).toBe(-1)
    expect(toolResult('t_write')?.is_error).toBe(true)
    expect(String(toolResult('t_write')?.content)).toContain('Plan mode is active')
    expect(engine.agentStatus.status).not.toBe('awaiting_approval')
    expect(engine.pendingToolIds.size).toBe(0)
  })

  it('spawned sub-agents inherit the gate even though the ladder is skipped for them', async () => {
    const engine = makeEngine({ approvalMode: 'always-ask', planMode: true, spawnSystemPrompt: 'SUB' })
    const block = writeCall()
    engine.messages = [userMsg('sub'), assistantWith([block])]
    let executed = 0
    engine.toolExecutor.execWorkspaceTool = async () => { executed++ }

    await engine.handleToolUseResponse([block])

    expect(executed).toBe(0)
    expect(block.status).toBe('completed')
    expect(toolResult('t_write')?.is_error).toBe(true)
    expect(String(toolResult('t_write')?.content)).toContain('Plan mode is active')
  })
})

describe('tool schema set stays a session constant', () => {
  function fullToolManager(): InstanceType<typeof ToolManager> {
    const tm = new ToolManager()
    tm.applyPreferences({ enabledTools: BUILT_IN_TOOLS.map((t) => t.name) })
    return tm
  }

  it('collectEnabledTools returns the same tool names with planMode on and off', async () => {
    const tm = fullToolManager()
    const deps = (planMode: boolean) =>
      ({
        mcpToolOwner: new Map(),
        selectedBuiltinTools: [],
        selectedMcpTools: [],
        messages: [],
        opts: { toolManager: tm, skillManager: undefined, planMode } as unknown as AgentEngineOptions,
      }) as Parameters<typeof collectEnabledTools>[0]
    const off = (await collectEnabledTools(deps(false), tm)).map((t) => t.name)
    const on = (await collectEnabledTools(deps(true), tm)).map((t) => t.name)
    expect(on).toEqual(off)
    expect(on).toContain('write')
    expect(on).toContain('read')
  })
})
