// ── EngineCore: the strategy modules' view of the engine ──
// engine/* classes (execution-flow, stream-runner, spawn-manager, …) used to
// hold back-references to the CONCRETE AgentEngine class, making the split
// cosmetic — every module could reach any engine private via a type rename.
// This interface states exactly the surface those modules rely on; AgentEngine
// `implements` it, so the compiler keeps the two in sync while the strategy
// modules now depend on the abstraction, not the class.
//
// Adding a member here means a strategy module genuinely needs it — prefer
// passing data through method parameters over widening this surface.

import type { AgentMessage, AgentStatus, ContentBlock, ImageBlock, SteerOutcome, ToolUseBlock } from '../../types/agent'
import type { SubAgentResult, SpawnSubAgentConfig, SubAgentHandle } from '../agent-utils'
import type { AgentEngine, AgentEngineOptions } from '../AgentEngine'
import type { ToolExecutor } from '../tool-executors'
import type { PlanManager } from '../plan-manager'
import type { PlanScheduler } from './plan-scheduler'
import type { ContextCompactor, CompactTracking } from './context-compactor'
import type { IncrementalJsonTracker } from '../json-stream'
import type { LazyCandidateSet } from './lazy-candidates'
import type { TurnClock } from './turn-clock'
import type { PulseHost } from '../host/types'
import type { SurfaceDescriptor } from '../../../../shared/ui-surface/types'
import type { BackgroundTaskRecord, BackgroundTaskStatus } from '../../../../shared/types/background-tasks'

/** 流式工具预执行（2026-12-31）的捕获条目。参数 JSON 在流中闭合的瞬间，
 *  stream-runner 把并行读族的调用提前交给 executor 跑；executor 的结算终站
 *  addToolResult 在此窗口被捕获分支拦下——结果存进 hold，不落转写（assistant
 *  消息此刻还没 append，先落会产生悬空 tool_result 的 wire 违规）、不碰
 *  pendingToolIds、不触发 loop 尾巴。真正的结算在 onStreamComplete 派发之后，
 *  由 execution-flow.settlePreExecuted 按正常路径重放（此刻块已在转录、
 *  pending 已置，预算/自动标记/批尾闸门恰好各应用一次）。
 *
 *  **hold 即锚点**：steer/stop 之后旧请求的迟到结算被捕获进自己的 hold、
 *  永不投递（派发只消费本次 toolUses 名单里的 id）——丢弃面严格等于「预执行
 *  管线自己启动的执行」，不需要任何猜测式守卫。台账因此**不按 run() 整体
 *  换新**：run() 入口只清扫「已 done 且属于旧请求」的条目，在途条目留着接住
 *  迟到结算，随后在更晚的入口被扫掉。 */
export interface PreExecHold {
  done: boolean
  content: string
  isError: boolean
  imageData?: string
  maxTokens?: number
  ui?: SurfaceDescriptor
}
export interface PreExecExec {
  /** 登记这条预执行的请求——run() 入口的清扫按它区分新旧。 */
  requestId: string
  hold: PreExecHold
  /** executor 家族调用的原始 promise（流中钩子 fire-and-forget）。派发侧
   *  await 它之后再重放 hold——参数闭合时可能仍在途。 */
  promise: Promise<void>
}

export interface EngineCore {
  // ── Conversation state ──
  messages: AgentMessage[]
  agentStatus: AgentStatus
  streamingBlocks: ContentBlock[]
  currentAssistantBlocks: (ContentBlock | undefined)[]
  toolUseBlocks: ToolUseBlock[]
  jsonAccumulators: Map<number, IncrementalJsonTracker>
  planManager: PlanManager
  /** The delegated plan's auto-scheduler (PLAN-plan-scheduler). `kick()` gets
   *  first refusal at every drain / turn end / resume: true = the scheduler
   *  took the turn (dispatched, or an attempt is live), so the caller must
   *  neither continueLoop nor close the turn; false = the ordinary LLM round. */
  planScheduler: PlanScheduler

  // ── Request/loop state ──
  opts: AgentEngineOptions
  abortController: AbortController | null
  currentRequestId: string | null
  /** llm-request hook identity (2026-11-20): minted by prepareTurn, stable
   *  across every re-issue within the turn; null outside a turn. StreamRunner
   *  forwards these (plus opts.conversationId) into the hook context. */
  currentTurnId: string | null
  currentTurnIndex: number | null
  /** True only while continueLoop is inside prepareLoopRequest — the build
   *  phase where compaction may await its history-summary LLM call. That call
   *  rides the same retrying transport as a live request (20 attempts, each
   *  with the 120s connect timeout) but arms NO currentRequestId, so the
   *  sub-agent watchdog reads the phase as "no in-flight request" and would
   *  settle a healthy engine past 10 quiet minutes (slow-gateway/Windows
   *  reports). The watchdog counts this flag as in-flight work. */
  prepareLoopInProgress: boolean
  /** Request ids this engine aborted while freezing/stopping (pauseExecution /
   *  stopExecution / prepareTurn). The stream-runner's catch must consult this
   *  SET, not the mutable `isCancelled`: a resume that lands between the abort
   *  and the rejection's microtask clears the flag, and the OLD request's death
   *  would be misread as a fresh engine error — settling a sub-agent the user
   *  just resumed (tests/stop-settles-subagents.test.ts pins the race). */
  cancelledRequestIds: Set<string>
  loopCount: number
  maxLoopCount: number
  isCancelled: boolean
  isAutoExecuting: boolean
  requestStartTime: number
  /** The turn's duration accumulator (send → last output character, excluding
   *  time parked on the user) — see engine/turn-clock.ts. */
  turnClock: TurnClock
  streamIdleRetries: number
  /** Consecutive thinking-only rounds this turn (no text, no tool_use — a
   *  reasoning model that burned its output on CoT and closed with nothing).
   *  stream-runner re-issues once, then ends the turn as an explicit error.
   *  Reset by prepareTurn and by any round that produced visible output. */
  thinkingOnlyRetries: number
  /** Early-stop continuation guard (opts.earlyStopGuard models only). */
  // Tool rounds that have SETTLED this turn (recordToolBatchComplete ticks).
  // The guard's "task in flight" evidence: a text-only end_turn with zero of
  // these is just a chat answer. Reset by prepareTurn.
  toolRoundsThisTurn: number
  /** Nudges since the last progress (a continuation that produced tool calls
   *  re-arms it to 0). One unproductive continuation then hands the turn back
   *  — the model had its chance and its words are on the canvas. */
  earlyStopContinues: number
  /** Total nudges this turn (the hard cap MAX_EARLYSTOP_CONTINUATIONS reads
   *  it; never reset mid-turn). Reset by prepareTurn. */
  earlyStopNudgesTotal: number
  /** Armed by stream-runner's guard, consumed by prepareLoopRequest: the next
   *  built state block carries the continuation directive (final message,
   *  never persisted, never rendered). One-shot per request build. */
  pendingEarlyStopNudge: boolean
  /** The token limit parsed off a provider context-overflow rejection (null
   *  until one happens). prepareLoopRequest answers it with
   *  compactor.emergencyTruncate on the API copy; a successful request clears
   *  it. See stream-runner's catch and engine/context-estimate.ts. */
  contextOverflowLimit: number | null
  /** One-shot guard for the automatic truncated retry after an overflow —
   *  reset by a successful request and by prepareTurn. */
  contextOverflowRetries: number
  /** The provider-named window an overflow rejection re-aimed this session at
   *  (null until one happens). updateOptions clamps opts.contextLength back
   *  under it — refreshOptions rebuilds the bag wholesale, so the re-aim must
   *  live on the engine to survive a refresh. Dropped on profile switch. */
  contextWindowReaim: number | null
  /** Refill-breaker state (PLAN-context-zcode-benchmarks P1): the pace
   *  counter the refill evaluation reads and the suspended flag the
   *  compactor consumes through its deps. See context-compactor.ts
   *  `evaluateRefillBreaker`. */
  compactTracking: CompactTracking
  pendingToolIds: Set<string>
  /** 流式工具预执行的捕获台账（2026-12-31）：toolUseId → 在途/已捕获的读族
   *  执行。stream-runner 钩子写入、execution-flow.settlePreExecuted 消费并
   *  摘除；run() 入口只清扫旧请求的 done 条目（在途条目留着接迟到结算——
   *  hold 即锚点，见 PreExecExec 的注释）。跨请求的条目 id 由供应方唯一
   *  mint，永不碰撞。 */
  preExecCaptures: Map<string, PreExecExec>
  /** 提问不停车（2027-01-01）：ask_user 挂起期并行回合的登记。prepareTurn
   *  在纯 ask 挂起上开并行窗口时，把 pendingToolIds 里的 ask id 移交进来
   *  （寄存器权移交——并行回合的批尾记账不再被它们钉住）；收尾在
   *  handleEndTurnResponse 三态处置：仍有未答 → 重停 awaiting_user_input
   *  （id 回归 pendingToolIds，后续应答走现行 flip+tail 主路）；全部已答 →
   *  续跑（答案驱动下一轮）。addToolResult 对窗口内应答只记账早退（tail 的
   *  continueLoop 会被并行流式的再入场守卫吞掉——续跑权归回合收尾）。 */
  parkedAskIds: Set<string>
  /** 并行窗口内已应答的 ask id（addToolResult 记账，收尾消费）。 */
  parkedAskAnsweredIds: Set<string>
  executingProcessId: string | null
  /** The tool_use id of the command `executingProcessId` runs — written next
   *  to the pid, so a cleanup that kills the process can settle THAT call's
   *  block (the exit event never arrives once the terminal listeners unbind;
   *  see execution-flow.cleanup). */
  executingToolUseId: string | null
  /** tool_result ref ids already handed to the DB — persistUnsavedToolResults
   *  skips them instead of re-binding the whole history every request. */
  persistedToolResultIds: Set<string>
  /** This session's lazy-tool candidates (PLAN-lazy-tool-call §5.5), rebuilt by
   *  collectEnabledTools on every request: what `call` may unwrap into, and
   *  which history blocks the adapters re-wrap on the wire. null = not
   *  collected yet — a `call` arriving then is rejected, never guessed. */
  lazyCandidates: LazyCandidateSet | null
  terminalCleanups: (() => void)[]
  selectedMcpTools: string[]
  selectedBuiltinTools: string[]
  mcpToolOwner: Map<string, string>
  toolExecutor: ToolExecutor
  /** 后台命令名台账（PLAN-background-tasks D）：pid → 命令串，exit/转后台的
   *  同一拍写入（execution-flow 的 promote 臂与 executors/domain-tools 的两处
   *  dispatch 点）。AgentEngine 上是构造期赋值的箭头属性，恒存在。 */
  registerBackgroundCommand(pid: number, command: string): void

  // ── Spawn/sub-agent state ──
  activeSubAgents: Map<string, EngineCore>
  /** Settled sub-engines kept for spawn_agent `agentId` follow-up (2026-10-28
   *  续聊原语). spawn-manager's retainCompleted/followUpCompleted are the only
   *  writers — LRU capped at SUB_AGENT_FOLLOWUP_KEEP, cleared on restart. */
  completedSubAgents: Map<string, { engine: AgentEngine; title: string; bytes?: number }>
  spawnSystemPrompt?: string
  spawnTitle?: string
  /** True only for an engine SpawnManager constructed as a child (NOT for a
   *  pinned prompt override landing in spawnSystemPrompt) — the plan
   *  scheduler's applicability gate rides on it, as does ask_user's fail-fast. */
  isSpawnedSubAgent: boolean
  /** Last request prefix snapshot (AgentEngine records it for fork dispatch). */
  prefixSnapshot?: import('../AgentEngine').PrefixSnapshotRecord | null
  /** M2 fork persistence metadata (set by SpawnManager from runner config). */
  inheritedMessageCount?: number
  forkSeedId?: string
  forkSeedReady?: Promise<string | null>
  contextMode?: 'isolated' | 'fork'
  forkDowngradeReason?: string
  spawnSubAgent?: (config: SpawnSubAgentConfig) => Promise<SubAgentHandle>
  followUpSubAgent?: (subConvId: string, task: string) => SubAgentHandle | null
  /** M3 background ledger + plan notice hooks (optional on test doubles). */
  backgroundTaskRegister?: (task: { id: string; kind: BackgroundTaskRecord['kind']; title: string; status: BackgroundTaskStatus; subConversationId?: string; planId?: string }) => void
  backgroundTaskUpdate?: (id: string, patch: { status?: BackgroundTaskStatus; title?: string; subConversationId?: string; progress?: string }) => void
  backgroundTaskComplete?: (id: string, patch: { status: BackgroundTaskStatus; detail?: string; result?: Record<string, unknown> }) => void
  backgroundPlanComplete?: (planId: string, title: string, status: 'completed' | 'failed' | 'needs_decision' | 'aborted', detail?: string) => void
  backgroundTaskRegisterPlan?: (planId: string, title: string) => void
  /** Bind a cancellation closure for one background ledger task (M3). */
  backgroundTaskBindAbort?: (id: string, abort: () => void) => void
  /** Live background agent/plan ledger (AgentEngine owns the map). Exposed on
   *  the core shape so execution-flow's killTool can resolve a background
   *  spawn_agent tool block back to its ledger task and cancel it. */
  backgroundAgentTasks?: Map<string, BackgroundTaskRecord>
  cancelBackgroundTask?: (id: string) => boolean
  dispatchSubagentTask?: (spec: import('./subagent-runner').SubagentTaskSpec) => Promise<import('./subagent-runner').SubagentDispatchOutcome>
  backgroundSubAgents?: Map<string, AgentEngine>
  runsInBackground?: boolean
  onSpawnProgress?: (summary: string) => void
  resolveCompletion?: (result: SubAgentResult) => void
  completionPromise?: Promise<SubAgentResult>

  // ── Behavior ──
  notify: () => void
  notifyCoalesced: () => void
  notifyStreamingCoalesced: () => void
  addToolResult: (toolUseId: string, content: string, isError: boolean, imageData?: string, maxTokens?: number, ui?: SurfaceDescriptor) => void
  /** One completed tool batch (a model round whose tool results landed).
   *  Drives the refill breaker's rounds-since-drop counter. */
  recordToolBatchComplete: () => void
  getHost(): PulseHost
  reportSpawnProgress: (msg: string, force?: boolean) => void
  resolveCompletionIfSpawned: (status: SubAgentResult['status']) => void
  handleToolUseResponse: (toolUses: ToolUseBlock[]) => Promise<void>
  handleMaxTokensResponse: (toolUses: ToolUseBlock[]) => Promise<void>
  handleEndTurnResponse: (stopReason: string | null) => void
  /** 阶段完成协议（2026-11-11）：本回合已收到合法的 finish_stage，且当前已是
   *  最后一个落地结果——返回 true 并消费一次性信号；调用方直接收尾，
   *  不再起 LLM 轮（结算是 pipeline-engine 的事）。 */
  consumeStageFinishTurnEnd: () => boolean

  // ── Loop control & collaborators ──
  compactor: ContextCompactor
  /** The raw copy price of the last build (calibration denominator); the
   *  stream-runner feeds each usage report through this so the copy
   *  estimator learns the provider's tokenizer factor. */
  lastBuildCopyEstimate: number
  /** The current request's epoch cut target, refreshed on every build — the
   *  ring's nano projection prices its tail against this instead of a stale
   *  cold-start line. 0 before the first build / after a conversation reset. */
  epochTarget: number
  noteCopyCalibration: (measuredTokens: number) => void
  continueLoop: () => Promise<void>
  /** Fire-and-forget continuation for batch tails: converts a pre-build
   *  rejection into a loud settle instead of an unhandled rejection that
   *  freezes the engine flag-less (conv_20261227 sub-agent stall). */
  continueLoopDetached: (where: string) => void
  cancelLoop: () => void
  resumeExecution: () => void
  /** Freeze the turn (recursive: sub-engines freeze their own subtrees) without
   *  settling completions — the stop button's engine landing point since the
   *  2026-09-29 single-stop-button ruling. execution-flow's pauseExecution
   *  recurses into activeSubAgents, so the freeze needs to cross the Core
   *  boundary (f8c4f7d). */
  pauseExecution: () => void
  /** Mid-stream steering (PLAN-mid-stream-steer M1): redirect the LIVE LLM
   *  stream with a new user instruction. Accepts in the streaming phase (abort
   *  + re-dispatch) AND — since M2, 2026-12-13 — while tools execute or a retry
   *  chain waits, where the message buffers instead and lands at the next loop
   *  boundary. Structured rejection otherwise so the UI can fall back to
   *  staging. `images` ride the steering user message (2026-11-29): the engine
   *  applies the same vision gate + image cap as prepareTurn (gateTurnImages). */
  steer: (text: string, images?: ImageBlock[]) => Promise<SteerOutcome>
  /** 工具执行期转向的排水口（PLAN-mid-stream-steer M2）：把缓冲的转向铸成
   *  user 消息追加进转录，返回是否排过水。continueLoop 顶部 / 回合自然收口 /
   *  prepareTurn 三个边界调用；返回 true 时收口路径应再进一轮而不是关回合。 */
  drainPendingSteers: () => boolean
  /** Post-turn compaction prewarm (fire-and-forget): called from
   *  handleEndTurnResponse once the turn is closed. Skips spawned sub-agents,
   *  in-flight prewarms, and copies below the predictive prewarm line (T − Δ). */
  schedulePostTurnCompaction: () => void
  /** Todo closure gate (2026-11-12): the turn did tool work but the live
   *  direct plan still carries pending entries — one closure re-issue is owed
   *  (blocked entries exempt). True means the caller must NOT close the turn.
   *  See AgentEngine.nudgeTodoIfUnsettled. */
  nudgeTodoIfUnsettled: (stopReason: string | null) => boolean
}
