import { getHost } from './host'
import { IncrementalJsonTracker } from './json-stream'
import type {
  AgentMessage,
  AgentStatus,
  ContentBlock,
  ImageBlock,
  SteerOutcome,
  ToolUseBlock,
  ToolResultBlock,
  Plan
} from '../types/agent'
import type { ToolManager } from '../tools/ToolManager'
import type { SkillManager } from '../skills/SkillManager'
import type { HooksConfig } from '../types/hooks'
import type { MemoryManager } from '../memory/MemoryManager'
import type { KnowledgeManager } from '../knowledge/KnowledgeManager'
import type { PlatformInfo } from '../types/electron'
import type { LlmAdapter } from '../llm/adapter'
import { SkillKeywordAgent, SkillSelectionAgent, HistorySummaryAgent } from './one-shot-agent'
import { safeInvoke, safeInvokeObserver, getLoopIterationLimit, generateMsgId, type SubAgentResult, type SpawnSubAgentConfig, type SubAgentHandle } from './agent-utils'
import { buildSystemPrompt } from './system-prompt-builder'
import type { ExpertRuntimeContext } from '../../../shared/types/expert'
import type { SandboxApprovalMode } from '../../../shared/sandbox/policy'
import type { WorkMode } from '../../../shared/work-mode'
import type { PageContext } from '../../../shared/agent-protocol'
import type { PipelineContract } from '../../../shared/workflow/contract'
import type { StageFinishConfig } from '../../../shared/workflow/finish-tool'
import type { SurfaceDescriptor } from '../../../shared/ui-surface/types'
import { PlanManager } from './plan-manager'
import { migrateLinearPlan } from '../../../shared/plan/graph'
import { ensureCache } from './mcp-cache'
import { ToolExecutor, UI_PREVIEW_MAX } from './tool-executors'
import { SpawnManager } from './engine/spawn-manager'
import { SubagentRunner } from './engine/subagent-runner'
import { collectEnabledTools, buildToolProtocols } from './engine/tool-collection'
import { persistUnsavedToolResults } from './engine/memory-extraction'
import { ExecutionFlow } from './engine/execution-flow'
import { PlanScheduler } from './engine/plan-scheduler'
import { StreamRunner } from './engine/stream-runner'
import { fitLineOf, floorLineOf, outputAsk, wireMaxTokens } from './engine/window-budget'
import { TurnClock, stampTurnDuration, isWaitingOnUserStatus } from './engine/turn-clock'
import { mintTurnId, countUserTurns } from './engine/turn-identity'
import { releaseQueuedSubAgents, subAgentBudgetKey } from './engine/subagent-limiter'
import { ContextCompactor, evaluateRefillBreaker, IMAGE_ARCHIVE_OCR_TIMEOUT_MS, imagePlaceholderOf, makeCompactTracking, REFILL_TOOL_TURN_THRESHOLD, type CompactTracking, type DirectCutResult } from './engine/context-compactor'
import { MAX_TOOL_RESULT_TOKENS, MAX_USER_INPUT_CHARS, MAX_TURN_IMAGES } from './engine/engine-constants'
import { estimateTextTokens as estimateTokens, copyTokensOf } from './engine/context-estimate'
import { applyToolResultBudget } from './engine/result-ingestion'
import { promoteForegroundExec } from './executors/foreground-exec'
import { RepeatCallGuard, formatRepeatHint, toolCallSignature } from './engine/loop-guard'
import { TurnToolSteer } from './engine/script-steering'
import type { CompactionEvent, SessionFileChange } from '../../../shared/agent-protocol/payloads'
import type { SessionFileChangesSnapshot } from '../../../shared/agent-session/file-changes'
import { cumulativeCompactionStats } from '../../../shared/agent-session/compaction-stats'
import type { EngineCore, PreExecExec } from './engine/engine-core'
import type { LazyCandidateSet } from './engine/lazy-candidates'
import type { BackgroundNotice, BackgroundTaskHostApi, BackgroundTaskRecord, BackgroundTaskStatus, BackgroundTaskKind } from '../../../shared/types/background-tasks'

// ── Tool-result guardrail ─────────────────────────────────────────────
// Every tool result funnels through addToolResult; executors do NOT truncate
// on their own. This single cap is the one backstop: results over the token
// budget are head+tail truncated for context, and the full text is offloaded
// to ~/.pulsemind/tmp/trunc/ so the model can `read` it back. The budget is in
// estimated tokens because the context window is counted in tokens — a fixed
// char cap would be far too generous for CJK-heavy output (30K chars ≈ 7.5K
// tokens in English but ≈ 30K tokens in Chinese). The DB persists whatever
// lives in this.messages, so this also keeps oversized results out of the
// tool_results table. The read tool rides a dedicated higher budget
// (MAX_READ_RESULT_TOKENS, 30K) instead of the 4K default: reading a file IS
// the task, so a normal page lands in full — but a pathological long-line page
// (500 lines of minified code, single-line JSON) is head+tail truncated and
// offloaded like any other result instead of exceeding the whole window in one
// call.
// MAX_TOOL_RESULT_TOKENS lives in engine/engine-constants.ts — spawn-tool
// sizes the batch-split envelope budget from it and must not import this
// module (cycle: AgentEngine → tool-executors → executors/spawn-tool).
// The token estimator is the shared CJK-aware one (engine/context-estimate.ts):
// the compactor's trigger chain and the UI ring must read the same numbers.

/**
 * Request diagnostics are dev-only. This block runs on EVERY tool-loop
 * iteration and used to (a) pretty-print the full message array for spawned
 * agents and (b) `JSON.stringify(body)` just to log its length — measured at
 * 3–7ms per iteration on 800–1600-message transcripts, linear in bytes, with
 * the spawned-agent branch paying 1.5–3× more for the indented form. The full
 * wire payload is dumped from the main process (main/llm/request-dump.ts)
 * where it is actually needed; a packaged build has no devtools to read this
 * console with anyway.
 */
const DEBUG_REQUEST_LOGS = (() => {
  try {
    return Boolean(import.meta.env?.DEV)
  } catch {
    return false
  }
})()

/**
 * Fingerprint of the cached prefix (system prompt + tool schemas). DeepSeek
 * renders `system → tools → messages`, so this hash covers everything that sits
 * in front of the conversation: the same hash on consecutive requests means the
 * history stayed reusable, a different one means it was re-billed from the top.
 * Diagnostics only — logged, never sent.
 */
function prefixFingerprint(systemPrompt: string, tools: unknown): string {
  const s = systemPrompt + '\u0000' + JSON.stringify(tools)
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h.toString(36)
}

// ── AgentEngine Options ───────────────────────────────────────────────

export interface AgentEngineOptions {
  apiKey: string | null
  baseURL: string
  model: string
  maxTokens: number
  contextLength?: number
  /** Early-stop continuation guard (2026-10-08, per-model opt-in): when true,
   *  stream-runner treats a text-only end_turn round AFTER tool activity as a
   *  premature stop and auto-continues it once per progress stretch (the
   *  <<TASK_DONE>> sentinel closes cleanly instead). Materialized from
   *  LlmModelConfig.earlyStopGuard by the settings store; absent/undefined
   *  means the guard is fully inert — the dispatch below never runs. */
  earlyStopGuard?: boolean
  profileId?: string
  /** Anthropic-format explicit prefix-cache switch (2026-11-14, connection-layer
   *  flag materialized from LlmProviderConfig.promptCache). Absent/undefined =
   *  the adapter emits cache_control breakpoints (default on); explicit false =
   *  escape hatch for strict gateways that reject unknown fields. OpenAI-format
   *  adapters never consume it (their prefix caching is automatic). */
  promptCache?: boolean
  /** Per-model image-input switch (PLAN-0.5.3 二): absent/undefined = the
   *  model supports images (optimistic send); explicit false = prepareTurn
   *  drops the staged turn images, leaving only the `[file:path]` text refs
   *  the composer prepends (the model can still reach the file via ocr).
   *  Materialized from LlmModelConfig.vision by the session manager; the
   *  judgment point lives in prepareTurn alone — the renderer always stages,
   *  because only the main side knows which profile this conversation is
   *  actually pinned to (settings.activeProfileId can differ). */
  vision?: boolean
  /** 流式工具预执行开关（2026-12-31）：并行读族的工具调用参数 JSON 在流中
   *  闭合的瞬间提前开跑，执行与剩余生成时间重叠，派发时复用结果。缺席/
   *  undefined = 开（缺省）；显式 false = 关（write/exec 与 serial 组任何
   *  情况下都不预执行——那是 M1 steer「丢弃在途 tool_use」语义的前提）。 */
  streamingPreExec?: boolean
  myName: string
  soul: string
  yourName: string
  adapter: LlmAdapter
  toolManager: ToolManager
  skillManager: SkillManager
  workspaceDir?: string
  /** All workspaces of the bound project (multi-workspace, 2026-12-31):
   *  active workspaceDir first, then the project's additional dirs. Relative
   *  paths still resolve against workspaceDir; the list feeds the prompt's
   *  project-workspace section, spawn env and multi-root tools (code_index). */
  workspaceDirs?: string[]
  /** The bound project's identity (2026-09-18 项目概述). The session manager
   *  reads it fresh at create AND at every refreshOptions, so an overview
   *  edited mid-conversation lands on the very next request. Rendered into
   *  the stateBlock's `## Project` section — per-turn state, never the
   *  invariant core. Absent for unbound/default-project conversations, where
   *  the whole section stays out. */
  projectName?: string
  projectOverview?: string
  skillsDir?: string
  platformInfo?: PlatformInfo
  memoryManager?: MemoryManager
  knowledgeManager?: KnowledgeManager
  /** PLAN-knowledge-groups G5: the @知识库 scope of the CURRENT turn (null =
   *  unscoped = search everything). Written by prepareTurn from the staged
   *  value — never set directly; domain-tools reads it via ex.opts. */
  knowledgeBaseScope?: { id: string; name: string } | null
  /** $-pinned skills of the CURRENT turn (composer $-mention): skill names the
   *  state block's Forced Skills section orders the model to pick_skill first.
   *  Written by prepareTurn from the staged value — never set directly. */
  forcedSkills?: string[] | null
  hooks?: HooksConfig
  onSkillStateChange?: () => void
  /** How tool calls are gated for this engine (shared ladder; a project's
   *  sandbox policy is what the session manager resolves onto it). Absent means
   *  the engine-level fallback 'auto': every engine with a user in front of it
   *  is given an explicit level by the session manager (whose own fallback, for
   *  a conversation that never chose one, is DEFAULT_APPROVAL_MODE), so this
   *  case is either a sub-agent inheriting an unset parent or a derived engine
   *  (tool studio) that pins its own — nothing here can answer a hold,
   *  so it must not hold. */
  approvalMode?: SandboxApprovalMode
  /** 计划模式（2026-12-31）：true = 只读规划。所有写/执行类工具在
   *  execution-flow 的派发层被硬拦截（不进审批梯子），提示词在 state block
   *  注入只读协议。按会话从 conversations.plan_mode 解析（session-manager）；
   *  子代理经 opts 展开继承同一门禁。与 approvalMode 正交。 */
  planMode?: boolean
  /** 工作模式（2027-01-01）：靠提示词引导的行为档位。'auto'/缺席 = 不注入
   *  任何模式提示（与无该功能逐字节等价）；'quality'/'speed' = 每回合
   *  stateBlock（及 spawn 分支）注入对应口号段。按会话从
   *  conversations.work_mode 解析（session-manager）；子代理经 opts 展开继承。 */
  workMode?: WorkMode
  locale?: 'zh' | 'en'
  conversationId?: string
  /** The session this engine's expert budget belongs to. A sub-agent is its own
   *  conversation (`conversationId: sub_…`) but must spend the SAME slots
   *  as its parent, so spawn-manager copies the root id here — nested spawns
   *  count against it too (see engine/subagent-limiter.ts). Absent on a normal
   *  engine, where the conversation id is the session. */
  sessionRootId?: string

  // Spawn sub-agent options
  allowedTools?: string[]
  /** Connector whitelist (MCP server ids). `undefined` = no restriction, an
   *  EMPTY ARRAY = no connector may be used. An expert pack's 可用连接器 lands
   *  here via applyExpertContext. */
  allowedMcpServers?: string[]
  /** Skill whitelist (SkillDefinition.name). `undefined` = no restriction, an
   *  EMPTY ARRAY = no skill may be used. An expert pack's 可用技能 lands here
   *  via applyExpertContext. */
  allowedSkills?: string[]
  /** Create-time internal assistant pack (derived sessions such as the form
   *  and tool assistants): composed instructions + allowed capability.
   *  Replaces the basic persona section in the system prompt and narrows
   *  tools/skills/connectors. Ordinary conversations never carry one. */
  expert?: ExpertRuntimeContext
  systemPromptAppendix?: string
  /** Replace the built system prompt wholesale (derived sessions such as the
   *  tool studio, whose prompt is a builder contract rather than the assistant
   *  persona). Same code path as a spawned agent's prompt — see
   *  buildSystemPrompt's spawnSystemPrompt branch. */
  systemPromptOverride?: string
  /** The browser extension's current tab (per-turn state, set by the session
   *  manager before each ask). Rendered in the prompt's dynamic Current Page
   *  section — never enters the cached prefix. */
  pageContext?: PageContext
  /** Live resolver for the page this session's OWN built-in browser is showing
   *  (2026-11-04, user ruling: 带上、只放最简信息). `pageContext` is truth a
   *  client pushed at ask time; this one is PULLED while the state block is
   *  built, so it stays fresh across the tool loop (the section is rebuilt on
   *  every iteration, and the agent itself may have navigated a pane tab).
   *  `pageContext` wins when both are present. Installed by the session
   *  manager (main side) for desktop sessions; throwing or returning null
   *  just means the section stays out. */
  pageContextProvider?: () => PageContext | null
  /** True while a browser-extension client is driving this session. The page
   *  tools exist only then (PLAN-browser-extension §3.4.4): with no client
   *  bound there is nothing to execute them, so they must not appear in the
   *  tool list at all rather than fail one call at a time. */
  hostedAvailable?: boolean
  /** Set by spawn-manager on every spawned sub-engine's opts (PLAN-plan-split
   *  v2 R2): the toolset drops SUB_AGENT_DENY_TOOLS (create_plan /
   *  advance_plan / spawn_agent) — a sub-agent plans nothing, settles nothing
   *  and delegates nothing; its only growth channel is create_sub_plan (when
   *  `spawnPlanSplit` is also set). todo_write is deliberately NOT denied
   *  (2026-10-26, user: 允许子代理用todo_write)：the sub-agent keeps its own
   *  direct list in its own PlanManager, invisible to the parent's plan.
   *  Execution keeps matching early-return guards: collection hides the
   *  schema, the guard catches an out-of-schema hallucinated call (dispatch
   *  is by NAME). */
  spawnedToolset?: boolean
  /** Set for spawns of SPLITTABLE plan nodes (v2 R6/R7): arms
   *  create_sub_plan in the toolset and carries the parent-plan bridge
   *  constants — nodeRef + the parent-minted attemptId the merge CASes on. */
  spawnPlanSplit?: { nodeRef: string; attemptId: string }
  /** 流水线阶段的完成协议（2026-11-11）：存在即把 `finish_stage` 合并进本会话
   *  的工具表（普通会话没有这个字段，工具表逐字节不变），并把调用结果记为
   *  本阶段的结算依据。唯一注入点是 pipeline-engine 的 createSession。 */
  stageFinish?: StageFinishConfig
  /** Session role contract (PLAN-subagent-unification M1): main / subagent /
   *  derived. Derived also falls out of systemPromptOverride for legacy callers. */
  sessionRole?: 'main' | 'subagent' | 'derived'
  /** Execution-time policy for sub-agents (explore). Never narrows the schema. */
  policy?: { explore?: boolean }
  /** Fixed wire prefix for fork sub-agents (M2): when present the engine does
   *  not re-collect tools or rebuild the core prompt/session-context. */
  fixedPrefix?: FixedPrefix
  /** Isolated sub-agent session-context reuse (M2): parent snapshot bytes when
   *  the workspace matches, so the leading message also caches. */
  sessionContextOverride?: string | null
}

export interface FixedPrefix {
  systemPrompt: string
  tools: unknown[]
  sessionContext: string | null
}

/** Last actual request prefix (PLAN-subagent-unification M1/M2): recorded by
 *  prepareLoopRequest WITHOUT stateBlock. Shallow refs only on the hot path;
 *  fork dispatches deep-copy this once. */
export interface PrefixSnapshotRecord {
  snapshotId: number
  /** Root session id this snapshot belongs to (seed root_conversation_id). */
  prefixRoot: string
  prefixKey: string
  systemPrompt: string
  tools: any[]
  sessionContext: string | null
  finalMessages: AgentMessage[]
}

// ── AgentEngine Callbacks ───────────────────────────────────────────

export interface AgentEngineCallbacks {
  onMessagesChanged?: (messages: AgentMessage[]) => void
  onStatusChanged?: (status: AgentStatus) => void
  onStreamingBlocksChanged?: (blocks: ContentBlock[]) => void
  onPlanChanged?: (plan: Plan | null) => void
  /** The session's file-change ledger moved (2026-10-28 工作区树着色): a tool
   *  of this engine OR of any sub-engine under it created/rewrote a file, or
   *  reset() cleared the ledger. Transport maps it onto the `file_changes`
   *  session event; the payload is the full list. */
  onFileChangesChanged?: (changes: SessionFileChange[]) => void
  /** A real user turn started and the ledger snapshotted its entries as the
   *  turn baseline (2026-12-27 回合分桶). Transport maps it onto the
   *  `file_turn_start` session event; the payload is the baseline list. Fired
   *  by the ROOT engine only (see prepareTurn) — sub-engine turns are not the
   *  user's turns. */
  onFileChangesTurnStart?: (turnStart: SessionFileChange[]) => void
  /** A compaction pass ran (request-time drop, post-turn prewarm or explicit
   *  /compact). Transport maps it onto the `compaction` session event so the
   *  UI can show what happened instead of leaving the user to infer it from a
   *  sudden quality drop. */
  onCompaction?: (event: CompactionEvent) => void
}

// ── AgentEngine ───────────────────────────────────────────────────────

// `implements EngineCore` keeps the class honest against the strategy
// modules' declared dependency surface (engine/engine-core.ts).
export class AgentEngine implements EngineCore {
  // ── Observable state (read by React wrapper) ────────────────────
  messages: AgentMessage[] = []
  agentStatus: AgentStatus = { status: 'idle' }
  streamingBlocks: ContentBlock[] = []
  /** Last compaction pass (2026-10-31 扩展面板冷附着): `onCompaction` is
   *  fire-and-forget, so a remote client that re-attaches after a desktop
   *  restart had no carrier for the 已压缩 chip. Retained next to the other
   *  observable state and shipped in session-manager's snapshot. */
  lastCompaction: CompactionEvent | null = null

  // ── Internal state (was useRef) ─────────────────────────────────
  /** @internal */
  opts: AgentEngineOptions
  /** 本阶段最后一次合法 finish_stage（2026-11-11 完成协议）。普通会话永远是
   *  null；stage 会话由 pipeline-engine 在阶段结束后读取（先于文本兜底）。
   *  只记「合法」调用——参数校验失败走工具错误回到同一回合，不落记录。 */
  private stageFinishRecord: PipelineContract | null = null
  /** finish_stage 执行成功后的「本回合该收回合」标记。只在工具批次收尾且
   *  没有 held/pending 工具时消费——同批的写工具仍要跑完，不能被跳过。 */
  private stageFinishTurnEnd = false
  private callbacks!: AgentEngineCallbacks
  /** @internal - reachable from collaborators (SpawnManager / ExecutionFlow) */
  getHost() {
    return getHost()
  }

  /** @internal - reachable from SpawnManager collaborators */
  notify = (): void => {
    if (this.notifyTimer !== null) {
      clearTimeout(this.notifyTimer)
      this.notifyTimer = null
    }
    // Every status change funnels through here, so the turn clock follows the
    // same signal the user sees: parked on a decision → stop counting, working
    // again → count. One choke point instead of a pause()/resume() pair at each
    // of the sites that set a waiting status.
    this.turnClock.sync(isWaitingOnUserStatus(this.agentStatus.status))
    this.callbacks.onMessagesChanged?.(this.messages)
    this.callbacks.onStatusChanged?.(this.agentStatus)
    this.callbacks.onStreamingBlocksChanged?.(this.streamingBlocks)
  }

  // SSE deltas and terminal output chunks arrive far faster than the render
  // framerate; each uncoalesced notify fans out into setMessages/setStreamingBlocks
  // state updates that re-render the whole chat view. Coalesce them to ~12fps.
  private static readonly NOTIFY_COALESCE_MS = 80
  private notifyTimer: ReturnType<typeof setTimeout> | null = null

  /** Memo for the request's fixed token overhead (see fixedOverheadOf). The
   *  core prompt, the tool schemas and the leading session-context block are
   *  byte-stable across a turn's tool-loop iterations — pricing them from
   *  scratch every iteration was a repeated O(prompt + schemas) regex/JSON
   *  pass. The state block stays OUT of the memo: its gauge genuinely moves
   *  per iteration. */
  private fixedOverheadCache: { prompt: string; toolsSig: string; sessionContext: string; tokens: number } | null = null

  /** Trailing-edge coalesced full notify — for in-place block mutations driven by
   *  high-frequency events (e.g. terminal output streaming into tool_use.output). */
  /** @internal */
  notifyCoalesced = (): void => {
    if (this.notifyTimer !== null) return
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null
      this.notify()
    }, AgentEngine.NOTIFY_COALESCE_MS)
  }

  /** Coalesced streaming-only notify for the SSE delta path: messages and status
   *  don't change per delta, so re-emitting them would only churn React identity. */
  /** @internal */
  notifyStreamingCoalesced = (): void => {
    if (this.notifyTimer !== null) return
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null
      this.callbacks.onStreamingBlocksChanged?.(this.streamingBlocks)
    }, AgentEngine.NOTIFY_COALESCE_MS)
  }

  /** @internal */
  abortController: AbortController | null = null
  /** @internal */
  currentAssistantBlocks: (ContentBlock | undefined)[] = []
  /** @internal */
  toolUseBlocks: ToolUseBlock[] = []
  /** @internal */
  jsonAccumulators: Map<number, IncrementalJsonTracker> = new Map()
  /** @internal */
  loopCount = 0
  /** @internal */
  maxLoopCount = getLoopIterationLimit()
  /** @internal */
  terminalCleanups: (() => void)[] = []
  /** @internal */
  executingProcessId: string | null = null
  /** @internal — the tool_use id of the command `executingProcessId` runs, so
   *  a cleanup that kills the process can settle THAT call's block (the exit
   *  event never arrives once the terminal listeners unbind — see
   *  execution-flow.cleanup). Written next to executingProcessId, always. */
  executingToolUseId: string | null = null
  /** @internal */
  isCancelled = false
  /** @internal — request ids aborted while freezing/stopping (see the field's
   *  comment on EngineCore for why the stream-runner consults this set instead
   *  of the mutable isCancelled). */
  cancelledRequestIds = new Set<string>()
  /** @internal */
  requestStartTime = 0
  /** @internal — the turn's duration accumulator: user send → last output
   *  character, excluding time parked on the user (held approval / ask_user /
   *  loop-limit prompt / manual pause). See engine/turn-clock.ts. */
  turnClock = new TurnClock()
  /** The RAW copy price of the most recent build (copyTokensOf, before the
   *  compactor's calibration factor): the denominator of the calibration
   *  ratio when this request's usage report lands (noteCopyCalibration).
   *  0 until the first build records one — a report arriving before any build
   *  must not calibrate against nothing. */
  /** @internal */
  lastBuildCopyEstimate = 0
  /** The TARGET line of the CURRENT request's epoch, for the ring's nano
   *  projection. Unlike a CompactionEvent (emitted only on a cut, and whose
   *  growthSamples are reset BY that cut) this is refreshed on EVERY build —
   *  the projection must price the tail against the line the engine is about
   *  to judge, not the cold-start line a warmed engine left behind. */
  epochTarget = 0
  /** Consecutive idle-timeout retries for the current stream. Reset on success. */
  /** @internal */
  streamIdleRetries = 0
  /** Consecutive thinking-only rounds this turn (engine/thinking-only retry):
   *  stream-runner re-issues once, then errors the turn explicitly. Reset by
   *  prepareTurn and by any round that produced text or tool calls. */
  /** @internal */
  thinkingOnlyRetries = 0
  /** Repeat-call detector (engine/loop-guard.ts): fed by addToolResult, one
   *  record per settled call. Reset by prepareTurn with the other per-turn
   *  counters — the churn count is only honest over the whole turn. */
  /** @internal */
  repeatGuard = new RepeatCallGuard()
  // ── Early-stop continuation guard state (engine-constants.ts) ──
  /** Tool rounds settled this turn — the guard's task-in-flight evidence. */
  /** @internal */
  toolRoundsThisTurn = 0
  /** Nudges since the last productive (tool-carrying) continuation. */
  /** @internal */
  earlyStopContinues = 0
  /** Total nudges this turn — MAX_EARLYSTOP_CONTINUATIONS's hard cap. */
  /** @internal */
  earlyStopNudgesTotal = 0
  /** Armed by the guard, consumed by prepareLoopRequest's state block. */
  /** @internal */
  pendingEarlyStopNudge = false
  // ── Todo closure gate state (nudgeTodoIfUnsettled) ──
  /** Progress gate: toolRoundsThisTurn at the last bounce (-1 = not yet this
   *  turn). A close with NO new tool rounds since the last bounce is the
   *  说而不做 signature and closes normally; any new tool round re-arms the
   *  gate, so a working model is bounced back every time prose interrupts it —
   *  the loop budget (awaiting_extension) stays the outer bound. */
  /** @internal */
  todoNudgeAtRounds = -1
  /** Armed by the gate, consumed by prepareLoopRequest's state block. */
  /** @internal */
  pendingTodoCloseNudge = false
  // ── Script steering state（2026-12-08 首用成功率刀 2/3）──
  /** 每回合的工具编排观测/教学（engine/script-steering.ts）；prepareTurn 归零。 */
  /** @internal */
  scriptSteer = new TurnToolSteer()
  /** 铸于 prepareTurn（上回合计数 reset 前），经 prepareLoopRequest 进下一回
   *  合首个请求的 state block，build 时消费清空（continuationNudge 同款一次性）。 */
  /** @internal */
  pendingScriptSteerNote: string | null = null
  // ── 工具执行期转向缓冲（PLAN-mid-stream-steer M2，2026-12-13）──
  /** steer() 在 executing/retrying 相位受理的转向：回合不中断，消息排在这里，
   *  由 drainPendingSteers 在下一个循环边界铸成 user 消息（continueLoop 顶部 /
   *  回合计时收口兜底 / prepareTurn 新提问之前）。stop/pause 不清——resume 与
   *  extendLoop 经 continueLoop 排水；reset/loadConversation 才弃。 */
  /** @internal */
  pendingSteers: Array<{ text: string; images?: ImageBlock[] }> = []
  /** Provider context-overflow state (0.4.1 fix). The limit is parsed off the
   *  provider's own rejection — the one ground truth the estimates answer to —
   *  and prepareLoopRequest answers it with compactor.emergencyTruncate on the
   *  API copy. Cleared when a request is accepted again; the companion counter
   *  allows exactly one automatic truncated retry per failure streak (reset by
   *  a successful request and by prepareTurn). */
  contextOverflowLimit: number | null = null
  /** @internal */
  contextOverflowRetries = 0
  /** @internal — the provider-named window a context-overflow rejection re-aimed
   *  this session at (see stream-runner's catch). refreshOptions rebuilds the
   *  opts bag wholesale from the profile, so the re-aim lives HERE and
   *  updateOptions clamps opts.contextLength back under it — otherwise every
   *  approval flip / model-default sweep / persona edit would silently restore
   *  the phantom window and re-arm the 400-oscillation the re-aim closed. The
   *  re-aim belongs to the model that reported it: switching profiles drops it;
   *  a new conversation (reset) starts clean. */
  contextWindowReaim: number | null = null
  /** Number of spawn_agent calls in the round's dispatching assistant message —
   *  the denominator of the shared envelope budget (see executors/spawn-tool.ts
   *  spawnEnvelopeBudget). Stable across the batch: every dispatch of the round
   *  reads the same message. */
  countRoundSpawnCalls = (): number => {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i]
      if (msg.role !== 'assistant') continue
      return msg.contentBlocks.filter(b => b.type === 'tool_use' && b.name === 'spawn_agent').length
    }
    return 1
  }
  /** @internal */
  pendingToolIds = new Set<string>()
  /** @internal 流式工具预执行的捕获台账（EngineCore.preExecCaptures 注释）。
   *  stream-runner 每次 run() 入口换新 Map。 */
  preExecCaptures: Map<string, PreExecExec> = new Map()
  /** @internal 提问不停车（EngineCore.parkedAskIds 注释）。 */
  parkedAskIds: Set<string> = new Set()
  /** @internal 并行窗口内已应答的 ask id。 */
  parkedAskAnsweredIds: Set<string> = new Set()
  /** @internal */
  isAutoExecuting = false
  /** @internal */
  currentRequestId: string | null = null
  /** @internal llm-request hook identity (2026-11-20): minted by prepareTurn —
   *  taskId stable across every re-issue within the turn, turnIndex the
   *  0-based transcript position. StreamRunner forwards both (plus
   *  opts.conversationId) into the hook context; never into headers/body. */
  currentTurnId: string | null = null
  currentTurnIndex: number | null = null
  /** @internal True while continueLoop awaits prepareLoopRequest — the request
   *  build phase (compaction summary included) the watchdog must count as
   *  in-flight. See EngineCore.prepareLoopInProgress. */
  prepareLoopInProgress = false
  /** Maps MCP tool name → MCP server ID for routing */
  /** @internal */
  mcpToolOwner = new Map<string, string>()
  /** Lazy MCP tools whose help was loaded this conversation via pick_tool
   *  (PLAN-lazy-tool-call: a mark for the listing's `*`, no longer a gate —
   *  lazy schemas never enter the tools array). */
  public selectedMcpTools: string[] = []
  /** Lazy built-in tools whose help was loaded this conversation via pick_tool — same role as selectedMcpTools. */
  public selectedBuiltinTools: string[] = []
  /** Cached history summary state lives on `this.compactor` (the real cache);
   *  the old shadow field here was write-only dead weight and is gone. */
  // Sub-agents for background LLM tasks (stateless singletons)
  private skillKeywordAgent = new SkillKeywordAgent()
  private skillSelectionAgent = new SkillSelectionAgent()
  // Spawn sub-agent state (set by startSpawnLoop)
  /** @internal */
  resolveCompletion?: (result: SubAgentResult) => void
  /** @internal */
  completionPromise?: Promise<SubAgentResult>
  /** @internal */
  spawnSystemPrompt?: string
  /** @internal Last request prefix snapshot — fork source, shallow refs. */
  prefixSnapshot: PrefixSnapshotRecord | null = null
  private prefixSnapshotSeq = 0
  /** M2 fork tail-only persistence: inherited prefix size and seed readiness
   *  set by SpawnManager from the runner config. */
  inheritedMessageCount = 0
  forkSeedId?: string
  forkSeedReady?: Promise<string | null>
  contextMode: 'isolated' | 'fork' = 'isolated'
  forkDowngradeReason?: string
  /** True ONLY for engines running inside a spawn dispatch (spawn-manager sets
   *  it alongside spawnSystemPrompt). spawnSystemPrompt itself is NOT a spawn
   *  discriminator: every derived/pinned session — the three assistants —
   *  stores its override there too, and a spawned agent is exactly the one
   *  runtime with no user channel (respondToTool can never reach it), which is
   *  what the ask_user park gate must actually test. */
  isSpawnedSubAgent = false
  /** @internal Conversation-list title of a spawned sub-agent. */
  spawnTitle?: string
  /** @internal Background plan dispatch bridge (M3). */
  dispatchSubagentTask = (spec: import('./engine/subagent-runner').SubagentTaskSpec) => this.subagentRunner.dispatch(spec)
  /** @internal True when this sub-agent was dispatched in background mode. */
  runsInBackground = false
  private spawnSystemPromptAppendix?: string
  /** @internal */
  onSpawnProgress?: (summary: string) => void
  /** Last time onSpawnProgress fired — heartbeat updates are throttled to 800ms. */
  private _lastSpawnProgressAt = 0
  /** @internal */
  allowedToolsSet?: Set<string>
  /** @internal */
  allowedMcpServersSet?: Set<string>
  /** Active spawned sub-agents, keyed by sub-agent id */
  /** @internal */
  activeSubAgents = new Map<string, AgentEngine>()
  /** 已完成子代理的续聊注册表（2026-10-28 续聊原语）：subConvId → 引擎。spawn
   *  完成时 spawn-manager 的 cleanup 不再丢弃引擎而是保留在此（LRU 帽
   *  SUB_AGENT_FOLLOWUP_KEEP），spawn_agent 的 agentId 参数经
   *  spawnManager.followUpCompleted 唤醒同一个引擎带全部上下文继续。内存换
   *  发现成本：每条目是一个完整引擎（含消息历史），帽 5 个即封顶。 */
  /** @internal */
  completedSubAgents = new Map<string, { engine: AgentEngine; title: string; bytes?: number }>()
  /** 后台任务完成唤醒（2026-10-28）：main 在后台子进程 exit 的同一拍经
   *  session-manager 推进本队列；prepareLoopRequest 构建下一次请求时渲染进
   *  state block 的 `## Background Tasks` 节并清空——一次性指针消息，模型
   *  无须记得轮询 exec_logs。同 pid 只保留最新一条。 */
  /** @internal */
  backgroundNotices: BackgroundNotice[] = []
  /** @internal Background sub-agent engines (M3): survive foreground turn stop;
   *  only session dispose/cancel settles them. */
  backgroundSubAgents = new Map<string, AgentEngine>()
  /** @internal Running/recent background agent/plan ledger mirror (M3). */
  backgroundAgentTasks = new Map<string, BackgroundTaskRecord>()
  private backgroundLedgerLoaded = false
  /** @internal Cancellation closures per background ledger task id. */
  private backgroundAbortHandlers = new Map<string, () => void>()
  /** @internal Ledger task id → subConversationId aliases (2027-01-02): notices
   *  and state blocks expose both ids; a model that echoes the ledger id as
   *  spawn_agent's agentId still reaches the warm sub-agent registry. */
  private backgroundTaskAgentAlias = new Map<string, string>()
  /** 后台命令名台账（PLAN-background-tasks D）：三条后台化路径（`background:true`
   *  spawn、运行中转后台的 auto/approve 两路）在 pid 落地的同一拍把构建出的
   *  命令串记进这里——exit 时 enqueueBackgroundNotice 从中取走，合成通知与
   *  转录系统行才说得出「哪条任务」。pid 是键、同 pid 覆盖；帽 50 防泄漏
   *  （从未 exit 的孤儿 pid 只占台账不占通知）。 */
  /** @internal */
  backgroundCommands = new Map<number, string>()
  /** PLAN-extension-handoff M3：会话自浏览器扩展移交而来（engineCall
   *  'markExtensionHandoff' 置位）。引擎生命周期内每回合 state block 都带告知
   *  行——page_* 在桌面端结构性不可用；引擎重铸后丢失是诚实缺口（v1 不落库）。 */
  extensionHandoffNotice = false
  /** @internal */
  registerBackgroundCommand = (pid: number, command: string): void => {
    if (!command) return
    this.backgroundCommands.set(pid, command)
    while (this.backgroundCommands.size > 50) {
      const oldest = this.backgroundCommands.keys().next().value
      if (oldest === undefined) break
      this.backgroundCommands.delete(oldest)
    }
  }
  /** @internal */
  enqueueBackgroundNotice = (pid: number, code: number | null): void => {
    const command = this.backgroundCommands.get(pid)
    this.backgroundCommands.delete(pid)
    // 回执翻转的引擎半边（2026-12-29 Windows 实报）：后台块结算是 spawn 拍的
    // exitCode=0 + backgroundPid=pid，真实退出此刻才知道。只翻渲染端镜像不够
    // ——回合终态 sweep 清 registry 后的全量重发以引擎块为事实源，会把 fold
    // 翻好的 exitCode 踩回 0、持久化也会把「运行中 pid」写回 DB。引擎块原地
    // 翻（引擎侧就地改块是既有惯例，identity 纪律管的是出线镜像）；pid 摘除
    // 不伤 killTool——pid 已死，kill 钮随镜像翻转消失，exec_kill 工具通道不
    // 依赖块字段。
    for (const msg of this.messages) {
      for (const block of msg.contentBlocks) {
        if (block.type !== 'tool_use') continue
        const tu = block as { backgroundPid?: number; exitCode?: number | null }
        if (tu.backgroundPid !== pid) continue
        delete tu.backgroundPid
        tu.exitCode = code ?? -1
      }
    }
    this.backgroundNotices = this.backgroundNotices.filter((n) => n.pid !== pid)
    this.backgroundNotices.push(command ? { pid, code, command } : { pid, code })
    while (this.backgroundNotices.length > 10) this.backgroundNotices.shift()
    this.notify()
  }

  // ── Background agent/plan ledger (M3) ──────────────────────────
  private backgroundRootId = (): string => this.opts.sessionRootId || this.opts.conversationId || 'session'

  private backgroundHost(): BackgroundTaskHostApi {
    try { return getHost() as unknown as BackgroundTaskHostApi } catch { return {} }
  }

  private hostUpsertBackground(rec: BackgroundTaskRecord, wake = false): void {
    const host = this.backgroundHost()
    try {
      const p = host.backgroundTaskUpsert?.(rec)
      if (p && typeof (p as Promise<void>).catch === 'function') (p as Promise<void>).catch(() => undefined)
      if (wake) host.notifyBackgroundEvent?.(rec.rootConversationId)
    } catch { /* mock host may lack ledger methods */ }
  }

  private pushAgentNotice(notice: BackgroundNotice): void {
    this.backgroundNotices.push(notice)
    while (this.backgroundNotices.length > 20) this.backgroundNotices.shift()
    this.notify()
  }

  private noteBackgroundAgentAlias(taskId: string, subConversationId: string): void {
    this.backgroundTaskAgentAlias.delete(taskId)
    this.backgroundTaskAgentAlias.set(taskId, subConversationId)
    while (this.backgroundTaskAgentAlias.size > 200) {
      const oldest = this.backgroundTaskAgentAlias.keys().next().value
      if (oldest === undefined) break
      this.backgroundTaskAgentAlias.delete(oldest)
    }
  }

  /** @internal Resolve a raw agentId argument: follow-up registry keys are
   *  subConversationIds; accept a background ledger task id as an alias. */
  resolveSubAgentAgentId = (agentId: string): string =>
    this.backgroundTaskAgentAlias.get(agentId) ?? agentId

  backgroundTaskRegister = (task: {
    id: string; kind: BackgroundTaskKind; title: string; status: BackgroundTaskStatus;
    subConversationId?: string; planId?: string
  }): void => {
    const root = this.backgroundRootId()
    const rec: BackgroundTaskRecord = {
      id: task.id,
      rootConversationId: root,
      kind: task.kind,
      title: task.title || 'Background task',
      status: task.status,
      subConversationId: task.subConversationId,
      planId: task.planId,
      createdAt: new Date().toISOString(),
      result: {},
    }
    this.backgroundAgentTasks.set(rec.id, rec)
    if (rec.subConversationId) this.noteBackgroundAgentAlias(rec.id, rec.subConversationId)
    this.hostUpsertBackground(rec)
    this.notify()
  }

  backgroundTaskUpdate = (id: string, patch: { status?: BackgroundTaskStatus; title?: string; subConversationId?: string; progress?: string }): void => {
    const existing = this.backgroundAgentTasks.get(id)
    if (!existing) return
    const rec: BackgroundTaskRecord = {
      ...existing,
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.title ? { title: patch.title } : {}),
      ...(patch.subConversationId ? { subConversationId: patch.subConversationId } : {}),
      ...(patch.progress ? { result: { ...(existing.result ?? {}), progress: patch.progress } } : {}),
    }
    this.backgroundAgentTasks.set(id, rec)
    if (rec.subConversationId) this.noteBackgroundAgentAlias(rec.id, rec.subConversationId)
    this.hostUpsertBackground(rec)
    this.notify()
  }

  backgroundTaskBindAbort = (id: string, abort: () => void): void => {
    this.backgroundAbortHandlers.set(id, abort)
  }

  /** Cancel one queued/running background ledger task (user action or session
   *  teardown). Returns false when the id is not a live background task. */
  cancelBackgroundTask = (id: string): boolean => {
    const rec = this.backgroundAgentTasks.get(id)
    if (!rec) return false
    if (rec.kind === 'plan') {
      const plan = this.planManager.plan
      if (plan?.background && !plan.completed && `plan_${plan.id}` === id) {
        return this.planScheduler.cancelBackgroundPlan()
      }
      this.backgroundTaskComplete(id, { status: 'aborted', detail: '后台计划已取消' })
      return true
    }
    const abort = this.backgroundAbortHandlers.get(id)
    if (!abort) return false
    abort()
    return true
  }

  backgroundTaskComplete = (id: string, patch: { status: BackgroundTaskStatus; detail?: string; result?: Record<string, unknown> }): void => {
    this.backgroundAbortHandlers.delete(id)
    const existing = this.backgroundAgentTasks.get(id)
    const rec: BackgroundTaskRecord = {
      id,
      rootConversationId: existing?.rootConversationId ?? this.backgroundRootId(),
      kind: existing?.kind ?? 'subagent',
      title: existing?.title ?? 'Background task',
      status: patch.status,
      subConversationId: existing?.subConversationId,
      planId: existing?.planId,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      result: { ...(existing?.result ?? {}), ...(patch.result ?? {}), ...(patch.detail ? { detail: patch.detail } : {}) },
    }
    this.backgroundAgentTasks.delete(id)
    if (rec.kind === 'subagent') {
      this.pushAgentNotice({
        kind: 'subagent', id: rec.id, title: rec.title, status: patch.status,
        ...(rec.subConversationId ? { agentId: rec.subConversationId } : {}),
        ...(patch.detail ? { detail: patch.detail } : {}),
      })
    }
    this.hostUpsertBackground(rec, rec.kind === 'subagent')
    this.notify()
  }

  backgroundPlanComplete = (planId: string, title: string, status: 'completed' | 'failed' | 'needs_decision' | 'aborted', detail?: string): void => {
    const id = `plan_${planId}`
    this.backgroundAbortHandlers.delete(id)
    const existing = this.backgroundAgentTasks.get(id)
    const finalStatus: BackgroundTaskStatus = status === 'completed' ? 'completed' : status === 'aborted' ? 'aborted' : 'failed'
    const rec: BackgroundTaskRecord = {
      id,
      rootConversationId: existing?.rootConversationId ?? this.backgroundRootId(),
      kind: 'plan',
      title: title || 'Background plan',
      status: finalStatus,
      planId,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      result: { ...(existing?.result ?? {}), ...(detail ? { detail } : {}), decision: status },
    }
    this.backgroundAgentTasks.delete(id)
    this.pushAgentNotice({
      kind: 'plan', id: rec.id, title: rec.title, status,
      ...(detail ? { detail } : {}),
    })
    this.hostUpsertBackground(rec, true)
    this.notify()
  }

  /** Register the plan row once when a background plan is created (visible in
   *  the running list and survives restart as interrupted). */
  backgroundTaskRegisterPlan = (planId: string, title: string): void => {
    const id = `plan_${planId}`
    if (this.backgroundAgentTasks.has(id)) return
    const rec: BackgroundTaskRecord = {
      id, rootConversationId: this.backgroundRootId(), kind: 'plan', title: title || 'Background plan',
      status: 'running', planId, createdAt: new Date().toISOString(), result: {},
    }
    this.backgroundAgentTasks.set(id, rec)
    this.hostUpsertBackground(rec)
    this.notify()
  }

  /** Load the persisted ledger once per engine (restart recovery notices). */
  private loadBackgroundLedger = async (): Promise<void> => {
    if (this.backgroundLedgerLoaded) return
    this.backgroundLedgerLoaded = true
    const root = this.opts.conversationId
    if (!root) return
    const host = this.backgroundHost()
    if (typeof host.backgroundTaskList !== 'function') return
    let rows: BackgroundTaskRecord[] = []
    try { rows = await host.backgroundTaskList(root) } catch { return }
    for (const row of rows) {
      if (row.status === 'queued' || row.status === 'running') {
        this.backgroundAgentTasks.set(row.id, row)
        continue
      }
      if (row.status === 'interrupted' && row.result?.notified !== true) {
        this.pushAgentNotice({
          kind: row.kind === 'plan' ? 'plan' : 'subagent',
          id: row.id,
          ...(row.subConversationId ? { agentId: row.subConversationId } : {}),
          title: row.title,
          status: 'interrupted',
          detail: '该后台任务因应用重启被中断，无法恢复执行现场。',
        })
        const updated: BackgroundTaskRecord = { ...row, result: { ...(row.result ?? {}), notified: true } }
        try { await host.backgroundTaskUpsert?.(updated) } catch { /* best-effort */ }
      }
    }
  }
  /** G5: the caller (renderer send or hosted ask) stages the @知识库 scope
   *  here BEFORE startLoop; prepareTurn consumes it into
   *  opts.knowledgeBaseScope for exactly one turn, so a later send without an
   *  @mention runs unscoped — mirrors the summon's per-turn recast. */
  stagedKnowledgeBaseScope: { id: string; name: string } | null = null
  setKnowledgeBaseScope = (scope: { id: string; name: string } | null): void => {
    this.stagedKnowledgeBaseScope = scope
  }
  /** G5 sibling: the $-pinned skills staged by the caller (renderer send or
   *  hosted ask) BEFORE startLoop; prepareTurn consumes it into
   *  opts.forcedSkills for exactly one turn — a later send without a
   *  $mention runs unpinned. */
  stagedForcedSkills: string[] | null = null
  setForcedSkills = (names: string[] | null): void => {
    this.stagedForcedSkills = names
  }
  /** PLAN-0.5.3 二：下一回合随行的图片块（composer 附件）。同一暂存语义：
   *  调用方在 startLoop 之前 stage，prepareTurn 消费进那条用户消息的
   *  contentBlocks（text 之后）——晚发的、不带图的发送不会带上旧图（消费即清）。
   *  prepareTurn 的早退（无 key / 空文本）不消费，与 stagedKnowledgeBaseScope
   *  同款「失败的下一次发送仍带上」。块内只带 path/mediaType，data 由
   *  ensureImageData 在每次请求装配时补。 */
  stagedTurnImages: ImageBlock[] | null = null
  setTurnImages = (blocks: ImageBlock[]): void => {
    this.stagedTurnImages = blocks.length > 0 ? blocks : null
  }
  /** 自定义 `/` 命令展开后的提示词模板不是用户手打输入：它可能超过 4K 输入
   *  帽（OpenSpec 等工具的模板 ~4-6KB），若仍按 MAX_USER_INPUT_CHARS 截断，
   *  模型拿到的指令会从中间断句。发送方在 startLoop 之前 stage 一次，prepareTurn
   *  消费即清（one-turn，不放宽普通输入与 steer 的 4K 帽）。 */
  stagedTurnAllowsOverInputCap = false
  setTurnAllowsOverInputCap = (allow: boolean): void => {
    this.stagedTurnAllowsOverInputCap = allow === true
  }
  /** 自定义 `/` 命令（含 /init）执行时的原始调用 `/review src/a.ts`：one-turn，
   *  prepareTurn 消费进用户消息 text 块的 commandInvocation（仅展示/复制/重发），
   *  模型仍读 text 里展开后的提示词。消费即清——失败/早退的发送不能把旧调用
   *  带进下一条普通消息。 */
  stagedTurnCommandInvocation: string | null = null
  setTurnCommandInvocation = (invocation: string | null): void => {
    const trimmed = typeof invocation === 'string' ? invocation.trim() : ''
    this.stagedTurnCommandInvocation = trimmed || null
  }
  /** 图片上线的唯一闸口（prepareTurn 与 steer 共用）：视觉门 + 张数帽只在这里
   *  判，两条入口（新回合发送 / 流中转向）不可能漂移。
   *
   *  视觉门在引擎侧判（模型级 vision，session-manager 从会话实际钉住的 profile
   *  物化）：渲染端总是带上图片，因为它眼里的激活模型可能不是这条会话的模型。
   *  显式 false 只丢图片块，文本里 [file:path] 引用还在，模型仍可走 ocr。 */
  private gateTurnImages(images: ImageBlock[] | null | undefined, where: 'turn' | 'steer'): ImageBlock[] {
    if (!images || images.length === 0) return []
    if (this.opts.vision === false) {
      console.warn(
        `[AgentEngine] vision disabled for profile ${this.opts.profileId ?? '<none>'}; dropped ${images.length} ${where} image(s)`
      )
      return []
    }
    if (images.length > MAX_TURN_IMAGES) {
      console.warn(`[AgentEngine] ${where} images capped at ${MAX_TURN_IMAGES} (dropped ${images.length - MAX_TURN_IMAGES})`)
    }
    return images.slice(0, MAX_TURN_IMAGES)
  }
  // Public access to plan (delegated to PlanManager)
  get plan(): Plan | null { return this.planManager.plan }
  // Managers for extracted concerns
  /** @internal */
  planManager: PlanManager
  /** @internal */
  toolExecutor: ToolExecutor
  private spawnManager = new SpawnManager(this)
  private subagentRunner = new SubagentRunner(this)
  private streamRunner = new StreamRunner(this)
  /** Delegated-plan auto-scheduler (PLAN-plan-scheduler): kick() takes first
   *  refusal at drains, turn end and resume — see engine/plan-scheduler.ts.
   *  The annotation is load-bearing: without it the initializer infers through
   *  EngineCore (which names this very field) and TS reports a circular any. */
  planScheduler: PlanScheduler = new PlanScheduler(this)
  private runLlmStream = (opts: AgentEngineOptions, req: { apiUrl: string; headers: Record<string, string>; resolvedBody: unknown }): Promise<void> => this.streamRunner.run(opts, req)
  reportSpawnProgress = (msg: string, force = false): void => { this.spawnManager.reportProgress(msg, force) }
  /** @internal */
  compactor = new ContextCompactor({
    runHistorySummary: (regionText, instruction, mode) => this.runHistorySummary(regionText, instruction, mode),
    getMessages: () => this.messages,
    // Live view of the refill breaker (PLAN-context-zcode-benchmarks P1): the
    // compactor consumes the flag per pass; the state itself lives here, next
    // to the other request-loop knobs.
    isSummarySuspended: () => this.compactTracking.summarySuspended,
    // 归档图片时的 OCR 文本（PLAN-0.5.3 二修订）：像素离开请求后，模型还能
    // 就同一张图继续推理，不必为已看过的截图再跑一次工具。闭包而不是直接
    // 传方法引用——类字段按声明序初始化，就地取值会踩到 TDZ。
    imageOcrText: (path) => this.imageOcrTextForArchive(path),
    // D15 有界文件回填：把最近 write/edit 过的文件当前磁盘内容回填进补偿块。
    // 读失败（删除/越界/二进制）返回 null，回填臂跳过该文件；读文件是本地
    // IO，不经过会话语义，直接走 host 的只读入口。
    readWorkspaceFile: async (path) => {
      try {
        return (await getHost().readFile(path)) ?? null
      } catch {
        return null
      }
    },
    reconcileReadLedger: (paths) => this.toolExecutor.noteCompactionReadPaths(paths),
  })

  // ── 归档图片的 OCR 读取（PLAN-0.5.3 二修订，2026-11-29） ──────────────
  // 只被「切割归档过期图片」调用：一张图在生命周期里至多付一次 OCR，换来
  // 之后每一请求都不必重发像素（~1600 tokens/次）也不必让模型再跑一趟 ocr。
  // 缓存按 path：附件副本由 svcCopyFileToTmp 写一次就不变（时间戳+随机名），
  // 因此 (path → 文本) 在本进程内是稳定映射；失败也缓存（null）——切割卡在
  // 请求路径上，OCR 模型没装/大图超时不该在每一刀上重付一次等待，用户装好
  // 模型后重启即回到成功臂。
  private imageOcrCache = new Map<string, string | null>()
  private async imageOcrTextForArchive(path: string): Promise<string | null> {
    if (this.imageOcrCache.has(path)) return this.imageOcrCache.get(path) ?? null
    let text: string | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        getHost().ocrImage(path),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), IMAGE_ARCHIVE_OCR_TIMEOUT_MS)
        }),
      ])
      text = (result?.text ?? '').trim() || null
    } catch {
      // 未装 OCR 模型 / 文件已不在 / 超限：回落路径指针，归档照做。
      text = null
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (this.imageOcrCache.size >= 32) {
      const oldest = this.imageOcrCache.keys().next().value
      if (oldest !== undefined) this.imageOcrCache.delete(oldest)
    }
    this.imageOcrCache.set(path, text)
    return text
  }

  /** Refill-breaker state (PLAN-context-zcode-benchmarks P1): tool rounds
   *  since the last compaction drop, consecutive fast refills, and whether
   *  the breaker has suspended summary absorption. See
   *  engine/context-compactor.ts `evaluateRefillBreaker`. */
  compactTracking: CompactTracking = makeCompactTracking()

  /** @internal — tool_result ref ids already handed to the DB
   *  (persistUnsavedToolResults). Without it every request build re-bound the
   *  WHOLE history's result bodies into INSERT OR IGNORE calls that the DB
   *  then discarded — O(accumulated bytes) per request on a marathon tool
   *  session. ref ids are UUIDs minted at block creation, so the set is
   *  conversation-scoped by construction. */
  persistedToolResultIds: Set<string> = new Set()

  /** @internal — this session's lazy-tool candidates (PLAN-lazy-tool-call
   *  §5.5): the permission single source `call` unwraps against and the
   *  adapters re-wrap from. Rebuilt by collectEnabledTools on every request
   *  (unlike the scan watermark it replaced, it derives from nothing in the
   *  history, so reset / loadConversation have nothing to clear). */
  lazyCandidates: LazyCandidateSet | null = null

  /** @internal — execution-flow counts one completed tool batch per model
   *  round whose tool results landed; the refill breaker reads the pace.
   *  Tick sites (all of them, review_20260930 中2): dispatchToolExecution's
   *  tail (auto/sync batches — and held batches, whose results land after the
   *  user clicks; the only reader, evaluateRefillBreaker, runs at the NEXT
   *  request build, by which time they have), the truncated-param synthetic
   *  batch, the max_tokens synthetic batch, and the all-oversized synthetic
   *  batch. An ask_user answer / rejection / approval release lands through
   *  addToolResult and is covered by its round's dispatch tick — do NOT add
   *  another tick inside addToolResult, that would double-count the round. */
  recordToolBatchComplete(): void {
    this.compactTracking.toolRoundsSinceDrop++
    // The early-stop guard's task-in-flight evidence (its only reader is
    // stream-runner's dispatch, next request).
    this.toolRoundsThisTurn++
  }

  /** Current history-summary cache (persisted with the conversation). */
  getHistorySummary(): { firstKeptId: string; text: string } | null {
    return this.compactor.getHistorySummary()
  }

  /** Restore the persisted history summary after rehydration. */
  seedHistorySummary(text?: string, frontierId?: string): void {
    this.compactor.seedHistorySummary(text, frontierId)
  }

  // ── Explicit compaction (PLAN context-management P0) ────────────────

  /** One-shot re-aim for /compact (epoch D8). `compactNow` already materializes
   *  the base at the floor before returning, so on the normal path the next
   *  build prices below the trigger and cuts nothing. The flag matters only
   *  when the materialization could not run (below the keep floor, or a build
   *  raced the prewarm): the next build then runs the same cut itself.
   *  Consumed at build — a sticky flag would re-cut every turn, which is the
   *  churn this design exists to remove. */
  private manualCompactActive = false
  private postTurnPrewarmInFlight = false

  /** The one emission path (2026-10-31): every compaction pass both fires the
   *  callback AND retains itself — five call sites, one funnel, so the snapshot
   *  carrier cannot drift from the live event.
   *
   *  累计统计（2026-12-05）也收在这里：事件本身只描述一次 pass，环浮窗要的
   *  是会话级「执行了几次、共释放多少 K」。值写在事件上随 last_compaction
   *  落库；冷启动的引擎在建立时从库读回 lastCompaction，下一次发射从这里
   *  继续累加，重启不会归零。refill_breaker 是通知不是压缩，不递增。 */
  private emitCompaction(event: CompactionEvent): void {
    const stats = cumulativeCompactionStats(this.lastCompaction, event)
    event.passCount = stats.passCount
    event.totalFreedTokens = stats.totalFreedTokens
    this.lastCompaction = event
    this.callbacks.onCompaction?.(event)
  }

  /** The usage report of a just-shipped request calibrates the copy estimator
   *  (compactor.copyTokens): ratio = measured wire / the raw price this
   *  engine quoted at build time (lastBuildCopyEstimate). stream-runner calls
   *  this on every main-turn completion; sidecar one-shots (title, memory,
   *  probes) never ride it, so their usage cannot teach the factor. Guarded:
   *  no report or no prior build is a no-op. */
  /** @internal */
  noteCopyCalibration(measuredTokens: number): void {
    if (!(measuredTokens > 0) || !(this.lastBuildCopyEstimate > 0)) return
    const raw = this.lastBuildCopyEstimate
    const wanted = measuredTokens / raw
    this.compactor.setCopyCalibration(wanted)
    const applied = this.compactor.copyCalibrationFactor
    // ── The durable raw/wire pair (review_20261121.md:204) ──────────────
    // The 2026-11-22 audit could not compute production accuracy at all:
    // `lastBuildCopyEstimate` lived only in the renderer, `usage.inputTokens`
    // only in the provider response, and main.log does NOT capture renderer
    // console. One line here carries both sides plus the clamp verdict, so a
    // session's true raw/wire domain (and how often the bounds bite) is
    // recoverable after the fact instead of only through a DB replay. The
    // console line stays for devtools; the host sink puts the SAME line into
    // main.log in a packaged launch. Diagnostics must never break a request.
    const line =
      `raw=${Math.round(raw)} wire=${Math.round(measuredTokens)} ` +
      `want=${wanted.toFixed(4)} applied=${applied.toFixed(4)} ` +
      `clamp=${Math.abs(applied - wanted) > 1e-9 ? 'hit' : 'no'} ` +
      `y=${Math.round(this.totalWindow)} line=${Math.round(this.fitLine)} model=${this.opts.model}` +
      (this.opts.conversationId ? ` conv=${this.opts.conversationId}` : '')
    console.log(`[ContextCalibration] ${line}`)
    try {
      getHost().logDiagnostic?.('ContextCalibration', line)
    } catch {
      // No host installed (bare engine in a unit test): the console line stands.
    }
  }

  /** Explicit /compact [指示词]: materialize the cut NOW — the same floor
   *  landing every other cut aims at, at idle, so the next turn does not wait on
   *  the summary LLM call. `manualCompactActive` only re-aims the next build if
   *  this materialization could not run.
   *  Resolves with the compaction event for UI feedback, or null
   *  when there was nothing to drop (conversation below the keep-window
   *  floor) or a turn is in flight — compacting mid-turn would race the loop
   *  on the shared summary cache. No isCancelled gate on purpose: that flag
   *  means "late tool results must not revive the loop", while compaction
   *  sends no request and touches only the API copy — and a stopped (idle)
   *  or paused (awaiting_continue) conversation is exactly when the user
   *  reaches for /compact. The gate made the command a silent no-op that
   *  reported the opposite of what happened (review0924 M1). */
  /** The provider's TOTAL window (`y`): the denominator of every compaction
   *  line (engine/window-budget.ts). It is also what the context ring and the
   *  request log keep showing — the ring's tick and the trigger line are the
   *  SAME line, because the ring numerator already carries the system prompt,
   *  the tool schemas and the state block. */
  private get totalWindow(): number {
    return this.opts.contextLength || 128_000
  }

  /** The trigger line T = `y − outputAsk(maxTokens) − 5K` (PLAN-compaction-
   *  fit-line M4). `price > T` is the ONE compaction predicate; the engine
   *  computes it and hands it to the compactor (D11) so there is exactly one
   *  place that knows the formula. */
  private get fitLine(): number {
    return fitLineOf(this.totalWindow, this.opts.maxTokens)
  }

  compactNow = async (instruction?: string): Promise<CompactionEvent | null> => {
    const status = this.agentStatus.status
    if (status === 'streaming' || status === 'executing' || status === 'retrying') return null
    this.manualCompactActive = true
    const event = await this.compactor.prewarm({
      contextLength: this.totalWindow,
      source: 'manual',
      instruction: instruction || undefined,
      floorLine: floorLineOf(this.totalWindow),
    })
    if (event) this.emitCompaction(event)
    return event
  }

  /** Post-turn prewarm (Codex's PostTurn phase, adapted to the frozen-epoch
   *  design): at turn end, materialize the SAME cut the next request would run
   *  — one line early — so the next build ships an already-frozen copy instead
   *  of paying for a summary mid-turn. The condition is the request path's own
   *  (`price > T`, i.e. the copy would have to shrink before it can grow again),
   *  not a fixed ratio. Fire-and-forget by contract — the turn is
   *  already closed when this runs, and a failure costs nothing (the request
   *  path cuts on its own). Spawned sub-agents are skipped: their engines die
   *  with the task, so the warmed base would never be read. */
  schedulePostTurnCompaction = (): void => {
    if (this.isSpawnedSubAgent || this.isCancelled) return
    if (this.postTurnPrewarmInFlight || this.manualCompactActive) return
    if (!this.opts.contextLength) return
    // Gate AND payload take the same window and the same line: a prewarm that
    // compressed against a different denominator than the request build would
    // summarize too late (or never).
    const contextLength = this.totalWindow
    const line = this.fitLine
    const price = this.compactor.priceFullCopy(this.compactor.assembleCopy(), this.compactor.lastRequestOverhead)
    if (price <= line) return
    this.postTurnPrewarmInFlight = true
    void this.compactor.prewarm({ contextLength, source: 'post-turn', fitLine: line, floorLine: floorLineOf(contextLength) })
      .then((event) => { if (event) this.emitCompaction(event) })
      .catch((err) => console.warn('[AgentEngine] post-turn compaction prewarm failed:', err))
      .finally(() => { this.postTurnPrewarmInFlight = false })
  }

  constructor(opts: AgentEngineOptions, callbacks?: AgentEngineCallbacks) {
    this.opts = opts
    this.callbacks = callbacks || {}
    if (opts.allowedTools) this.allowedToolsSet = new Set(opts.allowedTools)
    if (opts.systemPromptAppendix) this.spawnSystemPromptAppendix = opts.systemPromptAppendix
    if (opts.systemPromptOverride && opts.sessionRole !== 'subagent') this.spawnSystemPrompt = opts.systemPromptOverride
    if (opts.allowedMcpServers) this.allowedMcpServersSet = new Set(opts.allowedMcpServers)

    // Initialise the shared cache (safe to call multiple times — no-op after first).
    // Fires initial IPC calls in the background and subscribes to
    // onMcpServersChanged / onSkillsChanged for reactive updates,
    // so collectEnabledTools and system-prompt-builder never need IPC.
    ensureCache().catch(() => {})

    this.planManager = new PlanManager(
      (id, content, isError) => this.addToolResult(id, content, isError),
      () => this.notify(),
      () => this.messages,
      (plan) => {
        this.savePlan(plan)
        this.callbacks.onPlanChanged?.(plan)
      },
      (plan) => {
        if (plan.id) this.backgroundTaskRegisterPlan(plan.id, plan.objective)
        this.planScheduler.kickBackground()
      },
    )

    this.toolExecutor = new ToolExecutor(
      opts,
      this.mcpToolOwner,
      this.skillKeywordAgent,
      this.skillSelectionAgent,
      // All five params THROUGH (2026-10-24 harness review B1): the 5th is the
      // per-tool result budget — read/office_read/office_search send
      // MAX_READ_RESULT_TOKENS (30K) and office_inspect its 8K here. A 4-arg
      // lambda is assignable to the wider signature so the compiler stayed
      // silent while every one of those budgets was dropped and addToolResult
      // fell back to the 4K default (head+tail truncation on every large
      // read).
      (id, content, isError, imageData, maxTokens, ui) => this.addToolResult(id, content, isError, imageData, maxTokens, ui),
      () => this.notify(),
      (pid) => { this.executingProcessId = pid },
      (config) => this.spawnSubAgent(config),
      () => this.planManager.plan,
      (ref, subConvId) => this.planManager.linkNodeSession(ref, subConvId),
      (ref, attemptId) => this.planManager.beginNodeExecution(ref, attemptId),
      (ref, attemptId, status, subConvId) => this.planManager.updateNodeExecution(ref, attemptId, status, subConvId),
      () => this.countRoundSpawnCalls(),
      (ref, attemptId, text) => this.planManager.recordNodeHandoff(ref, attemptId, text),
      // Read at call time, never snapshotted: the flag flips AFTER this
      // constructor on a spawned engine (spawn-manager), and the nested
      // dispatch branch in execSpawnAgent must see the live value.
      () => this.isSpawnedSubAgent,
      (ref, attemptId, children, reason) => this.planManager.mergeSplitProposal(ref, attemptId, children, reason),
      (ref, attemptId, path, status) => this.planManager.recordNodeReport(ref, attemptId, path, status),
    )
    // 续聊回调（2026-10-28）：executor 的 followUpSubAgent 字段由此接线到本
    // 引擎的 spawn-manager 注册表——晚接线（parentPlanMerge 同款）而非再加一
    // 个位置参数，构造参数序列已经太长。
    this.toolExecutor.subagentRunner = this.subagentRunner
    this.toolExecutor.followUpSubAgent = (subConvId, task) => this.followUpSubAgent(subConvId, task)
    // 后台命令名台账的接线（PLAN-background-tasks D）：晚接线而非再加位置
    // 参数（followUpSubAgent 同款）——executor 在 pid 落地的同一拍把命令记进
    // 本引擎的台账，exit 时合成通知才带得上任务名。
    this.toolExecutor.registerBackgroundCommand = (pid, command) => this.registerBackgroundCommand(pid, command)
    // 阶段完成协议（2026-11-11）：executor 校验通过后把契约记到本引擎，
    // 主进程结算时经 session-manager 的 engineCall 读回。晚接线，同款理由。
    this.toolExecutor.recordStageFinish = (contract) => this.recordStageFinish(contract)
    // 会话文件变更台账 → 协议事件（2026-10-28）。Wired on THIS engine's own
    // ledger; a spawned sub-engine's ledger is swapped for its parent's right
    // after construction (spawn-manager), orphaning this hook — which is the
    // point: one emitter per hosted session, sub-agent writes ride the root's.
    this.toolExecutor.fileChanges.onChange = (changes) => this.callbacks.onFileChangesChanged?.(changes)
  }

  /** The session's file-change ledger (2026-10-28): engineCall `getFileChanges`
   *  and the re-attach snapshot read it here; live updates ride the
   *  `file_changes` event. */
  getFileChanges(): SessionFileChange[] {
    return this.toolExecutor.fileChanges.list()
  }

  /** The turn-start baseline of the ledger (2026-12-27 回合分桶): engineCall
   *  `getFileTurnStart` — the tree's 「只看本轮」 derives `list − baseline`. */
  getFileTurnStart(): SessionFileChange[] {
    return this.toolExecutor.fileChanges.turnStart()
  }

  /** Full ledger snapshot (entries + sticky uncountable + diff segments) for
   *  main-side restart persistence. */
  getFileChangesSnapshot(): SessionFileChangesSnapshot {
    return this.toolExecutor.fileChanges.snapshot()
  }

  /** Restore a persisted ledger into a freshly created engine. Silent — no
   *  file_changes event is emitted; clients read the ledger via snapshot /
   *  getFileChanges when they attach. */
  hydrateFileChanges(snapshot: SessionFileChangesSnapshot | null | undefined): void {
    this.toolExecutor.fileChanges.hydrate(snapshot)
  }

  /** One file's session diff (0.5.3 阶段 C 另一半): the ledger keeps per-write
   *  unified segments in engine memory only — the `file_changes` event and the
   *  snapshot stay counts-only (SessionFileChange's protocol ruling) — so the
   *  改动 tree pulls ONE file's diff on demand. Null = nothing recorded for
   *  the path (uncountable shapes: whole-file overwrite, office export,
   *  script write; or a stale spelling). */
  getFileDiff(path: string): string | null {
    return this.toolExecutor.fileChanges.diffFor(path)
  }

  // ── 阶段完成协议（2026-11-11）─────────────────────────────────────
  /** @internal executors/stage-finish-tool 的落点（构造函数里晚接线）。 */
  recordStageFinish = (contract: PipelineContract): void => {
    this.stageFinishRecord = contract
    this.stageFinishTurnEnd = true
  }

  /** @internal execution-flow 的工具批收尾：true = 本回合因合法 finish 结束，
   *  返回后应直接置 completed，而不是再起一轮 LLM。一次性。 */
  consumeStageFinishTurnEnd(): boolean {
    if (!this.stageFinishTurnEnd) return false
    this.stageFinishTurnEnd = false
    return true
  }

  /** 最近一次合法 finish_stage（结算优先读它；没有 = 回落文本契约）。 */
  getStageFinishRecord(): PipelineContract | null {
    return this.stageFinishRecord
  }

  /** Persist plan changes to DB whenever PlanManager mutates the plan. */
  private savePlan = async (plan: Plan | null): Promise<void> => {
    if (!this.opts.conversationId) return
    try {
      await getHost().saveConversationPlan(this.opts.conversationId, plan ? JSON.stringify(plan) : null)
    } catch (err) {
      console.warn('[AgentEngine] Failed to save plan:', err)
    }
  }

  /** Load a persisted plan from DB for an existing conversation. Plans written
   *  before the DAG refactor carry no `version` — migrate them on the way in. */
  async loadPlan(conversationId: string): Promise<void> {
    try {
      const json = await getHost().getConversationPlan(conversationId)
      if (json) {
        const parsed = JSON.parse(json) as Plan | null
        this.planManager.plan = parsed?.version === 2 ? parsed : migrateLinearPlan(parsed)
        if (this.planManager.plan) this.callbacks.onPlanChanged?.(this.planManager.plan)
      }
    } catch (err) {
      console.warn('[AgentEngine] Failed to load plan:', err)
    }
  }

  /** Update options (called from React when deps change) */
  updateOptions(opts: AgentEngineOptions): void {
    const oldModel = this.opts.model
    const newModel = opts.model
    const oldProfileId = this.opts.profileId
    console.log(`[AgentEngine] updateOptions: ${oldModel} -> ${newModel}`, {
      apiKey: opts.apiKey ? `${opts.apiKey.slice(0, 8)}...` : null,
      baseURL: opts.baseURL,
      model: opts.model,
      provider: opts.adapter.constructor.name
    })
    // The overflow re-aim belongs to the MODEL that reported it — a profile
    // switch drops it (a bigger-window model must not inherit the old one's
    // shrunken chain).
    if (opts.profileId !== oldProfileId) this.contextWindowReaim = null
    this.opts = opts
    // Re-aim durability: updateOptions replaces the bag wholesale from the
    // profile, so without this clamp any refreshOptions (approval flip, model
    // default sweep, persona edit) would restore the phantom window that the
    // provider's numbered rejection just corrected. Upward never applies — a
    // conservative profile number wastes window but is never wrong.
    if (this.contextWindowReaim != null) {
      const profileWindow = opts.contextLength ?? 128_000
      if (this.contextWindowReaim < profileWindow) {
        this.opts = { ...opts, contextLength: this.contextWindowReaim }
      }
    }
    // The internal assistant pack rides the bag wholesale (refreshOptions
    // re-attaches it WITH its mirror fields), so the one derived piece living
    // outside opts must be re-derived here when the key is present.
    if (opts.allowedMcpServers !== undefined) {
      this.allowedMcpServersSet = new Set(opts.allowedMcpServers)
    }
    this.toolExecutor.updateOptions(this.opts)
  }

  /** Drop the tool whitelist at runtime (extension→desktop handoff): the
   *  session manager clears the pinned bag entry, but the derived set is
   *  constructor-only state — updateOptions never re-derives it — so without
   *  this the live engine would keep filtering to the page family forever. */
  clearAllowedTools(): void {
    this.allowedToolsSet = undefined
    this.opts = { ...this.opts, allowedTools: undefined }
  }

  /** Dispose — cleanup all listeners and sub-agents */
  dispose(): void {
    this.isCancelled = true
    this.abortController?.abort()
    this.cleanupTerminalListeners()
    if (this.currentRequestId) {
      this.cancelledRequestIds.add(this.currentRequestId)
      getHost().apiAbortStream(this.currentRequestId)
      this.currentRequestId = null
    }
    this.executionFlow.settleSubAgentTree(this, true)
    releaseQueuedSubAgents(subAgentBudgetKey(this.opts), { includeBackground: true })
    this.resolveCompletionIfSpawned('aborted')
    // A background plan row has no runner waiting to settle it on teardown —
    // close it honestly so a reopened conversation never sees a running ghost.
    if (this.planManager.plan?.background && !this.planManager.plan.completed) {
      const p = this.planManager.plan
      if (p.id) this.backgroundPlanComplete(p.id, p.objective, 'aborted', '会话已关闭')
    }
    for (const t of [...this.backgroundAgentTasks.values()]) {
      if (t.status === 'queued' || t.status === 'running') {
        const abort = this.backgroundAbortHandlers.get(t.id)
        if (abort) abort()
        else this.backgroundTaskComplete(t.id, { status: 'aborted', detail: '会话已关闭' })
      }
    }
    this.planManager.plan = null
  }

  // ── Core methods ──────────────────────────────────────────────────

  /** Shared turn preamble (startLoop / startDelegatedLoop): gate on the key,
   *  run the beforeSession hook (it may rewrite or cancel the text), cancel any
   *  in-flight request, append the user message and start the clock. Returns
   *  the text to run — the hook may have rewritten it — or null when the turn
   *  was cancelled before anything was appended. */
  private prepareTurn = async (userMessage: string): Promise<string | null> => {
    // one-turn 豁免必须先于任何早退消费，否则一次失败发送会把下一次普通输入
    // 也放行到 4K 帽之外。
    const allowOverInputCap = this.stagedTurnAllowsOverInputCap
    this.stagedTurnAllowsOverInputCap = false
    const commandInvocation = this.stagedTurnCommandInvocation
    this.stagedTurnCommandInvocation = null
    if (!userMessage.trim()) return null
    const opts = this.opts
    if (!opts.apiKey) {
      console.warn('[AgentEngine] startLoop blocked: no API key')
      this.agentStatus = { status: 'error', error: 'API key not configured' }
      this.notify()
      return null
    }

    const beforeSessionCtx = await safeInvoke(opts.hooks?.beforeSession, { userMessage, messages: this.messages }, 'beforeSession')
    userMessage = beforeSessionCtx.userMessage
    if (!userMessage.trim()) return null
    // 4K input cap backstop (2026-09-30 「给输入框一个4k的上限」): the desktop
    // composer clamps in its onChange, but EVERY client funnels through
    // prepareTurn — a staged row restored from an old draft, the extension
    // panel, a hosted session — and the hook's rewrite is clamped here too.
    // Clip, warn, keep going: the transcript is the one place oversize text
    // never becomes permanent. Slash-command prompt templates are exempt
    // (stagedTurnAllowsOverInputCap, consumed above): a 4-6KB OpenSpec template
    // clipped at 4000 would reach the model mid-sentence.
    if (!allowOverInputCap && userMessage.length > MAX_USER_INPUT_CHARS) {
      console.warn(`[AgentEngine] user message clipped to ${MAX_USER_INPUT_CHARS} chars (was ${userMessage.length})`)
      userMessage = userMessage.slice(0, MAX_USER_INPUT_CHARS)
    }

    // llm-request hook 身份（2026-11-20）：一轮一铸 taskId；turnIndex 取转录里
    // 已有的真实用户输入数（须在下方 append 用户消息之前数）。轮内一切重发
    // （continueLoop / retryLastTurn / steer / HTTP 层重试）都绕开 prepareTurn，
    // 所以这两个值天然「重试期间不变」。
    this.currentTurnId = mintTurnId()
    this.currentTurnIndex = countUserTurns(this.messages)
    // 台账回合起点（2026-12-27 回合分桶）：与 turnId 同拍打标——这里和
    // prepareTurn 一样是所有真实回合的唯一入口，steer/重试绕行所以天然不会
    // 中途重置「本轮」。只有根引擎打标：子引擎共享同一份台账实例，子代理自己
    // 的回合若也打标，会把树上「本轮」的基线整个抹掉。
    if (!this.opts.spawnedToolset) {
      this.callbacks.onFileChangesTurnStart?.(this.toolExecutor.fileChanges.markTurnStart())
    }
    this.loopCount = 0
    this.maxLoopCount = getLoopIterationLimit()
    // 输入了新消息 = 旧回合终止（user ruling 2026-09-29）：停在 awaiting_continue
    // 的旧回合里可能还冻着一棵专家树（用户没点确认条的 停止任务，而是直接发送
    // 了新消息），新回合开始前把整棵树真实结算——completion 落 'aborted'、并行
    // 槽位归还、排队者判 null（「子代理未启动」）。这是引擎侧权威的收口：桌面 /
    // 插件面板 / 托管会话 / 例行任务的新回合全部经过 prepareTurn，树为空时两者
    // 都是 no-op。
    this.executionFlow.settleSubAgentTree(this)
    releaseQueuedSubAgents(subAgentBudgetKey(this.opts))
    // 输入了新消息 = 旧回合终止：NOW-marker 随旧回合一起死（同 stopExecution，
    // 见 PlanManager.clearCurrentMarker）——旧回合冻在 awaiting_continue 的
    // current 标记不许带进新回合的状态块。
    this.planManager.clearCurrentMarker()
    // 打断也是终局（2026-11-19 结算即盖章）：旧回合先停表盖章再重开——下面
    // turnClock.start() 会清零累计，不先结算，一个跑了十分钟后被新消息打断的
    // 回合就丢了时长（终点=打断瞬间，等待用户的段落 TurnClock 已排除）。
    stampTurnDuration(this.messages, this.turnClock)
    // 排空结算续延：completion 的 resolve、排队者的拒绝都是微任务，它们经
    // addToolResult 回调 continueLoop，而唯一的闸门是 isCancelled——必须趁它
    // 还关着让这些续延跑完（一个宏任务保证所有微任务排空），否则它们会与下面的
    // 新回合并发各开一条循环（两条循环写同一份转写，sendStagedNow 注释里那口锅）。
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    this.isCancelled = false
    // 提问不停车（2027-01-01）：纯 ask 挂起（pending 全是 ask_user 块）上来的
    // 新消息不开「打断」，开并行窗口——ask id 移交 parkedAskIds 寄存器，本轮
    // 批尾记账与收尾三态都由它接管（EngineCore.parkedAskIds 注释）。混合批
    // （pending 里混着 held 审批块）维持现状打断语义（诚实边界）：两类重停面
    // 的收尾分化 v1 不做。
    if (this.agentStatus.status === 'awaiting_user_input' && this.pendingToolIds.size > 0) {
      const askIds = new Set<string>()
      let allAsk = true
      for (const id of this.pendingToolIds) {
        if (this.findToolUseBlock(id)?.name === 'ask_user') askIds.add(id)
        else allAsk = false
      }
      if (allAsk) {
        this.parkedAskIds = askIds
        this.parkedAskAnsweredIds = new Set()
      }
    }
    this.pendingToolIds = new Set()
    // 新回合从零开始：上一次 finish 的「立即收回合」标记不得跨回合生效
    // （结算记录 stageFinishRecord 保留——阶段结算发生在回合结束之后）。
    this.stageFinishTurnEnd = false
    // A new send gets a fresh overflow rescue: if a PREVIOUS turn ended in the
    // overflow error, this one's first oversized request is auto-retried too.
    // The forced cut itself is still armed via contextOverflowLimit (cleared
    // only by an accepted request).
    this.contextOverflowRetries = 0
    // A new send gets a fresh thinking-only rescue too: even if the previous
    // turn exhausted its re-issue, the model gets one more sampling chance.
    this.thinkingOnlyRetries = 0
    // Fresh early-stop guard budget for the same reason: the counters and the
    // evidence counter belong to the turn that opened them.
    this.toolRoundsThisTurn = 0
    this.earlyStopContinues = 0
    this.earlyStopNudgesTotal = 0
    this.pendingEarlyStopNudge = false
    // Fresh todo-closure gate too: the gate belongs to the turn that fired it.
    this.todoNudgeAtRounds = -1
    this.pendingTodoCloseNudge = false
    // Repeat-call guard belongs to the turn too: a new send starts with a
    // clean slate (stale signatures from the previous turn would flag a
    // legitimate first call of this one as churn).
    this.repeatGuard.reset()
    // Script steering（2026-12-08）：上回合的工具计数还热着，先铸一次性小结
    // 给下一个请求的 state block，再随其它 per-turn 计数一起归零。
    const steerNote = this.scriptSteer.summaryNote()
    if (steerNote) this.pendingScriptSteerNote = steerNote
    this.scriptSteer.reset()
    // Same for the stream idle-timeout budget. The cancel path already resets
    // it in the runner's catch (stream-runner, unconditional before the
    // isCancel return), so this is DEFENSE, not a bug fix: the "a new turn
    // starts with a fresh retry budget" invariant now holds no matter which
    // exit a previous turn took (review_20261005 P2-08 claimed a skipped reset
    // that the current control flow does not have).
    this.streamIdleRetries = 0
    // The staged @知识库 scope belongs to the turn the caller is about to
    // open; an explicit null (no mention this send) unscopes too.
    this.opts.knowledgeBaseScope = this.stagedKnowledgeBaseScope
    this.stagedKnowledgeBaseScope = null
    // Same one-turn consumption for the $-pinned skills: no $mention this send
    // → opts.forcedSkills is null and the state block ships no section.
    this.opts.forcedSkills = this.stagedForcedSkills
    this.stagedForcedSkills = null
    // Cancel any in-flight request so two don't write to this.messages concurrently
    this.abortController?.abort()
    if (this.currentRequestId) {
      this.cancelledRequestIds.add(this.currentRequestId)
      getHost().apiAbortStream(this.currentRequestId)
      this.currentRequestId = null
    }
    this.cleanupTerminalListeners()

    // 工具执行期缓冲的转向先于新提问上线（PLAN-mid-stream-steer M2）：用户
    // 在工具跑着时说的话发生在这次发送之前，顺序必须是「旧转向 → 新提问」，
    // 否则模型会读到倒置的意图。
    this.drainPendingSteers()
    // PLAN-0.5.3 二：暂存图片随这条用户消息上线（text 之后），消费即清——
    // 早退（无 key / 空文本）在上方 return，暂存留给下一次真正开回合的发送。
    const stagedImages = this.stagedTurnImages
    this.stagedTurnImages = null
    const contentBlocks: ContentBlock[] = [
      commandInvocation
        ? { type: 'text', text: userMessage, commandInvocation }
        : { type: 'text', text: userMessage },
      ...this.gateTurnImages(stagedImages, 'turn')
    ]
    const userMsg: AgentMessage = {
      id: generateMsgId(),
      role: 'user',
      contentBlocks,
      createdAt: new Date().toISOString()
    }
    this.messages = [...this.messages, userMsg]
    // 时钟先于状态播报启动（2026-11-21 user「发送后徽章有空窗期」）：notify 经
    // turnMsOf 捎带 turnMs，时钟没启动就不带字段——streaming 状态宣布时若表还
    // 没开，徽章只能等首个 SSE delta 的下一次状态事件，模型首 token 延迟整段
    // 空窗无任何运行指示。
    this.turnClock.start()
    this.agentStatus = { status: 'streaming' }
    this.notify()
    opts.adapter.reconcileMessages?.(this.messages)
    return userMessage
  }

  startLoop = async (userMessage: string): Promise<void> => {
    const text = await this.prepareTurn(userMessage)
    if (text === null) return
    console.log(`[AgentEngine] startLoop: model=${this.opts.model}`)
    await this.continueLoop()
  }

  /**
   * Todo closure gate (2026-11-12, user: 任务已完成但 todo list 未更新;
   * same-day second ruling: 未完成却光说话就停要持续循环,不是一次配额).
   * `todo_write`'s settle discipline was prompt-only — the engine closed the
   * turn on any end_turn and an open direct-plan list just stayed behind.
   * Fired from ExecutionFlow's turn end (after the summon nudge and the plan
   * scheduler's kick, before classifyStopReason): when the live direct plan
   * still carries pending entries, bounce the turn back with the Todo Closure
   * directive (pendingTodoCloseNudge → the next state block). Blocked/
   * completed/skipped entries never fire the gate (user ruling: blocked = a
   * legitimate close — the list says what it waits on); max_tokens has its own
   * continuation path. Progress-gated re-arm: the FIRST open-ended close of
   * the turn fires even with zero tool rounds (「继续」answered in prose is
   * exactly the shape being fixed); after a bounce only NEW tool work re-arms
   * it — a bounce that produced no tool rounds is 说而不做 and the turn
   * closes. The outer bound is the loop budget (awaiting_extension), not a
   * per-turn quota.
   */
  nudgeTodoIfUnsettled = (stopReason: string | null): boolean => {
    if (stopReason === 'max_tokens') return false
    if (this.isCancelled) return false
    const plan = this.planManager.plan
    if (!plan || (plan.mode ?? 'delegated') !== 'direct' || plan.completed) return false
    const open = plan.nodes.filter((n) => n.status === 'pending')
    if (open.length === 0) return false
    // The 说而不做 bound: no new tool rounds since the last bounce → close.
    if (this.toolRoundsThisTurn <= this.todoNudgeAtRounds) return false
    this.todoNudgeAtRounds = this.toolRoundsThisTurn
    this.pendingTodoCloseNudge = true
    console.log(`[AgentEngine] todo list still open (${open.map((n) => n.id).join(', ')}) — re-issuing the turn for closure`)
    this.agentStatus = {
      status: 'retrying',
      message: `任务清单仍有未完成条目（${open.map((n) => n.id).join('、')}），正在要求模型收口…`,
      attempt: 1,
      maxRetries: 1,
      delay: 0
    }
    this.notify()
    setTimeout(() => { this.continueLoopDetached('todo-nudge') }, 0)
    return true
  }

  // stopReason dispatch delegation (ExecutionFlow, split 8)
  async handleToolUseResponse(toolUses: ToolUseBlock[]): Promise<void> { return this.executionFlow.handleToolUseResponse(toolUses) }
  async handleMaxTokensResponse(toolUses: ToolUseBlock[]): Promise<void> { return this.executionFlow.handleMaxTokensResponse(toolUses) }
  handleEndTurnResponse(stopReason: string | null): void { this.executionFlow.handleEndTurnResponse(stopReason) }

  /** @internal - driven by SpawnManager for spawned engines */
  continueLoop = async (): Promise<void> => {
    const opts = this.opts
    // A cancelled engine must not be revived by a LATE tool result (a slow MCP
    // call or shell exit landing after stopExecution/pauseExecution):
    // addToolResult calls back into here when its pending set empties, and
    // without this guard one straggler re-issues an LLM request after the user
    // pressed stop. Explicit resumes (resumeExecution / retryLastTurn) reset
    // isCancelled first, so they pass.
    if (this.isCancelled) return
    // Reentrancy guard (2026-10-24 harness review): a request — or its build
    // phase — already in flight means a second continueLoop would run a
    // concurrent stream over the SAME currentAssistantBlocks / streamingBlocks /
    // currentRequestId: interleaved garbage and double loop-count burn (the
    // sub-agent ask_user fail-fast shape was the first proven trigger). Every
    // sanctioned path either waits out the drain (addToolResult's tail) or
    // aborts the old request first (steer / retry / prepareTurn), so a hit here
    // is a bug in some new path — log it loudly and drop the re-entry rather
    // than corrupt the stream state.
    if (this.currentRequestId != null || this.prepareLoopInProgress) {
      console.error('[AgentEngine] continueLoop suppressed: a request is already in flight (loop re-entry)')
      return
    }
    if (!opts.apiKey) {
      this.agentStatus = { status: 'error', error: 'API key not configured' }
      this.notify()
      return
    }

    // Reconcile orphaned tool_use blocks (interrupted tool executions) before
    // EVERY request. resumeExecution / stream-idle retry / sub-agent loops jump
    // straight here, bypassing startLoop's reconciliation. Without this, a
    // sleep/resume interrupt leaves an unpaired assistant tool_calls message
    // that OpenAI rejects with "insufficient tool messages following tool_calls".
    opts.adapter.reconcileMessages?.(this.messages)

    this.loopCount += 1
    if (this.loopCount > this.maxLoopCount) {
      if (this.isSpawnedSubAgent) {
        // A spawned expert that reaches its own loop limit errors out and
        // SETTLES its completion (PLAN-parallel-experts T8, L12). The silent
        // `+50` renewal was the main agent's self-extend semantics; on an
        // unattended expert it means a stuck one burns tokens forever, the
        // parent's `await spawnBatch` never returns, and — with the FIFO slot
        // queue — one never-ending expert wedges the whole session's queue.
        this.agentStatus = { status: 'error', error: `Sub-agent reached its loop limit (${this.maxLoopCount} rounds) without completing the task.` }
        this.notify()
        this.resolveCompletionIfSpawned('error')
        return
      }
      this.agentStatus = { status: 'awaiting_extension', currentCount: this.loopCount - 1, limit: this.maxLoopCount }
      this.notify()
      return
    }

    this.requestStartTime = performance.now()
    // 工具执行期缓冲的转向在这里上线（PLAN-mid-stream-steer M2）：所有「下一轮
    // 请求」路径（工具批结束、审批放行、ask 恢复、重试链、resume、extendLoop）
    // 都汇聚到本函数，且 prepareLoopRequest 的装配实时读 live tail——追加即上线、
    // 前缀缓存不破。放在循环帽检查之后：帽已满时缓冲原样留给 extendLoop/resume。
    this.drainPendingSteers()
    // The build phase is watchdog-visible in-flight work: prepareLoopRequest's
    // compaction can await the history-summary LLM call, which retries through
    // the main transport (20 attempts) while currentRequestId is still null.
    // Cleared inline after the build AND in finally (a build throw must still
    // reach the catch below as an error settle, not an invisible escape).
    this.prepareLoopInProgress = true
    try {
      const req = await this.prepareLoopRequest(opts)
      this.prepareLoopInProgress = false
      await this.runLlmStream(opts, req)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error'
      console.error('[AgentEngine] loop request failed:', message)
      // 错误关闭也是结算类停止（2026-11-18）：回合就此关死（retryLastTurn 是
      // 同一转写上的新循环，模型重标一次成本极低），NOW-marker 不许在错误终态
      // 上继续转（见 PlanManager.clearCurrentMarker）。
      this.planManager.clearCurrentMarker()
      this.agentStatus = { status: 'error', error: message }
      this.notify()
      safeInvokeObserver(opts.hooks?.afterLlmCall, { messages: this.messages, stopReason: null, status: { status: 'error', error: message } }, 'afterLlmCall')
      safeInvokeObserver(opts.hooks?.afterSession, { messages: this.messages, status: { status: 'error', error: message } }, 'afterSession')
      this.resolveCompletionIfSpawned('error')
    } finally {
      this.prepareLoopInProgress = false
    }
  }

  /** Detached (fire-and-forget) continuation for batch tails. continueLoop's
   *  REQUEST path has its own try/catch, but a rejection in the PRE-build
   *  segment (drainPendingSteers, a guard throw) escapes as an unhandled
   *  rejection: the engine freezes with no flags set — no request, no pending
   *  tool, no progress — and only the 10-min watchdog ever notices
   *  (conv_20261227 sub_…l8ad7zi: frozen right after a script result; the
   *  renderer console that would have carried any clue was cap-blind that
   *  window). A tail continuation must therefore be LOUD: log through the
   *  uncapped diagnostic sink and settle the spawn as an error so the parent's
   *  wave moves on instead of parking forever. */
  continueLoopDetached = (where: string): void => {
    // Promise.resolve(...): the wrapper must be immune to what continueLoop
    // returns — a stub (or a future refactor) returning undefined must degrade
    // to "nothing to catch", never explode inside the wrapper itself.
    Promise.resolve(this.continueLoop()).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[AgentEngine] continueLoop(${where}) rejected:`, message)
      try {
        getHost().logDiagnostic?.('LoopContinuation', `conv=${this.opts.conversationId} where=${where} error=${message}`)
      } catch { /* no host installed (bare engine in tests) — the console line stands */ }
      this.agentStatus = { status: 'error', error: `内部续跑失败（${where}）：${message}` }
      this.notify()
      if (this.isSpawnedSubAgent) this.resolveCompletionIfSpawned('error')
    })
  }

  // ── Image data fill (PLAN-0.5.3 二) ────────────────────────────────────
  // ImageBlocks persist as path+mediaType only (`data` never reaches disk or
  // the DB), so EVERY request must re-fill the base64 before the adapter
  // serializes. Runs on the request copy — the returned array shares nothing
  // with engine state for messages it touched (a fresh wrapper per touched
  // message), so filled data never leaks into this.messages or the frozen
  // epoch base. Per-path cache keeps repeat turns at one Map lookup; a file
  // that disappeared (tmp sweep, user cleanup) degrades to a text marker the
  // model can still act on.
  private imageDataCache = new Map<string, { mediaType: ImageBlock['mediaType']; base64: string }>()

  private ensureImageData = async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
    const visionOff = this.opts.vision === false
    // vision:false 只挡当轮暂存是不够的：会话可能在支持图片的模型下聊过图，
    // 之后被 setSessionProfile 切到 vision:false 的模型——历史 ImageBlock 与
    // tool_result 截图仍会随请求上线。这里统一降级为路径文本（截图剥离并
    // 注明），模型仍可走 ocr；只改请求副本，this.messages 一字不动。
    const needsWork = (m: AgentMessage): boolean =>
      m.contentBlocks.some(
        (b) =>
          (b.type === 'image' && (visionOff || !b.data)) ||
          (visionOff && b.type === 'tool_result' && !!b.imageData),
      )
    if (!messages.some(needsWork)) return messages
    return Promise.all(
      messages.map(async (m) => {
        if (!needsWork(m)) return m
        const blocks: ContentBlock[] = await Promise.all(
          m.contentBlocks.map(async (b): Promise<ContentBlock> => {
            if (visionOff) {
              if (b.type === 'image') return { type: 'text' as const, text: imagePlaceholderOf(b.path) }
              if (b.type === 'tool_result' && b.imageData) {
                const note = b.content ? '\n[screenshot omitted: vision disabled]' : '[screenshot omitted: vision disabled]'
                return { ...b, imageData: undefined, content: `${b.content}${note}` }
              }
            }
            if (b.type !== 'image' || b.data) return b
            const cached = this.imageDataCache.get(b.path)
            if (cached) return { ...b, mediaType: cached.mediaType, data: cached.base64 }
            const res = await getHost().prepareImageForModel(b.path).catch(() => null)
            if (res?.success && res.base64) {
              const mediaType = (res.mediaType as ImageBlock['mediaType']) || b.mediaType
              this.imageDataCache.set(b.path, { mediaType, base64: res.base64 })
              if (this.imageDataCache.size > 40) {
                const oldest = this.imageDataCache.keys().next().value
                if (oldest !== undefined) this.imageDataCache.delete(oldest)
              }
              return { ...b, mediaType, data: res.base64 }
            }
            console.warn(`[AgentEngine] image unavailable to the model: ${b.path}${res?.error ? ` (${res.error})` : ''}`)
            return { type: 'text' as const, text: `[image unavailable: ${b.path}]` }
          }),
        )
        return { ...m, contentBlocks: blocks }
      }),
    )
  }

  /**
   * Build the loop's LLM request: system prompt, tool schemas, compaction
   * pipeline and hook processing. Returns transport-ready request parts.
   */
  /** fixedOverhead = system prompt + tool schemas + the leading session-context
   *  block + this request's state block, in the wire's token units. The first
   *  three are byte-stable across a turn's tool-loop iterations, so they are
   *  re-priced only when the prompt bytes, the enabled set (names + description
   *  lengths are the change signal; a gated tool activation or sub-agent
   *  narrowing moves names) or the standing context actually change. The state
   *  block is priced fresh every time — that is the one section this function
   *  is named for. */
  private fixedOverheadOf(
    systemPrompt: string,
    enabledTools: Array<{ name: string; description?: string }>,
    stateBlock: string | null,
    sessionContext: string | null,
  ): number {
    const toolsSig = enabledTools.map((t) => `${t.name}:${t.description?.length ?? 0}`).join('\u0000')
    const contextKey = sessionContext ?? ''
    let base: number
    const cache = this.fixedOverheadCache
    if (cache && cache.prompt === systemPrompt && cache.toolsSig === toolsSig && cache.sessionContext === contextKey) {
      base = cache.tokens
    } else {
      base = estimateTokens(systemPrompt) + estimateTokens(JSON.stringify(enabledTools)) + estimateTokens(contextKey)
      this.fixedOverheadCache = { prompt: systemPrompt, toolsSig, sessionContext: contextKey, tokens: base }
    }
    return base + (stateBlock ? estimateTokens(stateBlock) : 0)
  }

  private prepareLoopRequest = async (opts: AgentEngineOptions): Promise<{
    apiUrl: string
    headers: Record<string, string>
    resolvedBody: unknown
  }> => {
    const toolManager = opts.toolManager

    // ── Tools (before the prompt: the protocols section is built from the SAME
    // final toolset that ships as schemas, so the prompt never describes a tool
    // the request does not carry) ──────────────────────────────────────────
    const fixedPrefix = opts.fixedPrefix ?? this.opts.fixedPrefix
    const enabledTools = fixedPrefix ? fixedPrefix.tools : await collectEnabledTools(this, toolManager)
    const toolProtocols = fixedPrefix ? undefined : buildToolProtocols(enabledTools)

    // ── Build the prompt: invariant core + per-turn state ─────────
    // The split is a prefix-cache contract, not a formatting choice. DeepSeek
    // matches a prompt prefix from token 0 and renders `system → tools →
    // messages`, so the system prompt sits in front of the tool schemas AND the
    // whole conversation: one volatile byte there (a timestamp, a memory, git
    // status) re-bills everything behind it. The core therefore carries only
    // invariants, and every value that moves per turn rides `stateBlock`, which
    // is sent as the FINAL message — the one position where a change costs only
    // itself. Measured on deepseek-flash: marking a tool description drops the
    // hit from 1280 to 384; marking the system message drops it to 0.
    // The early-stop guard's continuation directive rides THIS request's state
    // block (final message — never persisted, never rendered) and is consumed
    // by the build: a stream-idle retry of the nudge round rebuilds without it.
    // The todo closure gate shares the same one-shot channel with its own
    // section ('todoClose'); the guard wins the slot when both armed in one
    // drain (at most one overlap request per turn — same tradeoff as the
    // summon nudge).
    const continuationNudge: boolean | 'todoClose' = this.pendingEarlyStopNudge
      ? true
      : this.pendingTodoCloseNudge ? 'todoClose' : false
    this.pendingEarlyStopNudge = false
    this.pendingTodoCloseNudge = false
    // Background-exit notices (2026-10-28 后台任务唤醒): drained into THIS
    // request's state block and cleared on build — one-shot wake-up, the
    // pointer names exec_logs as the recovery channel if the model misses it.
    // A build failure loses the notice (degrades to exec_logs polling — the
    // pre-feature status quo); the log tail is never the source of truth here.
    const isSubagentRoleEarly = opts.sessionRole === 'subagent' || this.opts.sessionRole === 'subagent'
    if (!isSubagentRoleEarly) await this.loadBackgroundLedger()
    const backgroundNotices = this.backgroundNotices.length > 0
      ? this.backgroundNotices.map((n) => ({ ...n }))
      : undefined
    // Still-RUNNING background tasks (PLAN-background-tasks E #3): the ledger
    // name rides the same per-turn volatile channel as the finished notices —
    // the model's pid memory is lossy by design (compaction/restart), so the
    // live set re-renders EVERY turn while anything runs. Source the live set
    // from main's ownership table (execList) as well: script-launched and
    // pre-restart tasks never pass through the engine's backgroundCommands
    // map, so the old engine-local view silently hid them.
    const runningMap = new Map<number, { pid: number; name: string; startedAt?: number }>()
    const isSubagent = opts.sessionRole === 'subagent' || (this.opts.sessionRole === 'subagent')
    try {
      const host = getHost() as unknown as { execList?: () => Promise<Array<{ pid: number; name: string; startedAt?: number; alive: boolean }>> }
      if (!isSubagent && typeof host.execList === 'function') {
        const listed = await host.execList()
        if (Array.isArray(listed)) {
          for (const row of listed) {
            if (!row.alive) continue
            runningMap.set(row.pid, {
              pid: row.pid,
              name: this.backgroundCommands.get(row.pid) ?? row.name,
              startedAt: row.startedAt,
            })
          }
        }
      }
    } catch { /* old host without execList — fall back to the engine ledger below */ }
    const engineOnlyEntries = isSubagent ? [] : [...this.backgroundCommands.entries()].filter(([pid]) => !runningMap.has(pid))
    if (engineOnlyEntries.length > 0) {
      const checked = await Promise.all(engineOnlyEntries.map(async ([pid, name]) => ({ pid, name, alive: await getHost().execAlive(pid) })))
      for (const t of checked) {
        if (t.alive) runningMap.set(t.pid, { pid: t.pid, name: t.name })
      }
    }
    const agentRunning = isSubagent ? [] : [...this.backgroundAgentTasks.values()]
      .filter((t) => t.status === 'queued' || t.status === 'running')
      .map((t) => ({
        kind: 'agent' as const,
        id: t.id,
        ...(t.subConversationId ? { agentId: t.subConversationId } : {}),
        taskKind: t.kind,
        title: t.title,
        status: t.status,
        startedAt: Date.parse(t.createdAt) || Date.now(),
        progress: typeof t.result?.progress === 'string' ? t.result.progress : undefined,
      }))
    const runningBackgroundTasks = runningMap.size > 0 || agentRunning.length > 0
      ? [...runningMap.values(), ...agentRunning]
      : undefined
    const spResult = await buildSystemPrompt({
      opts,
      spawnSystemPrompt: isSubagent ? undefined : this.spawnSystemPrompt,
      spawnSystemPromptAppendix: isSubagent ? undefined : this.spawnSystemPromptAppendix,
      messages: this.messages,
      plan: this.planManager.plan,
      forcedSkills: isSubagent ? null : this.opts.forcedSkills ?? null,
      toolProtocols,
      continuationNudge,
      backgroundNotices: isSubagent ? undefined : backgroundNotices,
      runningBackgroundTasks: isSubagent ? undefined : runningBackgroundTasks,
      handoffNotice: isSubagent ? undefined : this.extensionHandoffNotice || undefined,
      scriptSteerNote: isSubagent ? undefined : this.pendingScriptSteerNote ?? undefined,
      fixedSystemPrompt: fixedPrefix?.systemPrompt,
      fixedSessionContext: fixedPrefix ? fixedPrefix.sessionContext : (opts.sessionContextOverride !== undefined ? opts.sessionContextOverride : undefined),
    })
    if (backgroundNotices) this.backgroundNotices = []
    // 一次性小结随 build 消费（continuationNudge 同款取舍：本回合的流层重试
    // 重建时不再携带）。
    this.pendingScriptSteerNote = null
    const systemPrompt = spResult.systemPrompt
    // The state block's MESSAGE is per-turn context, not history: it must never
    // be summarized, truncated or moved off the end. fixedOverhead prices the
    // pass-1 text. Never persisted, never rendered (state-block contract).

    // ── Persist tool_results for tool_result_search ──────────────
    if (this.opts.conversationId) {
      await persistUnsavedToolResults(this)
    }

    // The zero-loss wire normalizations (image data out of tool_results, todo
    // pair elision, stale thinking-only turn removal, tool_result adjacency)
    // moved into `ContextCompactor.structuralWedge` at the epoch seam: they are
    // applied once per new base AND to the live tail at every assembly, so the
    // wire shape stays legal without this build touching the base's bytes.
    // Nothing here may re-shape the copy — a per-request transform IS a head
    // move, and head moves are the one cost the epoch design exists to amortize.
    // ── Epoch copy (PLAN-compaction-epoch) ──────────────────────────────
    // `assembleCopy()` is the frozen base plus the live tail, with the
    // structural wedge (images, thinking-only turns, todo pairs, tool_result
    // adjacency) applied at the seam. Below the trigger line the copy ships
    // byte-identical to the previous request — same base object, same tail —
    // so the provider's cached prefix survives untouched. That is the whole
    // mechanism: no per-request strip/nano/light/hard gates to churn the head.
    //
    // Fixed overhead the char heuristic never sees: system prompt + tool
    // schemas. Every price below carries it, so the lines, the cut depths and
    // the request log all speak the wire's units.
    const fixedOverhead = this.fixedOverheadOf(systemPrompt, enabledTools, spResult.stateBlock, spResult.sessionContext)
    // The compactor's off-request cuts (prewarm / /compact) must price in
    // these units or their base diverges from what the next build ships —
    // see lastRequestOverhead.
    this.compactor.lastRequestOverhead = fixedOverhead
    // The trigger line T = y − ask − 5K (engine/window-budget.ts). `y` comes
    // from `opts`, not `this.opts`: this build's own copy may carry a re-aimed
    // window (stream-runner lowers contextLength to what the provider reports).
    const totalWindow = opts.contextLength || 128_000
    const line = fitLineOf(totalWindow, opts.maxTokens)
    // The landing every cut aims at (PLAN-compaction-bands D3). Never above the
    // trigger: on a tiny window ask + pad can push T below the floor, and a
    // landing above the trigger would re-cut on every request.
    const floor = Math.min(line, floorLineOf(totalWindow))
    // A prewarm in flight is about to freeze a base (review0924 M2's rule,
    // restated structurally): wait it out BEFORE assembling, or this build
    // prices a copy that is already obsolete, then cuts a second time and pays
    // two summarization calls for one head move.
    await this.compactor.awaitPrewarm()
    // Publish the CURRENT build's floor for the ring's nano projection. Every
    // request — cut or not — so a moved floor reaches the display. The
    // projection targets the FLOOR rather than T: the floor is where nano
    // actually stops under the one-landing design (T only decides when a cut
    // happens), and projecting shallower would over-read occupancy between cuts.
    this.epochTarget = floor
    const apiMessages = this.compactor.assembleCopy()
    // Price the copy the next request would ship. No growth curve to book: the
    // floor is a closed form on `y`.
    const price = this.compactor.priceRequest(apiMessages, fixedOverhead)
    const summaryBefore = this.compactor.getHistorySummary()

    // Three force sources, resolved into ONE directed cut (D8):
    //   · provider overflow — recast the base under the provider's own number
    //     (first line of defence; the per-request emergency follows only if
    //     the recast can't move anything, see below);
    //   · /compact — the user asked: land at the floor (no separate trigger);
    //   · the passive predicate — `price > T` → the floor-landing cut.
    // The manual flag is one-shot for THIS copy: prewarm already materialized
    // its base, so the flag only re-aims one build when that materialization
    // failed (or raced the build).
    const manualForce = this.manualCompactActive
    this.manualCompactActive = false
    const overflowLimit = this.contextOverflowLimit
    let cutTarget: number | null = null
    if (overflowLimit != null) cutTarget = overflowLimit
    else if (manualForce) cutTarget = floor
    else if (price > line) cutTarget = floor

    let pipelineMessages = apiMessages
    let cut: DirectCutResult | null = null
    if (cutTarget != null) {
      // The trigger decides WHEN, the floor decides HOW FAR. Passive cuts
      // answer T (a copy below it has nothing to do); manual/overflow cut
      // against their own target — the user asked, or the provider already
      // rejected.
      const source = overflowLimit != null ? 'overflow' : manualForce ? 'manual' : 'passive'
      cut = await this.compactor.directCut(cutTarget, {
        allowHard: true,
        overhead: fixedOverhead,
        copy: apiMessages,
        source,
        ...(overflowLimit == null && !manualForce ? { triggerTokens: line } : {}),
      })
      if (cut.cut) pipelineMessages = cut.messages
    }
    // The recast left the copy above the provider's own number (nothing
    // droppable, or the calibration under-reads): exactly the case D12 keeps
    // emergencyTruncate for. The test is the PRICE, not `cut.cut` — a cut that
    // materialized without moving anything (hard off, or hard's floors hit)
    // must not swallow the backstop, and a copy that already prices under the
    // limit needs no backstop at all. Per-request only (it is NOT the base):
    // the next build re-prices from the frozen copy and the flag stays set
    // until a request is accepted.
    let emergencyChanged = false
    const afterRecast = cut?.cut ? cut.priceAfter : price
    if (overflowLimit != null && afterRecast > overflowLimit) {
      const before = pipelineMessages
      pipelineMessages = this.compactor.emergencyTruncate(pipelineMessages, overflowLimit, fixedOverhead)
      emergencyChanged = pipelineMessages !== before
      if (emergencyChanged) {
        console.log(`[AgentEngine] emergencyTruncate (provider limit ${overflowLimit}): ${before.length} → ${pipelineMessages.length} messages`)
      }
    }
    // ── One line per request: the predicate's verdict and the cut's depth ──
    // `price/line/ask/overshoot/deep` is everything needed to reconstruct why
    // this request did or did not move its head; without it the only way to see
    // the rhythm is a post-hoc DB query on cached_tokens. `ask` and `overshoot`
    // are printed because they are the two terms the trigger decision is made
    // of (so is the fixed 5K pad, which the formula already folded into `line`).
    const overshoot = Math.round(price - line)
    console.log(
      `[AgentEngine] fit price=${Math.round(price)} line=${Math.round(line)} floor=${Math.round(floor)} ` +
      `y=${totalWindow} ask=${outputAsk(opts.maxTokens)} ` +
      `overshoot=${overshoot} ` +
      `deep=${cut?.cut ? (cut.deep ? 'yes' : 'no') : '-'} ` +
      `cut=${cut?.cut ? 'yes' : 'no'}${manualForce ? '(manual)' : overflowLimit != null ? '(overflow)' : ''} ` +
      `target=${Math.round(cutTarget ?? floor)} → ${Math.round(this.compactor.priceFullCopy(pipelineMessages, fixedOverhead))}` +
      (cut?.cut ? ` [${cut.strategies.join('+')}]` : ''),
    )
    const finalMessages = pipelineMessages
    // PrefixSnapshot (M1): shallow refs only — no serialization/hash/deep copy
    // on the request hot path. Fork reads it once at dispatch time.
    const prefixRoot = opts.sessionRootId || opts.conversationId || 'session'
    const snapshotId = ++this.prefixSnapshotSeq
    const prefixOwner = opts.conversationId || prefixRoot
    this.prefixSnapshot = {
      snapshotId,
      prefixRoot,
      prefixKey: `${prefixRoot}:${prefixOwner}:${snapshotId}`,
      systemPrompt,
      tools: enabledTools,
      sessionContext: spResult.sessionContext,
      finalMessages,
    }

    // ── Compaction event: the pass is otherwise invisible ──
    // A cut names its own steps (DirectCutResult.strategies), so there is no
    // per-layer reference sniffing left to do: either this request cut its base
    // (and the steps say how deep it went) or it shipped the previous bytes
    // untouched. `emergency` stays separate — it is the per-request backstop
    // that did NOT become the base (D8), so it can never appear optimistic.
    // The summary rides `cut.strategies` ('summary'), and the mirror still
    // gets the text only when it changed (summaryChanged below).
    const compactStrategies: string[] = []
    if (emergencyChanged) compactStrategies.push('emergency')
    if (cut?.cut) compactStrategies.push(...cut.strategies)

    // ── Refill breaker (PLAN-context-zcode-benchmarks P1 / epoch D9) ──
    // Runs on EVERY request build (the un-trip path needs it even when nothing
    // was cut): a NEW BASE materializing within REFILL_TOOL_TURN_THRESHOLD tool
    // rounds of the previous one is a refill; REFILL_BREAKER_LIMIT in a row
    // suspends summary absorption until the rhythm normalizes. Under one
    // decision point the cut IS the signal — nothing else can move the head —
    // and an emergency pass is the reactive backstop (it does not materialize a
    // base), so it re-bases the clock without counting as a refill.
    const roundsAtEntry = this.compactTracking.toolRoundsSinceDrop
    const refill = evaluateRefillBreaker(
      this.compactTracking,
      roundsAtEntry,
      cut?.cut === true,
      // An emergency-only pass isn't a refill signal, but its drops still
      // re-base the round clock (see evaluateRefillBreaker).
      cut?.cut === true || emergencyChanged,
    )
    if (refill.transitionedToSuspended) {
      console.warn(
        `[AgentEngine] refill breaker tripped (${this.compactTracking.consecutiveRefills} consecutive refills): the copy refilled within ` +
        `<${REFILL_TOOL_TURN_THRESHOLD} tool rounds of each compaction — a file or tool output is likely too large. ` +
        `Summary absorption suspended until the rhythm normalizes; directed cuts keep running.`
      )
      this.emitCompaction({
        ts: Date.now(),
        source: 'request',
        strategies: ['refill_breaker'],
        droppedMessages: 0,
        replayedUserMessages: 0,
        tokensBefore: this.compactor.priceFullCopy(apiMessages, fixedOverhead),
        tokensAfter: this.compactor.priceFullCopy(finalMessages, fixedOverhead),
      })
    }
    if (compactStrategies.length > 0) {
      const summaryAfter = this.compactor.getHistorySummary()
      const summaryChanged =
        !!summaryAfter && (!summaryBefore ||
          summaryAfter.firstKeptId !== summaryBefore.firstKeptId ||
          summaryAfter.text !== summaryBefore.text)
      const event: CompactionEvent = {
        ts: Date.now(),
        source: 'request',
        strategies: compactStrategies,
        droppedMessages: apiMessages.length - finalMessages.length,
        replayedUserMessages: this.compactor.lastInjectReplayCount,
        tokensBefore: this.compactor.priceFullCopy(apiMessages, fixedOverhead),
        tokensAfter: this.compactor.priceFullCopy(finalMessages, fixedOverhead),
        // D14 observation — the cut's own ladder price and composition. Absent
        // when only the emergency pass ran (no directCut), never faked.
        ...(cut?.cut ? {
          tokensPostCut: cut.tokensPostCut,
          willRetriggerNextTurn: cut.willRetriggerNextTurn,
          keptMessages: cut.keptMessages,
          summarizedMessages: cut.summarizedMessages,
          bands: cut.bands,
        } : {}),
        summary: summaryChanged ? summaryAfter : undefined,
      }
      this.emitCompaction(event)
    }

    // The state block is appended AFTER compaction: it is per-turn context, not
    // history — it must never be summarized, truncated or moved off the end.
    // The session-context block is prepended at the same point, for the same
    // reason: standing project/workspace context is not history either, and a
    // compaction summary must never swallow it. Keeping it at the leading wire
    // position (not the system prompt) is what leaves `system + tools`
    // byte-identical across workspaces; keeping it stable across turns lets
    // the provider cache it with the history after the first request.
    // 这一版请求的**输入**价（校准后的 wire 单位；fixedOverhead 已含会话上下文与状态块）。
    // 校准回路也吃它：下次 usage 上报时 wire / raw 就是分词系数。
    const requestPrice = this.compactor.priceFullCopy(finalMessages, fixedOverhead)
    // The RAW copy price feeds the calibration loop: when this request's usage
    // report lands, wire / raw is the tokenizer factor the next price applies
    // (compactor.copyTokens). Unconditional — it no longer rides a prompt swap.
    this.lastBuildCopyEstimate = copyTokensOf(finalMessages, fixedOverhead)
    const stateBlockText: string | null = spResult.stateBlock
    const stateBlock: AgentMessage | null = stateBlockText !== null
      ? {
          id: generateMsgId(),
          role: 'user',
          contentBlocks: [{ type: 'text', text: stateBlockText }],
          createdAt: new Date().toISOString(),
        }
      : null
    const sessionContextText: string | null = spResult.sessionContext
    const sessionContext: AgentMessage | null = sessionContextText !== null
      ? {
          id: generateMsgId(),
          role: 'user',
          contentBlocks: [{ type: 'text', text: sessionContextText }],
          createdAt: new Date().toISOString(),
        }
      : null
    const requestMessages: AgentMessage[] = [
      ...(sessionContext ? [sessionContext] : []),
      ...finalMessages,
      ...(stateBlock ? [stateBlock] : []),
    ]
    // 图片 data 补齐在 buildRequest 之前（PLAN-0.5.3 二）：计价按固定值走，
    // 与 data 无关；补齐只作用于发出去的这份副本。
    const wireMessages = await this.ensureImageData(requestMessages)

    const { url: apiUrl, headers, body } = opts.adapter.buildRequest(opts.baseURL, opts.apiKey ?? '', {
      model: opts.model,
      // 思考余量（×1.5）与「不能超过窗口」的钳制都在 wireMaxTokens 里：provider
      // 校验的是 `input + max_tokens ≤ 窗口`，用的是这个字段的值，与实际输出多长
      // 无关 —— 所以它必须按本版请求的真实输入价钳住，否则小窗口配置（如
      // 50K/32K）会把每条请求都打成 400。宽窗口下它等于改动前那个不加钳的算式。
      maxTokens: wireMaxTokens(opts.maxTokens, opts.contextLength || 128_000, requestPrice),
      messages: wireMessages,
      tools: enabledTools,
      systemPrompt,
      // Anthropic path only: undefined = default-on breakpoints, false = the
      // provider-level escape hatch. OpenAI adapters ignore the field.
      promptCache: opts.promptCache,
      // Anthropic path only: the state block is request-scoped (appended above,
      // never persisted) — the sliding tail breakpoint moves back to the last
      // persisted message so the next turn can actually hit the chain written
      // here. OpenAI adapters ignore the field.
      transientTailMessage: stateBlock !== null,
      // PLAN-lazy-tool-call (C6): lazy-tool history replays as the `call`
      // wrapper the model wrote. The set is the session's candidate names —
      // rebuilt every request, so a tool that just turned lazy (or left the
      // whitelist) is re-wrapped from this request on.
      lazyToolNames: this.lazyCandidates ? new Set(this.lazyCandidates.byName.keys()) : undefined,
      stream: true
    })

    // Log request payload for debugging (full detail for spawned sub-agents).
    // DEV-gated: see DEBUG_REQUEST_LOGS — this is per tool-loop iteration.
    if (DEBUG_REQUEST_LOGS) {
      if (this.isSpawnedSubAgent) {
        console.log('=== [SpawnedAgent] FULL SYSTEM PROMPT ===')
        console.log(systemPrompt)
        console.log('=== [SpawnedAgent] API MESSAGES ===')
        console.log(JSON.stringify(apiMessages, null, 2))
        console.log('=== [SpawnedAgent] TOOLS ===')
        console.log(enabledTools.map(t => t.name))
      }
      // Summary only — the full payload is dumped from the main process (see
      // `main/llm/request-dump.ts`), which has the post-hook bytes and a disk
      // to write them to. `prefix` is the fingerprint of what precedes the
      // conversation: two turns with the same one share a cacheable prefix.
      console.log('[LLM Request] model:', opts.model, 'messages:', requestMessages.length, 'tools:', enabledTools?.length ?? 0, 'sysPromptLen:', systemPrompt?.length ?? 0, 'prefix:', prefixFingerprint(systemPrompt, enabledTools), 'stateLen:', spResult.stateBlock?.length ?? 0, 'bodyLen:', JSON.stringify(body).length)
    }

    const controller = new AbortController()
    this.abortController = controller
    this.isCancelled = false

    this.currentAssistantBlocks = []
    this.streamingBlocks = []
    this.toolUseBlocks = []
    this.jsonAccumulators = new Map()
    this.agentStatus = { status: 'streaming' }
    this.notify()

//    console.log('[AgentEngine] POST', apiUrl, { model: opts.model, max_tokens: opts.maxTokens, msgCount: this.messages.length, tools: enabledTools.map(t => t.name), provider: opts.adapter.provider })

    // beforeLlmCall hook: inherited by sub-agents too (PLAN-subagent-unification
    // risk 2 — the hook may rewrite the request; running it on both sides keeps
    // post-hook prefix bytes consistent). Only derived prompt overrides skip it.
    let resolvedBody = body
    if (!this.spawnSystemPrompt) {
      const beforeLlmCallCtx = await safeInvoke(opts.hooks?.beforeLlmCall, { body, messages: this.messages }, 'beforeLlmCall')
      resolvedBody = beforeLlmCallCtx.body
    }

    return { apiUrl, headers, resolvedBody }
  }

  // ── Tool building ────────────────────────────────────────────────────

  // ── Public methods ──────────────────────────────────────────────────

  cancelLoop = (): void => {
    // The stop button (agentSessionCancel 落点：composer 的 ⏹、工具台/托管会话/
    // 插件侧的停止，以及 reset/loadConversation 的内部调用)——**冻结，不是结算**
    // （user ruling 2026-09-29 体验回滚：回到单停止钮；用户分不清暂停和终止该
    // 何时按）。中止在飞的请求/进程、整棵专家树一起冻结（递归 pauseExecution），
    // 回合停进 awaiting_continue，确认条的 继续执行/停止任务 接手。completion
    // 一律不结算、槽位仍被持有、排队者不排空——真正结算的是确认条的「停止任务」
    // （stopExecution）和「输入了新消息」（prepareTurn，引擎侧权威：桌面/插件/
    // 托管会话的新回合全部经过它）。
    this.executionFlow.pauseExecution()
  }

  /**
   * Mid-stream steering (PLAN-mid-stream-steer M1, B7 方案 A): redirect the
   * LIVE LLM stream with a new user instruction instead of stopping or
   * queueing. The abort seam is prepareTurn's own request-level one —
   * cancelledRequestIds + apiAbortStream — NOT pauseExecution: the stream-runner
   * catch walks its isCancel arm and returns without awaiting_continue, without
   * freezing the sub-agent tree, without settling spawn completions, without
   * touching the retry counters. What the round already said rides into the
   * transcript as an ordinary assistant message ("the model was halfway
   * through, the user cut in"); thinking blocks only with a COMPLETE signature
   * (an unsigned one would 400 the next Anthropic request); tool_use is dropped
   * wholesale — the steer re-asks, the aborted call never executes. The steer
   * CONSUMES a loop (continueLoop's loopCount++), so the 200 cap governs it
   * like any other round — steering is not a free renewal.
   *
   * Guard → abort → solidify → append are one synchronous block: no await, so
   * no IPC event (stream-done → onStreamComplete) can interleave and
   * double-append the round.
   */
  steer = async (text: string, images?: ImageBlock[]): Promise<SteerOutcome> => {
    const trimmed = (text ?? '').trim()
    const phase = this.agentStatus.status
    // 工具执行期 / 重试等待期的转向（PLAN-mid-stream-steer M2，2026-12-13；
    // 加速三刀 C 2027-01-01 起在飞前台命令不再等自然退出——见分支内注释）：
    // MCP/webfetch/browser/script 无 abort seam，维持自有超时自然结束；串行组
    // 里尚未跑到的工具照常跑。4K clip 与 gateTurnImages 与流中转向同源，入缓冲
    // 后由批尾提前到达的循环边界铸成 user 消息（drainPendingSteers）。返回
    // buffered 让 UI 提示「工具完成后生效」。
    if (phase === 'executing' || phase === 'retrying') {
      if (!trimmed) return { ok: false, reason: 'empty' }
      const queueClipped = trimmed.length > MAX_USER_INPUT_CHARS
        ? trimmed.slice(0, MAX_USER_INPUT_CHARS)
        : trimmed
      const queuedImages = this.gateTurnImages(images, 'steer')
      this.pendingSteers.push(queuedImages.length > 0
        ? { text: queueClipped, images: queuedImages }
        : { text: queueClipped })
      // steer-into-batch（加速三刀 C，2027-01-01）：在飞的前台命令不再拖到
      // 自然退出——kill → 转向文案结算（cleanup 的 kill→settle→unbind 次序
      // 照旧）。提前结算让 pendingToolIds 提前排干、批尾提前到达，continueLoop
      // 顶部的 drain 天然把转向注入下一轮（无需新续环通道）。重试链/串行组里
      // 尚未跑到的工具不受影响（isAutoExecuting 闸防双续环）。
      this.executionFlow.cleanup({
        outputMarker: '[interrupted by steering]',
        resultText: 'Command execution was interrupted by user steering — the new instruction follows.',
      })
      return { ok: true, buffered: true }
    }
    // Phase guard: any other non-streaming status keeps today's semantics —
    // awaiting_* has the composer disabled anyway, and a settled turn is a
    // normal send.
    if (phase !== 'streaming') {
      return { ok: false, reason: 'not_streaming', status: phase }
    }
    if (!trimmed) return { ok: false, reason: 'empty' }
    const requestId = this.currentRequestId
    if (!requestId) return { ok: false, reason: 'no_active_stream' }

    // 4K input cap backstop — the same clip prepareTurn applies to every
    // client's input; the steer text is a user message like any other.
    const clipped = trimmed.length > MAX_USER_INPUT_CHARS
      ? trimmed.slice(0, MAX_USER_INPUT_CHARS)
      : trimmed

    const solidBlocks: ContentBlock[] = []
    for (const b of this.currentAssistantBlocks) {
      if (!b) continue
      if (b.type === 'text' && b.text.trim()) solidBlocks.push(b)
      else if (b.type === 'thinking' && (b as { signature?: string }).signature) solidBlocks.push(b)
      else if (b.type === 'redacted_thinking') solidBlocks.push(b)
    }
    if (solidBlocks.length > 0) {
      this.messages = [...this.messages, {
        id: generateMsgId(),
        role: 'assistant',
        contentBlocks: solidBlocks,
        createdAt: new Date().toISOString()
      } satisfies AgentMessage]
    }

    this.cancelledRequestIds.add(requestId)
    try { this.abortController?.abort() } catch { /* already aborted */ }
    getHost().apiAbortStream(requestId)
    this.currentRequestId = null
    // Drop the in-flight canvas — the same reset shape the stream-runner's
    // idle-retry and overflow paths use before re-issuing.
    this.currentAssistantBlocks = []
    this.streamingBlocks = []
    this.jsonAccumulators = new Map()
    this.toolUseBlocks = []

    this.messages = [...this.messages, {
      id: generateMsgId(),
      role: 'user',
      // 转向也是一条真实用户消息：图片随行（2026-11-29 补遗憾——此前 steer
      // 只带文本，附件 chip 在 composer 里被 clear，图只活在用户的记忆里）。
      // 闸口与新回合发送共用 gateTurnImages（vision 门 + 张数帽同源）。
      contentBlocks: [
        { type: 'text', text: clipped },
        ...this.gateTurnImages(images, 'steer')
      ],
      createdAt: new Date().toISOString()
    } satisfies AgentMessage]
    // The steer opens a fresh sampling window (the same reset a new turn gets).
    this.thinkingOnlyRetries = 0
    this.agentStatus = { status: 'streaming' }
    this.notify()
    // continueLoop is not awaited: the IPC response is the outcome, the next
    // request is the turn's business. Its own catch settles failures.
    void this.continueLoop().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[AgentEngine] steer re-dispatch failed:', message)
      this.agentStatus = { status: 'error', error: message }
      this.notify()
    })
    return { ok: true }
  }

  clearError = (): void => {
    this.agentStatus = { status: 'idle' }
    this.notify()
  }

  /** 把缓冲的转向铸成 user 消息追加进转录（PLAN-mid-stream-steer M2）。
   *  连续 user 消息是合法形态（AnthropicAdapter 的相邻 user 合并注记已处理）。
   *  返回是否排过水——调用方据它决定要不要再进一轮 continueLoop。
   *  @internal */
  drainPendingSteers = (): boolean => {
    if (this.pendingSteers.length === 0) return false
    const queued = this.pendingSteers
    this.pendingSteers = []
    const now = new Date().toISOString()
    this.messages = [...this.messages, ...queued.map((s): AgentMessage => ({
      id: generateMsgId(),
      role: 'user',
      contentBlocks: [
        { type: 'text', text: s.text },
        ...(s.images ?? [])
      ],
      createdAt: now
    }))]
    this.notify()
    return true
  }

  // ── Tool execution lifecycle delegation (ExecutionFlow, split 4/5) ──
  private executionFlow = new ExecutionFlow(this)
  approveTool = async (toolUseId: string, alwaysAllow?: boolean): Promise<void> => this.executionFlow.approveTool(toolUseId, alwaysAllow)
  rejectTool = (toolUseId: string): void => this.executionFlow.rejectTool(toolUseId)
  killTool = (toolUseId: string): void => this.executionFlow.killTool(toolUseId)
  /** 运行中「转入后台」（PLAN-background-tasks A）：把一个在飞的前台 exec
   *  迁到 pid 键控后台通道。两个派发点都在前台注册表里登记——先查自动路径
   *  （execSkillCommand 的 span promise），再查审批放行路径（execution-flow
   *  的在飞标量）。都未命中 = 命令已结束或 id 未知，调用方 toast。 */
  promoteToolToBackground = (toolUseId: string): { ok: boolean; error?: string } => {
    if (promoteForegroundExec(toolUseId)) return { ok: true }
    if (this.executionFlow.promoteReleasedTool(toolUseId)) return { ok: true }
    return { ok: false, error: 'no running foreground command for this tool call' }
  }
  pauseExecution = (): void => this.executionFlow.pauseExecution()
  resumeExecution = (): void => this.executionFlow.resumeExecution()
  stopExecution = (): void => this.executionFlow.stopExecution()

  // Sub-agent delegation (SpawnManager, split 3/5)
  // NOTE: the parallel-expert slot is held by the DISPATCHER (executors/spawn-tool.ts
  // takes one and holds it across `waitForCompletion`), not here — calling this
  // directly would spawn an expert outside the session's three-slot budget.
  // `spawn-tool` is currently the only production caller.
  spawnSubAgent = (config: SpawnSubAgentConfig): Promise<SubAgentHandle> => this.spawnManager.spawnSubAgent(config)
  /** agentId 续聊的父侧路由（2026-10-28）：注册表在 spawn-manager 上。 */
  followUpSubAgent = (subConvId: string, task: string): SubAgentHandle | null =>
    this.spawnManager.followUpCompleted(this.resolveSubAgentAgentId(subConvId), task)
  /** 续聊的子侧入口：同一引擎带全部消息历史醒来——追加一条 user 追问消息，
   *  重置回合机器后继续循环（startSpawnLoop 的续用形：不重建消息、不重置
   *  spawn 身份；系统提示词原样保留，续聊与首轮同契约）。 */
  followUpRun = (userText: string): void => {
    this.loopCount = 0
    this.maxLoopCount = getLoopIterationLimit()
    this.isCancelled = false
    this.pendingToolIds = new Set()
    this.messages = [...this.messages, {
      id: `followup_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      role: 'user',
      contentBlocks: [{ type: 'text', text: userText }],
      createdAt: new Date().toISOString(),
    }]
    this.opts.adapter.reconcileMessages?.(this.messages)
    this.turnClock.start()
    this.continueLoopDetached('followUp')
  }
  startSpawnLoop = (config: SpawnSubAgentConfig): void => this.spawnManager.startSpawnLoop(config)
  resolveCompletionIfSpawned = (status: SubAgentResult['status']): void => this.spawnManager.resolveCompletionIfSpawned(status)

  /** Re-run the current turn after an error. this.messages already ends with the
   *  triggering user message (no assistant message was committed on failure), so a
   *  fresh continueLoop() re-issues the request without duplicating input. */
  retryLastTurn = async (): Promise<void> => {
    const opts = this.opts
    if (!opts.apiKey || this.messages.length === 0) return

    this.isCancelled = false
    this.pendingToolIds = new Set()
    this.streamIdleRetries = 0
    // The thinking-only error's hint says 「可直接重试」 — the retry must buy a
    // fresh sampling chance: the counter survives the error close (it is what
    // ended the turn) and continueLoop() bypasses prepareTurn's reset, so
    // without this the button re-errored on the first degenerate round
    // (review_20260929 中4).
    this.thinkingOnlyRetries = 0
    // Same shape for the overflow rescue: a manual retry earns one more
    // automatic truncation + re-issue. The forced cut itself stays armed via
    // contextOverflowLimit (cleared only by an accepted request).
    this.contextOverflowRetries = 0
    this.abortController?.abort()
    if (this.currentRequestId) {
      this.cancelledRequestIds.add(this.currentRequestId)
      getHost().apiAbortStream(this.currentRequestId)
      this.currentRequestId = null
    }
    this.currentAssistantBlocks = []
    this.streamingBlocks = []
    this.jsonAccumulators = new Map()
    this.toolUseBlocks = []
    // The retried turn gets its own clock: the failed attempt's time is not part
    // of the answer the user ends up reading. Started BEFORE the streaming
    // announcement — same gap rule as prepareTurn (turnMsOf skips an idle clock,
    // and the retry would sit indicator-less until the first delta).
    this.turnClock.start()
    this.agentStatus = { status: 'streaming' }
    this.notify()
    opts.adapter.reconcileMessages?.(this.messages)
    await this.continueLoop()
  }

  reset = (): void => {
    this.cancelLoop()
    this.stopExecution()
    this.messages = []
    // 新会话不背旧会话的转向（PLAN-mid-stream-steer M2）：缓冲属于开它的回合。
    this.pendingSteers = []
    this.loopCount = 0
    this.maxLoopCount = getLoopIterationLimit()
    this.isCancelled = false
    this.pendingToolIds = new Set()
    // A fresh conversation starts with a clean overflow re-aim (the shrunken
    // window belonged to the conversation that earned it) and a clean gated
    // scan watermark.
    this.contextWindowReaim = null
    // A fresh conversation also drops the /compact re-aim: its cut target was
    // computed for a history that no longer exists. The summary cache is
    // cleared with it — a reset leaves nothing for the next conversation's
    // inject to re-key against.
    this.manualCompactActive = false
    this.compactor.seedHistorySummary(undefined, undefined)
    // The epoch went with the history: its frozen base points at messages this
    // conversation no longer holds, and its growth curve measured that
    // history's rhythm. One state covers the base, the seam, the growth
    // samples and the baseline price (clearEpoch, PLAN-compaction-epoch D2).
    this.compactor.clearEpoch()
    // A fresh conversation has changed no files yet: the ledger (and the tree
    // rows it paints) go with the history. Emits only if there was anything.
    this.toolExecutor.fileChanges.clear()
    // Read-before-write gate is per-session too: a fresh conversation must not
    // be able to edit a path just because a previous session read it.
    this.toolExecutor.readFilePaths.clear()
    // The 已压缩 chip describes the old history's copy pressure — it does not
    // survive the history it described (same discipline as the ledger above).
    this.lastCompaction = null
    // Same history-scoped reset as the frozen epoch itself: a target derived
    // from the old conversation's growth curve means nothing for a new one.
    this.epochTarget = 0
    this.notify()
  }

  loadConversation = (msgs: AgentMessage[]): void => {
    this.cancelLoop()
    this.stopExecution()
    this.messages = msgs
    this.loopCount = 0
    this.maxLoopCount = getLoopIterationLimit()
    this.streamingBlocks = []
    this.repeatGuard.reset()
    // Script steering 是会话范围的（2026-12-08 首用成功率刀）：换历史即弃——
    // 旧会话铸的小结不许骑进新会话的首个 state block。
    this.scriptSteer.reset()
    this.pendingScriptSteerNote = null
    // 换历史即弃：缓冲的转向挂在旧会话的回合上，不许骑进新历史
    // （PLAN-mid-stream-steer M2）。
    this.pendingSteers = []
    // The messages were replaced wholesale — the overflow re-aim belonged to
    // whatever history just left the engine.
    this.contextWindowReaim = null
    // The history was replaced wholesale: the frozen base and its growth curve
    // describe a conversation that just left — the first post-resume build
    // re-assembles its own seam from the structural wedge (D11: the epoch is
    // not persisted, so a restart pays one full-price request, same as cold).
    this.compactor.clearEpoch()
    // 读台账同样是会话范围的：换历史后不能凭旧会话的读记录直接改文件。
    this.toolExecutor.readFilePaths.clear()
    // 恢复不是冻结：上面清场把 isCancelled 关上（防御性，恢复时刻并没有活回合），
    // 但恢复后的第一个用户决定——回答 ask_user 卡片 / 审批放行——经 addToolResult
    // → continueLoop 续跑，而那是唯一不经过 prepareTurn 复位闸门的入口（新消息 /
    // 重试 / 继续执行都各自复位）。不复位 = 回答静默落空：卡片翻成已选择，任务
    // 永远不再继续（应用在 ask_user 挂起时退出、重进后点击卡片，2026-09-30）。
    this.isCancelled = false
    this.notify()
  }

  extendLoop = (): void => {
    // 续期一次加的是配置的 base（默认 200），不是写死的常量——用户改了上限后，
    // 「继续」给出的增量与第一次配额一致。
    this.maxLoopCount += getLoopIterationLimit()
    this.loopCount = 0
    this.agentStatus = { status: 'idle' }
    this.notify()
    setTimeout(() => this.continueLoopDetached('extendLoop'), 0)
  }

  /** The user responded to an ask_user prompt */
  respondToTool = (toolUseId: string, response: string): void => {
    this.messages = this.messages.map(msg => {
      const idx = msg.contentBlocks.findIndex(b => b.type === 'tool_use' && b.id === toolUseId)
      if (idx === -1) return msg
      const block = msg.contentBlocks[idx] as ToolUseBlock
      const updatedBlock: ToolUseBlock = {
        ...block,
        status: 'completed',
        exitCode: response === 'CANCELLED' ? 1 : 0,
        output: response
      }
      const newBlocks = [...msg.contentBlocks]
      newBlocks[idx] = updatedBlock
      return { ...msg, contentBlocks: newBlocks } as AgentMessage
    })
    this.notify()
    this.addToolResult(toolUseId, response, response === 'CANCELLED')
  }

  // ── Spawn sub-agent ──────────────────────────────────────────────────

  // ── Private helpers ──────────────────────────────────────────────────

  /** The tool_use block a result settles, looked up by id — addToolResult's
   *  only way to learn the call's name/input (loop-guard's signature source). */
  private findToolUseBlock = (toolUseId: string): ToolUseBlock | null => {
    for (const msg of this.messages) {
      for (const b of msg.contentBlocks) {
        if (b.type === 'tool_use' && b.id === toolUseId) return b as ToolUseBlock
      }
    }
    return null
  }

  /** @internal */
  addToolResult = (toolUseId: string, content: string, isError: boolean, imageData?: string, maxTokens?: number, ui?: SurfaceDescriptor): void => {
    // 流式预执行捕获分支（2026-12-31）：预执行窗口内 executor 的结算在此落袋
    // ——不落转写（assistant 消息此刻还没 append，先落会产生悬空 tool_result
    // 的 wire 违规）、不碰 pendingToolIds、不触发 loop 尾巴；execution-flow
    // 在派发时按本函数的正常路径重放（预算/守卫/标记恰好各应用一次）。
    // steer/stop 之后旧请求的迟到结算走同一条分支、被捕获进自己的 hold 永不
    // 投递（hold 即锚点——丢弃面严格等于预执行管线自己启动的执行，见
    // EngineCore.preExecCaptures 的注释），无需任何猜测式守卫。
    const hold = this.preExecCaptures.get(toolUseId)?.hold
    if (hold && !hold.done) {
      hold.done = true
      hold.content = content
      hold.isError = isError
      hold.imageData = imageData
      hold.maxTokens = maxTokens
      hold.ui = ui
      return
    }
    // Global guardrail (see MAX_TOOL_RESULT_TOKENS above): results over the
    // caller's budget are head+tail truncated and the full text is offloaded to
    // ~/.pulsemind/tmp/trunc/ for the model to `read` back; errors ride the
    // wider but finite MAX_ERROR_RESULT_TOKENS line instead of the old "errors
    // pass whole" exemption (review_20261028 中1). read uses its own higher
    // budget (MAX_READ_RESULT_TOKENS) instead of the 4K default — the
    // truncation math lives in result-ingestion.applyToolResultBudget.
    const budget = maxTokens ?? MAX_TOOL_RESULT_TOKENS
    const offloadDest = `~/.pulsemind/tmp/trunc/trunc_${toolUseId.slice(0, 8)}_${Date.now()}.txt`
    const { text, truncated } = applyToolResultBudget(content, isError, budget, offloadDest)
    if (truncated) {
      // The marker in `text` promises the file — a failed write must leave a
      // trace, or a guard regression looks exactly like "the file isn't there"
      // with the model chasing a dead read-back. (The offload dir is a sanctioned
      // guard root — see main/sandbox/guard.ts — so success is the norm.)
      getHost().writeFile({ filePath: offloadDest, content }).then(
        (r) => { if (r && !r.success) console.warn(`[AgentEngine] truncation offload denied for ${offloadDest}: ${r.error ?? 'unknown'}`) },
        (err) => { console.warn(`[AgentEngine] truncation offload failed for ${offloadDest}:`, err) }
      )
    }

    // Guard against duplicate
    let syntheticSlot: { msg: AgentMessage; idx: number } | null = null
    for (const msg of this.messages) {
      if (msg.role !== 'user') continue
      const idx = msg.contentBlocks.findIndex(b => b.type === 'tool_result' && b.tool_use_id === toolUseId)
      if (idx === -1) continue
      if ((msg.contentBlocks[idx] as ToolResultBlock)._synthetic === true) {
        // A reconcile placeholder (llm/tool-reconcile.ts) for a call that was
        // STILL RUNNING when a request had to go out. The real result replaces
        // it in place — the model eventually reads the true envelope instead of
        // an eternal "still running" — and then flows through the ordinary
        // delivery tail below, exactly like a first result.
        syntheticSlot = { msg, idx }
        break
      }
      console.warn(`[AgentEngine] Duplicate tool_result skipped for ${toolUseId}`)
      // A duplicate of an ALREADY-settled result must not re-drive the loop:
      // the first delivery already continued it, and a second continue issued
      // mid-stream races the running round on this engine's shared stream
      // state — the doubled garbled assistant message (ask_user chip answered
      // twice, user report 2026-09-20). Only a duplicate that was STILL
      // pending — the batch is genuinely waiting on it — may close the loop.
      if (this.pendingToolIds.delete(toolUseId) && this.pendingToolIds.size === 0 && !this.isAutoExecuting) this.continueLoopDetached('addToolResult.straggler')
      return
    }

    // Auto-mark tool_use as completed — ensures React.memo re-renders ExecutionSegment
    // with the correct status, since addToolResult creates a new messages reference
    // that includes the updated block status. 'queued' is covered as a safety net:
    // a result landing on a not-yet-started call still settles it (executors mark
    // 'running' at entry, so the normal path arrives here via 'running').
    for (const msg1 of this.messages) {
      for (const block1 of msg1.contentBlocks) {
        if (block1.type === 'tool_use' && block1.id === toolUseId && (block1.status === 'running' || block1.status === 'queued')) {
          block1.status = 'completed'
        }
      }
    }

    // Repeat-call guard (engine/loop-guard.ts): addToolResult receives neither
    // name nor input, so the call's own tool_use block is looked up by id —
    // the same id the marking loop above matched. A duplicate delivery was
    // already rejected above and never reaches this record; a synthesized
    // result without a block (defensive) simply skips the guard. The hint
    // appends to the (possibly truncated) text tail — advisory bytes like the
    // truncation marker: persistence and the mirror see them, the cache
    // contract does not care (tool results are per-turn message content).
    let resultText = text
    const callBlock = this.findToolUseBlock(toolUseId)
    if (callBlock) {
      const { level, count } = this.repeatGuard.record(toolCallSignature(callBlock.name, callBlock.input), isError)
      if (level !== 'none') resultText = `${text}\n${formatRepeatHint(level, count)}`
      // Script steering（2026-12-08）：同一条「工具结果尾部」通道——第 2 次
      // 同族调用落一次转向教学，之后只报计数；script 自己只计数不落行。
      const steer = this.scriptSteer.record(callBlock.name, this.mcpToolOwner.has(callBlock.name))
      if (steer.line) resultText = `${resultText}\n${steer.line}`
    }

    const msgs = this.messages
    const lastMsg = msgs[msgs.length - 1]
    const secondLast = msgs.length >= 2 ? msgs[msgs.length - 2] : null
    const isToolResultCollector = secondLast?.role === 'assistant' && secondLast.contentBlocks.some(b => b.type === 'tool_use') && lastMsg?.role === 'user'

    const resultBlock: ToolResultBlock = {
      type: 'tool_result',
      tool_use_id: toolUseId,
      content: resultText,
      is_error: isError,
      tool_result_id: crypto.randomUUID(),
      ...(imageData ? { imageData } as { imageData: string } : {})
    }

    if (syntheticSlot) {
      // Replace the placeholder in place, rebuilding every touched container
      // (the mirror identity contract — an in-place block edit never re-signs
      // the message, patchToolUse's lesson).
      const { msg: owner, idx } = syntheticSlot
      const blocks = [...owner.contentBlocks]
      blocks[idx] = resultBlock
      this.messages = msgs.map(m => m === owner ? { ...owner, contentBlocks: blocks } : m)
      // epoch base 共享旧消息对象——原位替换产出新对象，base 区的 stale 占位符
      // 会让后续请求永远读不到真实答案（提问不停车 2027-01-01 实锤：并行窗口
      // 首轮 build 冻结时占位符已在）。改写位在 base 区 → 重冻结。
      const rewritten = this.messages.find(m => m.contentBlocks.includes(resultBlock))
      if (rewritten) this.compactor.noteMessageRewrite(rewritten)
    } else if (isToolResultCollector) {
      (lastMsg as AgentMessage).contentBlocks = [...lastMsg.contentBlocks, resultBlock]
      this.messages = [...msgs]
    } else {
      const resultMsg: AgentMessage = {
        id: generateMsgId(),
        role: 'user',
        contentBlocks: [resultBlock],
        createdAt: new Date().toISOString()
      }
      this.messages = [...msgs, resultMsg]
    }
    this.notify()

    // Auto-set tool_use block output for CommandCard display (skip exec — already has terminal output)
    const afterToolName = (() => {
      for (const msg of this.messages) { for (const b of msg.contentBlocks) { if (b.type === 'tool_use' && b.id === toolUseId) return b.name } }
      return 'unknown'
    })()
    safeInvokeObserver(this.opts.hooks?.afterTool, { toolUseId, toolName: afterToolName, content: text, isError }, 'afterTool')

    // Auto-set tool_use block output for CommandCard display (skip exec — already has terminal output from IPC)
    if (afterToolName !== 'exec') {
      for (const msg of this.messages) {
        for (const b of msg.contentBlocks) {
          if (b.type === 'tool_use' && b.id === toolUseId) {
            ;(b as ToolUseBlock).output = text.slice(0, UI_PREVIEW_MAX)
            // PLAN-ui-surfaces: the declarative card rides the SAME in-place
            // mirror channel as `output` — an unpriced runtime mutation (the
            // block token memo ignores status/output/ui edits) that the
            // session-manager tool_status diff ships to remote mirrors by
            // signature, and content_blocks persistence replays after restart.
            if (ui !== undefined) (b as ToolUseBlock).ui = ui
          }
        }
      }
    }

    // 提问不停车（2027-01-01）：并行窗口内的 ask 应答——合成占位符已在上文
    // 原位替换、块已落 completed，这里只记账早退：tail 的 continueLoop 会被
    // 并行流式的再入场守卫吞掉（双循环源头），续跑/重停的裁决权归
    // handleEndTurnResponse 的收尾三态。
    if (this.parkedAskIds.has(toolUseId)) {
      this.parkedAskAnsweredIds.add(toolUseId)
      return
    }
    this.pendingToolIds.delete(toolUseId)
    // 已停/已暂停（isCancelled）时只记账、不推进回合：迟到的 MCP/shell 结果
    // 不得翻转 awaiting_continue 或触发调度器续延（显式 resume 会清旗）。
    if (this.isCancelled) return
    // 阶段完成协议（2026-11-11）：本批已有合法 finish_stage，且这是最后一个
    // 落地结果（同批的异步命令/审批释放之后）——回合在此结束，不再起 LLM 轮。
    // 先于调度器的拒绝：finish 是阶段级终止信号。
    if (this.pendingToolIds.size === 0 && !this.isAutoExecuting && this.consumeStageFinishTurnEnd()) {
      this.agentStatus = { status: 'completed' }
      this.resolveCompletionIfSpawned('completed')
    } else if (this.pendingToolIds.size === 0 && !this.isAutoExecuting && !this.planScheduler.kick()) {
      // Answering an ask_user card drives the next LLM round through this same
      // tail — but the engine was parked on `awaiting_user_input` (frozen turn
      // clock, no placeholder). Flip to `streaming` + notify BEFORE continueLoop,
      // same timing as prepareTurn's fresh send: prepareLoopRequest may await a
      // slow compaction before its own streaming write, and until this notify
      // the UI thinks the turn is still waiting on the user.
      if (isWaitingOnUserStatus(this.agentStatus.status)) {
        this.agentStatus = { status: 'streaming' }
        this.notify()
      }
      this.continueLoopDetached('addToolResult.tail')
    } else {
      // Mid-drain chaining (2026-09-30, 「不应该浪费槽」): a spawn result that
      // lands while its batch-mates still run settles immediately and its
      // ready dependents chain into the freed slots, instead of idling behind
      // the whole-wave barrier. Never drives a continuation — the live drain
      // owns the turn; consult/wait still wait for the batch tail's kick.
      this.planScheduler.settleAndChain()
      // settleAndChain may have registered chained calls above, so the
      // remaining set is re-read after it.
      if (this.pendingToolIds.size > 0) {
        // Only calls the ladder is ACTUALLY holding ('pending') ride the park
        // status — the still-running batch-mates and unanswered ask_user cards
        // are in the pending SET but not on the ladder, and listing them let a
        // hosted client mint approval cards (with 120s auto-reject timers!)
        // for tools that had already run or were questions, not approvals.
        const stillHeld = this.toolUseBlocks.filter(t => this.pendingToolIds.has(t.id) && t.status === 'pending')
        if (stillHeld.length > 0) {
          this.agentStatus = { status: 'awaiting_approval', tools: stillHeld }
          this.notify()
        }
      }
    }
  }

  // ── Tool result persistence (for tool_result_search) ──────────────────

  // ── Compaction pipeline ──────────────────────────────────────────────
  //
  // One decision point, one directed cut (epoch, 2026-11-21), on API copies
  // only — this.messages is never touched. The copy is a frozen base plus the
  // live tail (ContextCompactor.assembleCopy); below the trigger it ships
  // byte-identical so the provider's cached prefix survives. The steps below
  // are stages of ONE ladder, not independent gates: price > T decides WHETHER
  // to cut, the floor (`floorLineOf(y)`) decides HOW FAR, and the ladder runs
  // each stage only while the copy still prices above the floor.
  //
  //   1. strip stale thinking      4. light drop (tool cycles, oldest first)
  //   2. nano archive tool_results 5. hard truncate (oldest prefix)
  //   3. stale images → text       6. one summary + compensation block
  //                                    (verbatim user replays, dropped-read
  //                                    reminders, coverage header)
  //
  // Three force sources resolve into that one cut in prepareLoopRequest:
  // provider overflow, manual /compact (floor), and the passive price > T
  // predicate. Between cuts, schedulePostTurnCompaction materializes the next
  // base predictively once the copy crosses T, so the request path ships a
  // frozen copy instead of blocking on a summary LLM call. The floor formula
  // lives in engine/window-budget.ts; the step guards in
  // engine/context-compactor.ts.
  //
  // Background memory extraction replaces the old autoCompact mechanism —
  // saves memories from old tool pairs instead of modifying messages.

  /** @internal - also driven by ExecutionFlow */
  cleanupTerminalListeners(): void {
    for (const unsub of this.terminalCleanups) unsub()
    this.terminalCleanups = []
  }

  /** Run the HistorySummaryAgent non-streaming. Returns '' on LLM failure/empty.
   *  mode: 'region' = first build / extension over a raw region; 'roll' = the
   *  accumulated summary chain past the 20K cap is being consolidated
   *  (PLAN-context-summary-structure). */
  private async runHistorySummary(regionText: string, instruction?: string, mode?: 'region' | 'roll'): Promise<string> {
    const summaryAgent = new HistorySummaryAgent()
    try {
      return await summaryAgent.execute(
        { regionText, instruction, mode, locale: this.opts.locale },
        {
          llmConfig: {
            adapter: this.opts.adapter,
            apiKey: this.opts.apiKey || '',
            baseURL: this.opts.baseURL,
            model: this.opts.model,
            modelMaxTokens: this.opts.maxTokens
          },
          // A structured body (three sections, with 错误与修复 / 下一步 called
          // out inside 任务执行情况 — D9) needs more room than the old 500-token
          // prose paragraph; the 3K-char consumer cap needs ~1.2K tokens of
          // headroom. One-shot cost is negligible next to the conversation it
          // serves.
          maxOutputTokens: 1200
        }
      )
    } catch (err) {
      console.warn('[AgentEngine] history summary failed, using plain truncation:', err)
      return ''
    }
  }
}
