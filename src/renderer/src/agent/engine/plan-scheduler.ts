// ── PlanScheduler: the delegated plan's code-driven orchestrator ──
// (PLAN-plan-scheduler S4/S5). Before it, EVERY intermediate step of a
// delegated plan cost an LLM round: the model transcribed the READY set,
// spawn_agent'd it, then had to call advance_plan before anything moved.
// This layer performs those steps itself as one synchronous, single-step
// `kick()` per event — a drain, a turn end, a resume — reading the decision
// from shared/plan/schedule.ts (`nextScheduleAction`) and executing it:
// settle through PlanManager (still the plan's only writer), dispatch as a
// synthetic spawn batch shaped like a model-emitted delegation (byte-for-byte
// the blocks a model emits, so the spawn machinery — slot limiter, approvals,
// stop/pause — applies unchanged), and since 2026-09-30
// CHAIN a settled node's ready dependents alongside the still-draining wave
// (user ruling 「不应该浪费槽」) through dispatchConcurrent.
//
// The contract with its callers is one boolean:
//   true  → the scheduler owns the turn: it dispatched/chained (or an attempt
//           is in flight). The caller must NOT continueLoop / close the turn;
//           the next kick arrives from the batch's own drain (event-driven
//           loop, no running flag — JS is single-threaded and the dispatch's
//           sync prefix sets pendingToolIds before kick returns).
//   false → not the scheduler's turn: the caller runs the ordinary LLM round.
//           That is where every remaining consult naturally lands — a failed
//           node (decision round) and the closed plan (final synthesis).
//
// Applicability rides nextScheduleAction (plan open, delegated mode) plus the
// engine gates below, so a direct-mode plan, a sub-agent's own in-prompt plan
// and a cancelled engine all fall straight through to normal LLM behaviour.

import type { EngineCore } from './engine-core'
import { nextScheduleAction, type ScheduleAction } from '../../../../shared/plan/schedule'
import type { Plan, PlanNode } from '../../../../shared/types/plan'
import type { TextBlock, ToolUseBlock } from '../../types/agent'
import { generateMsgId, getLoopIterationLimit } from '../agent-utils'
import { queuedSubAgentCount, subAgentBudgetKey } from './subagent-limiter'
import { formatUpstreamResults, MAX_PLAN_NODES, MAX_SPLIT_GEN } from '../../../../shared/plan/graph'
import { parseSplitProposal } from '../../../../shared/plan/split-proposal'
import { extractDeclaredStatus, formatReportContract, nodeNeedsReportFile, resolvePlanExchange } from '../../../../shared/plan/exchange'
import { getHost } from '../host'
import type { SubAgentResult } from '../agent-utils'
import type { SplitChildSpec } from '../../../../shared/plan/split-proposal'

export class PlanScheduler {
  private backgroundRuns = new Map<string, { attemptId: string; subConvId?: string; abort?: () => void }>()
  private backgroundWakeKey = ''
  private backgroundCancelledPlanId = ''

  constructor(private engine: EngineCore) {}

  /** One scheduler step. Returns true when the caller must not run its own
   *  continuation (LLM round / turn close) — see the header. `midDrain` marks
   *  the batch-tail call: chained calls are still registered in the engine's
   *  pending set, so a clean `dispatch` is FORBIDDEN — it would re-enter
   *  handleToolUseResponse and clobber the live accounting
   *  (`pendingToolIds = new Set(新批 ids)`), the exact hazard
   *  settleAndChain's comment warns about (review_20260930 中5; today the
   *  claim lands in the same microtask so 'dispatch' is unreachable here,
   *  but sync-prefix ownership still keeps this call out of the live drain).
   *  The drain's own tail re-kicks when the in-flight calls settle. */
  kick(opts?: { midDrain?: boolean }): boolean {
    const engine = this.engine
    // Applicability gates. A cancelled engine (stop/pause) must not be revived
    // by a synthetic dispatch; a spawned sub-agent's plan stays model-driven
    // (user ruling: 子代理内建图维持模型驱动).
    // No apiKey gate (review_20261028 高1): `opts.apiKey` is legitimately empty
    // for local providers (ollama/LM Studio) — the same gate was removed from
    // approveTool for exactly that reason (execution-flow.ts, the M1.4 note) —
    // and spawned sub-agents ride the same api-proxy profile resolution as
    // their parent, so an empty key here never meant "doomed to fail". What it
    // DID mean: kick() returned false while spawn-tool's scheduler-ownership
    // gate rejected the model's own manual dispatch of a never-started READY
    // node — two individually correct gates stacking into a deadlock with no
    // legal start path, and the stale-attempt demotion below skipped with it.
    if (engine.isCancelled || engine.isSpawnedSubAgent) return false
    if (engine.planManager.plan?.background) {
      this.kickBackground()
      return false
    }

    const action = this.settleAll(nextScheduleAction(engine.planManager.plan))

    switch (action.type) {
      case 'dispatch':
        if (opts?.midDrain) return true
        this.dispatch(action.nodes)
        return true
      case 'chain':
        this.dispatchConcurrent(action.nodes)
        return true
      case 'wait': {
        // In-flight attempt owns the turn only while something really is
        // running — its result re-kicks via the drain. A queued/running
        // execution with no live spawn behind it is STALE: plan_json recorded
        // it and the app restarted mid-run. Nothing will ever settle that, so
        // demote it to 'stopped' — the same consult an interrupted attempt
        // owes the model — instead of waiting forever.
        if (this.hasLiveWork()) return true
        for (const node of action.nodes) {
          if (node.execution) engine.planManager.updateNodeExecution(node.id, node.execution.attemptId, 'stopped')
        }
        console.log(`[PlanScheduler] stale attempt(s) ${action.nodes.map(n => n.id).join(', ')} demoted to stopped — consulting the model`)
        return false
      }
      case 'consult':
        console.log(`[PlanScheduler] consulting the model: ${action.nodes.map(n => n.id).join(', ')} failed`)
        return false
      default:
        // Closed plan / direct mode / everything blocked → the ordinary LLM
        // round (the final synthesis falls out of a completed plan this way).
        return false
    }
  }

  /** Mid-drain entry, fired from addToolResult after EVERY result that did not
   *  close the drain (2026-09-30): a delivered node settles immediately and
   *  its ready dependents chain into the freed slots instead of idling behind
   *  the whole-wave barrier. Deliberately NEVER drives a continuation — the
   *  live drain owns the turn, and consult/wait/dispatch need a clean drain,
   *  which is the batch tail's kick. Cheap when no plan is in play: the
   *  applicability gates no-op the whole call. */
  settleAndChain(): void {
    const engine = this.engine
    if (engine.isCancelled || engine.isSpawnedSubAgent) return
    if (engine.planManager.plan?.background) return
    const action = this.settleAll(nextScheduleAction(engine.planManager.plan))
    // chain only — a clean `dispatch` here would re-enter handleToolUseResponse
    // while an engine batch is still live and clobber its drain accounting.
    if (action.type === 'chain') this.dispatchConcurrent(action.nodes)
  }

  /** Settle re-evaluates in place: it is synchronous and its outcome (a wave
   *  unblocked, the plan closed) changes what comes next, and no external
   *  event fires between now and then. The loop cannot spin — autoSettle only
   *  accepts delivered+pending nodes, so each pass retires at least one; the
   *  settledAny guard makes even a hypothetical no-op pass fall through to a
   *  normal LLM round rather than loop. */
  private settleAll(action: ScheduleAction): ScheduleAction {
    const engine = this.engine
    while (action.type === 'settle') {
      let settledAny = false
      for (const node of action.nodes) {
        if (engine.planManager.autoSettle(node.id)) {
          settledAny = true
          console.log(`[PlanScheduler] settled ${node.id} (delivered, no LLM round)`)
        }
      }
      if (!settledAny) break
      action = nextScheduleAction(engine.planManager.plan)
    }
    return action
  }

  /** True while a node attempt has a spawn behind it: a running or queued
   *  sub-engine, a slot queue wait, or the parent's own batch still draining. */
  private hasLiveWork(): boolean {
    const engine = this.engine
    return engine.activeSubAgents.size > 0
      || engine.isAutoExecuting
      || engine.pendingToolIds.size > 0
      || queuedSubAgentCount(subAgentBudgetKey(engine.opts)) > 0
  }

  /** Mint this wave's spawn_agent blocks — the same shape the clean-drain
   *  dispatch and the mid-drain chain both send through the spawn machinery.
   *  autoDispatch stamps the scheduler's own calls so spawn-tool's
   *  scheduler-ownership gate (manual spawn of a never-started READY node is
   *  rejected) lets them through — the gate's whole point is that THIS path,
   *  not the model, owns those dispatches. */
  private mintCalls(nodes: PlanNode[]): ToolUseBlock[] {
    const defaultMode = this.engine.planManager.plan?.defaultMode
    return nodes.map((node, i) => {
      const mode = node.mode ?? defaultMode
      return {
        id: `toolu_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 9)}`,
        type: 'tool_use',
        name: 'spawn_agent',
        input: {
          task: node.description,
          planNode: node.id,
          autoDispatch: true,
          ...(mode === 'fork' || mode === 'isolated' ? { mode } : {}),
        },
        status: 'pending',
      }
    })
  }

  /** Mint this wave's spawn_agent blocks and run them through the same
   *  choke point model-emitted calls take — handleToolUseResponse — so the
   *  batch's drain re-enters kick and the loop closes without an LLM round
   *  between waves. The assistant message is part of the shape: the collector
   *  expects results to follow a tool_use message, and the transcript should
   *  show who dispatched what. */
  private dispatch(nodes: PlanNode[]): void {
    const engine = this.engine
    const calls = this.mintCalls(nodes)
    console.log(`[PlanScheduler] dispatching ${nodes.map(n => n.id).join(', ')} (auto, no LLM round)`)
    engine.messages = [...engine.messages, {
      id: generateMsgId(),
      role: 'assistant',
      contentBlocks: calls,
      createdAt: new Date().toISOString(),
    }]
    engine.agentStatus = { status: 'executing', toolUseId: calls[0].id }
    engine.notify()
    void engine.handleToolUseResponse(calls).catch((err: unknown) => {
      console.error('[PlanScheduler] synthetic dispatch failed:', err)
      engine.agentStatus = { status: 'error', error: err instanceof Error ? err.message : 'Plan dispatch failed' }
      engine.notify()
    })
  }

  /** Chain ready nodes alongside the LIVE drain (2026-09-30, 「不应该浪费槽」):
   *  same synthetic spawn_agent shape as dispatch(), but deliberately NOT
   *  through handleToolUseResponse — that call assigns the engine's whole
   *  batch state (pendingToolIds / toolUseBlocks / isAutoExecuting) and a
   *  second live batch would clobber the drain still in progress. The chained
   *  calls register INTO the live accounting and run detached through the
   *  same executor a batch uses (the approveTool path is the precedent), so
   *  the slot limiter, the plan-node CAS and the stop/pause settle all apply
   *  unchanged; at the width cap the dispatch queues FIFO exactly like a
   *  wide wave does. Their results drain through addToolResult's ordinary
   *  tail — which re-enters here and closes the turn when the last one
   *  lands. The transcript interleaves with the parent batch's results;
   *  prepareLoopRequest's regroup repairs the wire shape per request. */
  private dispatchConcurrent(nodes: PlanNode[]): void {
    const engine = this.engine
    const calls = this.mintCalls(nodes)
    console.log(`[PlanScheduler] chaining ${nodes.map(n => n.id).join(', ')} alongside the live drain (auto, no LLM round)`)
    engine.messages = [...engine.messages, {
      id: generateMsgId(),
      role: 'assistant',
      contentBlocks: calls,
      createdAt: new Date().toISOString(),
    }]
    for (const call of calls) {
      // The live batch owns agentStatus — do not clobber its toolUseId.
      call.status = 'running'
      engine.toolUseBlocks.push(call)
      engine.pendingToolIds.add(call.id)
    }
    engine.notify()
    for (const call of calls) {
      void engine.toolExecutor.execSpawnAgent(call).catch((err: unknown) => {
        console.error('[PlanScheduler] chained spawn failed:', err)
        call.status = 'completed'
        call.exitCode = -1
        engine.addToolResult(call.id, `Error: ${err instanceof Error ? err.message : 'spawn_agent failed'}`, true)
      })
    }
  }

  // ── Background plan orchestration (PLAN-subagent-unification M3) ──────
  // A background plan never owns the parent turn: nodes dispatch directly
  // through SubagentRunner (no synthetic transcript batch, no pending set),
  // settle as they finish, and only plan completion / a decision-needed state
  // wakes the main agent via a background-task notice.

  /** Event-driven pump for a background plan. Safe to call repeatedly. */
  kickBackground(): void {
    const engine = this.engine
    const plan = engine.planManager.plan
    if (!plan || !plan.background) return
    if (plan.id && plan.id === this.backgroundCancelledPlanId) return
    // A foreground turn stop (which sets engine.isCancelled) must not freeze a
    // background plan: only explicit plan cancellation / dispose (plan nulled)
    // closes it. Foreground stop semantics are covered by the tree settling
    // without including backgroundSubAgents, so the plan's live tasks survive.
    if (engine.isSpawnedSubAgent) return
    if (plan.completed) {
      this.wakeBackgroundPlan(plan, 'completed', '后台计划已完成。')
      return
    }
    let action = this.settleAll(nextScheduleAction(plan))
    if (action.type === 'wait') {
      if (this.backgroundRuns.size > 0 || (engine.backgroundSubAgents?.size ?? 0) > 0) return
      // Stale queued/running rows with no live background task behind them.
      for (const node of action.nodes) {
        if (node.execution) engine.planManager.updateNodeExecution(node.id, node.execution.attemptId, 'stopped')
      }
      action = nextScheduleAction(plan)
    }
    switch (action.type) {
      case 'dispatch':
      case 'chain':
        this.dispatchBackgroundPlan(action.nodes)
        return
      case 'consult':
        this.wakeBackgroundPlan(plan, 'needs_decision', `节点 ${action.nodes.map(n => n.id).join(', ')} 执行失败或中止，需要主代理决定重试/跳过。`)
        return
      case 'none':
        this.wakeBackgroundPlan(plan, 'needs_decision', '后台计划没有可派发的就绪节点（可能存在阻塞），需要主代理检查。')
        return
      default:
        return
    }
  }

  /** Cancel a background plan: abort active node handles, stop executions and
   *  close the plan so no later kick/wake fires. */
  cancelBackgroundPlan(): boolean {
    const engine = this.engine
    const plan = engine.planManager.plan
    if (!plan || !plan.background || plan.completed) return false
    this.backgroundCancelledPlanId = plan.id ?? ''
    this.backgroundWakeKey = ''
    for (const run of [...this.backgroundRuns.values()]) {
      try { run.abort?.() } catch { /* best-effort abort */ }
    }
    this.backgroundRuns.clear()
    engine.planManager.cancelBackgroundPlan()
    if (plan.id) engine.backgroundPlanComplete?.(plan.id, plan.objective, 'aborted', '后台计划已被用户取消。')
    return true
  }

  private wakeBackgroundPlan(plan: Plan, status: 'completed' | 'needs_decision', detail: string): void {
    const id = plan.id
    if (!id) return
    const key = `${status}:${detail}:${plan.nodes.map(n => `${n.status}:${n.execution?.status ?? ''}`).join(',')}`
    if (this.backgroundWakeKey === key) return
    this.backgroundWakeKey = key
    this.engine.backgroundPlanComplete?.(id, plan.objective, status, detail)
  }

  private syncPlanProgress(): void {
    const engine = this.engine
    const plan = engine.planManager.plan
    if (!plan?.id) return
    const done = plan.nodes.filter(n => n.status === 'completed' || n.status === 'failed' || n.status === 'skipped').length
    engine.backgroundTaskUpdate?.(`plan_${plan.id}`, { status: 'running', progress: `${done}/${plan.nodes.length}` })
  }

  private dispatchBackgroundPlan(nodes: PlanNode[]): void {
    const engine = this.engine
    const plan = engine.planManager.plan
    if (!plan) return
    const dispatch = engine.dispatchSubagentTask
    if (!dispatch) return
    this.backgroundWakeKey = ''
    const defaultMode = plan.defaultMode
    for (const node of nodes) {
      if (this.backgroundRuns.has(node.id)) continue
      const attemptId = `bg_${node.id}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
      engine.planManager.beginNodeExecution(node.id, attemptId)
      const fresh = plan.nodes.find(n => n.id === node.id) ?? node
      if (fresh.execution?.attemptId !== attemptId) continue

      const headroom = MAX_PLAN_NODES - plan.nodes.length
      const canSplit = (fresh.gen ?? 0) < MAX_SPLIT_GEN && headroom >= 2
      const splitHint = canSplit
        ? "\n\n(If this task — or its remainder once you start — clearly exceeds one sub-agent, call create_sub_plan to split it back into the parent plan; see that tool's manual for the rules and the text alternative. Split before starting or mid-way, never after finishing.)"
        : ''
      const exchange = resolvePlanExchange(engine.opts.workspaceDir, plan)
      const reportNeedsFile = nodeNeedsReportFile(plan, fresh)
      const reportContract = exchange
        ? `\n\n${formatReportContract(exchange, fresh, { inline: !reportNeedsFile })}`
        : ''
      const taskText = `${fresh.description}\n\n(You are executing plan node ${fresh.id} of a larger plan — scope your work to this node only.)${splitHint}`
      const upstream = formatUpstreamResults(plan, fresh)
      const taskMessage = `## 你的任务\n${taskText}${upstream ? `\n\n${upstream}` : ''}${reportContract}`
      const planSplit = canSplit ? { nodeRef: fresh.id, attemptId, createdIds: [] as string[] } : undefined
      const run: { attemptId: string; subConvId?: string; abort?: () => void } = { attemptId }
      this.backgroundRuns.set(fresh.id, run)
      const mode = fresh.mode ?? defaultMode
      const spec = {
        origin: { kind: 'plan-node' as const, planNodeId: fresh.id },
        planId: plan.id,
        onTaskId: () => {},
        onHandle: (h: { abort: () => void }) => { run.abort = () => h.abort() },
        task: fresh.description,
        taskMessage,
        title: `计划节点 ${fresh.id}: ${fresh.description.replace(/\s+/g, ' ').slice(0, 50)}`,
        contextMode: mode === 'fork' || mode === 'isolated' ? mode : undefined,
        runMode: 'background' as const,
        ...(planSplit ? { planSplit } : {}),
        maxLoopIterations: getLoopIterationLimit(),
        onSubConvId: (subConvId: string) => {
          run.subConvId = subConvId
          engine.planManager.linkNodeSession(fresh.id, subConvId)
        },
        onSlotAcquired: () => {
          if (run.subConvId) engine.planManager.updateNodeExecution(fresh.id, attemptId, 'running', run.subConvId)
        },
        onProgress: () => { this.syncPlanProgress() },
      }
      void (async () => {
        try {
          const outcome = await dispatch(spec)
          if (outcome.kind === 'slot-denied') {
            engine.planManager.updateNodeExecution(fresh.id, attemptId, 'failed')
            return
          }
          if (outcome.kind === 'started' && outcome.handle) {
            const result = await outcome.handle.waitForCompletion()
            await this.finishBackgroundNode(plan, fresh.id, attemptId, result, run.subConvId, exchange, planSplit)
            return
          }
          if (outcome.result) {
            await this.finishBackgroundNode(plan, fresh.id, attemptId, outcome.result, run.subConvId, exchange, planSplit)
            return
          }
          engine.planManager.updateNodeExecution(fresh.id, attemptId, 'failed')
        } catch (err) {
          try { engine.planManager.updateNodeExecution(fresh.id, attemptId, 'failed') } catch { /* ignore */ }
          console.warn('[PlanScheduler] background node dispatch failed:', err)
        } finally {
          this.backgroundRuns.delete(fresh.id)
          this.syncPlanProgress()
          this.kickBackground()
        }
      })()
    }
  }

  private async readReportHead(path: string): Promise<string> {
    try {
      const text = await getHost().readFile(path)
      return (text ?? '').slice(0, 65_536)
    } catch { return '' }
  }

  private async finishBackgroundNode(
    plan: Plan,
    nodeId: string,
    attemptId: string,
    result: SubAgentResult,
    subConvId: string | undefined,
    exchange: ReturnType<typeof resolvePlanExchange>,
    planSplit?: { nodeRef: string; attemptId: string; createdIds: string[] },
  ): Promise<void> {
    const engine = this.engine
    if (plan.id && plan.id === this.backgroundCancelledPlanId) return
    const livePlan = engine.planManager.plan
    if (!livePlan || livePlan !== plan) return
    const node = livePlan.nodes.find(n => n.id === nodeId)
    if (!node || node.status !== 'pending' || node.execution?.attemptId !== attemptId) return
    const blocks = result.messages.filter(m => m.role === 'assistant').flatMap(m => m.contentBlocks)
    const subText = blocks.filter(b => b.type === 'text').map(b => (b as TextBlock).text).join('\n\n').slice(0, 10_000)
    let reportViolation: string | null = null
    let declaredStatus: 'success' | 'partial' | 'failed' | undefined
    const reportNeedsFile = nodeNeedsReportFile(livePlan, node)
    if (result.status === 'completed' && exchange) {
      if (!reportNeedsFile) {
        // Terminal node with no consumers: the final reply is the report.
        declaredStatus = extractDeclaredStatus(subText)
      } else {
        const expectedPath = exchange.reportPath(nodeId)
        let size = 0
        try { size = (await getHost().getFileStat(expectedPath))?.size ?? 0 } catch { size = 0 }
        if (size <= 0) reportViolation = expectedPath
        else declaredStatus = extractDeclaredStatus(await this.readReportHead(expectedPath)) ?? extractDeclaredStatus(subText)
      }
    }
    if (reportViolation && exchange && subConvId) {
      const handle = engine.followUpSubAgent?.(subConvId,
        `Your task finished, but the Report Contract is NOT satisfied: the report file at "${reportViolation}" is missing or empty, and the plan is about to mark this node FAILED. Write the report file NOW with the write tool to that exact path (create parent directories as needed) — summarize what you did, the deliverables and findings, and end with a line "Status: success" / "Status: partial" / "Status: failed". Do NOT redo the work; write the report from your existing context.`)
      if (handle) {
        try {
          const nudge = await handle.waitForCompletion()
          if (nudge.status === 'completed') {
            const stat = await getHost().getFileStat(reportViolation).catch(() => null)
            if ((stat?.size ?? 0) > 0) {
              reportViolation = null
              declaredStatus = extractDeclaredStatus(await this.readReportHead(exchange.reportPath(nodeId))) ?? extractDeclaredStatus(subText)
            }
          }
        } catch { /* keep violation */ }
      }
    }
    const deliverable = result.status === 'completed' && !reportViolation
    if (deliverable) {
      const parsed = parseSplitProposal(subText)
      if (parsed.kind === 'valid') {
        try { engine.planManager.mergeSplitProposal(nodeId, attemptId, parsed.proposal.children, parsed.proposal.reason) } catch { /* ignore */ }
      }
    }
    // Mid-run create_sub_plan calls made by this attempt.
    if (planSplit && planSplit.createdIds.length > 0 && !deliverable) {
      console.log(`[PlanScheduler] node ${nodeId} failed after creating sub-plan nodes ${planSplit.createdIds.join(', ')}`)
    }
    engine.planManager.updateNodeExecution(
      nodeId, attemptId,
      reportViolation ? 'failed' : result.status === 'completed' ? 'delivered' : result.status === 'aborted' ? 'stopped' : 'failed',
      subConvId,
    )
    if (deliverable) {
      engine.planManager.recordNodeHandoff(nodeId, attemptId, subText)
      if (exchange) {
        const reportPath = reportNeedsFile ? exchange.reportPath(nodeId) : undefined
        engine.planManager.recordNodeReport(nodeId, attemptId, reportPath, declaredStatus)
      }
      engine.planManager.autoSettle(nodeId)
    }
  }
}
