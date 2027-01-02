// ── spawn_agent implementation (moved out of ToolExecutor 0.4.1) ──
// Prompt composition, delegation via ToolExecContext.spawnSubAgent, and result
// summarization for the parent.

import { getHost } from '../host'
import { formatUpstreamResults, MAX_PLAN_NODES, MAX_SPLIT_GEN, nodeNumberOf, resolveReadyNode } from '../../../../shared/plan/graph'
import { parseSplitProposal } from '../../../../shared/plan/split-proposal'
import { extractDeclaredStatus, formatReportContract, nodeNeedsReportFile, resolvePlanExchange } from '../../../../shared/plan/exchange'
import type { Plan, PlanNode, PlanNodeExecutionStatus } from '../../../../shared/types/plan'
import { SubagentRunner, deriveSubAgentTitle } from '../engine/subagent-runner'
import { capabilityRejection } from '../engine/tool-policy'
import type { EngineCore } from '../engine/engine-core'
import type { ToolExecContext } from './context'
import type { ToolUseBlock, TextBlock } from '../../types/agent'
import { MAX_TOOL_RESULT_TOKENS, SPAWN_ROUND_ENVELOPE_BUDGET, MIN_SPAWN_ENVELOPE_BUDGET } from '../engine/engine-constants'
import { getLoopIterationLimit } from '../agent-utils'
import { SUB_AGENT_FOLLOWUP_KEEP } from '../engine/spawn-manager'

function runnerForContext(ex: ToolExecContext): SubagentRunner {
  if (ex.subagentRunner) return ex.subagentRunner
  return new SubagentRunner({
    opts: ex.opts,
    messages: [],
    isSpawnedSubAgent: ex.isSpawnedSubAgent?.() ?? false,
    spawnSubAgent: ex.spawnSubAgent,
    followUpSubAgent: ex.followUpSubAgent,
    prefixSnapshot: null,
  } as unknown as EngineCore)
}

/** spawn_agent: assistant text fed back to the parent. */
const SUBAGENT_TEXT_MAX = 10_000

/** Head slice of the delivered report scanned for its 状态 verdict — the
 *  skeleton mandates the section as the report's first, so the head carries
 *  it; the cap only bounds a pathological file. */
const REPORT_STATUS_HEAD_CHARS = 65_536

// ── explore 预设（2026-10-27 验证闭环批次 #2）────────────────────────────
// 只读侦察子代理：把「先摸清仓库再动手」的窗口开销外包出去——父会话花几百字
// 买到整个代码库的结构认知，而不是自己把大文件读进主上下文。工具集白名单是
// 结构性只读：exec 不在列（写面全在 write/edit/office_edit），带工具白名单
// 又无连接器白名单的会话不发现 MCP（sessionDiscoversMcp），所以白名单即完整
// 攻击面。recall 直出——探索一个代码库时，过去会话与知识库里关于它的记忆常是
// 最短的路。office_read / office_inspect 是懒加载工具：白名单 ∩ 懒加载非空，
// tool-collection 自动注入 pick_tool + call（候选恰为这两个），子代理先 help
// 一次再经 call 调用（PLAN-lazy-tool-call §5.5；契约文案点名这条路径）。
export const EXPLORE_TOOLSET = ['search', 'find', 'read', 'list_dir', 'office_read', 'office_inspect', 'recall']

/** explore 的报告契约。挂在 spawn system prompt 的最末：模型从最后字节决定
 *  下一步（信封 close-out 的同一判词），最后一个位置读得最认真。 */
export const EXPLORE_REPORT_CONTRACT = `## Explore Mode

You are a READ-ONLY codebase explorer. Your toolset is restricted to search / find / read / list_dir / recall, plus office_read / office_inspect for Office documents (lazy: call \`pick_tool({ names: ["office_read", "office_inspect"] })\` once, then invoke them through \`call\`) — you cannot write, edit or execute, and you must not try. Do the narrow reconnaissance the task asks for and report back; the parent holds every write tool and acts on your map.

Report format (keep it under ~400 words):
- **Map** — the relevant files as \`path:line\` anchors, one line each: what it is, where the entry points are, what calls what.
- **Key facts** — signatures, data shapes, constants, config values the parent needs, quoted exactly with their anchors.
- **Gaps** — what you could not determine, and where the answer would live.

Never paste whole files or long listings — anchors plus short quotes only. Precision of \`path:line\` beats volume.`

/** The ledger key for the re-dispatch gate: whitespace-normalized, lowercased
 *  task text. Exact-normalized match only — 「near-identical」 stays a
 *  judgment call for the model — but that is precisely the shape the measured
 *  incident took (mimo, 2026-09-16: five BYTE-identical re-dispatches). */
export function spawnTaskSignature(task: string): string {
  return task.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** The refusal text for re-running a task this session already completed. */
export function spawnRedispatchRejection(): string {
  return '## Sub-Agent Result (rejected)\n\nThis exact task was already delegated and COMPLETED this session — its result is already in hand. A second run cannot improve a result you already hold. Report the existing result to the user in your own words; if it missed the mark, say so and ask the user instead of re-delegating. (Retrying after a FAILED attempt remains legitimate — this gate only blocks re-running a completed task.)'
}

async function readReportHead(path: string): Promise<string> {
  try {
    const text = await getHost().readFile(path)
    return (text ?? '').slice(0, REPORT_STATUS_HEAD_CHARS)
  } catch { return '' }
}

/** 报告契约违约的一次恢复轮（PLAN-tool-issues #7，2026-10-28）：经注册表向
 *  同一暖代理发一次补写 nudge，重验文件。注册表未命中（LRU 淘汰/重启）或
 *  续聊未完成都按「未补齐」回落——调用方的 FAILED 路径照旧。返回是否已补齐。 */
export async function nudgeReportContract(ex: ToolExecContext, subConvId: string, reportPath: string): Promise<boolean> {
  const handle = ex.followUpSubAgent?.(subConvId,
    `Your task finished, but the Report Contract is NOT satisfied: the report file at "${reportPath}" is missing or empty, and the plan is about to mark this node FAILED. Write the report file NOW with the write tool to that exact path (create parent directories as needed) — summarize what you did, the deliverables and findings, and end with a line "Status: success" / "Status: partial" / "Status: failed". Do NOT redo the work; write the report from your existing context.`)
  if (!handle) return false
  try {
    const result = await handle.waitForCompletion()
    if (result.status !== 'completed') return false
  } catch { return false }
  try {
    const stat = await getHost().getFileStat(reportPath)
    return (stat?.size ?? 0) > 0
  } catch { return false }
}

/** Per-envelope token budget for a round that dispatched `batchTotal`
 *  spawn_agent calls. A round's envelopes all land in ONE collector user
 *  message (addToolResult's collector shape), and that message sits inside
 *  every compaction layer's protection window — nanoCompact needs 20+ spawn
 *  calls before it compresses one, light/hard truncate guard the newest
 *  rounds — so the batch's total is what the next request must carry. The
 *  round shares SPAWN_ROUND_ENVELOPE_BUDGET; each envelope gets its floor,
 *  clamped to the single-result cap. Truncation keeps the envelope's tail
 *  (the close-out) and offloads the full text for `read`/tool_result_search. */
export function spawnEnvelopeBudget(batchTotal: number): number {
  const n = Math.max(1, Math.floor(batchTotal) || 1)
  return Math.max(MIN_SPAWN_ENVELOPE_BUDGET, Math.min(MAX_TOOL_RESULT_TOKENS, Math.floor(SPAWN_ROUND_ENVELOPE_BUDGET / n)))
}

// ── Spawn agent tool ───────────────────────────────────────────────────

export async function execSpawnAgent(ex: ToolExecContext, t: ToolUseBlock): Promise<void> {
  // 'queued', not 'running': a top-level spawn WAITS inside acquireSubAgentSlot's
  // FIFO below while earlier experts hold their slots (10 dispatched / 5-slot
  // cap = 5 loading + 5 hourglass, user 2026-09-30), and it must not wear the
  // executing glyph there. The flip to 'running' happens after the slot lands.
  const roleFailure = capabilityRejection('spawn_agent', ex.opts)
  if (roleFailure) {
    t.exitCode = -1
    t.status = 'completed'
    ex.addToolResult(t.id, roleFailure, true)
    ex.notify()
    return
  }
  t.status = 'queued'; ex.notify()
  let planNode: PlanNode | null = null
  let dispatchPlan: Plan | null = null
  // Tool ids can be replayed on retry; each executor invocation gets a new id.
  const attemptId = `${t.id}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
  let attemptStarted = false
  const execution = (status: PlanNodeExecutionStatus, subConvId?: string): void => {
    if (attemptStarted && planNode && ex.getPlan?.() === dispatchPlan) {
      ex.updatePlanNodeExecution?.(planNode.id, attemptId, status, subConvId)
    }
  }
  try {
    const task = String(t.input?.task || '')
    if (!task.trim()) throw new Error('task is required')
    const modeRaw = String(t.input?.mode || '').trim()
    if (modeRaw && modeRaw !== 'isolated' && modeRaw !== 'fork') {
      throw new Error(`Unknown mode "${modeRaw}" — supported values are "isolated" (default) and "fork".`)
    }
    const contextMode: 'isolated' | 'fork' = modeRaw === 'fork' ? 'fork' : 'isolated'
    const background = t.input?.background === true
    // explore 预设：preset 校验与 task 同级——同步拒绝，不进槽位队列（本
    // 函数所有校验的同一纪律）。未知 preset 名是模型错误，直接报错。
    const preset = String(t.input?.preset || '').trim()
    const isExplore = preset === 'explore'
    if (preset && !isExplore) throw new Error(`Unknown preset "${preset}" — the only supported value is "explore".`)

    // agentId 续聊（2026-10-28 续聊原语）：对已完成子代理的追问通道。与派发
    // 期注入的三样东西互斥（身份/工具集/计划节点契约都是派发时注入的，续聊
    // 引擎已带全量）——同步拒绝，不进槽位队列。
    const agentId = String(t.input?.agentId || '').trim()
    if (agentId) {
      if (modeRaw) throw new Error('agentId (follow-up) cannot change mode — the continued agent already carries its context mode.')
      if (preset) throw new Error('agentId (follow-up) cannot be combined with preset — the continued agent already carries its toolset. Drop preset.')
      const fuPlanNode = t.input?.planNode
      if (fuPlanNode !== undefined && fuPlanNode !== null && fuPlanNode !== '') {
        throw new Error('agentId (follow-up) cannot be combined with planNode — a follow-up is free-form continuation of a warm agent, not a plan-node dispatch. Drop planNode.')
      }
    }

    // Plan linkage (PLAN-plan-dag): the delegated task names the plan node it
    // implements, so create_plan numbering, spawn dispatch and advance_plan
    // settlement all speak the same ids. Validated against the LIVE plan — a
    // stale/unknown number is a model error, not a silent no-op.
    const planNodeRaw = t.input?.planNode
    if (planNodeRaw !== undefined && planNodeRaw !== null && planNodeRaw !== '') {
      const plan = ex.getPlan?.()
      if (!plan) throw new Error('planNode was given but no plan is active — call create_plan first, or drop planNode.')
      // resolveReadyNode is the order gate: pending AND dependencies-completed.
      // A plain pending check here once let the model dispatch a node whose
      // upstream was still running — depends_on was advisory, not enforced.
      planNode = resolveReadyNode(plan, planNodeRaw as string | number)
      dispatchPlan = plan
      // Scheduler-ownership gate (conv_20261026154702 A1/B3): a never-started
      // READY node in a delegated plan belongs to the scheduler — it dispatches
      // the ready wave itself, and both the create_plan result and the plan
      // snapshot say so in prose. Prose did not hold (the model spawned the
      // whole ready wave manually one message after create_plan), so the
      // contract is enforced here. Everything that must stay manually
      // dispatchable is exempted exactly: the scheduler's own synthetic calls
      // (mintCalls stamps autoDispatch), a sub-agent's own plan (the scheduler
      // never runs there — 子代理内建图维持模型驱动), a direct-mode plan (no
      // scheduler), and a node with ANY prior attempt (failed/stopped → the
      // failure envelope itself instructs re-dispatch).
      if (!planNode.execution
        && (plan.mode ?? 'delegated') !== 'direct'
        && t.input?.autoDispatch !== true
        && !ex.isSpawnedSubAgent?.()) {
        throw new Error(
          `Plan node ${planNode.id} is READY — the scheduler dispatches READY nodes automatically. Do not spawn_agent them yourself: wait for delivery and handle failed/stopped nodes. If this node must not run, settle it first (advance_plan action="skip" or "fail").`,
        )
      }
      if (background) throw new Error('background cannot be combined with planNode — plan nodes are dispatched by the scheduler.')
      ex.beginPlanNodeExecution?.(planNode.id, attemptId)
      attemptStarted = true
    }

    // explore × planNode 冲突：计划节点派发欠一份报告文件（写面契约），explore
    // 是只读侦察——两个契约互斥，同步拒绝让模型改用自由派发。
    if (isExplore && planNode) {
      throw new Error('preset="explore" cannot be combined with planNode — an explore pass is read-only reconnaissance with no report file to deliver. Dispatch it as a free-form task instead.')
    }

    // 续聊路由（2026-10-28）：agentId 走自己的通道，位于再派发门之前——对
    // 同一代理的追问不是「重派已完成的活」（门要防的是重新付一遍发现成本，
    // 续聊恰恰是免掉它的机制），不取专家包、不组装 spawn 提示词。
    if (agentId) {
      await execAgentFollowUp(ex, t, agentId, task, background)
      return
    }

    // Re-dispatch gate (2026-10-27): a task this session already COMPLETED is
    // not re-runnable — the result is in hand and a second run is a whole
    // sub-session of spend for nothing. Free-form spawns only: plan-node
    // spawns have their own gates above (scheduler ownership, live attempt),
    // and a FAILED node's re-dispatch is the protocol itself. Fires BEFORE
    // the slot acquisition, so a refused call never queues behind five long
    // experts — the same fail-fast position every synchronous validation
    // here holds.
    if (!planNode) {
      const prior = ex.spawnTaskResults?.get(spawnTaskSignature(task))
      if (prior === 'completed') {
        const msg = spawnRedispatchRejection()
        t.exitCode = -1
        t.status = 'completed'
        ex.addToolResult(t.id, msg, true)
        ex.notify()
        return
      }
    }

    // The sub-agent gets its node's scope spelled out so it does not drift
    // into the rest of the plan.
    let splitHint = ''
    if (planNode && dispatchPlan) {
      const headroom = MAX_PLAN_NODES - dispatchPlan.nodes.length
      if ((planNode.gen ?? 0) < MAX_SPLIT_GEN && headroom >= 2) {
        splitHint = '\n\n(If this task — or its remainder once you start — clearly exceeds one sub-agent, call create_sub_plan to split it back into the parent plan; see that tool\'s manual for the rules and the text alternative. Split before starting or mid-way, never after finishing.)'
      }
    }
    const exchange = planNode && dispatchPlan ? resolvePlanExchange(ex.opts.workspaceDir, dispatchPlan) : null
    const reportNeedsFile = !!planNode && !!dispatchPlan && nodeNeedsReportFile(dispatchPlan, planNode)
    const reportContract = planNode && exchange
      ? `\n\n${formatReportContract(exchange, planNode, { inline: !reportNeedsFile })}`
      : ''
    const taskText = planNode
      ? `${task}\n\n(You are executing plan node ${planNode.id} of a larger plan — scope your work to this node only.)${splitHint}`
      : task
    const upstream = planNode ? formatUpstreamResults(ex.getPlan?.() ?? null, planNode) : null
    // 统一契约（PLAN-subagent-unification）：子代理共享主提示词与工具表，
    // 派发特有说明（报告契约 / explore 只读要求 / worktree）只进任务消息。
    const taskMessage = `## 你的任务\n${taskText}${upstream ? `\n\n${upstream}` : ''}${reportContract}${isExplore ? `\n\n${EXPLORE_REPORT_CONTRACT}` : ''}`

    console.log(`[spawn_agent] (general) task message length=${taskMessage.length} first 200 chars:`, taskMessage.slice(0, 200))
    t.output = `Spawning sub-agent for task: ${task.slice(0, 100)}...`
    ex.notify()

      const planSplitConfig = planNode && dispatchPlan
        && (planNode.gen ?? 0) < MAX_SPLIT_GEN
        && MAX_PLAN_NODES - dispatchPlan.nodes.length >= 2
        ? { nodeRef: planNode.id, attemptId, createdIds: [] as string[] }
        : undefined
      const runner = runnerForContext(ex)
      const outcome = await runner.dispatch({
        origin: { kind: planNode ? 'plan-node' : 'spawn', toolUseId: t.id, planNodeId: planNode?.id },
        task,
        taskMessage,
        title: deriveSubAgentTitle(task),
        contextMode,
        runMode: background ? 'background' : 'foreground',
        ...(isExplore ? { preset: 'explore' as const } : {}),
        ...(t.input?.worktree === true ? { worktree: true } : {}),
        ...(planSplitConfig ? { planSplit: planSplitConfig } : {}),
        maxLoopIterations: getLoopIterationLimit(),
        onQueued: (msg) => { t.output = msg; ex.notify() },
        // Background calls settle their tool card immediately (started
        // envelope): the later slot-acquire microtask must not flip a
        // completed card back to 'running'.
        onSlotAcquired: () => { if (t.status !== 'completed') t.status = 'running'; ex.notify() },
        onHandle: (handle) => {
          // Set the sub-conversation link immediately so it survives an app restart
          // mid-run. It is written on the TOOL BLOCK (for the card's preview button,
          // which reads it off the block) and on the PLAN NODE (for the DAG's node
          // click, which needs a link that outlives message history).
          t.subConvId = handle.subConvId
          if (handle.worktreeNote) {
            const note = `[worktree] 落树失败，子代理将在共享工作区运行：${handle.worktreeNote}`
            const lines = (t.output || '').split('\n')
            lines.push(note)
            while (lines.length > 8) lines.shift()
            t.output = lines.join('\n')
          }
          if (planNode) {
            t.planNodeId = planNode.id
            if (ex.updatePlanNodeExecution) execution('running', handle.subConvId)
            else if (ex.getPlan?.() === dispatchPlan) ex.linkPlanNode?.(planNode.id, handle.subConvId)
          }
          Object.defineProperty(t, '_subAgentHandle', { value: handle, writable: true, enumerable: false, configurable: true })
          ex.notify()
        },
        onProgress: (summary) => {
          const lines = (t.output || '').split('\n')
          lines.push(summary)
          while (lines.length > 8) lines.shift()
          t.output = lines.join('\n')
          ex.notify()
        },
      })
      if (outcome.kind === 'slot-denied') {
        t.exitCode = -1
        t.status = 'completed'
        if (outcome.nested) {
          execution('failed')
          ex.addToolResult(
            t.id,
            `并行槽位已满：本会话已有 ${outcome.busy} 个子代理在运行（上限 ${outcome.parallelLimit} 个），嵌套派生不排队等待。` +
              '不要继续派生子代理——请直接用你自己的工具完成这项工作，或把无法完成的部分如实报告。',
            true,
          )
        } else {
          execution('stopped')
          ex.addToolResult(t.id, '子代理未启动：本次执行已被停止。', true)
        }
        ex.notify()
        return
      }
      if (outcome.kind === 'started' && outcome.handle) {
        const handle = outcome.handle
        t.subConvId = handle.subConvId
        t.exitCode = 0
        t.status = 'completed'
        const status = outcome.backgroundStatus ?? 'queued'
        const modeLine = outcome.forkDowngradeReason
          ? `context mode: ${outcome.contextMode} (${outcome.forkDowngradeReason})`
          : `context mode: ${outcome.contextMode}`
        const summary = `## Sub-Agent Started (background, ${status})\n\n`
          + `The sub-agent is running in the background and will NOT block this turn.\n\n`
          + `- **agentId:** ${handle.subConvId}\n`
          + `- **title:** ${deriveSubAgentTitle(task)}\n`
          + `- **status:** ${status}\n`
          + `- **${modeLine}**\n\n`
          + `Its result arrives as a background-task notice when it finishes — do NOT poll or re-dispatch it. Continue with other work or end your turn.`
        const envelopeBudget = spawnEnvelopeBudget(ex.spawnBatchTotal?.() ?? 1)
        ex.addToolResult(t.id, summary, false, undefined, envelopeBudget)
        t.output = `后台子代理已启动（${status}）：${handle.subConvId}`
        ex.notify()
        return
      }
      const handle = outcome.handle!
      const result = outcome.result!
      if (outcome.forkDowngradeReason) {
        const lines = (t.output || '').split('\n')
        lines.push(`[context mode] ${outcome.contextMode} — ${outcome.forkDowngradeReason}`)
        while (lines.length > 8) lines.shift()
        t.output = lines.join('\n')
      }
      const subAssistantTexts = result.messages
        .filter(m => m.role === 'assistant')
        .flatMap(m => m.contentBlocks)
      const subText = subAssistantTexts.filter(b => b.type === 'text').map(b => (b as TextBlock).text).join('\n\n').slice(0, SUBAGENT_TEXT_MAX)
      const subTools = subAssistantTexts.filter(b => b.type === 'tool_use').map(b => `[tool_use: ${(b as ToolUseBlock).name}]`).join(', ')
      // Split handling (PLAN-plan-split v2 R3/R5): a merge NO LONGER replaces
      // settlement — X keeps its own work and settles naturally; the merge
      // only appends remainder-carrying children. Two channels, one merge:
      // a trailing `### Split Proposal` in the final text (parsed here,
      // before the settle marking, out of CAS discipline) and mid-run
      // create_sub_plan calls (visible via planSplitConfig.createdIds, filled
      // by the spawn-manager bridge). A rejected/malformed proposal no longer
      // fails the node — X's own delivered work stands.
      const deliverableNode = planNode !== null && result.status === 'completed' && attemptStarted && ex.getPlan?.() === dispatchPlan
      const delegatedPlan = (dispatchPlan?.mode ?? 'delegated') === 'delegated'
      let splitNote: string | null = null
      if (deliverableNode && planNode) {
        const parsed = parseSplitProposal(subText)
        if (parsed.kind === 'valid') {
          const merged = ex.mergeSplitProposal?.(planNode.id, attemptId, parsed.proposal.children, parsed.proposal.reason)
          if (merged?.ok) {
            const ids = merged.nodeIds
            const range = ids.length > 1 ? `${ids[0]}..${ids[ids.length - 1]}` : ids[0]
            splitNote = `its remainder was split into new plan nodes ${range}`
              + (parsed.proposal.reason ? ` (${parsed.proposal.reason})` : '')
              + (delegatedPlan
                ? ` — the scheduler dispatches them once this node settles; do NOT execute or re-dispatch them yourself.`
                : ` — execute them yourself in dependency order after this node settles (direct mode: no scheduler).`)
          } else {
            splitNote = `its trailing Split Proposal was REJECTED (${merged && !merged.ok ? merged.reason : 'no merge channel — the plan changed mid-run'}); its own work above still stands — decide on the remainder yourself.`
          }
        } else if (parsed.kind === 'invalid') {
          splitNote = `its trailing Split Proposal was malformed (${parsed.reason}); its own work above still stands — decide on the remainder yourself.`
        }
      }
      if (!splitNote && planSplitConfig?.createdIds.length && deliverableNode) {
        // The tool path: create_sub_plan merged mid-run, so the final text
        // carries no trailing section. The bridge recorded the created ids.
        const ids = planSplitConfig.createdIds
        const range = ids.length > 1 ? `${ids[0]}..${ids[ids.length - 1]}` : ids[0]
        splitNote = `mid-run it called create_sub_plan: its remainder was split into new plan nodes ${range}`
          + (delegatedPlan
            ? ` — the scheduler dispatches them once this node settles; do NOT execute or re-dispatch them yourself.`
            : ` — execute them yourself in dependency order after this node settles (direct mode: no scheduler).`)
      }
      if (!splitNote && result.status !== 'completed' && planNode && planSplitConfig?.createdIds.length) {
        // An error/stopped attempt that DID split mid-run still owes the parent
        // the split fact: the created nodes are live pending rows in the parent
        // plan, each depending on this node, and a consult round reading only
        // the envelope would never learn they exist (user report 2026-10-11).
        // The two sources above stay completed-gated — their wording assumes a
        // delivered node; this one is failure-shaped: settle THIS node first
        // (re-dispatch / fail / skip), then decide the children it left behind.
        const ids = planSplitConfig.createdIds
        const range = ids.length > 1 ? `${ids[0]}..${ids[ids.length - 1]}` : ids[0]
        splitNote = `mid-run it called create_sub_plan: its remainder was split into new plan nodes ${range}, which sit PENDING in the plan — each depends on this node, so none will dispatch until this node is settled (re-dispatch / advance_plan fail / skip); decide theirs after.`
      }
      // Exit check (PLAN-plan-exchange E3): a merged split skips it — the
      // proposal IS the splitter's deliverable and the children carry the
      // remainder. A node with consumers (downstream dependents or a
      // reportSpec) owes a report at the minted path; missing or empty fails
      // the contract (the deliverable IS the report), and the declared status
      // is extracted as advisory data only — the report FILE speaks first
      // (2026-10-05 ruling: trust the contract artifact, not the prose), the
      // reply's status line is the fallback, and prose never votes (see
      // extractDeclaredStatus). A terminal node with neither has no consumer:
      // its final reply IS the report — no file, no stat, status off the reply.
      let reportViolation: string | null = null
      let declaredStatus: 'success' | 'partial' | 'failed' | undefined
      if (planNode && deliverableNode && exchange && !splitNote) {
        if (!reportNeedsFile) {
          declaredStatus = extractDeclaredStatus(subText)
        } else {
          const expectedPath = exchange.reportPath(planNode.id)
          let size = 0
          try {
            const stat = await getHost().getFileStat(expectedPath)
            size = stat?.size ?? 0
          } catch { size = 0 }
          if (size <= 0) reportViolation = expectedPath
          else declaredStatus = extractDeclaredStatus(await readReportHead(expectedPath)) ?? extractDeclaredStatus(subText)
        }
      }
      // Recovery round (PLAN-tool-issues #7, 2026-10-28): a violated contract
      // used to FAIL the node outright — but the node's work was done and the
      // agent is still warm, so one omitted file write escalated into a full
      // re-run (3 real nodes died this way; the path is system-minted and
      // system-injected via the Report Contract section, so the miss is
      // sub-agent non-compliance, not a parent omission). Nudge the SAME warm
      // engine once via the registry — riding THIS dispatch's already-held
      // slot, since followUpSubAgent is the bare registry call — re-verify;
      // only a still-missing report fails the node.
      if (reportViolation && planNode && exchange) {
        const recovered = await nudgeReportContract(ex, handle.subConvId, reportViolation)
        if (recovered) {
          reportViolation = null
          declaredStatus = extractDeclaredStatus(await readReportHead(exchange.reportPath(planNode.id))) ?? extractDeclaredStatus(subText)
        }
      }
      if (reportViolation) execution('failed') // from 'running' — the CAS allows running→failed
      else execution(result.status === 'completed' ? 'delivered' : result.status === 'aborted' ? 'stopped' : 'failed')
      // Hand-off capture (PLAN-plan-scheduler S8): a successful node's output
      // becomes the plan's carrier for its dependents — recorded HERE, at the
      // one choke point every spawn's result flows through. Under the v2
      // midprocess shape this INCLUDES a split: X's handoff (partial work
      // included) is what its split children read as upstream input, and the
      // downstream union (X + children) sees everything.
      if (deliverableNode && planNode && !reportViolation) {
        ex.recordNodeHandoff?.(planNode.id, attemptId, subText)
        // The report stamp (E3): CAS on attemptId, same discipline as the
        // handoff — downstream reads it from the node row, never from prose.
        // A merged split skipped the check on purpose: no report was owed.
        if (exchange && !splitNote) {
          const reportPath = reportNeedsFile ? exchange.reportPath(planNode.id) : undefined
          ex.recordNodeReport?.(planNode.id, attemptId, reportPath, declaredStatus)
        }
      }
      // Shared round budget: this batch's envelopes split one allowance so a
      // wide parallel dispatch cannot append a window-busting collector message.
      const envelopeBudget = spawnEnvelopeBudget(ex.spawnBatchTotal?.() ?? 1)

      // Contract-violation envelope (PLAN-plan-exchange E3): the sub-agent's
      // engine completed, but the plan's deliverable — the report — is
      // missing, so this reads as a FAILURE for the consult round.
      if (reportViolation && planNode) {
        const summary = `## Sub-Agent Result (failed — report contract)\n\n`
          + `**Report contract violated:** no report file at ${reportViolation} (missing or empty). The plan treats the report as the deliverable, so the node is marked FAILED.`
          + ` A recovery nudge was already sent to the same warm agent (agentId "${handle.subConvId}") and it still did not write the report.\n\n`
          + (subText ? `**What the sub-agent said it did (unverified):**\n${subText}\n\n` : '')
          + `**Decide next:** re-dispatch it with spawn_agent planNode=${nodeNumberOf(planNode)} — the retry sees the same contract and must write its report to that path — or settle it with advance_plan action="fail" / "skip".`
        t.exitCode = 1
        t.status = 'completed'
        ex.addToolResult(t.id, summary, true, undefined, envelopeBudget)
        t.output = `报告契约未满足：${reportViolation} 缺失或为空`
        ex.notify()
        return
      }

        const errorDetail = result.status !== 'completed'
          ? `\n\n### Sub-agent Status: ${result.status}\n`
            + (result.error ? `**Reason:** ${result.error}\n` : '')
            + (subText ? `**Partial Output:**\n${subText}` : '') + (subTools ? `\n**Tool Calls Attempted:** ${subTools}` : '')
          : ''
        let summary = result.status === 'completed'
          ? `## Sub-Agent Result (${result.status})\n\nThe sub-agent completed the delegated task.\n\n### Summary\n${subText}`
          : `## Sub-Agent Result (${result.status})\n\nThe sub-agent did not complete successfully.${errorDetail}`
        // 截断不撒谎（2026-11-12）：status 仍是 completed（路由/exitCode/isError
        // 一律不变），但输出被长度上限切断时，父模型必须读到「这可能是半截话」——
        // 否则它会把缺失的结论当成「没什么可报」。
        if (result.status === 'completed' && result.stopReason === 'max_tokens') {
          summary += '\n\n⚠️ **Truncated:** this sub-agent hit the output length limit. The text above may stop mid-thought — treat missing conclusions as MISSING, not as "nothing to report".'
        }
        // Close the plan loop in the model's face: the result names the node
        // and what happens to it next. Mode-gated (PLAN-plan-scheduler): a
        // delegated plan settles on delivery — telling the model to call
        // advance_plan here would invite a ritual round the scheduler exists
        // to remove — while a failed spawn still gets the settle instruction,
        // because THAT is the consult the model must answer (direct mode
        // keeps the original wording throughout: it never auto-settles).
        if (planNode) {
          const delegated = (dispatchPlan?.mode ?? 'delegated') === 'delegated'
          summary += delegated && result.status === 'completed'
            ? `\n\n**Plan node ${planNode.id}** ("${planNode.description}") — its output has been recorded as the node's handoff for downstream nodes; the scheduler settles it automatically.`
            : `\n\n**Plan node ${planNode.id}** ("${planNode.description}") — settle it now with advance_plan action="complete" node=${nodeNumberOf(planNode)} (or "fail" / "skip" if it did not succeed).`
        }
        // The split note rides AFTER the settle line: the parent model must
        // read "this node delivered AND its remainder moved to new nodes" as
        // one fact — otherwise the new nodes look like someone else's mistake.
        if (splitNote) summary += `\n\n**Split:** ${splitNote}`
        // Close-out instruction, deliberately the LAST bytes of the envelope:
        // the envelope reads like an intermediate artifact, and a weak model
        // answers it by delegating again — measured loop (2026-09-16, mimo):
        // five identical re-dispatches of an already-completed translation. The
        // model decides its next move off the end of this result, so the end
        // says what to do: report, don't re-run.
        summary += result.status === 'completed'
          ? '\n\n**This result is the deliverable.** Report it to the user in your own words and move on — do NOT re-dispatch the same or a near-identical task.'
            + `\n\n**Follow-up channel:** this agent stays warm for the session — continue its context with spawn_agent { agentId: "${handle.subConvId}", task: "…" }; a spawn WITHOUT agentId starts a fresh agent.`
          : '\n\n**Report this outcome to the user.** Do NOT silently re-dispatch the same task; retry only with a meaningfully different task description, or ask the user.'

        t.exitCode = result.status === 'completed' ? 0 : 1
        t.status = 'completed'
        ex.addToolResult(t.id, summary, result.status === 'error', undefined, envelopeBudget)
        // The tool card renders t.output: a failure must say so and name the
        // reason, not paint 已完成 over it. addToolResult mirrored the envelope
        // into output above — this overwrite used to clobber it with a success
        // string on every path, which is why a dead expert's card lied.
        t.output = result.status === 'completed'
          ? `子代理已完成. ${subText}`
          : `子代理${result.status === 'aborted' ? '已被停止' : '失败'}`
            + (result.error ? `：${result.error}` : '')
            + (subText ? `\n\n${subText}` : '')
        if (result.status === 'completed' && result.stopReason === 'max_tokens') t.output += '\n\n（输出被长度上限截断，结果可能不完整）'
        if (splitNote) t.output += '\n\n（剩余工作已拆分回父计划）'
      // Ledger the outcome (re-dispatch gate): free-form spawns only — a
      // plan node's lifecycle lives on the node row, not here. 'aborted' is
      // recorded but never blocks: a user-stopped spawn did not complete, and
      // re-running it is a legitimate decision.
      if (!planNode && ex.spawnTaskResults) {
        ex.spawnTaskResults.set(
          spawnTaskSignature(task),
          result.status === 'completed' ? 'completed' : result.status === 'aborted' ? 'aborted' : 'failed',
        )
      }
  } catch (err) {
    execution('failed')
    t.exitCode = -1
    t.status = 'completed'
    ex.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'spawn_agent failed'}`, true)
  }
  ex.notify()
}

/** agentId 续聊的执行通道（2026-10-28 续聊原语）：与自由派发共享槽位纪律
 *  （嵌套不排队、FIFO 到达序、停止拒启），但跳过专家包/提示词组装——引擎
 *  是从注册表唤醒的现成者。信封是自由派发完成形态的续聊变体：状态、摘要、
 *  close-out，末尾再教一次续聊通道（链条可以继续）。结果照常进
 *  spawnTaskResults 台账——对同一追问文本的自由重派仍会被门拦住。 */
async function execAgentFollowUp(ex: ToolExecContext, t: ToolUseBlock, agentId: string, task: string, background = false): Promise<void> {
  t.status = 'queued'; ex.notify()
  try {
    const runner = runnerForContext(ex)
    const outcome = await runner.dispatch({
      origin: { kind: 'spawn', toolUseId: t.id },
      task,
      taskMessage: task,
      contextMode: 'isolated',
      runMode: background ? 'background' : 'foreground',
      agentId,
      onQueued: (msg) => { t.output = msg; ex.notify() },
      onSlotAcquired: () => { t.status = 'running'; ex.notify() },
      onHandle: (handle) => { t.subConvId = handle.subConvId; ex.notify() },
    })
    if (outcome.kind === 'slot-denied') {
      t.exitCode = -1
      t.status = 'completed'
      ex.addToolResult(t.id, outcome.nested
        ? '并行槽位已满：嵌套续聊不排队等待。请稍后再追问，或直接用你自己的工具继续。'
        : '子代理续聊未启动：本次执行已被停止。', true)
      ex.notify()
      return
    }
    if (outcome.kind === 'started' && outcome.handle) {
      const handle = outcome.handle
      t.subConvId = handle.subConvId
      t.exitCode = 0
      t.status = 'completed'
      const status = outcome.backgroundStatus ?? 'queued'
      const envelopeBudget = spawnEnvelopeBudget(ex.spawnBatchTotal?.() ?? 1)
      const summary = `## Sub-Agent Follow-up Started (background, ${status})\n\n`
        + `The follow-up is running in the background and will NOT block this turn.\n\n`
        + `- **agentId:** ${handle.subConvId}\n`
        + `- **status:** ${status}\n\n`
        + `Its result arrives as a background-task notice when it finishes — do NOT poll or re-send it. Continue with other work or end your turn.`
      ex.addToolResult(t.id, summary, false, undefined, envelopeBudget)
      t.output = `后台子代理续聊已启动（${status}）：${handle.subConvId}`
      ex.notify()
      return
    }
    if (outcome.kind === 'followup-missing' || !outcome.handle || !outcome.result) {
      t.exitCode = -1
      t.status = 'completed'
      ex.addToolResult(
        t.id,
        `agentId "${agentId}" is no longer warm — the follow-up registry keeps the most recent ${SUB_AGENT_FOLLOWUP_KEEP} completed agents per session, and an app restart empties it. Re-delegate as a FRESH spawn, folding the context you still need into the task text (this rejection is not the re-dispatch gate — a fresh spawn with the original task text passes it).`,
        true,
      )
      ex.notify()
      return
    }
    const handle = outcome.handle
    const result = outcome.result
    const subAssistantTexts = result.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.contentBlocks)
    const subText = subAssistantTexts.filter(b => b.type === 'text').map(b => (b as TextBlock).text).join('\n\n').slice(0, SUBAGENT_TEXT_MAX)
    const envelopeBudget = spawnEnvelopeBudget(ex.spawnBatchTotal?.() ?? 1)
    if (result.status === 'completed') {
      t.exitCode = 0
      t.status = 'completed'
      const summary = `## Sub-Agent Result (follow-up, completed)\n\nThe continued agent answered your follow-up with its full prior context in hand.\n\n### Summary\n${subText}`
        + `\n\n**Continue it again** — it stays warm: spawn_agent { agentId: "${handle.subConvId}", task: "…" }. A spawn WITHOUT agentId starts a fresh agent. Report this result to the user in your own words — do NOT re-send the follow-up.`
      t.output = `子代理续聊完成. ${subText}`
      ex.addToolResult(t.id, summary, false, undefined, envelopeBudget)
    } else {
      t.exitCode = 1
      t.status = 'completed'
      const detail = (result.error ? `**Reason:** ${result.error}\n` : '') + (subText ? `**Partial Output:**\n${subText}` : '')
      const summary = `## Sub-Agent Result (follow-up, ${result.status})\n\nThe continued agent did not complete successfully.\n\n${detail}`
        + `\n\n**Report this outcome to the user.** The agent (agentId "${handle.subConvId}") stays warm — one more follow-up is a legitimate retry if the failure looks transient; a fresh spawn re-pays the discovery cost.`
      t.output = `子代理续聊${result.status === 'aborted' ? '已被停止' : '失败'}${result.error ? `：${result.error}` : ''}`
      ex.addToolResult(t.id, summary, result.status === 'error', undefined, envelopeBudget)
    }
    if (ex.spawnTaskResults) {
      ex.spawnTaskResults.set(
        spawnTaskSignature(task),
        result.status === 'completed' ? 'completed' : result.status === 'aborted' ? 'aborted' : 'failed',
      )
    }
  } catch (err) {
    t.exitCode = -1
    t.status = 'completed'
    ex.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'spawn_agent follow-up failed'}`, true)
  }
  ex.notify()
}
