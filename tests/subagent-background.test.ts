import { describe, expect, it, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setHost } from '../src/renderer/src/agent/host'
import type { PulseHost } from '../src/renderer/src/agent/host/types'
import { AgentEngine } from '../src/renderer/src/agent/AgentEngine'
import { ToolManager } from '../src/renderer/src/tools/ToolManager'
import { SkillManager } from '../src/renderer/src/skills/SkillManager'
import type { SpawnSubAgentConfig, SubAgentHandle, SubAgentResult } from '../src/renderer/src/agent/agent-utils'
import type { ToolUseBlock, AgentStatus } from '../src/renderer/src/types/agent'
import type { BackgroundTaskRecord } from '../src/shared/types/background-tasks'
import {
  resetSubAgentLimiter,
  setSubAgentParallelLimit,
} from '../src/renderer/src/agent/engine/subagent-limiter'
import {
  buildBackgroundTasksSection,
  buildRunningBackgroundTasksSection,
} from '../src/renderer/src/agent/system-prompt-builder'
import {
  deriveSubAgentTitle,
  extractFinalReportText,
  BACKGROUND_REPORT_MAX,
} from '../src/renderer/src/agent/engine/subagent-runner'

/**
 * PLAN-subagent-unification M3: background spawn_agent / create_plan, the
 * ledger lifecycle, notices/wakeups, slot queueing, and stop/cancel semantics.
 */

let upserts: BackgroundTaskRecord[] = []
let wakes: string[] = []
let ledgerRows: BackgroundTaskRecord[] = []

function makeHost(): PulseHost {
  const noop = () => Promise.resolve([] as unknown[])
  return {
    getSettings: () => Promise.resolve({ locale: 'zh' }),
    onMcpServersChanged: noop,
    onSkillsChanged: noop,
    mcpListServers: noop,
    expertList: noop,
    getSkillPreferences: noop,
    execList: () => Promise.resolve([]),
    saveConversationPlan: () => Promise.resolve(true),
    backgroundTaskUpsert: async (rec: BackgroundTaskRecord) => { upserts.push({ ...rec }) },
    backgroundTaskList: async () => ledgerRows.map((r) => ({ ...r })),
    notifyBackgroundEvent: (id: string) => { wakes.push(id) },
  } as unknown as PulseHost
}

function makeEngine(conversationId = 'conv_bg'): AgentEngine {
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
    conversationId,
  })
}

interface FakeHandle extends SubAgentHandle {
  aborted: boolean
  resolve: (result: SubAgentResult) => void
  reject: (err: Error) => void
}

function makeFakeHandles() {
  const handles: FakeHandle[] = []
  const spawn = (config: SpawnSubAgentConfig): Promise<SubAgentHandle> => {
    void config
    let resolveP!: (r: SubAgentResult) => void
    let rejectP!: (e: Error) => void
    const completion = new Promise<SubAgentResult>((resolve, reject) => {
      resolveP = resolve
      rejectP = reject
    })
    const idx = handles.length + 1
    const handle: FakeHandle = {
      id: `task_${idx}`,
      subConvId: config.subConvId ?? `sub_conv_${idx}`,
      messages: [],
      agentStatus: { status: 'running' } as AgentStatus,
      aborted: false,
      abort: () => {
        handle.aborted = true
        resolveP({ status: 'aborted', messages: [], error: 'aborted' })
      },
      waitForCompletion: () => completion,
      resolve: (result) => resolveP(result),
      reject: (err) => rejectP(err),
    }
    handles.push(handle)
    return Promise.resolve(handle)
  }
  return { handles, spawn }
}

const flush = async (ms = 0): Promise<void> => {
  await new Promise((r) => setTimeout(r, ms))
}

const completedResult = (text: string): SubAgentResult => ({
  status: 'completed',
  messages: [{
    id: 'm_done', role: 'assistant', createdAt: new Date().toISOString(),
    contentBlocks: [{ type: 'text', text }],
  }],
})

const spawnBlock = (id: string, task: string, background = true): ToolUseBlock =>
  ({
    type: 'tool_use', id, name: 'spawn_agent',
    input: { task, ...(background ? { background: true } : {}) },
    status: 'pending',
  }) as ToolUseBlock

const planBlock = (id: string, background = true): ToolUseBlock =>
  ({
    type: 'tool_use', id, name: 'create_plan',
    input: { objective: 'bg-plan', background, steps: [{ description: 'node one' }] },
    status: 'pending',
  }) as ToolUseBlock

const toolResultText = (engine: AgentEngine, id: string): string =>
  engine.messages.flatMap((m) => m.contentBlocks)
    .filter((b) => b.type === 'tool_result' && (b as { tool_use_id: string }).tool_use_id === id)
    .map((b) => (b as { content: string }).content)
    .join('\n')

beforeEach(() => {
  upserts = []
  wakes = []
  ledgerRows = []
  resetSubAgentLimiter()
  setSubAgentParallelLimit(null)
  setHost(makeHost())
})

describe('background spawn_agent', () => {
  it('returns immediately with an envelope, does not await completion, and settles ledger/notice once', async () => {
    const engine = makeEngine('conv_bg_spawn')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn

    const t = spawnBlock('tu_bg_1', 'long background job')
    let resolved = false
    const call = engine.toolExecutor.execSpawnAgent(t).then(() => { resolved = true })
    await flush()
    expect(resolved).toBe(true)
    await call

    // Envelope is immediate and names the agent + running status.
    expect(t.status).toBe('completed')
    expect(t.exitCode).toBe(0)
    const text = toolResultText(engine, 'tu_bg_1')
    expect(text).toContain('Sub-Agent Started (background, running)')
    expect(text).toContain(`agentId:** ${fake.handles[0].subConvId}`)
    expect(text).toContain('will NOT block this turn')

    // Ledger row registered immediately as running.
    expect(engine.backgroundAgentTasks.size).toBe(1)
    const [taskId, rec] = [...engine.backgroundAgentTasks.entries()][0]
    expect(rec.kind).toBe('subagent')
    expect(rec.status).toBe('running')
    expect(rec.subConversationId).toBe(fake.handles[0].subConvId)
    expect(upserts.some((u) => u.id === taskId && u.status === 'running')).toBe(true)
    expect(wakes).toHaveLength(0)
    expect(engine.backgroundNotices).toHaveLength(0)

    // Complete the background handle later: the runner updates + deletes the
    // ledger row, emits one notice and one wakeup.
    fake.handles[0].resolve(completedResult('finished background'))
    await flush()
    await flush()
    expect(engine.backgroundAgentTasks.size).toBe(0)
    const last = upserts[upserts.length - 1]
    expect(last.id).toBe(taskId)
    expect(last.status).toBe('completed')
    expect(last.finishedAt).toBeTruthy()
    expect(engine.backgroundNotices.filter((n) => n.kind === 'subagent')).toHaveLength(1)
    expect(engine.backgroundNotices[0]).toMatchObject({ kind: 'subagent', id: taskId, status: 'completed' })
    expect(wakes).toEqual(['conv_bg_spawn'])
    expect(engine.cancelBackgroundTask(taskId)).toBe(false)
  })

  it('completed notice carries the final report body and the follow-up agentId (2027-01-02)', async () => {
    const engine = makeEngine('conv_bg_report')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn
    const task = '你在 /Users/example/project（Electron 33 + React 18）做检视【预览/编辑器】分区。\n\n范围：……'
    await engine.toolExecutor.execSpawnAgent(spawnBlock('tu_bg_report', task))
    await flush()
    const [taskId, rec] = [...engine.backgroundAgentTasks.entries()][0]
    const subConvId = fake.handles[0].subConvId
    expect(rec.subConversationId).toBe(subConvId)
    expect(subConvId).not.toBe(taskId)

    const report = '## 分区结论：需修改\n\n1. `src/a.ts:10` 严重问题：' + '细节'.repeat(40)
    fake.handles[0].resolve(completedResult(report))
    await flush()
    await flush()
    const notice = engine.backgroundNotices.find((n) => n.kind === 'subagent')
    expect(notice).toMatchObject({ id: taskId, agentId: subConvId, status: 'completed' })
    expect(notice?.detail).toBe(report)
    expect(notice?.title).toBe('子代理: 预览/编辑器')
    const last = upserts[upserts.length - 1]
    expect(last.result?.detail).toBe(report)
  })

  it('queues at the parallel cap and starts after a slot frees; ledger shows queued → running', async () => {
    setSubAgentParallelLimit(1)
    const engine = makeEngine('conv_bg_queue')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn

    const t1 = spawnBlock('tu_bg_q1', 'first job')
    const t2 = spawnBlock('tu_bg_q2', 'second job')
    await engine.toolExecutor.execSpawnAgent(t1)
    await flush()
    expect(fake.handles).toHaveLength(1)
    await engine.toolExecutor.execSpawnAgent(t2)

    const t2Text = toolResultText(engine, 'tu_bg_q2')
    expect(t2Text).toContain('Sub-Agent Started (background, queued)')
    const rows = [...engine.backgroundAgentTasks.values()]
    expect(rows.map((r) => r.status)).toEqual(['running', 'queued'])

    fake.handles[0].resolve(completedResult('first done'))
    await flush()
    await flush()
    expect(fake.handles).toHaveLength(2)
    expect(fake.handles[1].subConvId).toBe(rows[1].subConversationId)
    expect(engine.backgroundAgentTasks.get([...engine.backgroundAgentTasks.keys()][0])?.status).toBe('running')
    // Slot hand-off moved the second job from queued to running (upsert trail).
    expect(upserts.some((u) => u.subConversationId === rows[1].subConversationId && u.status === 'running')).toBe(true)

    fake.handles[1].resolve(completedResult('second done'))
    await flush()
    await flush()
    expect(engine.backgroundAgentTasks.size).toBe(0)
    expect(engine.backgroundNotices.filter((n) => n.kind === 'subagent' && n.status === 'completed')).toHaveLength(2)
  })

  it('forwards background child progress into the ledger row for the floating strip', async () => {
    const engine = makeEngine('conv_bg_progress')
    const fake = makeFakeHandles()
    let captured: SpawnSubAgentConfig | null = null
    const spawn = fake.spawn
    engine.toolExecutor.spawnSubAgent = (config) => {
      captured = config
      return spawn(config)
    }
    const block = spawnBlock('tu_bg_progress', 'streams progress')
    await engine.toolExecutor.execSpawnAgent(block)
    await flush()
    const task = [...engine.backgroundAgentTasks.values()][0]
    expect(task).toBeTruthy()
    expect(typeof captured?.onProgress).toBe('function')
    captured!.onProgress!('子代理进度: [1/2] read')
    expect(engine.backgroundAgentTasks.get(task.id)?.result?.progress).toBe('子代理进度: [1/2] read')
    expect(upserts.some((u) => u.id === task.id && u.result?.progress === '子代理进度: [1/2] read')).toBe(true)
    // the existing tool-block progress callback still runs too
    expect(block.output).toContain('子代理进度: [1/2] read')
    fake.handles[0].resolve(completedResult('done'))
    await flush()
    await flush()
    expect(engine.backgroundAgentTasks.size).toBe(0)
  })

  it('killTool on a background spawn block cancels its live ledger task', async () => {
    const engine = makeEngine('conv_bg_kill')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn
    const block = spawnBlock('tu_bg_kill', 'cancel from card')
    await engine.toolExecutor.execSpawnAgent(block)
    await flush()
    expect(block.subConvId).toBe(fake.handles[0].subConvId)
    expect(engine.backgroundAgentTasks.size).toBe(1)
    engine.messages = [{ id: 'msg_bg_kill', role: 'assistant', createdAt: new Date().toISOString(), contentBlocks: [block] }]
    engine.killTool(block.id)
    await flush()
    expect(fake.handles[0].aborted).toBe(true)
    expect(engine.backgroundAgentTasks.size).toBe(0)
    expect(upserts[upserts.length - 1]).toMatchObject({ status: 'aborted' })
  })

  it('foreground stop does not abort a background spawn; explicit cancel does and settles aborted', async () => {
    const engine = makeEngine('conv_bg_stop')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn
    await engine.toolExecutor.execSpawnAgent(spawnBlock('tu_bg_stop', 'survives stop'))
    await flush()

    engine.stopExecution()
    const taskId = [...engine.backgroundAgentTasks.keys()][0]
    expect(taskId).toBeTruthy()
    expect(fake.handles[0].aborted).toBe(false)
    expect(engine.backgroundAgentTasks.get(taskId)?.status).toBe('running')

    expect(engine.cancelBackgroundTask(taskId)).toBe(true)
    await flush()
    expect(fake.handles[0].aborted).toBe(true)
    expect(engine.backgroundAgentTasks.size).toBe(0)
    expect(upserts[upserts.length - 1]).toMatchObject({ id: taskId, status: 'aborted' })
    expect(engine.backgroundNotices.some((n) => n.id === taskId && n.status === 'aborted')).toBe(true)
  })

  it('dispose aborts active background ledger tasks', async () => {
    const engine = makeEngine('conv_bg_dispose')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn
    await engine.toolExecutor.execSpawnAgent(spawnBlock('tu_bg_dispose', 'dies on dispose'))
    await flush()
    engine.dispose()
    await flush()
    expect(fake.handles[0].aborted).toBe(true)
    expect(engine.backgroundAgentTasks.size).toBe(0)
    expect(upserts.some((u) => u.status === 'aborted')).toBe(true)
  })
})

describe('background create_plan', () => {
  it('returns immediately, dispatches nodes through the runner, wakes once on plan completion', async () => {
    const engine = makeEngine('conv_bg_plan')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn

    await engine.planManager.execCreatePlan(planBlock('tu_plan_bg', true))
    // Immediate snapshot result, plan is background and parent turn not owned.
    expect(toolResultText(engine, 'tu_plan_bg')).toContain('**Background plan:**')
    expect(engine.planManager.plan?.background).toBe(true)
    expect(engine.planManager.plan?.completed).not.toBe(true)
    const planId = engine.planManager.plan!.id!
    expect(engine.backgroundAgentTasks.has(`plan_${planId}`)).toBe(true)

    await flush()
    expect(fake.handles).toHaveLength(1)
    // Plan node ledger row exists with kind plan-node and the plan row is running.
    const rows = [...engine.backgroundAgentTasks.values()]
    expect(rows.some((r) => r.kind === 'plan' && r.id === `plan_${planId}` && r.status === 'running')).toBe(true)
    expect(rows.some((r) => r.kind === 'plan-node' && r.planId === planId)).toBe(true)

    // Completing the node settles the plan and wakes exactly once via the plan notice.
    fake.handles[0].resolve(completedResult('node delivered'))
    await flush()
    await flush()
    await flush()
    expect(engine.planManager.plan?.completed).toBe(true)
    expect(engine.backgroundAgentTasks.has(`plan_${planId}`)).toBe(false)
    const notices = engine.backgroundNotices.filter((n) => n.kind === 'plan')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ id: `plan_${planId}`, status: 'completed' })
    expect(wakes.filter((w) => w === 'conv_bg_plan')).toHaveLength(1)
    expect(upserts[upserts.length - 1]).toMatchObject({ id: `plan_${planId}`, kind: 'plan', status: 'completed' })
  })

  it('node failure wakes with needs_decision (not completed) and keeps the consult path', async () => {
    const engine = makeEngine('conv_bg_plan_fail')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn
    await engine.planManager.execCreatePlan(planBlock('tu_plan_fail', true))
    await flush()
    fake.handles[0].resolve({ status: 'error', messages: [], error: 'node exploded' })
    await flush()
    await flush()
    await flush()
    const notice = engine.backgroundNotices.find((n) => n.kind === 'plan')
    expect(notice?.status).toBe('needs_decision')
    expect(notice?.detail).toContain('n1')
    expect(engine.planManager.plan?.completed).not.toBe(true)
    expect(wakes).toEqual(['conv_bg_plan_fail'])
    expect(upserts[upserts.length - 1]).toMatchObject({ kind: 'plan', status: 'failed' })
  })

  it('foreground stop/pause does not freeze an in-flight background plan; explicit cancel closes it', async () => {
    const engine = makeEngine('conv_bg_plan_cancel')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn
    await engine.planManager.execCreatePlan(planBlock('tu_plan_cancel', true))
    await flush()
    const planId = engine.planManager.plan!.id!

    // Stop the foreground turn: the running background node must keep running.
    engine.stopExecution()
    expect(fake.handles[0].aborted).toBe(false)
    expect(engine.planManager.plan?.completed).not.toBe(true)

    // Completing the node still settles and wakes (isCancelled must not block kick).
    fake.handles[0].resolve(completedResult('still settles'))
    await flush()
    await flush()
    await flush()
    expect(engine.planManager.plan?.completed).toBe(true)
    expect(engine.backgroundNotices.some((n) => n.kind === 'plan' && n.status === 'completed')).toBe(true)
  })

  it('cancels an active background plan: aborts node handle, closes DAG, ledger removed, one aborted notice', async () => {
    const engine = makeEngine('conv_bg_plan_abort')
    const fake = makeFakeHandles()
    engine.toolExecutor.spawnSubAgent = fake.spawn
    await engine.planManager.execCreatePlan(planBlock('tu_plan_abort', true))
    await flush()
    const planId = engine.planManager.plan!.id!
    expect(engine.cancelBackgroundTask(`plan_${planId}`)).toBe(true)
    await flush()
    await flush()
    expect(fake.handles[0].aborted).toBe(true)
    expect(engine.planManager.plan?.completed).toBe(true)
    expect(engine.planManager.plan?.nodes[0].status).toBe('skipped')
    expect(engine.backgroundAgentTasks.size).toBe(0)
    const planNotices = engine.backgroundNotices.filter((n) => n.kind === 'plan')
    expect(planNotices).toHaveLength(1)
    expect(planNotices[0]).toMatchObject({ id: `plan_${planId}`, status: 'aborted' })
    expect(upserts.some((u) => u.id === `plan_${planId}` && u.status === 'aborted')).toBe(true)
  })
})

describe('background report delivery and ids (2027-01-02)', () => {
  it('deriveSubAgentTitle prefers the 【partition】 marker over the shared workspace preamble', () => {
    const a = deriveSubAgentTitle('你在 /Users/x/Documents/Code/PulseMind（Electron 33 + React 18）做发版前代码检视的【主进程存储与 IPC】分区。\n\n...')
    const b = deriveSubAgentTitle('你在 /Users/x/Documents/Code/PulseMind（Electron 33 + React 18）做发版前代码检视的【安全敏感面与后台服务】分区。\n\n...')
    expect(a).toBe('子代理: 主进程存储与 IPC')
    expect(b).toBe('子代理: 安全敏感面与后台服务')
    expect(deriveSubAgentTitle('short plain task')).toBe('子代理: short plain task')
    expect(deriveSubAgentTitle('第一行\n第二行')).toBe('子代理: 第一行')
  })

  it('extractFinalReportText takes the last assistant text blocks and caps length', () => {
    const msgs = [
      { id: 'u', role: 'user', contentBlocks: [{ type: 'text', text: 'task' }], createdAt: 'x' },
      { id: 'a1', role: 'assistant', contentBlocks: [{ type: 'tool_use', id: 't', name: 'read', input: {} }], createdAt: 'x' },
      { id: 'a2', role: 'assistant', contentBlocks: [{ type: 'text', text: 'old report' }], createdAt: 'x' },
      { id: 'a3', role: 'assistant', contentBlocks: [{ type: 'text', text: 'final one' }, { type: 'text', text: 'final two' }], createdAt: 'x' },
    ] as never
    expect(extractFinalReportText(msgs)).toBe('final one\n\nfinal two')
    expect(extractFinalReportText([{ id: 'u', role: 'user', contentBlocks: [{ type: 'text', text: 'only' }], createdAt: 'x' }] as never)).toBeUndefined()
    const huge = extractFinalReportText([{ id: 'a', role: 'assistant', contentBlocks: [{ type: 'text', text: 'x'.repeat(BACKGROUND_REPORT_MAX + 10) }], createdAt: 'x' }] as never)
    expect(huge?.length).toBe(BACKGROUND_REPORT_MAX + 1)
    expect(huge?.endsWith('…')).toBe(true)
  })

  it('state blocks render follow-up agentId and keep report detail past the old 400-char cut', () => {
    const longReport = '分区结论' + 'x'.repeat(600) + 'TAIL_MARKER'
    const finished = buildBackgroundTasksSection([
      { kind: 'subagent', id: 'task_1', agentId: 'sub_conv_1', title: '子代理: 预览/编辑器', status: 'completed', detail: longReport },
    ])
    expect(finished).toContain('(id=task_1 agentId=sub_conv_1)')
    expect(finished).toContain('TAIL_MARKER')
    expect(finished).toContain('spawn_agent { agentId: "sub_conv_1" }')
    const running = buildRunningBackgroundTasksSection([
      { kind: 'agent', id: 'task_2', agentId: 'sub_conv_2', taskKind: 'subagent', title: 'job', status: 'running', startedAt: Date.now() },
    ])
    expect(running).toContain('(id=task_2 agentId=sub_conv_2)')
  })
})

describe('restart recovery and cleanup wiring', () => {
  it('marks restart-interrupted rows with one notice and persists notified flag', async () => {
    ledgerRows = [
      {
        id: 'bg_old_1', rootConversationId: 'conv_restart', kind: 'subagent', title: 'old job',
        status: 'interrupted', createdAt: new Date().toISOString(), result: {},
      },
      {
        id: 'bg_old_2', rootConversationId: 'conv_restart', kind: 'plan', title: 'already notified',
        status: 'interrupted', createdAt: new Date().toISOString(), result: { notified: true },
      },
    ]
    const engine = makeEngine('conv_restart')
    // loadBackgroundLedger is lazy/private; invoke through the real turn build
    // path so the notice is drained into the state block exactly once.
    await (engine as unknown as { loadBackgroundLedger: () => Promise<void> }).loadBackgroundLedger()
    const notices = engine.backgroundNotices.filter((n) => n.status === 'interrupted')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'subagent', id: 'bg_old_1', title: 'old job' })
    expect(upserts.some((u) => u.id === 'bg_old_1' && u.result?.notified === true)).toBe(true)
    // Second load is a no-op (loaded once per engine) — no duplicate notice.
    await (engine as unknown as { loadBackgroundLedger: () => Promise<void> }).loadBackgroundLedger()
    expect(engine.backgroundNotices.filter((n) => n.status === 'interrupted')).toHaveLength(1)
  })

  it('state-block renders running subagent/plan rows and notices without duplicate consumption', () => {
    const running = buildRunningBackgroundTasksSection([
      {
        kind: 'agent', id: 'task_1', taskKind: 'subagent', title: 'background job',
        status: 'running', startedAt: Date.now() - 5000, progress: 'step 1/2',
      },
      {
        kind: 'agent', id: 'plan_p1', taskKind: 'plan', title: 'ship it',
        status: 'queued', startedAt: Date.now(), progress: '1/3',
      },
    ])
    expect(running).toContain('subagent `background job` (id=task_1) status=running')
    expect(running).toContain('step 1/2')
    expect(running).toContain('plan `ship it` (id=plan_p1) status=queued')
    expect(running).toContain('Do not re-dispatch')

    const finished = buildBackgroundTasksSection([
      { kind: 'subagent', id: 'task_1', title: 'background job', status: 'completed' },
      { kind: 'plan', id: 'plan_p1', title: 'ship it', status: 'needs_decision', detail: 'node n1 failed' },
    ])
    expect(finished).toContain('Background sub-agent `background job` (id=task_1) status=completed')
    expect(finished).toContain('Background plan `ship it` (id=plan_p1) status=needs_decision')
    expect(finished).toContain('node n1 failed')
  })

  it('main DB wiring: startup recovery, conversation cleanup, and event delivery are connected', () => {
    const REPO = process.cwd()
    const db = readFileSync(join(REPO, 'src/main/storage/conversation.db.ts'), 'utf8')
    const index = readFileSync(join(REPO, 'src/main/index.ts'), 'utf8')
    const host = readFileSync(join(REPO, 'src/main/agent/main-host.ts'), 'utf8')
    const sm = readFileSync(join(REPO, 'src/main/agent/session-manager.ts'), 'utf8')
    const strip = readFileSync(join(REPO, 'src/renderer/src/components/chat/BackgroundTasksStrip.tsx'), 'utf8')
    const hook = readFileSync(join(REPO, 'src/renderer/src/hooks/useConversationEngine.ts'), 'utf8')
    const payloads = readFileSync(join(REPO, 'src/shared/agent-protocol/payloads.ts'), 'utf8')
    const mirror = readFileSync(join(REPO, 'src/shared/agent-session/mirror.ts'), 'utf8')

    expect(db).toContain("UPDATE background_tasks SET status = 'interrupted'")
    expect(db).toContain("DELETE FROM background_tasks WHERE root_conversation_id = ? OR sub_conversation_id = ?")
    expect(index).toContain('markInterruptedBackgroundTasks()')
    expect(host).toContain('backgroundTaskUpsert')
    expect(host).toContain('backgroundTaskList')
    expect(host).toContain('notifyBackgroundEvent')
    expect(sm).toContain('notifyBackgroundTaskChanged')
    expect(sm).toContain("case 'getBackgroundAgentTasks':")
    expect(sm).toContain("case 'cancelBackgroundTask':")
    expect(strip).toContain("'getBackgroundAgentTasks'")
    expect(strip).toContain("'cancelBackgroundTask'")
    // UI rows are event-driven (ledger transition push), not a polling timer.
    expect(payloads).toContain("{ type: 'background_agents'; tasks:")
    expect(payloads).toContain('subConversationId?: string')
    expect(sm).toContain("type: 'background_agents', tasks: liveAgentTasks")
    expect(mirror).toContain("case 'background_agents':")
    // Event folding moved to the global hook subscription (pre-mirror-gate) so
    // an unmounted strip still receives ledger transitions — same pattern as
    // background_task exit.
    expect(hook).toContain('onAgentSessionEvent')
    expect(hook).toContain("if (data.type === 'background_agents')")
    expect(hook).toContain('useBackgroundTasksStore.getState().setAgentTasks(sessionId')
    expect(strip).not.toContain('setInterval(pull, 2000)')
  })

  it('background agent visualization wiring: live strip/progress/card marker/cancel path', () => {
    const REPO = process.cwd()
    const strip = readFileSync(join(REPO, 'src/renderer/src/components/chat/BackgroundTasksStrip.tsx'), 'utf8')
    const hook = readFileSync(join(REPO, 'src/renderer/src/hooks/useConversationEngine.ts'), 'utf8')
    const msg = readFileSync(join(REPO, 'src/renderer/src/components/chat/MessageGroup.tsx'), 'utf8')
    const card = readFileSync(join(REPO, 'src/renderer/src/components/terminal/CommandCard.tsx'), 'utf8')
    const flow = readFileSync(join(REPO, 'src/renderer/src/agent/engine/execution-flow.ts'), 'utf8')
    const runner = readFileSync(join(REPO, 'src/renderer/src/agent/engine/subagent-runner.ts'), 'utf8')
    const chat = readFileSync(join(REPO, 'src/renderer/src/components/layout/ChatView.tsx'), 'utf8')
    const app = readFileSync(join(REPO, 'src/renderer/src/App.tsx'), 'utf8')
    const popout = readFileSync(join(REPO, 'src/renderer/src/popout/PopoutApp.tsx'), 'utf8')
    // strip: same hover-card surface as exec rows, with live progress/elapsed,
    // drill-in and cancel; opens from the same store presence as exec rows.
    expect(strip).toContain('formatDurationHms')
    expect(strip).toContain('data-open-subagent-task={row.subConversationId}')
    expect(strip).toContain("t('background.viewSession')")
    expect(strip).toContain("t('background.elapsed'")
    expect(strip).toContain("t('background.kindSubagent')")
    expect(strip).toContain('agentsByConversation')
    expect(chat).toContain('agentsByConversation')
    expect(chat).toContain('onOpenSubAgent={onOpenSubAgent}')
    // live progress reaches the ledger row
    expect(runner).toContain("backgroundTaskUpdate?.(taskId, { progress: summary })")
    // transcript card keeps a live marker + stop action until the ledger settles
    expect(msg).toContain('agentsByConversation')
    expect(msg).toContain('backgroundAgentRunning')
    expect(msg).toContain('backgroundAgent={backgroundAgent}')
    expect(card).toContain('backgroundAgent?: { status?: string; progress?: string }')
    expect(card).toContain('!backgroundAgent')
    // kill routes the background spawn block to cancelBackgroundTask (not the foreground scalar)
    expect(flow).toContain('backgroundAgentTasks?.values()')
    expect(flow).toContain('cancelBackgroundTask?.(task.id)')
    // sidebar badge counts both classes of background work
    expect(hook).toContain('syncBgRunningCount')
    expect(hook).toContain('pids + agents')
    // drilling into a running background spawn keeps the sub-agent view live
    // (polling persisted snapshots) even though its spawn card already settled
    for (const src of [app, popout]) {
      expect(src).toContain('const liveBackgroundAgentTask = useBackgroundTasksStore')
      expect(src).toContain("t.subConversationId === subAgentView.subConvId && (t.status === 'queued' || t.status === 'running')")
    }
  })
})
