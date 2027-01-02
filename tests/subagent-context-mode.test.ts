import { describe, expect, it, beforeEach } from 'vitest'
import { setHost } from '../src/renderer/src/agent/host'
import type { PulseHost } from '../src/renderer/src/agent/host/types'
import {
  SubagentRunner,
  forkBudgetRejection,
  forkSnapshotIsWireLegal,
  type SubagentTaskSpec,
} from '../src/renderer/src/agent/engine/subagent-runner'
import type { EngineCore } from '../src/renderer/src/agent/engine/engine-core'
import type { AgentMessage } from '../src/renderer/src/types/agent'
import type { SpawnSubAgentConfig, SubAgentHandle, SubAgentResult } from '../src/renderer/src/agent/agent-utils'
import { resetSubAgentLimiter } from '../src/renderer/src/agent/engine/subagent-limiter'
import { activeForkDispatchCount, resetForkConcurrencyGate } from '../src/renderer/src/agent/engine/subagent-runner'
import { FORK_MAX_CONCURRENT } from '../src/renderer/src/agent/engine/engine-constants'

/**
 * PLAN-subagent-unification M2: isolated vs fork context assembly and the
 * fork seed handoff (the DB-side pointer lifecycle is covered by the probe).
 */

const parentMessages: AgentMessage[] = [
  {
    id: 'm1', role: 'user', createdAt: '2027-01-01T00:00:00.000Z',
    contentBlocks: [{ type: 'text', text: 'parent asks' }],
  },
  {
    id: 'm2', role: 'assistant', createdAt: '2027-01-01T00:00:01.000Z',
    contentBlocks: [{ type: 'text', text: 'parent answers' }],
  },
]

const snapshot = {
  snapshotId: 'snap_1',
  prefixRoot: 'conv_parent',
  prefixKey: 'pk_fixed',
  systemPrompt: 'SYS-BYTES',
  tools: [{ name: 'read', input_schema: { type: 'object' } }],
  sessionContext: '<session-context>SC</session-context>',
  finalMessages: parentMessages,
}

let seedCalls: unknown[] = []

function makeHost(): PulseHost {
  return {
    getSettings: () => Promise.resolve({}),
    saveForkSeed: async (input: unknown) => { seedCalls.push(input); return 'fseed_test' },
  } as unknown as PulseHost
}

function makeEngine(opts: {
  snapshot?: typeof snapshot | null
  messages?: AgentMessage[]
  contextLength?: number
  workspaceDir?: string
} = {}) {
  const messages = opts.messages ?? parentMessages
  return {
    opts: {
      conversationId: 'conv_parent', sessionRootId: 'conv_parent',
      maxTokens: 1024, contextLength: opts.contextLength ?? 128_000,
      workspaceDir: opts.workspaceDir ?? '/tmp/pm-ws',
    },
    messages,
    isSpawnedSubAgent: false,
    prefixSnapshot: opts.snapshot === undefined ? snapshot : opts.snapshot,
  } as unknown as EngineCore
}

const spec = (over: Partial<SubagentTaskSpec> = {}): SubagentTaskSpec => ({
  origin: { kind: 'spawn', toolUseId: 't1' },
  task: 'do the thing',
  taskMessage: '## 你的任务\ndo the thing',
  ...over,
})

beforeEach(() => {
  seedCalls = []
  resetSubAgentLimiter()
  resetForkConcurrencyGate()
  setHost(makeHost())
})

describe('SubagentRunner.prepareContext — isolated vs fork', () => {
  it('isolated: only the task message, reuses the parent session-context bytes when workspace matches', () => {
    const runner = new SubagentRunner(makeEngine())
    const ctx = runner.prepareContext(spec({ contextMode: 'isolated' }))
    expect(ctx.contextMode).toBe('isolated')
    expect(ctx.messages).toHaveLength(1)
    expect(ctx.messages[0].contentBlocks[0]).toEqual({ type: 'text', text: '## 你的任务\ndo the thing' })
    expect(ctx.inheritedMessageCount).toBe(0)
    expect(ctx.fixedPrefix).toBeUndefined()
    expect(ctx.sessionContextOverride).toBe(snapshot.sessionContext)
  })

  it('isolated with worktree rebuilds its own session-context (workspace differs)', () => {
    const runner = new SubagentRunner(makeEngine())
    const ctx = runner.prepareContext(spec({ contextMode: 'isolated', worktree: true }))
    expect(ctx.sessionContextOverride).toBeUndefined()
    expect(ctx.fixedPrefix).toBeUndefined()
  })

  it('fork: clones the full prefix messages, pins S/T/SC, and requests a shared seed', () => {
    const runner = new SubagentRunner(makeEngine())
    const ctx = runner.prepareContext(spec({ contextMode: 'fork' }))
    expect(ctx.contextMode).toBe('fork')
    expect(ctx.inheritedMessageCount).toBe(2)
    expect(ctx.messages).toHaveLength(3)
    expect(ctx.messages[2].contentBlocks[0]).toEqual({ type: 'text', text: '## 你的任务\ndo the thing' })
    expect(ctx.fixedPrefix).toEqual({
      systemPrompt: snapshot.systemPrompt,
      tools: snapshot.tools,
      sessionContext: snapshot.sessionContext,
    })
    expect(ctx.seedRequest).toEqual({
      rootConversationId: snapshot.prefixRoot,
      prefixKey: snapshot.prefixKey,
      sessionContext: snapshot.sessionContext,
      finalMessages: snapshot.finalMessages,
    })
    // Deep clone: child mutations never leak into the parent's snapshot.
    ;(ctx.messages[0].contentBlocks[0] as { text: string }).text = 'mutated by child'
    expect((parentMessages[0].contentBlocks[0] as { text: string }).text).toBe('parent asks')
  })

  it('fork downgrades to isolated when the snapshot is invalid or absent', () => {
    const invalid = new SubagentRunner(makeEngine({ snapshot: { ...snapshot, systemPrompt: '' } }))
    const a = invalid.prepareContext(spec({ contextMode: 'fork' }))
    expect(a.contextMode).toBe('isolated')
    expect(a.forkDowngradeReason).toBe('fork downgraded: invalid context snapshot')
    expect(a.messages).toHaveLength(1)
    expect(a.sessionContextOverride).toBe(snapshot.sessionContext)

    const empty = new SubagentRunner(makeEngine({ snapshot: null, messages: [] }))
    const b = empty.prepareContext(spec({ contextMode: 'fork' }))
    expect(b.contextMode).toBe('isolated')
    expect(b.forkDowngradeReason).toBe('fork downgraded: no context snapshot')
  })

  it('fork without a snapshot still inherits legal history; illegal history stays isolated', () => {
    const legal = new SubagentRunner(makeEngine({ snapshot: null }))
    const a = legal.prepareContext(spec({ contextMode: 'fork' }))
    expect(a.contextMode).toBe('fork')
    expect(a.inheritedMessageCount).toBe(2)
    expect(a.messages).toHaveLength(3)

    const broken: AgentMessage[] = [{
      id: 'bad', role: 'assistant', createdAt: '2027-01-01T00:00:00.000Z',
      contentBlocks: [{ type: 'tool_use', id: 'tu1', name: 'read', input: {} } as never],
    }]
    const illegal = new SubagentRunner(makeEngine({ snapshot: null, messages: broken }))
    const b = illegal.prepareContext(spec({ contextMode: 'fork' }))
    expect(b.contextMode).toBe('isolated')
    expect(b.forkDowngradeReason).toBe('fork downgraded: no context snapshot')
  })
})

describe('fork budget and wire legality gates', () => {
  it('wire legality requires a balanced tool_use/tool_result pair set', () => {
    const balanced: AgentMessage[] = [
      { id: 'a', role: 'assistant', createdAt: 'x', contentBlocks: [{ type: 'tool_use', id: 't1', name: 'read', input: {} } as never] },
      { id: 'b', role: 'user', createdAt: 'x', contentBlocks: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' } as never] },
    ]
    expect(forkSnapshotIsWireLegal(balanced)).toBe(true)
    expect(forkSnapshotIsWireLegal([balanced[0]])).toBe(false)
    expect(forkSnapshotIsWireLegal([balanced[1]])).toBe(false)
  })

  it('oversized fork contexts downgrade to isolated with a reason, keeping SC bytes', () => {
    const big: AgentMessage[] = [
      { id: 'u', role: 'user', createdAt: 'x', contentBlocks: [{ type: 'text', text: 'x'.repeat(80_000) }] },
      { id: 'a', role: 'assistant', createdAt: 'x', contentBlocks: [{ type: 'text', text: 'y' }] },
    ]
    const snapBig = { ...snapshot, finalMessages: big }
    expect(forkBudgetRejection(snapBig, { contextLength: 4000, maxTokens: 1024 })).toBe('fork downgraded: context too large')
    const runner = new SubagentRunner(makeEngine({ snapshot: snapBig, messages: big, contextLength: 4000 }))
    const ctx = runner.prepareContext(spec({ contextMode: 'fork' }))
    expect(ctx.contextMode).toBe('isolated')
    expect(ctx.forkDowngradeReason).toBe('fork downgraded: context too large')
    expect(ctx.messages).toHaveLength(1)
    expect(ctx.sessionContextOverride).toBe(snapshot.sessionContext)
  })
})

describe('runner dispatch hands the fork seed / fixed prefix to the spawn config', () => {
  it('foreground fork saves the seed, pins S/T and passes initialMessages', async () => {
    let captured: SpawnSubAgentConfig | null = null
    const completed: SubAgentResult = {
      status: 'completed',
      messages: [{ id: 'sub_a', role: 'assistant', createdAt: 'x', contentBlocks: [{ type: 'text', text: 'done' }] }],
    }
    const engine = makeEngine() as unknown as EngineCore & { spawnSubAgent: (c: SpawnSubAgentConfig) => Promise<SubAgentHandle> }
    engine.spawnSubAgent = async (config) => {
      captured = config
      return {
        id: 'h1', subConvId: 'sub_ctx', messages: [], agentStatus: { status: 'completed' },
        abort: () => {},
        waitForCompletion: async () => completed,
      }
    }
    const runner = new SubagentRunner(engine)
    const out = await runner.dispatch(spec({ contextMode: 'fork', title: 'fork child' }))
    expect(out.kind).toBe('completed')
    expect(out.contextMode).toBe('fork')
    expect(out.inheritedMessageCount).toBe(2)
    expect(seedCalls).toEqual([{
      rootConversationId: snapshot.prefixRoot,
      prefixKey: snapshot.prefixKey,
      sessionContext: snapshot.sessionContext,
      finalMessages: snapshot.finalMessages,
    }])
    expect(captured!.fixedPrefix).toEqual({
      systemPrompt: snapshot.systemPrompt,
      tools: snapshot.tools,
      sessionContext: snapshot.sessionContext,
    })
    expect(captured!.contextMode).toBe('fork')
    expect(captured!.initialMessages).toHaveLength(3)
    expect(captured!.seedReady).toBeDefined()
    await expect(captured!.seedReady).resolves.toBe('fseed_test')
    expect(captured!.inheritedMessageCount).toBe(2)
  })
})


describe('fork concurrency gate (FORK_MAX_CONCURRENT)', () => {
  const completedResult: SubAgentResult = {
    status: 'completed',
    messages: [{ id: 'done', role: 'assistant', createdAt: 'x', contentBlocks: [{ type: 'text', text: 'done' }] }],
  }

  it('foreground: extra forks past the cap downgrade to isolated and slots release on settlement', async () => {
    const configs: SpawnSubAgentConfig[] = []
    const pending: Array<(r: SubAgentResult) => void> = []
    const engine = makeEngine() as unknown as EngineCore & { spawnSubAgent: (c: SpawnSubAgentConfig) => Promise<SubAgentHandle> }
    engine.spawnSubAgent = async (config) => {
      configs.push(config)
      if (config.contextMode === 'isolated') {
        return {
          id: `h_iso`, subConvId: `sub_iso`, messages: [], agentStatus: { status: 'completed' },
          abort: () => {}, waitForCompletion: async () => completedResult,
        }
      }
      return {
        id: `h${configs.length}`, subConvId: `sub_${configs.length}`, messages: [], agentStatus: { status: 'running' },
        abort: () => {},
        waitForCompletion: () => new Promise<SubAgentResult>((resolve) => { pending.push(resolve) }),
      }
    }
    const runner = new SubagentRunner(engine)
    const forked = Array.from({ length: FORK_MAX_CONCURRENT }, (_, i) =>
      runner.dispatch(spec({ contextMode: 'fork', task: `t${i}`, taskMessage: `task-${i}` })))
    for (let i = 0; i < 20 && configs.length < FORK_MAX_CONCURRENT; i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
    expect(configs).toHaveLength(FORK_MAX_CONCURRENT)
    expect(activeForkDispatchCount()).toBe(FORK_MAX_CONCURRENT)

    const extra = await runner.dispatch(spec({ contextMode: 'fork', task: 'extra', taskMessage: 'extra-task' }))
    expect(extra.kind).toBe('completed')
    expect(extra.contextMode).toBe('isolated')
    expect(extra.forkDowngradeReason).toBe('fork downgraded: too many concurrent forks')
    expect(extra.inheritedMessageCount).toBe(0)
    const extraConfig = configs[configs.length - 1]
    expect(extraConfig.contextMode).toBe('isolated')
    expect(extraConfig.fixedPrefix).toBeUndefined()
    expect(extraConfig.initialMessages).toHaveLength(1)

    for (const resolve of pending) resolve(completedResult)
    const outcomes = await Promise.all(forked)
    expect(outcomes.every((o) => o.contextMode === 'fork')).toBe(true)
    expect(pending).toHaveLength(FORK_MAX_CONCURRENT)
    expect(activeForkDispatchCount()).toBe(0)
  })

  it('background: fork reservations are held until settlement and released on abort', async () => {
    const configs: SpawnSubAgentConfig[] = []
    const handles: Array<SubAgentHandle> = []
    let releaseWaiters: Array<(r: SubAgentResult) => void> = []
    const engine = makeEngine() as unknown as EngineCore & {
      spawnSubAgent: (c: SpawnSubAgentConfig) => Promise<SubAgentHandle>
      backgroundTaskRegister?: (t: unknown) => void
      backgroundTaskUpdate?: (id: string, patch: unknown) => void
      backgroundTaskBindAbort?: (id: string, fn: () => void) => void
      backgroundTaskComplete?: (id: string, patch: unknown) => void
    }
    engine.backgroundTaskRegister = () => {}
    engine.backgroundTaskUpdate = () => {}
    engine.backgroundTaskBindAbort = () => {}
    engine.backgroundTaskComplete = () => {}
    engine.spawnSubAgent = async (config) => {
      configs.push(config)
      let resolveWait!: (r: SubAgentResult) => void
      const wait = new Promise<SubAgentResult>((resolve) => { resolveWait = resolve; releaseWaiters.push(resolve) })
      const handle: SubAgentHandle = {
        id: `h${configs.length}`, subConvId: `sub_${configs.length}`, messages: [], agentStatus: { status: 'running' },
        abort: () => resolveWait({ messages: [], status: 'aborted' }),
        waitForCompletion: () => wait,
      }
      handles.push(handle)
      return handle
    }
    const runner = new SubagentRunner(engine)
    const first = await Promise.all(Array.from({ length: FORK_MAX_CONCURRENT }, (_, i) => runner.dispatch(
      spec({ contextMode: 'fork', runMode: 'background', task: `bg${i}`, taskMessage: `bg-task-${i}` }))))
    for (let i = 0; i < 20 && handles.length < FORK_MAX_CONCURRENT; i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
    expect(first.every((o) => o.kind === 'started' && o.contextMode === 'fork')).toBe(true)
    expect(activeForkDispatchCount()).toBe(FORK_MAX_CONCURRENT)

    const extra = await runner.dispatch(spec({ contextMode: 'fork', runMode: 'background', task: 'bg-extra', taskMessage: 'bg-extra-task' }))
    expect(extra.contextMode).toBe('isolated')
    expect(extra.forkDowngradeReason).toBe('fork downgraded: too many concurrent forks')
    await new Promise((r) => setTimeout(r, 0))
    expect(configs[configs.length - 1].contextMode).toBe('isolated')

    // Abort one live background fork: its reservation returns immediately.
    handles[0].abort()
    await new Promise((r) => setTimeout(r, 0))
    expect(activeForkDispatchCount()).toBe(FORK_MAX_CONCURRENT - 1)
    const next = await runner.dispatch(spec({ contextMode: 'fork', runMode: 'background', task: 'bg-next', taskMessage: 'bg-next-task' }))
    expect(next.contextMode).toBe('fork')
    // Cleanup: settle every remaining background handle.
    for (const h of handles.slice(1)) h.abort()
    await new Promise((r) => setTimeout(r, 0))
    expect(activeForkDispatchCount()).toBe(0)
    releaseWaiters = []
  })
})
