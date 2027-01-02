/**
 * Plan tool executors (PLAN-plan-dag): create_plan / advance_plan, plus the
 * auto-scheduler's two channels (PLAN-plan-scheduler S2: autoSettle /
 * recordNodeHandoff). All graph rules (validation, ready/blocked derivation,
 * snapshot text) live in shared/plan/graph.ts — this class only adapts callers
 * to it and anchors jump targets. The plan's ONLY writer is this class
 * (single-writer); the writer has FOUR policies — the model's advance_plan
 * executor, the scheduler's delivery→completed settle, the split merge, and
 * todo_write's direct-mode reconcile (the todo list IS a direct plan) — not
 * one. Sub-agents never touch the plan.
 */
import type { ToolUseBlock, AgentMessage } from '../types/agent'
import type { Plan, PlanNode, PlanNodeExecutionStatus } from '../../../shared/types/plan'
import {
  beginNodeExecution,
  mergeSplitProposal as applySplitMerge,
  updateNodeExecution,
  completeAllNodes,
  createPlanDag,
  detectPreNarration,
  formatPlanSnapshot,
  linkNodeSession,
  markNode,
  NODE_HANDOFF_MAX,
  PRE_NARRATION_NOTICE,
  readyNodes,
  reconcileTodo,
  resolveNodeRef,
  type RawPlanNode,
} from '../../../shared/plan/graph'
import type { SplitChildSpec } from '../../../shared/plan/split-proposal'
import { mintPlanId } from '../../../shared/plan/exchange'

const SETTLE_STATUS = { complete: 'completed', fail: 'failed', skip: 'skipped' } as const

export class PlanManager {
  plan: Plan | null = null

  constructor(
    private addToolResult: (toolUseId: string, content: string, isError: boolean) => void,
    private notify: () => void,
    private getMessages: () => AgentMessage[],
    private onPlanChange?: (plan: Plan | null) => void,
    private onBackgroundPlanCreated?: (plan: Plan) => void,
  ) { }

  private notifyPlanChange(): void {
    this.onPlanChange?.(this.plan)
  }

  /** Record the sub-conversation a spawn runs a node in (PLAN-workbench W12).
   *  The plan is the ONLY place this link persists — the spawn tool block's own
   *  copy lives on the live status diff and dies with the message — so the
   *  executor reports it here and the DAG's node click reads it back. */
  linkNodeSession(ref: string | number, subConvId: string): void {
    if (!this.plan) return
    try {
      const before = resolveNodeRef(this.plan, ref)?.subConvId
      if (before === subConvId) return
      linkNodeSession(this.plan, ref, subConvId)
      this.notifyPlanChange()
    } catch (err) {
      // A stale/unknown ref must never fail the dispatch itself.
      console.warn('[PlanManager] linkNodeSession failed:', err)
    }
  }

  /** Parent-only execution channel. Beginning is explicit so a late queued
   *  update cannot reclaim a node from a newer dispatch. Also the lazy mint
   *  point for `plan.id` (PLAN-plan-exchange E1): a plan persisted before the
   *  exchange spec has no id, and every dispatch saves the plan anyway — so
   *  minting here gives legacy plans an exchange area with zero extra
   *  persistence paths. Single writer preserved (this is PlanManager). */
  beginNodeExecution(ref: string | number, attemptId: string): void {
    if (!this.plan) return
    if (!this.plan.id) this.plan.id = mintPlanId()
    if (beginNodeExecution(this.plan, ref, attemptId)) this.notifyPlanChange()
  }

  /** Record a node's delivered report file (PLAN-plan-exchange E3) — CAS on
   *  attemptId like recordNodeHandoff: a straggler from a superseded retry
   *  cannot stamp the newer attempt's node. reportPath is absent for inline
   *  terminal nodes (no file was written; the reply is the report) — their
   *  declaredStatus still lands. declaredStatus is advisory data for
   *  downstream readers, never plan state. */
  recordNodeReport(
    ref: string | number, attemptId: string, reportPath: string | undefined, declaredStatus?: 'success' | 'partial' | 'failed',
  ): boolean {
    const plan = this.plan
    if (!plan || !attemptId) return false
    const node = resolveNodeRef(plan, ref)
    if (!node || node.execution?.attemptId !== attemptId) return false
    if (node.reportPath === reportPath && node.declaredStatus === declaredStatus) return false
    node.reportPath = reportPath
    node.declaredStatus = declaredStatus
    this.notifyPlanChange()
    return true
  }

  /** User/session cancel of a background plan: stop active executions and
   *  close the plan so it can never be re-kicked or block a new create_plan. */
  cancelBackgroundPlan(): boolean {
    const plan = this.plan
    if (!plan || !plan.background || plan.completed) return false
    for (const node of plan.nodes) {
      if (node.execution && (node.execution.status === 'queued' || node.execution.status === 'running')) {
        node.execution = { ...node.execution, status: 'stopped' }
      }
      if (node.status === 'pending' || node.status === 'blocked') {
        node.status = 'skipped'
        node.summary = node.summary ?? '已取消'
      }
    }
    plan.completed = true
    this.notifyPlanChange()
    return true
  }

  updateNodeExecution(ref: string | number, attemptId: string, status: PlanNodeExecutionStatus, subConvId?: string): void {
    if (this.plan && updateNodeExecution(this.plan, ref, attemptId, status, subConvId)) this.notifyPlanChange()
  }

  /** 结算类停止的 NOW-marker 收口（2026-11-18，user: 主对话停止了，todo 的
   *  任务状态也应该停止）。currentNodeId 的合同是「the node the main agent is
   *  working on NOW」——回合终止后没有任何东西在跑，marker 留着就是面板
   *  spinner 永转 + plan_json 跨重启携带假事实。四个结算臂都调它：停止任务
   *  （stopExecution）、输入了新消息结算旧回合（prepareTurn）、错误关闭
   *  （stream-runner / continueLoop 的 catch）、正常收口（handleEndTurnResponse
   *  的关闭臂——三个续发门任何一个都会提前 return，走到这里回合必关）。
   *  冻结臂（cancelLoop → awaiting_continue）刻意不清：「停在这里」是确认条
   *  继续执行的面包屑（user ruling 2026-09-29 冻结不是结算）。节点 status 一律
   *  不动：停止 ≠ 失败，模型下一次 todo_write 自己重标或改判。幂等——无
   *  marker 时是 no-op，不触发存档。 */
  clearCurrentMarker(): void {
    if (!this.plan?.currentNodeId) return
    delete this.plan.currentNodeId
    this.notifyPlanChange()
  }

  /** Auto-scheduler settlement (PLAN-plan-scheduler S2/S10): a node whose
   *  attempt DELIVERED is accepted without an LLM round — the whole point of
   *  the scheduler. Same single-writer class, second policy: markNode's
   *  auto-close on the last settle is reused, and the summary defaults to the
   *  handoff's first line (a later advance_plan notes still overwrites it).
   *  Only a genuinely delivered, still-pending node settles; anything else is
   *  a no-op so a stale kick cannot double-settle or revive a node. */
  autoSettle(ref: string | number): boolean {
    const plan = this.plan
    if (!plan) return false
    const node = resolveNodeRef(plan, ref)
    if (!node || node.status !== 'pending' || node.execution?.status !== 'delivered') return false
    const firstLine = PlanManager.handoffFirstLine(node)
    markNode(plan, node.id, 'completed', firstLine !== undefined ? { summary: node.summary ?? firstLine } : undefined)
    this.notifyPlanChange()
    return true
  }

  /** CAS the delivered node's output onto the plan (PLAN-plan-scheduler S8) —
   *  the downstream hand-off medium. attemptId must match the LIVE attempt
   *  (same discipline as updateNodeExecution): a straggler from a superseded
   *  retry can never overwrite the newer attempt's handoff. Capped at
   *  NODE_HANDOFF_MAX on the way in, so plan_json stays bounded. */
  recordNodeHandoff(ref: string | number, attemptId: string, text: string): boolean {
    const plan = this.plan
    if (!plan || !attemptId) return false
    const node = resolveNodeRef(plan, ref)
    if (!node || node.execution?.attemptId !== attemptId) return false
    const trimmed = text.slice(0, NODE_HANDOFF_MAX)
    if (!trimmed.trim() || node.handoff === trimmed) return false
    node.handoff = trimmed
    this.notifyPlanChange()
    return true
  }

  /** Split merge (PLAN-plan-split P3/P8) — the plan's THIRD write policy, next
   *  to advance_plan and autoSettle. The graph function owns every gate (CAS
   *  on attemptId, gen cap, node budget, acyclicity) and rejects whole-unit;
   *  the plan is notified only on a real merge — a rejection changed nothing
   *  and must not mark the plan mutated. */
  mergeSplitProposal(
    ref: string | number, attemptId: string, children: SplitChildSpec[], reason?: string,
  ): { ok: true; nodeIds: string[] } | { ok: false; reason: string } {
    if (!this.plan) return { ok: false, reason: 'no active plan' }
    const result = applySplitMerge(this.plan, ref, attemptId, children, reason)
    if (!result.ok) return result
    this.notifyPlanChange()
    return { ok: true, nodeIds: result.children.map(c => c.id) }
  }

  /** First non-empty line of the handoff, ≤120 chars — autoSettle's default
   *  summary (S10), so snapshots and the panel show what the node produced
   *  without the model writing a notes line it never gets the chance to. */
  private static handoffFirstLine(node: PlanNode): string | undefined {
    const line = (node.handoff ?? '').split('\n').map(s => s.trim()).find(s => s.length > 0)
    if (!line) return undefined
    return line.length > 120 ? `${line.slice(0, 119)}…` : line
  }

  /** The assistant message carrying this tool call — the panel's jump anchor. */
  private anchorOf(toolUseId: string): string | undefined {
    return this.getMessages().find(m => m.role === 'assistant' && m.contentBlocks.some(b => b.type === 'tool_use' && b.id === toolUseId))?.id
  }

  /** Tool steps arrive as plain strings (weak model / legacy form → a chain)
   *  or as {description, depends_on, report_spec} objects (the DAG form). A
   *  string chains to its predecessor: the v1 ordered list IS the dependency
   *  order, so legacy callers keep serial semantics. */
  private static normalizeSteps(input: unknown): RawPlanNode[] {
    const arr = Array.isArray(input) ? input : []
    return arr.map((s, i) => {
      if (typeof s === 'string') return { description: s, ...(i > 0 ? { dependsOn: [i] } : {}) }
      const o = (s ?? {}) as { description?: unknown; depends_on?: unknown; report_spec?: unknown; mode?: unknown }
      const dependsOn = Array.isArray(o.depends_on)
        ? o.depends_on.map(d => Number(d)).filter(d => Number.isFinite(d))
        : undefined
      const stepMode = o.mode === 'fork' || o.mode === 'isolated' ? o.mode : undefined
      return {
        description: String(o.description ?? ''),
        ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
        ...(o.report_spec ? { reportSpec: String(o.report_spec) } : {}),
        ...(stepMode ? { mode: stepMode } : {}),
      }
    })
  }

  async execCreatePlan(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      const objective = String(t.input?.objective || '')
      const modeRaw = String(t.input?.mode || '').trim()
      if (modeRaw && modeRaw !== 'isolated' && modeRaw !== 'fork') {
        throw new Error(`Unknown mode "${modeRaw}" — supported values are "isolated" (default) and "fork".`)
      }
      const defaultMode = modeRaw === 'fork' || modeRaw === 'isolated' ? modeRaw : undefined
      const background = t.input?.background === true
      if (background && this.plan && !this.plan.completed) {
        throw new Error('A plan is already active — close it before starting a background plan.')
      }
      if (this.plan && !this.plan.completed && this.plan.background && !background) {
        throw new Error('A background plan is still running — wait for its completion notice or settle it before creating a foreground plan.')
      }
      const next = createPlanDag(objective, PlanManager.normalizeSteps(t.input?.steps), 'delegated', { defaultMode, background })
      this.plan = next
      this.notifyPlanChange()
      const snap = formatPlanSnapshot(this.plan, { action: 'create' })
      this.addToolResult(t.id, background ? `${snap}\n\n**Background plan:** the scheduler is dispatching nodes in the background; this turn is free to continue.` : snap, false)
      t.exitCode = 0
      if (background) {
        try { this.onBackgroundPlanCreated?.(next) } catch (err) {
          console.warn('[PlanManager] background plan start failed:', err)
        }
      }
    } catch (err) {
      this.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'create_plan failed'}`, true)
      t.exitCode = -1
    }
    t.status = 'completed'; this.notify()
  }

  /** todo_write (the direct-mode channel): the model's full todo list, applied
   *  through reconcileTodo — append new entries, soft-skip retired pendings,
   *  never touch settled ones. A live delegated plan means the DAG owns this
   *  conversation until it closes. */
  async execTodoWrite(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      if (this.plan && (this.plan.mode ?? 'delegated') !== 'direct' && !this.plan.completed) {
        throw new Error('A delegated plan is active — settle it (or close it with advance_plan action="finish") before opening a todo list.')
      }
      const result = reconcileTodo(
        this.plan,
        String(t.input?.objective || ''),
        t.input?.items,
        { msgId: this.anchorOf(t.id), fresh: t.input?.fresh === true },
      )
      this.plan = result.plan
      this.notifyPlanChange()
      const snapshot = formatPlanSnapshot(this.plan, {
        action: result.minted ? 'create' : 'update',
        changed: result.changed,
        stats: result.stats,
        phaseReset: result.phaseReset,
      })
      // Soft gate (2026-10-27): the manual's rule 2 (「exactly one
      // in_progress」) echoed in the result when the SUBMITTED list claims
      // several. A note, never a rejection — reconcileTodo derives the live
      // state anyway, and the panel's own rendering is the authority.
      const items = Array.isArray(t.input?.items) ? t.input.items : []
      const activeCount = items.filter((i: unknown) => (i as { status?: string } | null)?.status === 'in_progress').length
      const activeNote = activeCount > 1
        ? `\n\n(Note: ${activeCount} steps claim in_progress — exactly one step is actively worked at a time; keep the others pending or blocked.)`
        : ''
      // Pre-narration correction (2026-10-25): when the call's own message
      // already speaks in the snapshot's voice, the model pre-wrote a return
      // (a deterministic format it can compute before the tool runs — fabricated
      // evidence in the most trusted format). Prepend the correction to the REAL
      // result: highest-salience teaching, zero loop cost, and the transcript
      // keeps both sides adjacent for audit.
      const anchorId = this.anchorOf(t.id)
      const anchorText = anchorId
        ? (this.getMessages().find(m => m.id === anchorId)?.contentBlocks ?? [])
            .filter(b => b.type === 'text')
            .map(b => (b as { text: string }).text)
            .join('\n')
        : ''
      this.addToolResult(t.id, detectPreNarration(anchorText) ? `${PRE_NARRATION_NOTICE}${snapshot}${activeNote}` : snapshot + activeNote, false)
      t.exitCode = 0
    } catch (err) {
      this.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'todo_write failed'}`, true)
      t.exitCode = -1
    }
    t.status = 'completed'; this.notify()
  }

  async execAdvancePlan(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      const plan = this.plan
      if (!plan || plan.completed) throw new Error('No active plan. Call create_plan first.')
      if ((plan.mode ?? 'delegated') === 'direct') {
        throw new Error('This is a todo list (direct mode) — update it with todo_write (send the full list with updated statuses), not advance_plan.')
      }

      const action = String(t.input?.action || '')
      const notes = String(t.input?.notes || '')
      const rawRef = t.input?.node
      const ref = rawRef !== undefined && rawRef !== null && rawRef !== '' ? rawRef : undefined

      if (action === 'finish') {
        completeAllNodes(plan)
        // Anchor the finish jump on the last node (it was never individually settled).
        plan.nodes[plan.nodes.length - 1].msgId = this.anchorOf(t.id) ?? plan.nodes[plan.nodes.length - 1].msgId
        this.addToolResult(t.id, formatPlanSnapshot(plan, { action: 'finish', notes }), false)
        t.exitCode = 0
      } else if (action === 'complete' || action === 'fail' || action === 'skip') {
        const node = ref !== undefined
          ? resolveNodeRef(plan, ref as string | number)
          : PlanManager.soleReadyNode(plan)
        if (!node) {
          throw new Error(ref !== undefined
            ? `Unknown node "${String(ref)}". Use a step number (1..${plan.nodes.length}) or id (n1..n${plan.nodes.length}).`
            : 'No unique ready node — pass node=<number> explicitly.')
        }
        markNode(plan, node.id, SETTLE_STATUS[action], { msgId: this.anchorOf(t.id), summary: notes || undefined })
        this.addToolResult(t.id, formatPlanSnapshot(plan, { action, node: node.id, notes }), action === 'fail')
        t.exitCode = action === 'fail' ? 1 : 0
      } else {
        throw new Error(`Unknown action: "${action}". Use "complete", "fail", "skip", or "finish".`)
      }
    } catch (err) {
      this.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'advance_plan failed'}`, true)
      t.exitCode = -1
    }
    this.notifyPlanChange()
    t.status = 'completed'; this.notify()
  }

  /** node omitted (D5): allowed only when exactly one node is ready, so a
   *  single-chain plan never needs the parameter. Ambiguity is an error that
   *  lists the ready set. */
  private static soleReadyNode(plan: Plan): ReturnType<typeof readyNodes>[number] | null {
    const ready = readyNodes(plan)
    if (ready.length === 1) return ready[0]
    if (ready.length === 0) throw new Error('Nothing is ready — every open node waits on dependencies. Pass node=<number>.')
    throw new Error(`Multiple nodes are ready (n${ready.map(n => n.id.slice(1)).join(', n')}) — pass node=<number> to say which one settled.`)
  }
}
