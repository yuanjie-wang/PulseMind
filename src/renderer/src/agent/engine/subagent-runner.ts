// ── SubagentRunner (PLAN-subagent-unification M1/M2/M3) ────────────────
// Unified dispatch primitive for spawn_agent and plan nodes: slot budget,
// isolated/fork context assembly, engine construction via SpawnManager,
// foreground/background branching. Prompt composition belongs to the shared
// core builder; task-specific guidance rides the first user message.
import type { EngineCore } from './engine-core'
import type { SubAgentHandle, SubAgentResult, SpawnSubAgentConfig } from '../agent-utils'
import type { AgentMessage } from '../../types/agent'
import type { FixedPrefix } from '../AgentEngine'
import { generateMsgId } from '../agent-utils'
import { getHost } from '../host'
import type { SaveForkSeedRequest } from '../../../../shared/types/conversation'
import {
  acquireSubAgentSlot,
  activeSubAgentCount,
  getSubAgentParallelLimit,
  queuedSubAgentCount,
  subAgentBudgetKey,
  tryAcquireSubAgentSlot,
  type ReleaseSubAgentSlot,
} from './subagent-limiter'
import { copyTokensOf, estimateTextTokens } from './context-estimate'
import { fitLineOf } from './window-budget'
import { FORK_MAX_CONCURRENT, FORK_MAX_CONTEXT_RATIO, FORK_MAX_SNAPSHOT_BYTES } from './engine-constants'

export interface SubagentTaskSpec {
  origin: { kind: 'spawn' | 'plan-node'; toolUseId?: string; planNodeId?: string }
  /** Owning background plan id (M3 plan-node ledger rows). */
  planId?: string
  onTaskId?: (taskId: string) => void
  task: string
  /** Fully composed first user message (task + report contract/upstream/explore guidance). */
  taskMessage: string
  title?: string
  contextMode?: 'isolated' | 'fork'
  runMode?: 'foreground' | 'background'
  preset?: 'explore'
  worktree?: boolean
  agentId?: string
  planSplit?: { nodeRef: string; attemptId: string; createdIds: string[] }
  maxLoopIterations?: number
  onProgress?: (summary: string) => void
  onSubConvId?: (subConvId: string) => void
  onSlotAcquired?: () => void
  onHandle?: (handle: SubAgentHandle) => void
  onQueued?: (msg: string) => void
}

export interface SubagentDispatchOutcome {
  kind: 'completed' | 'started' | 'slot-denied' | 'followup-missing'
  handle?: SubAgentHandle
  result?: SubAgentResult
  contextMode: 'isolated' | 'fork'
  forkDowngradeReason?: string
  inheritedMessageCount: number
  nested?: boolean
  busy?: number
  queued?: number
  parallelLimit?: number
  /** For kind='started': immediate status of the background task. */
  backgroundStatus?: 'queued' | 'running'
}

function deepCloneMessages(messages: AgentMessage[]): AgentMessage[] {
  if (typeof structuredClone === 'function') {
    try { return structuredClone(messages) } catch { /* fall through */ }
  }
  return JSON.parse(JSON.stringify(messages)) as AgentMessage[]
}

/** Validate that every tool_use has a matching tool_result and vice versa —
 *  a fork must never hand an illegal wire prefix to the child engine. */
export function forkSnapshotIsWireLegal(messages: AgentMessage[]): boolean {
  const uses = new Set<string>()
  const results = new Set<string>()
  for (const m of messages) {
    for (const b of m.contentBlocks || []) {
      if (b.type === 'tool_use') uses.add(b.id)
      else if (b.type === 'tool_result') results.add(b.tool_use_id)
    }
  }
  if (uses.size !== results.size) return false
  for (const id of uses) if (!results.has(id)) return false
  for (const id of results) if (!uses.has(id)) return false
  return true
}

export function forkBudgetRejection(
  snapshot: { systemPrompt: string; tools: unknown[]; sessionContext: string | null; finalMessages: AgentMessage[] },
  opts: { contextLength?: number; maxTokens: number },
): string | null {
  const totalWindow = opts.contextLength || 128_000
  const line = fitLineOf(totalWindow, opts.maxTokens)
  const fixed = estimateTextTokens(snapshot.systemPrompt)
    + estimateTextTokens(JSON.stringify(snapshot.tools))
    + estimateTextTokens(snapshot.sessionContext ?? '')
  const tokens = copyTokensOf(snapshot.finalMessages, fixed)
  if (tokens > line || tokens > totalWindow * FORK_MAX_CONTEXT_RATIO) return 'fork downgraded: context too large'
  try {
    const bytes = JSON.stringify({ sessionContext: snapshot.sessionContext, finalMessages: snapshot.finalMessages }).length
    if (bytes > FORK_MAX_SNAPSHOT_BYTES) return 'fork downgraded: context too large'
  } catch { return 'fork downgraded: context too large' }
  return null
}

let activeForkDispatches = 0

/** Active fork dispatches counted against FORK_MAX_CONCURRENT. */
export function activeForkDispatchCount(): number {
  return activeForkDispatches
}

/** Test seam: drop module-level fork accounting between suites. */
export function resetForkConcurrencyGate(): void {
  activeForkDispatches = 0
}

/** Reserve one concurrent fork slot, or null when the cap is reached — the
 *  caller downgrades that dispatch to isolated with a reason. */
function tryReserveForkSlot(): (() => void) | null {
  if (activeForkDispatches >= FORK_MAX_CONCURRENT) return null
  activeForkDispatches += 1
  let released = false
  return () => {
    if (released) return
    released = true
    activeForkDispatches = Math.max(0, activeForkDispatches - 1)
  }
}

/** Derive a readable, collision-resistant title for a sub-agent dispatch.
 *  Many tasks open with the same workspace/role preamble (observed 2027-01-02:
 *  six parallel review agents all titled "子代理: 你在 /Users/...（Electron 33 +"),
 *  making background notices indistinguishable. Prefer a 【partition】 marker
 *  on the first line, else fall back to the clipped first line. */
export function deriveSubAgentTitle(task: string): string {
  const firstLine = (task.split('\n').find((line) => line.trim()) ?? task).trim()
  const marker = firstLine.match(/【([^】]{1,60})】/)
  const label = marker ? marker[1].trim() : firstLine.slice(0, 60)
  return `子代理: ${label || 'task'}`
}

/** Upper bound for a background sub-agent's delivered final report text. */
export const BACKGROUND_REPORT_MAX = 10_000

/** Final report body from a settled sub-agent transcript: the last assistant
 *  message's text blocks (falling back to the last assistant text anywhere).
 *  Background notices carry it so the parent can relay results without
 *  re-asking — before 2027-01-02 completed notices dropped the report body. */
export function extractFinalReportText(messages: AgentMessage[] | undefined, max = BACKGROUND_REPORT_MAX): string | undefined {
  if (!messages?.length) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'assistant') continue
    const text = (message.contentBlocks ?? [])
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof (b as { text?: unknown }).text === 'string')
      .map((b) => b.text)
      .join('\n\n')
      .trim()
    if (!text) continue
    return text.length > max ? `${text.slice(0, max)}…` : text
  }
  return undefined
}

function mintSubId(): string {
  return `sub_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
}

export class SubagentRunner {
  constructor(private engine: EngineCore) {}

  /** Prefer the ToolExecutor's late-wired spawn/follow-up hooks when present:
   *  tests (and late bindings) override them there, while AgentEngine's own
   *  arrows delegate to the same SpawnManager in production. */
  private spawnFn(): ((config: SpawnSubAgentConfig) => Promise<SubAgentHandle>) | undefined {
    const te = (this.engine as unknown as { toolExecutor?: { spawnSubAgent?: (config: SpawnSubAgentConfig) => Promise<SubAgentHandle> } }).toolExecutor
    return te?.spawnSubAgent ?? this.engine.spawnSubAgent
  }

  private followUpFn(): ((subConvId: string, task: string) => SubAgentHandle | null) | undefined {
    const te = (this.engine as unknown as { toolExecutor?: { followUpSubAgent?: (subConvId: string, task: string) => SubAgentHandle | null } }).toolExecutor
    return te?.followUpSubAgent ?? this.engine.followUpSubAgent
  }

  /** Resolve the message prefix + fixed S/T prefix for a fresh sub-agent. */
  prepareContext(spec: SubagentTaskSpec): {
    contextMode: 'isolated' | 'fork'
    forkDowngradeReason?: string
    messages: AgentMessage[]
    inheritedMessageCount: number
    fixedPrefix?: FixedPrefix
    sessionContextOverride?: string | null
    seedRequest?: SaveForkSeedRequest
  } {
    const taskMessage: AgentMessage = {
      id: generateMsgId(),
      role: 'user',
      contentBlocks: [{ type: 'text', text: spec.taskMessage }],
      createdAt: new Date().toISOString(),
    }
    const requested = spec.contextMode ?? 'isolated'
    const snapshot = this.engine.prefixSnapshot ?? null
    if (requested === 'fork') {
      if (!snapshot) {
        // Empty snapshot: fall back to the parent's legal history if it ends on
        // a complete turn boundary. The child still builds its own S/T (same
        // lineage, same inputs) and inherits the history messages.
        const history = this.engine.messages
        if (history.length > 0 && forkSnapshotIsWireLegal(history)) {
          const copy = deepCloneMessages(history)
          return {
            contextMode: 'fork',
            messages: [...copy, taskMessage],
            inheritedMessageCount: copy.length,
          }
        }
        return {
          contextMode: 'isolated',
          forkDowngradeReason: 'fork downgraded: no context snapshot',
          messages: [taskMessage],
          inheritedMessageCount: 0,
        }
      }
      if (!snapshot.systemPrompt || !Array.isArray(snapshot.tools) || !forkSnapshotIsWireLegal(snapshot.finalMessages)) {
        return {
          contextMode: 'isolated',
          forkDowngradeReason: 'fork downgraded: invalid context snapshot',
          messages: [taskMessage],
          inheritedMessageCount: 0,
          sessionContextOverride: this.reusableSessionContext(spec),
        }
      }
      const budgetRejection = forkBudgetRejection(snapshot, this.engine.opts)
      if (budgetRejection) {
        return {
          contextMode: 'isolated',
          forkDowngradeReason: budgetRejection,
          messages: [taskMessage],
          inheritedMessageCount: 0,
          sessionContextOverride: this.reusableSessionContext(spec, snapshot.sessionContext),
        }
      }
      const prefix = deepCloneMessages(snapshot.finalMessages)
      return {
        contextMode: 'fork',
        messages: [...prefix, taskMessage],
        inheritedMessageCount: prefix.length,
        fixedPrefix: {
          systemPrompt: snapshot.systemPrompt,
          tools: snapshot.tools,
          sessionContext: snapshot.sessionContext,
        },
        seedRequest: {
          rootConversationId: snapshot.prefixRoot,
          prefixKey: snapshot.prefixKey,
          sessionContext: snapshot.sessionContext,
          finalMessages: snapshot.finalMessages,
        },
      }
    }
    return {
      contextMode: 'isolated',
      messages: [taskMessage],
      inheritedMessageCount: 0,
      sessionContextOverride: this.reusableSessionContext(spec),
    }
  }

  /** Isolated children reuse the parent's leading session-context bytes when
   *  the workspace matches (same cacheable prefix); a worktree has its own
   *  workspace and therefore builds its own. */
  private reusableSessionContext(spec: SubagentTaskSpec, snapshotContext?: string | null): string | null | undefined {
    if (spec.worktree) return undefined
    const snapshot = this.engine.prefixSnapshot ?? null
    if (snapshotContext !== undefined) return snapshotContext
    if (snapshot) return snapshot.sessionContext
    return undefined
  }

  /** Fork concurrency gate tripped: keep only the task message and reuse the
   *  parent's cacheable session-context bytes, exactly like budget downgrades. */
  private downgradeForkContext(
    spec: SubagentTaskSpec,
    ctx: ReturnType<SubagentRunner['prepareContext']>,
    reason: string,
  ): ReturnType<SubagentRunner['prepareContext']> {
    const taskMessage = ctx.messages[ctx.messages.length - 1]
    return {
      contextMode: 'isolated',
      forkDowngradeReason: reason,
      messages: [taskMessage],
      inheritedMessageCount: 0,
      sessionContextOverride: this.reusableSessionContext(spec, ctx.fixedPrefix?.sessionContext),
    }
  }

  private startSeed(spec: SubagentTaskSpec, ctx: ReturnType<SubagentRunner['prepareContext']>): Promise<string | null> | undefined {
    if (ctx.contextMode !== 'fork' || !ctx.seedRequest) return undefined
    const host = getHost() as unknown as { saveForkSeed?: (input: SaveForkSeedRequest) => Promise<string> }
    if (typeof host.saveForkSeed !== 'function') return undefined
    return host.saveForkSeed(ctx.seedRequest).then(
      (id) => id,
      (err) => {
        console.warn('[SubagentRunner] fork seed persistence failed:', err instanceof Error ? err.message : err)
        return null
      }
    )
  }

  private buildSpawnConfig(
    spec: SubagentTaskSpec,
    ctx: ReturnType<SubagentRunner['prepareContext']>,
    seedReady: Promise<string | null> | undefined,
    subConvId?: string,
  ): SpawnSubAgentConfig {
    return {
      initialMessages: ctx.messages,
      title: spec.title,
      ...(subConvId ? { subConvId } : {}),
      ...(spec.preset === 'explore' ? { policy: { explore: true } } : {}),
      ...(spec.planSplit ? { planSplit: spec.planSplit } : {}),
      ...(spec.worktree ? { worktree: true } : {}),
      ...(ctx.fixedPrefix ? { fixedPrefix: ctx.fixedPrefix } : {}),
      ...(ctx.sessionContextOverride !== undefined ? { sessionContextOverride: ctx.sessionContextOverride } : {}),
      contextMode: ctx.contextMode,
      contextModeRequested: spec.contextMode,
      inheritedMessageCount: seedReady ? ctx.inheritedMessageCount : 0,
      ...(seedReady ? { seedReady } : {}),
      ...(spec.runMode === 'background' ? { background: true } : {}),
      ...(spec.onProgress ? { onProgress: spec.onProgress } : {}),
      maxTokens: this.engine.opts.maxTokens,
      maxLoopIterations: spec.maxLoopIterations,
    }
  }

  async dispatch(spec: SubagentTaskSpec): Promise<SubagentDispatchOutcome> {
    if (spec.runMode === 'background') return this.dispatchBackground(spec)
    const budgetKey = subAgentBudgetKey(this.engine.opts)
    const nested = this.engine.isSpawnedSubAgent || this.engine.opts.sessionRole === 'subagent'
    const busy = activeSubAgentCount(budgetKey)
    const queued = queuedSubAgentCount(budgetKey)
    const parallelLimit = getSubAgentParallelLimit()
    if (!nested && (busy >= parallelLimit || queued > 0)) {
      spec.onQueued?.(`排队中：本会话已有 ${busy} 个子代理在运行（上限 ${parallelLimit} 个），前面还有 ${queued} 个等待空位…`)
    }
    const release: ReleaseSubAgentSlot | null = nested ? tryAcquireSubAgentSlot(budgetKey) : await acquireSubAgentSlot(budgetKey)
    if (!release) {
      return {
        kind: 'slot-denied',
        contextMode: spec.contextMode ?? 'isolated',
        inheritedMessageCount: 0,
        nested,
        busy,
        queued,
        parallelLimit,
      }
    }
    let forkRelease: (() => void) | null = null
    try {
      spec.onSlotAcquired?.()
      if (spec.agentId) {
        const followUp = this.followUpFn()
        if (!followUp) throw new Error('follow-up registry unavailable')
        const handle = followUp(spec.agentId, spec.task)
        if (!handle) {
          return { kind: 'followup-missing', contextMode: spec.contextMode ?? 'isolated', inheritedMessageCount: 0 }
        }
        spec.onSubConvId?.(handle.subConvId)
        spec.onHandle?.(handle)
        const result = await handle.waitForCompletion()
        return { kind: 'completed', handle, result, contextMode: spec.contextMode ?? 'isolated', inheritedMessageCount: 0 }
      }

      let ctx = this.prepareContext(spec)
      if (ctx.contextMode === 'fork') {
        forkRelease = tryReserveForkSlot()
        if (!forkRelease) ctx = this.downgradeForkContext(spec, ctx, 'fork downgraded: too many concurrent forks')
      }
      const spawn = this.spawnFn()
      if (!spawn) throw new Error('spawnSubAgent unavailable')
      const seedReady = this.startSeed(spec, ctx)
      const handle = await spawn(this.buildSpawnConfig(spec, ctx, seedReady))
      spec.onSubConvId?.(handle.subConvId)
      spec.onHandle?.(handle)
      const result = await handle.waitForCompletion()
      return {
        kind: 'completed',
        handle,
        result,
        contextMode: ctx.contextMode,
        forkDowngradeReason: ctx.forkDowngradeReason,
        inheritedMessageCount: ctx.inheritedMessageCount,
      }
    } finally {
      forkRelease?.()
      release()
    }
  }

  /** Background dispatch: returns a handle/envelope immediately even when the
   *  session slot cap forces a queued wait. The runner owns slot acquire +
   *  release, ledger updates, and completion notices. */
  private dispatchBackground(spec: SubagentTaskSpec): SubagentDispatchOutcome {
    const budgetKey = subAgentBudgetKey(this.engine.opts)
    const nested = this.engine.isSpawnedSubAgent || this.engine.opts.sessionRole === 'subagent'
    const busy = activeSubAgentCount(budgetKey)
    const queuedBefore = queuedSubAgentCount(budgetKey)
    const parallelLimit = getSubAgentParallelLimit()
    let ctx = spec.agentId ? null : this.prepareContext(spec)
    let forkRelease: (() => void) | null = null
    if (ctx && ctx.contextMode === 'fork') {
      forkRelease = tryReserveForkSlot()
      if (!forkRelease) ctx = this.downgradeForkContext(spec, ctx, 'fork downgraded: too many concurrent forks')
    }
    const seedReady = ctx ? this.startSeed(spec, ctx) : undefined
    const contextMode = ctx ? ctx.contextMode : (spec.contextMode ?? 'isolated')

    // Immediate slot attempt (nested never queues; top-level only jumps ahead
    // when the FIFO line is empty). If the cap is full this stays null and the
    // job waits in the background queue; the envelope returns status=queued.
    let immediateRelease: ReleaseSubAgentSlot | null = null
    if (nested || queuedBefore === 0) immediateRelease = tryAcquireSubAgentSlot(budgetKey)
    if (nested && !immediateRelease) {
      forkRelease?.()
      return {
        kind: 'slot-denied',
        contextMode,
        inheritedMessageCount: 0,
        nested,
        busy,
        queued: queuedBefore,
        parallelLimit,
      }
    }

    const taskId = mintSubId()
    const subConvId = spec.agentId || mintSubId()
    const title = spec.title || deriveSubAgentTitle(spec.task)
    const ledgerKind = spec.origin.kind === 'plan-node' ? 'plan-node' : 'subagent'
    const backgroundStatus: 'queued' | 'running' = immediateRelease ? 'running' : 'queued'
    this.engine.backgroundTaskRegister?.({
      id: taskId,
      kind: ledgerKind,
      title,
      status: backgroundStatus,
      subConversationId: subConvId,
      ...(spec.planId || spec.origin.planNodeId ? { planId: spec.planId ?? spec.origin.planNodeId } : {}),
    })
    spec.onTaskId?.(taskId)

    // Mirror the child's progress into the ledger row so the floating strip /
    // transcript card can show live activity, then forward to the caller's own
    // progress hook (spawn_agent's tool block). A progress callback must never
    // break the child's settlement path — log and continue.
    const reportProgress = (summary: string): void => {
      try { this.engine.backgroundTaskUpdate?.(taskId, { progress: summary }) } catch { /* ledger best-effort */ }
      try { spec.onProgress?.(summary) } catch (err) {
        console.warn('[SubagentRunner] background progress callback failed:', err instanceof Error ? err.message : err)
      }
    }

    let settled = false
    let cancelled = false
    let realHandle: SubAgentHandle | null = null
    let resolveCompletion!: (result: SubAgentResult) => void
    const completion = new Promise<SubAgentResult>((resolve) => { resolveCompletion = resolve })
    const completeOnce = (result: SubAgentResult): void => {
      if (settled) return
      settled = true
      forkRelease?.()
      const status = result.status === 'completed' ? 'completed' : result.status === 'aborted' ? 'aborted' : 'failed'
      const detail = result.status === 'completed'
        ? extractFinalReportText(result.messages)
        : result.error || (result.status === 'aborted' ? '已中止' : undefined)
      this.engine.backgroundTaskComplete?.(taskId, {
        status,
        ...(detail ? { detail } : {}),
        result: { ...(result.outputTokens != null ? { outputTokens: result.outputTokens } : {}) },
      })
      resolveCompletion(result)
    }

    const handle: SubAgentHandle = {
      id: taskId,
      subConvId,
      get messages() { return realHandle?.messages ?? [] },
      get agentStatus() { return realHandle?.agentStatus ?? (cancelled ? { status: 'idle' } : { status: 'queued' }) },
      abort: () => {
        cancelled = true
        if (realHandle) {
          realHandle.abort()
          // stopExecution settles the child's completion promise; also close
          // the handle immediately so a listener sees the abort without waiting
          // for the engine's teardown microtask.
          completeOnce({ messages: realHandle.messages, status: 'aborted' })
          return
        }
        completeOnce({ messages: [], status: 'aborted' })
      },
      waitForCompletion: () => completion,
    }
    this.engine.backgroundTaskBindAbort?.(taskId, () => handle.abort())

    const slotPromise: Promise<ReleaseSubAgentSlot | null> = immediateRelease
      ? Promise.resolve(immediateRelease)
      : acquireSubAgentSlot(budgetKey, { background: true })
    if (backgroundStatus === 'queued') {
      spec.onQueued?.(`排队中：本会话已有 ${busy} 个子代理在运行（上限 ${parallelLimit} 个），前面还有 ${queuedBefore} 个等待空位…`)
    }
    spec.onHandle?.(handle)
    spec.onSubConvId?.(subConvId)

    void slotPromise.then(async (release) => {
      if (!release) {
        completeOnce({ messages: [], status: 'aborted' })
        return
      }
      if (cancelled) {
        release()
        completeOnce({ messages: [], status: 'aborted' })
        return
      }
      try {
        if (spec.agentId) {
          const followUp = this.followUpFn()
          const h = followUp?.(spec.agentId, spec.task)
          if (!h) {
            release()
            completeOnce({ messages: [], status: 'error', error: `agentId "${spec.agentId}" is no longer warm` })
            return
          }
          realHandle = h
          this.engine.backgroundTaskUpdate?.(taskId, { status: 'running' })
          spec.onSlotAcquired?.()
          void h.waitForCompletion().then((result) => {
            completeOnce(result)
          }, (err) => {
            completeOnce({ messages: [], status: 'error', error: err instanceof Error ? err.message : String(err) })
          }).finally(() => release())
          return
        }
        const spawn = this.spawnFn()
        if (!spawn) throw new Error('spawnSubAgent unavailable')
        const config = this.buildSpawnConfig({ ...spec, onProgress: reportProgress }, ctx!, seedReady, subConvId)
        const h = await spawn(config)
        realHandle = h
        this.engine.backgroundTaskUpdate?.(taskId, { status: 'running', subConversationId: h.subConvId })
        spec.onSlotAcquired?.()
        void h.waitForCompletion().then((result) => {
          completeOnce(result)
        }, (err) => {
          completeOnce({ messages: [], status: 'error', error: err instanceof Error ? err.message : String(err) })
        }).finally(() => release())
      } catch (err) {
        release()
        completeOnce({ messages: [], status: 'error', error: err instanceof Error ? err.message : String(err) })
      }
    }, (err) => {
      completeOnce({ messages: [], status: 'error', error: err instanceof Error ? err.message : String(err) })
    })

    return {
      kind: 'started',
      handle,
      contextMode,
      forkDowngradeReason: ctx?.forkDowngradeReason,
      inheritedMessageCount: ctx?.inheritedMessageCount ?? 0,
      backgroundStatus,
    }
  }
}
