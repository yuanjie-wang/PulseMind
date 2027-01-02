// ── 子代理卡死加固钉（conv_20261227 sub_…l8ad7zi 复盘）──────────────────
// 事发形态：子代理在 script 结果落地后冻结成无标志僵尸——无在途请求、无待执行
// 工具、无构建期，watchdog 10 分钟才结算；且当时 renderer console 转发被 cap
// 吞掉，main.log 对整个窗口零线索。四层加固各钉一面：
//   1) 批尾 detached 续跑（行为钉）：pre-build rejection 从 unhandled 变大声
//      结算——spawned 引擎 → error 状态 + completion 回父，父波次继续走；
//   2) stream-runner 工具批总闸（wiring）：批内逃逸异常 → error settle；
//   3) execution-flow 批尾进度上报隔离（wiring）：onSpawnProgress 抛异常不再
//      杀掉 continueLoop；
//   4) main/index.ts console cap 改滚动窗（wiring）：诊断通道不再终身失明。

import { describe, expect, it, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { setHost } from '../src/renderer/src/agent/host'
import { AgentEngine } from '../src/renderer/src/agent/AgentEngine'
import { ToolManager } from '../src/renderer/src/tools/ToolManager'
import { SkillManager } from '../src/renderer/src/skills/SkillManager'

const ROOT = join(__dirname, '..')

function makeMockHost(): PulseHost {
  const record = () => () => Promise.resolve([] as unknown[])
  return {
    onApiStreamChunk: record(),
    onApiStreamError: record(),
    onApiStreamDone: record(),
    onApiStreamRetry: record(),
    onTerminalOutput: record(),
    onTerminalExit: record(),
    onTerminalError: record(),
    onMcpServersChanged: record(),
    onSkillsChanged: record(),
    mcpListServers: record(),
    expertList: record(),
    getSkillPreferences: record(),
    getSettings: () => Promise.resolve({ locale: 'zh' }),
    logDiagnostic: () => {},
    ...Object.fromEntries(
      [
        'apiAbortStream',
        'apiFetch',
        'apiFetchStream',
        'execCommandSync',
        'executeCommand',
        'killCommand',
        'readFile',
        'writeFile',
        'editFile',
        'getFileStat',
        'convertFileToMarkdown',
        'copyFileToTmp',
        'saveBase64Image',
        'gitInvoke',
        'mcpStartServer',
        'mcpRegisterServer',
        'mcpUpdateServerSummary',
        'mcpCallTool',
        'setSkillPreferences',
        'readSkillRaw',
        'installSkill',
        'saveMemory',
        'searchConversationsByKeyword',
        'getToolResult',
        'getConversation',
        'saveConversation',
        'appendConversationMessages',
        'persistToolResults',
        'saveConversationPlan',
        'getConversationPlan',
      ].map((k) => [k, record(k)]),
    ),
  } as unknown as PulseHost
}

function makeEngine(): AgentEngine {
  return new AgentEngine({
    apiKey: '',
    baseURL: 'https://example.invalid',
    model: 'test-model',
    maxTokens: 512,
    myName: '',
    soul: '',
    yourName: '',
    adapter: {} as never,
    toolManager: new ToolManager(),
    skillManager: new SkillManager(),
    conversationId: 'conv_stall_probe',
  })
}

describe('continueLoopDetached: a pre-build rejection settles loudly', () => {
  beforeEach(() => setHost(makeMockHost()))

  it('spawned engine: error status + completion resolved — the parent wave moves on', async () => {
    const engine = makeEngine()
    engine.isSpawnedSubAgent = true
    engine.spawnSystemPrompt = '专家提示词'
    let resolveCompletion!: (r: unknown) => void
    const settled = new Promise<unknown>((resolve) => { resolveCompletion = resolve })
    ;(engine as unknown as { resolveCompletion: unknown }).resolveCompletion = resolveCompletion
    engine.continueLoop = (async () => { throw new Error('boom in pre-build') }) as typeof engine.continueLoop

    engine.continueLoopDetached('test-tail')
    const result = (await settled) as { status: string }

    expect(result.status).toBe('error')
    expect(engine.agentStatus.status).toBe('error')
    expect(engine.agentStatus.error).toContain('test-tail')
    expect(engine.agentStatus.error).toContain('boom in pre-build')
  })

  it('non-spawned engine: error status, no completion settle attempted', async () => {
    const engine = makeEngine()
    expect(engine.isSpawnedSubAgent).toBe(false)
    engine.continueLoop = (async () => { throw new Error('main-engine boom') }) as typeof engine.continueLoop

    expect(() => engine.continueLoopDetached('main-tail')).not.toThrow()
    await new Promise((r) => setTimeout(r, 0))
    expect(engine.agentStatus.status).toBe('error')
    expect(engine.agentStatus.error).toContain('main-engine boom')
  })
})

describe('wiring: the stall hardening is in place', () => {
  const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

  it('stream-runner: the tool cascade has a loud-settle net', () => {
    const src = read('src/renderer/src/agent/engine/stream-runner.ts')
    // The net wraps exactly the tool branch (handleToolUseResponse), not the
    // thinking-only / early-stop re-issues.
    expect(src).toContain('await this.engine.handleToolUseResponse(toolUses)')
    expect(src).toContain('tool cascade rejected')
    expect(src).toContain("logDiagnostic?.('ToolCascade'")
    // A cascade escape settles the spawn instead of freezing flag-less.
    expect(src).toContain("this.engine.resolveCompletionIfSpawned('error')")
  })

  it('execution-flow: progress reporting is isolated, batch tails are detached', () => {
    const src = read('src/renderer/src/agent/engine/execution-flow.ts')
    expect(src).toContain('spawn progress reporting failed')
    // The proven-dangerous tail (script 结果落地后的下一次续跑) must be detached.
    expect(src).toContain("continueLoopDetached('toolUse.batch-tail')")
    expect(src).toContain("continueLoopDetached('toolUse.ask-drained')")
    expect(src).toContain("continueLoopDetached('maxTokens.continue')")
  })

  it('spawn-manager: the kick-off and the watchdog both use the hardened paths', () => {
    const src = read('src/renderer/src/agent/engine/spawn-manager.ts')
    expect(src).toContain("continueLoopDetached('startSpawnLoop')")
    expect(src).toContain("logDiagnostic?.('SubAgentWatchdog'")
    expect(src).toContain('stall settle')
  })

  it('main process: the renderer console cap is a rolling window, not a lifetime quota', () => {
    const src = read('src/main/index.ts')
    expect(src).toContain('RENDERER_LOG_WINDOW_MS')
    expect(src).toContain('rendererLogWindowStart = now')
    expect(src).toContain('rendererLogged = 0')
    // The burst cap itself stays.
    expect(src).toContain('RENDERER_LOG_CAP = 40')
  })
})
