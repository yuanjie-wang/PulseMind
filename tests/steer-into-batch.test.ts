// ── steer-into-batch（加速三刀 C，2027-01-01）──
// 执行期的转向不再只缓冲：在飞的前台命令被 kill → 以转向专属文案结算
// （[interrupted by steering]），提前结算让 pendingToolIds 提前排干、批尾提前
// 到达 → continueLoop 顶部的 drainPendingSteers 把转向注入下一轮（无需新续环
// 通道）。MCP/webfetch/browser/script 无 abort seam，v1 维持自有超时（诚实
// 边界：MCP 三层 signal 已铺但渲染端→IPC 无法携带 AbortSignal，需要
// apiAbortStream 式 callId 通道——后续刀）。夹具：真 AgentEngine +
// tool-period-steer 同款静态 host。

import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-steer-into-batch-'))

const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { openaiAdapter } = await import('../src/renderer/src/llm/OpenAIAdapter')
const { ToolManager } = await import('../src/renderer/src/tools/ToolManager')
const { SkillManager } = await import('../src/renderer/src/skills/SkillManager')

import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { setHost } from '../src/renderer/src/agent/host'
import type { AgentEngineOptions, AgentMessage, ToolUseBlock } from '../src/renderer/src/agent/AgentEngine'

const tick = () => new Promise((r) => setTimeout(r, 10))

function makeHost(): PulseHost & { kills: string[] } {
  const noop = () => Promise.resolve([] as unknown[])
  const host = {
    onApiStreamChunk: () => () => {},
    onApiStreamError: () => () => {},
    onApiStreamDone: () => () => {},
    onApiStreamRetry: () => () => {},
    apiFetchStream: () => new Promise<void>(() => {}),
    killCommand: (processId: string) => { (host as unknown as { kills: string[] }).kills.push(processId) },
    onTerminalOutput: () => () => {},
    onTerminalExit: () => () => {},
    onTerminalError: () => () => {},
    onMcpServersChanged: () => () => {},
    onSkillsChanged: () => () => {},
    mcpListServers: noop,
    expertList: noop,
    getSkillPreferences: () => Promise.resolve({}),
    getSettings: () => Promise.resolve({ locale: 'zh' }),
  } as unknown as PulseHost & { kills: string[] }
  ;(host as unknown as { kills: string[] }).kills = []
  return host
}

const userMsg = (text: string): AgentMessage => ({
  id: `u_${text.slice(0, 6)}`,
  role: 'user',
  contentBlocks: [{ type: 'text', text }],
  createdAt: new Date().toISOString()
})

function makeEngine() {
  setHost(makeHost())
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
    conversationId: 'conv_steer_into_batch',
  } as unknown as AgentEngineOptions)
  engine.messages = [userMsg('原始任务')]
  return engine
}

const hostOf = (engine: InstanceType<typeof AgentEngine>): { kills: string[] } =>
  (engine as unknown as { getHost: () => { kills: string[] } }).getHost()

describe('steer-into-batch: interrupts the in-flight foreground command', () => {
  it('executing 期转向：kill 在飞命令 + 转向文案结算 + 转向入缓冲', async () => {
    const engine = makeEngine()
    // 在飞前台命令：cleanup 的标量 + 转录里的 running 块（cleanup 负责 kill 与结算）
    const block = { type: 'tool_use', id: 't_exec', name: 'exec', input: { command: 'sleep 60' }, status: 'running' } as unknown as ToolUseBlock
    engine.messages = [...engine.messages, { id: 'm1', role: 'assistant', contentBlocks: [block], createdAt: new Date().toISOString() }]
    engine.agentStatus = { status: 'executing', toolUseId: 't_exec' }
    ;(engine as unknown as { executingProcessId: string }).executingProcessId = 'proc-1'
    ;(engine as unknown as { executingToolUseId: string }).executingToolUseId = 't_exec'

    const outcome = await engine.steer('先别跑这个，改跑测试')
    expect(outcome).toEqual({ ok: true, buffered: true })

    const kills = hostOf(engine).kills
    expect(kills).toEqual(['proc-1'])
    // 转向专属结算（不是 [killed by user]）
    expect(block.status).toBe('completed')
    expect(block.exitCode).toBe(-1)
    expect(block.output).toContain('[interrupted by steering]')
    const resultText = engine.messages
      .flatMap(m => m.contentBlocks)
      .filter(b => b.type === 'tool_result' && (b as { tool_use_id: string }).tool_use_id === 't_exec')
      .map(b => (b as { content: string }).content)
      .join('\n')
    expect(resultText).toContain('interrupted by user steering')
    // 标量已清：再次 cleanup 不重复 kill
    expect(hostOf(engine).kills).toEqual(['proc-1'])

    // 早注入（本刀核心）：kill → 结算 → tail 续环 → continueLoop 顶部 drain
    // ——转向已铸成 user 消息进转录，缓冲寄存器清空（续环轮的后续状态翻转
    // 由精简 host 挂起，状态面由邻居套件覆盖）
    await tick()
    await tick()
    expect(engine.pendingSteers).toHaveLength(0)
    const last = engine.messages[engine.messages.length - 1]
    expect(last.role).toBe('user')
    expect((last.contentBlocks[0] as { text: string }).text).toBe('先别跑这个，改跑测试')
  })

  it('无在飞前台命令：转向照常缓冲，无 kill、无崩溃', async () => {
    const engine = makeEngine()
    engine.agentStatus = { status: 'executing', toolUseId: 't_mcp' }
    const outcome = await engine.steer('换个方向')
    expect(outcome).toEqual({ ok: true, buffered: true })
    expect(hostOf(engine).kills).toEqual([])
    expect(engine.pendingSteers).toHaveLength(1)
  })

  it('drain 后转向铸成 user 消息（下一轮模型读到中断 + 新指令）', async () => {
    const engine = makeEngine()
    engine.agentStatus = { status: 'executing', toolUseId: 't1' }
    await engine.steer('改跑测试')
    const before = engine.messages.length
    expect(engine.drainPendingSteers()).toBe(true)
    expect(engine.messages).toHaveLength(before + 1)
    const last = engine.messages[engine.messages.length - 1]
    expect((last.contentBlocks[0] as { text: string }).text).toBe('改跑测试')
    expect(engine.drainPendingSteers()).toBe(false)
  })

  it('纯挂起（awaiting）仍拒绝转向（现状语义不变）', async () => {
    const engine = makeEngine()
    engine.agentStatus = { status: 'awaiting_user_input', tools: [] }
    const outcome = await engine.steer('转向')
    expect(outcome.ok).toBe(false)
  })
})

describe('steer-into-batch wiring', () => {
  const repo = join(__dirname, '..')
  const source = (p: string): string => readFileSync(join(repo, p), 'utf8')

  it('steer 的 executing 分支触发转向打断；cleanup 缺省文案不变（既有 stop/pause 语义）', () => {
    const engine = source('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toContain('[interrupted by steering]')
    expect(engine).toContain('this.executionFlow.cleanup({')
    const flow = source('src/renderer/src/agent/engine/execution-flow.ts')
    expect(flow).toContain("[killed by user]")
    expect(flow).toContain('Command execution was terminated before exit (killed by session cleanup).')
    expect(flow).toContain('interrupt: { outputMarker: string; resultText: string }')
  })
})
