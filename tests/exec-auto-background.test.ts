// ── exec 自动转后台（加速三刀 A，2027-01-01「5 秒规则」）──
// 前台 shell 命令跑过 EXEC_AUTO_BACKGROUND_MS（5s）仍未退出 → armAutoBackground
// 的定时器到点 promote（reason='auto'），结算带 auto 措辞的 backgroundStartNote
// + backgroundPid + 台账登记；退出通知走既有 [[background-notice]] 唤醒链。
// 自然退出 / 手动转后台都摘定时器；background:true 显式输入本来就地结算。
// 夹具：真 AgentEngine + 真 dispatchToolExecution（autoOther 组）+ stub host
// 的 terminal 三事件流 + fake timers 驱动 5 秒。

import { describe, expect, it, vi, afterEach } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-exec-auto-bg-'))

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { openaiAdapter } = await import('../src/renderer/src/llm/OpenAIAdapter')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')

import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { setHost } from '../src/renderer/src/agent/host'
import type { AgentEngineOptions, AgentMessage, ToolUseBlock } from '../src/renderer/src/agent/AgentEngine'

const tick = () => new Promise((r) => setTimeout(r, 10))

interface TerminalEvent { type: string; data?: string; code?: number; cwd?: string; message?: string; processId?: string }

function makeHost(): PulseHost & {
  execEvents: TerminalEvent[]
  fire(event: TerminalEvent): void
  promoteCalls: string[]
  kills: string[]
} {
  const terminalListeners = new Set<(e: TerminalEvent) => void>()
  const noop = () => Promise.resolve([] as unknown[])
  const host = {
    onApiStreamChunk: () => () => {},
    onApiStreamError: () => () => {},
    onApiStreamDone: () => () => {},
    onApiStreamRetry: () => () => {},
    onTerminalOutput: (fn: (e: TerminalEvent) => void) => { terminalListeners.add(fn); return () => { terminalListeners.delete(fn) } },
    onTerminalExit: (fn: (e: TerminalEvent) => void) => { terminalListeners.add(fn); return () => { terminalListeners.delete(fn) } },
    onTerminalError: (fn: (e: TerminalEvent) => void) => { terminalListeners.add(fn); return () => { terminalListeners.delete(fn) } },
    executeCommand: (_cmd: string, _cwd?: string, _timeout?: number, _conv?: string) => Promise.resolve('proc-1'),
    promoteToBackground: (processId: string) => { (host as unknown as { promoteCalls: string[] }).promoteCalls.push(processId); return Promise.resolve({ pid: 4321 }) },
    killCommand: (processId: string) => { (host as unknown as { kills: string[] }).kills.push(processId) },
    onMcpServersChanged: () => () => {},
    onSkillsChanged: () => () => {},
    mcpListServers: noop,
    expertList: noop,
    getSkillPreferences: () => Promise.resolve({}),
    getSettings: () => Promise.resolve({ locale: 'zh' }),
  } as unknown as PulseHost & { execEvents: TerminalEvent[]; fire(event: TerminalEvent): void; promoteCalls: string[]; kills: string[] }
  const h = host as unknown as { execEvents: TerminalEvent[]; fire(event: TerminalEvent): void; promoteCalls: string[]; kills: string[] }
  h.execEvents = []
  h.promoteCalls = []
  h.kills = []
  h.fire = (event: TerminalEvent) => {
    h.execEvents.push(event)
    for (const fn of [...terminalListeners]) fn(event)
  }
  return host
}

const userMsg = (text: string): AgentMessage => ({
  id: `u_${text.slice(0, 6)}`,
  role: 'user',
  contentBlocks: [{ type: 'text', text }],
  createdAt: new Date().toISOString()
})

const execBlock = (id: string, input: Record<string, unknown>): ToolUseBlock =>
  ({ type: 'tool_use', id, name: 'exec', input, status: 'pending' }) as ToolUseBlock

function makeEngine(host: PulseHost) {
  setHost(host)
  const engine = new AgentEngine({
    apiKey: 'test-key',
    baseURL: 'https://example.invalid',
    model: 'test-model',
    maxTokens: 1024,
    myName: 'tester',
    soul: '',
    yourName: 'user',
    adapter: openaiAdapter,
    toolManager: new ToolManager() as never,
    skillManager: new SkillManager(),
    conversationId: 'conv_exec_auto_bg',
    platformInfo: { platform: 'darwin' },
  } as unknown as AgentEngineOptions)
  engine.messages = [userMsg('跑个长命令')]
  return engine
}

const dispatchExec = async (engine: InstanceType<typeof AgentEngine>, block: ToolUseBlock): Promise<void> => {
  // 直接驱动 handleToolUseResponse 时块要自己进转录（cancel-revival 同款夹具
  // ——生产里块由 onStreamComplete 提交，测试桩没有那一步）
  engine.messages = [...engine.messages, { id: `m_${block.id}`, role: 'assistant', contentBlocks: [block], createdAt: new Date().toISOString() }]
  void engine.handleToolUseResponse([block])
  await tick()
  await tick()
}

const blockOf = (engine: InstanceType<typeof AgentEngine>, id: string): ToolUseBlock =>
  engine.messages.flatMap(m => m.contentBlocks).find(b => b.type === 'tool_use' && (b as ToolUseBlock).id === id) as ToolUseBlock

const resultFor = (engine: InstanceType<typeof AgentEngine>, id: string): string =>
  engine.messages
    .flatMap(m => m.contentBlocks)
    .filter(b => b.type === 'tool_result' && (b as { tool_use_id: string }).tool_use_id === id)
    .map(b => (b as { content: string }).content)
    .join('\n')

afterEach(() => { vi.useRealTimers() })

describe('exec auto-background (5s rule)', () => {
  it('5 秒到点自动转后台：auto 文案结算 + backgroundPid + 台账登记 + 批尾续环', async () => {
    vi.useFakeTimers()
    const host = makeHost()
    const engine = makeEngine(host)
    let continueCalls = 0
    engine.continueLoop = async () => { continueCalls += 1 }
    const block = execBlock('call_exec', { command: 'sleep 30' })

    void dispatchExec(engine, block)
    // executeCommand 的 pid 回来、前台停靠就位
    await vi.advanceTimersByTimeAsync(20)
    expect(blockOf(engine, 'call_exec').status).toBe('running')

    // 5 秒到点：promote 定时器触发
    await vi.advanceTimersByTimeAsync(5000)
    await vi.advanceTimersByTimeAsync(20)

    expect(host.promoteCalls).toEqual(['proc-1'])
    expect(block.backgroundPid).toBe(4321)
    expect(block.status).toBe('completed')
    expect(resultFor(engine, 'call_exec')).toContain('Auto-moved to background after 5s')
    expect(resultFor(engine, 'call_exec')).toContain('pid=4321')
    // 台账登记（Background Tasks 区块与 exec_logs 的数据源）
    expect((engine as unknown as { backgroundCommands: Map<number, string> }).backgroundCommands.get(4321)).toBeTruthy()
    // 结算落进 addToolResult → 批尾续环
    expect(engine.pendingToolIds.size).toBe(0)
    expect(continueCalls).toBeGreaterThanOrEqual(1)
  })

  it('自然退出早于定时器：正常结算，无误触 promote', async () => {
    vi.useFakeTimers()
    const host = makeHost()
    const engine = makeEngine(host)
    engine.continueLoop = async () => {}
    const block = execBlock('call_exec', { command: 'sleep 30' })

    void dispatchExec(engine, block)
    await vi.advanceTimersByTimeAsync(20)
    // 命令 1 秒就退出了
    await vi.advanceTimersByTimeAsync(1000)
    host.fire({ type: 'exit', code: 0, processId: 'proc-1' })
    await vi.advanceTimersByTimeAsync(20)

    expect(block.exitCode).toBe(0)
    expect(resultFor(engine, 'call_exec')).toContain('Exit Code: 0')
    expect(host.promoteCalls).toEqual([])

    // 5 秒定时器到点：已摘除，不再触发
    await vi.advanceTimersByTimeAsync(6000)
    expect(host.promoteCalls).toEqual([])
    const results = engine.messages.flatMap(m => m.contentBlocks).filter(b => b.type === 'tool_result' && (b as { tool_use_id: string }).tool_use_id === 'call_exec')
    expect(results).toHaveLength(1) // duplicate guard 兜底之外根本不该有第二次结算
  })

  it('background:true 显式输入立即结算（不走前台停靠与定时器）', async () => {
    vi.useFakeTimers()
    const host = makeHost()
    const engine = makeEngine(host)
    engine.continueLoop = async () => {}
    ;(host as unknown as { executeBackground?: unknown }).executeBackground = async () => ({ pid: 8788, osPid: 8788 })
    const block = execBlock('call_bg', { command: 'sleep 30', background: true })

    void dispatchExec(engine, block)
    await vi.advanceTimersByTimeAsync(20)
    await vi.advanceTimersByTimeAsync(6000)

    expect(block.backgroundPid).toBe(8788)
    expect(resultFor(engine, 'call_bg')).toContain('Background process started: pid=8788')
    expect(host.promoteCalls).toEqual([]) // 从未经过前台停靠
  })
})

describe('auto-background wiring', () => {
  const repo = join(__dirname, '..')
  const source = (p: string): string => readFileSync(join(repo, p), 'utf8')

  it('两个派发点都挂 armAutoBackground；常量与 auto 文案成对', () => {
    expect(source('src/renderer/src/agent/executors/domain-tools.ts')).toContain('armAutoBackground(t.id, EXEC_AUTO_BACKGROUND_MS)')
    expect(source('src/renderer/src/agent/engine/execution-flow.ts')).toContain('armAutoBackground(toolUseId, EXEC_AUTO_BACKGROUND_MS)')
    expect(source('src/renderer/src/agent/engine/engine-constants.ts')).toContain('EXEC_AUTO_BACKGROUND_MS = 5_000')
    // auto 文案的 "after 5s" 与常量由本钉连在一起（CODE_FONT 同款成对钉）
    expect(source('src/shared/background-notice.ts')).toContain('Auto-moved to background after 5s')
    // reason 透传：promote 句柄签名 + promoteReleasedTool 的 note 分支
    expect(source('src/renderer/src/agent/executors/foreground-exec.ts')).toContain("promote: (reason?: 'user' | 'auto') => void")
    expect(source('src/renderer/src/agent/engine/execution-flow.ts')).toContain("reason === 'auto' ? 'auto' : 'promoted'")
  })
})
