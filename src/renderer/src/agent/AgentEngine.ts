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
import { buildSystemPrompt, buildContextWindowSection, CONTEXT_GAUGE_SENTINEL } from './system-prompt-builder'
import type { ExpertRuntimeContext } from '../../../shared/types/expert'
import { normalizeSummonedExperts, type SummonState, type SummonedExpert } from '../../../shared/expert-context'
import type { SandboxApprovalMode } from '../../../shared/sandbox/policy'
import type { PageContext } from '../../../shared/agent-protocol'
import type { PipelineContract } from '../../../shared/workflow/contract'
import type { StageFinishConfig } from '../../../shared/workflow/finish-tool'
import { PlanManager } from './plan-manager'
import { migrateLinearPlan } from '../../../shared/plan/graph'
import { ensureCache } from './mcp-cache'
import { ToolExecutor, UI_PREVIEW_MAX } from './tool-executors'
import type { CompactToolRequest, CompactToolOutcome } from './executors/context'
import { SpawnManager } from './engine/spawn-manager'
import { collectEnabledTools, buildToolProtocols } from './engine/tool-collection'
import { persistUnsavedToolResults } from './engine/memory-extraction'
import { ExecutionFlow } from './engine/execution-flow'
import { PlanScheduler } from './engine/plan-scheduler'
import { StreamRunner } from './engine/stream-runner'
import { fitLineOf, outputAsk, wireMaxTokens } from './engine/window-budget'
import { TurnClock, stampTurnDuration, isWaitingOnUserStatus } from './engine/turn-clock'
import { mintTurnId, countUserTurns } from './engine/turn-identity'
import { releaseQueuedSubAgents, subAgentBudgetKey } from './engine/subagent-limiter'
import { ContextCompactor, EPOCH_MANUAL_TARGET_RATIO, evaluateRefillBreaker, IMAGE_ARCHIVE_OCR_TIMEOUT_MS, imagePlaceholderOf, makeCompactTracking, REFILL_TOOL_TURN_THRESHOLD, NANO_TIER3_NAMES, NANO_PROTECTION_WINDOW, type CompactTracking, type DirectCutResult } from './engine/context-compactor'
import { MAX_TOOL_RESULT_TOKENS, MAX_USER_INPUT_CHARS, MAX_TURN_IMAGES } from './engine/engine-constants'
import { estimateTextTokens as estimateTokens, copyTokensOf } from './engine/context-estimate'
import { applyToolResultBudget } from './engine/result-ingestion'
import { promoteForegroundExec } from './executors/foreground-exec'
import { RepeatCallGuard, formatRepeatHint, toolCallSignature } from './engine/loop-guard'
import type { CompactionEvent, SessionFileChange } from '../../../shared/agent-protocol/payloads'
import type { EngineCore } from './engine/engine-core'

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
  myName: string
  soul: string
  yourName: string
  adapter: LlmAdapter
  toolManager: ToolManager
  skillManager: SkillManager
  workspaceDir?: string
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
  /** @-summoned expert config pack: composed instructions + allowed capability.
   *  Replaces the basic persona section in the system prompt (see
   *  system-prompt-builder) and narrows tools/skills/connectors. */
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
   *  0 until the first gauge swap — a report arriving before any build must
   *  not calibrate against nothing. */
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
  /** MCP tool names selected via pick_tool — empty = none selected */
  public selectedMcpTools: string[] = []
  /** Gated built-in tool names activated via pick_tool or keyword trigger — empty = all hidden */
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
  /** True ONLY for engines running inside a spawn dispatch (spawn-manager sets
   *  it alongside spawnSystemPrompt). spawnSystemPrompt itself is NOT a spawn
   *  discriminator: every derived/pinned session — the three assistants —
   *  stores its override there too, and a spawned agent is exactly the one
   *  runtime with no user channel (respondToTool can never reach it), which is
   *  what the ask_user park gate must actually test. */
  isSpawnedSubAgent = false
  /** @internal Conversation-list title of a spawned sub-agent. */
  spawnTitle?: string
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
  completedSubAgents = new Map<string, { engine: AgentEngine; title: string }>()
  /** 后台任务完成唤醒（2026-10-28）：main 在后台子进程 exit 的同一拍经
   *  session-manager 推进本队列；prepareLoopRequest 构建下一次请求时渲染进
   *  state block 的 `## Background Tasks` 节并清空——一次性指针消息，模型
   *  无须记得轮询 exec_logs。同 pid 只保留最新一条。 */
  /** @internal */
  backgroundNotices: Array<{ pid: number; code: number | null; command?: string }> = []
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
    this.backgroundNotices = this.backgroundNotices.filter((n) => n.pid !== pid)
    this.backgroundNotices.push(command ? { pid, code, command } : { pid, code })
    while (this.backgroundNotices.length > 10) this.backgroundNotices.shift()
  }
  /** @internal Tool-use id of the spawn_agent call the last startDelegatedLoop
   *  minted. It is the ONLY call whose expert result may be delivered verbatim
   *  (the @-summon's whole point); a model-emitted spawn_agent never matches, so
   *  its result keeps going through the envelope → summarize path. Cleared at
   *  the start of every turn. */
  private delegatedToolUseId: string | null = null
  /** @internal The summoned expert's conclusion, waiting for continueLoop to
   *  append it as this turn's own assistant message. Public on EngineCore so
   *  the plan scheduler can yield to it (that verbatim close owns the turn). */
  pendingVerbatimReply: string | null = null
  /** @internal Multi-expert @-summon state (plan mode). Null outside such a
   *  turn — see startPlanningLoop / buildSummonNudge. */
  summon: SummonState | null = null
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

  /** @internal — gated-tool keyword scan watermark (tool-collection): user
   *  text in the live history is append-only, so the scan only ever needs the
   *  messages appended since the last pass; a wholesale history replacement
   *  (loadConversation/reset) is detected by the count going backwards. */
  gatedScan: { scannedMsgs: number; hitCategories: Set<string> } = { scannedMsgs: 0, hitCategories: new Set() }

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
   *  the base at the manual target (0.60b) before returning, so on the normal
   *  path the next build prices BELOW that target and cuts nothing. The flag
   *  matters only when the materialization could not run (below the keep floor,
   *  or a build raced the prewarm): the next build then runs the same cut
   *  itself. Consumed at build — a sticky flag would re-cut every turn, which
   *  is the churn this design exists to remove. */
  private manualCompactActive = false
  private postTurnPrewarmInFlight = false

  /** The one emission path (2026-10-31): every compaction pass both fires the
   *  callback AND retains itself — five call sites, one funnel, so the snapshot
   *  carrier cannot drift from the live event. */
  private emitCompaction(event: CompactionEvent): void {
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

  /** Explicit /compact [指示词]: materialize the cut NOW — the manual target is
   *  deeper than a passive cut (0.60b vs `T − Δ` ≈ 0.70b), and doing it at idle
   *  means one LLM call the next turn does not wait on. `manualCompactActive`
   *  only re-aims the next build if this materialization could not run.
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
   *  line (engine/window-budget.ts). It is also what the context ring, the
   *  gauge and the request log keep showing — the ring's tick and the trigger
   *  line are the SAME line, because the ring numerator already carries the
   *  system prompt, the tool schemas and the state block. */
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
    void this.compactor.prewarm({ contextLength, source: 'post-turn', fitLine: line })
      .then((event) => { if (event) this.emitCompaction(event) })
      .catch((err) => console.warn('[AgentEngine] post-turn compaction prewarm failed:', err))
      .finally(() => { this.postTurnPrewarmInFlight = false })
  }

  // ── Model-initiated compaction (PLAN-context-compact-tool) ──────────

  /** context_compact's one-shot registration: the next request build runs the
   *  directed cut itself, at `T − Δ` with hard OFF (D8's two-powers split), if
   *  the tool's own prewarm could not materialize the base (below the keep floor
   *  or a build-phase race). Consumed by prepareLoopRequest, so exactly one
   *  build re-aims; on the normal path the prewarm already froze the copy and
   *  this flag prices below the target and cuts nothing. Separately from
   *  manualCompactActive (which re-aims to the deeper manual target) — the
   *  model asked for ONE slimming, then the passive rhythm takes over. NOT
   *  cleared by prepareTurn: the cut must land on the next built copy whenever
   *  it comes. @internal */
  pendingToolCompactForce = false
  /** Per-turn cap on the main compaction action (user ruling 2026-10-01):
   *  a compacted copy whose live-history estimate did not change invites an
   *  identical retry — one call per turn is the bound. prepareTurn clears it;
   *  the free_results light action is exempt (idempotent, zero-LLM). @internal */
  toolCompactUsedThisTurn = false

  /** The `context_compact` tool's engine side (D2/D3/D3b/D4): guards return
   *  structured outcomes and never throw; the main action (bare/instruction/
   *  notes) runs the prewarm pipeline with source 'tool' and arms the one-shot
   *  light force; free_results resolves ids against the same nano rules the
   *  compressor applies (TIER3 / protection window / existence) and mandates
   *  the rest. Guards ②③ bind the main action only. */
  compactForTool = async (call: CompactToolRequest): Promise<CompactToolOutcome> => {
    const instruction = call.instruction?.trim() || undefined
    const notes = call.notes?.trim() || undefined
    const freeResults = (call.freeResults ?? []).map((s) => String(s).trim()).filter(Boolean)

    // ① A request actually in flight stays un-raceable: the prewarm mutates the
    // shared summary cache. The signal is the engine's in-flight marker pair —
    // currentRequestId (cleanupListeners clears it the moment the stream
    // settles) + prepareLoopInProgress (the build phase, whose summary call
    // arms no id) — the same pair the spawned watchdog's liveness check reads.
    // agentStatus is the wrong proxy: the auto-run path never flips the status
    // off 'streaming' between a settled stream and the next request (only
    // approveTool / the delegated loop / the plan scheduler ever write
    // 'executing'), so the old status read refused every mid-turn call — the
    // tool's primary scenario (user report 2026-10-17). By tool-execution time
    // both markers are null: exactly the sanctioned moment — compactNow's
    // blanket guard was the over-conservative one (D4).
    if (this.currentRequestId || this.prepareLoopInProgress) {
      // PLAN-tool-issues #6 (2026-10-28): this used to REFUSE with advice the
      // model could neither use nor verify — 「等回合结束再调」 is self-defeating
      // (the turn-end auto-compaction runs anyway) and there is no way to ask
      // whether a request is in flight (the stale-id window once refused 7/7
      // real calls, stream-runner 2026-10-21). The residual races this guard
      // still sees are handled by REGISTRATION instead: pendingToolCompactForce
      // arms the NEXT build's lightCompact — the same one-shot force a
      // successful call arms itself — and a build-phase race is harmless (the
      // in-flight build either picks the force up before its own read or the
      // next one does; both materialize the drop). The prewarm (fresh summary
      // + notes) genuinely cannot run in flight, so a deferred registration
      // rides the build-time summarizer and honest-envelopes the notes gap.
      this.pendingToolCompactForce = true
      return { ok: true, deferred: true }
    }

    // ── free_results: the orthogonal light action (D3b). Exempt from ②③ —
    // idempotent, zero-LLM, bounded only by the nano rules themselves. ──
    const freedResults: string[] = []
    const skippedIds: Array<{ id: string; reason: string }> = []
    if (freeResults.length > 0) {
      // Same walk nanoCompact runs: the newest N result-bearing user messages
      // are protected even from a mandated pick.
      const protectedMsgIds = new Set<string>()
      let found = 0
      for (let i = this.messages.length - 1; i >= 0 && found < NANO_PROTECTION_WINDOW; i--) {
        const msg = this.messages[i]
        if (msg.role !== 'user') continue
        if (msg.contentBlocks.some(b => b.type === 'tool_result')) {
          protectedMsgIds.add(msg.id)
          found++
        }
      }
      const ownerOf = new Map<string, { name: string; resultMsgId: string | null }>()
      for (const msg of this.messages) {
        for (const block of msg.contentBlocks) {
          if (block.type !== 'tool_use') continue
          ownerOf.set(block.id, { name: block.name, resultMsgId: null })
        }
      }
      for (const msg of this.messages) {
        if (msg.role !== 'user') continue
        for (const block of msg.contentBlocks) {
          if (block.type !== 'tool_result') continue
          const owner = ownerOf.get(block.tool_use_id)
          if (owner) owner.resultMsgId = msg.id
        }
      }
      for (const id of freeResults) {
        const owner = ownerOf.get(id)
        if (!owner) { skippedIds.push({ id, reason: 'unknown_id' }); continue }
        if (NANO_TIER3_NAMES.has(owner.name)) { skippedIds.push({ id, reason: 'tier3_protected' }); continue }
        if (owner.resultMsgId && protectedMsgIds.has(owner.resultMsgId)) {
          skippedIds.push({ id, reason: 'recent_protected' }); continue
        }
        freedResults.push(id)
      }
      this.compactor.mandateToolResultIds(freedResults)
    }

    // The main action is a bare call or one carrying instruction/notes;
    // free_results-only is the light action alone.
    const mainAction = Boolean(instruction || notes) || freeResults.length === 0
    if (!mainAction) {
      return { ok: true, freedResults, skippedIds, summaryLanded: false, notesKept: false }
    }

    // ② once per turn
    if (this.toolCompactUsedThisTurn) {
      return { ok: false, reason: 'already_this_turn', freedResults, skippedIds }
    }
    // ③ cheap pre-check in the SAME units the prewarm will use: a copy already
    // below the trigger line T has no compaction pressure at all, and the pass
    // would idle. `free_results` (above) stays available without pressure — it
    // is the pressure-free cleanup action.
    const contextLength = this.totalWindow
    const line = this.fitLine
    const tokens = this.compactor.priceFullCopy(this.compactor.assembleCopy(), this.compactor.lastRequestOverhead)
    if (tokens <= line) {
      return { ok: false, reason: 'not_worthwhile', tokens, window: contextLength, freedResults, skippedIds }
    }
    const event = await this.compactor.prewarm({
      contextLength,
      source: 'tool',
      instruction,
      notes,
      fitLine: line,
    })
    // ④ nothing droppable (light-only semantics: what remains is text the
    // automatic layers only cut under real pressure)
    if (!event) {
      return { ok: false, reason: 'nothing_to_drop', freedResults, skippedIds }
    }
    this.pendingToolCompactForce = true
    this.toolCompactUsedThisTurn = true
    this.emitCompaction(event)
    return {
      ok: true,
      freedResults,
      skippedIds,
      droppedMessages: event.droppedMessages,
      tokensBefore: event.tokensBefore,
      tokensAfter: event.tokensAfter,
      summaryLanded: this.getHistorySummary() != null,
      notesKept: notes ? this.compactor.lastNotesLanded : false,
    }
  }

  constructor(opts: AgentEngineOptions, callbacks?: AgentEngineCallbacks) {
    this.opts = opts
    this.callbacks = callbacks || {}
    if (opts.allowedTools) this.allowedToolsSet = new Set(opts.allowedTools)
    if (opts.systemPromptAppendix) this.spawnSystemPromptAppendix = opts.systemPromptAppendix
    if (opts.systemPromptOverride) this.spawnSystemPrompt = opts.systemPromptOverride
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
      // 多专家 @召唤的覆盖检查：create_plan 必须把每位被召唤的专家都派到节点上。
      // A getter (not a snapshot) because the summons belongs to the CURRENT turn.
      () => this.summon?.experts ?? [],
    )
    // "The plan tooling has been used" is only true once a plan EXISTS: an
    // advance_plan that errors with "No active plan" still reaches
    // notifyPlanChange (updates persist and notify unconditionally), and
    // letting that retire the nudge would leave a multi-expert summons with no
    // plan at all — the very turn the nudge exists to correct.
    // M3 (review 2026-09-18): `engaged` means "a plan was created FOR THIS
    // summons" — not "some plan exists". planManager.plan survives across
    // turns, so an advance_plan erroring against the PREVIOUS turn's plan
    // (notifyPlanChange fires even from the catch) or a spawn mapped onto it
    // used to retire the nudge while the summoned experts never got a node.
    // Only a plan that is not the one this turn started with may engage.
    this.planManager.onMutated = () => {
      if (!this.summon || !this.planManager.plan) return
      if (this.planManager.plan !== (this.summon.planAtStart ?? null)) this.summon.engaged = true
    }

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
      (id, content, isError, imageData, maxTokens) => this.addToolResult(id, content, isError, imageData, maxTokens),
      () => this.notify(),
      (pid) => { this.executingProcessId = pid },
      (config) => this.spawnSubAgent(config),
      () => this.planManager.plan,
      (ref, subConvId) => this.planManager.linkNodeSession(ref, subConvId),
      (toolUseId, text) => this.deliverExpertConclusion(toolUseId, text),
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
      // context_compact's channel into the engine (PLAN-context-compact-tool):
      // guards + prewarm + mandate all live here; the executor only formats.
      (call) => this.compactForTool(call),
    )
    // 续聊回调（2026-10-28）：executor 的 followUpSubAgent 字段由此接线到本
    // 引擎的 spawn-manager 注册表——晚接线（parentPlanMerge 同款）而非再加一
    // 个位置参数，构造参数序列已经太长。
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
    // The expert pack rides the bag wholesale (refreshOptions re-attaches it
    // WITH its mirror fields), so the one derived piece living outside opts
    // must be re-derived here when the key is present — the same rule
    // applyExpertContext applies, minus its change-detection no-op.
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

  /** Swap the @-summoned expert config pack at runtime. Expert state lives on
   *  opts (single source of truth for the prompt builder and for the tool
   *  collection, which reads the allowed* whitelists); the pack's 可用技能 /
   *  可用连接器 narrow the session's skill and connector sets while it is
   *  bound, and unbinding restores the unrestricted session. There is no prompt
   *  cache to invalidate: the prompt is rebuilt on every request and the expert
   *  is part of its invariant core, so the next loop picks up the new role by
   *  construction. Called by session-manager before each ask — cheap no-op when
   *  nothing moved. */
  applyExpertContext(next: ExpertRuntimeContext | null): void {
    const expertChanged = JSON.stringify(this.opts.expert ?? null) !== JSON.stringify(next ?? null)
    if (!expertChanged) return

    this.opts.expert = next ?? undefined
    // 白名单原样透传：数组（含空数组）= 只允许这些，undefined = 不限制。
    // 空数组绝不能塌成 undefined——那会把「一个都不许用」退化成「全都可用」。
    this.opts.allowedSkills = next?.allowedSkills
    this.opts.allowedMcpServers = next?.allowedMcpServers
    this.allowedMcpServersSet = this.opts.allowedMcpServers ? new Set(this.opts.allowedMcpServers) : undefined
    console.log(`[AgentEngine] expert context ${next ? `→ ${next.id}` : 'cleared'}`)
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
    this.executionFlow.settleSubAgentTree(this)
    releaseQueuedSubAgents(subAgentBudgetKey(this.opts))
    this.resolveCompletionIfSpawned('aborted')
    this.planManager.plan = null
  }

  // ── Core methods ──────────────────────────────────────────────────

  /** Shared turn preamble (startLoop / startDelegatedLoop): gate on the key,
   *  run the beforeSession hook (it may rewrite or cancel the text), cancel any
   *  in-flight request, append the user message and start the clock. Returns
   *  the text to run — the hook may have rewritten it — or null when the turn
   *  was cancelled before anything was appended. */
  private prepareTurn = async (userMessage: string): Promise<string | null> => {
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
    // never becomes permanent.
    if (userMessage.length > MAX_USER_INPUT_CHARS) {
      console.warn(`[AgentEngine] user message clipped to ${MAX_USER_INPUT_CHARS} chars (was ${userMessage.length})`)
      userMessage = userMessage.slice(0, MAX_USER_INPUT_CHARS)
    }

    // llm-request hook 身份（2026-11-20）：一轮一铸 taskId；turnIndex 取转录里
    // 已有的真实用户输入数（须在下方 append 用户消息之前数）。轮内一切重发
    // （continueLoop / retryLastTurn / steer / HTTP 层重试）都绕开 prepareTurn，
    // 所以这两个值天然「重试期间不变」。
    this.currentTurnId = mintTurnId()
    this.currentTurnIndex = countUserTurns(this.messages)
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
    // Same for the stream idle-timeout budget. The cancel path already resets
    // it in the runner's catch (stream-runner, unconditional before the
    // isCancel return), so this is DEFENSE, not a bug fix: the "a new turn
    // starts with a fresh retry budget" invariant now holds no matter which
    // exit a previous turn took (review_20261005 P2-08 claimed a skipped reset
    // that the current control flow does not have).
    this.streamIdleRetries = 0
    // Same for context_compact's per-turn cap: every turn gets one main
    // compaction back. (pendingToolCompactForce is deliberately NOT touched —
    // the drop it arms belongs to the next built copy, whenever that comes.)
    this.toolCompactUsedThisTurn = false
    // Per-turn @-summon state belongs to the turn that opened it: a new send
    // starts with no delegated call to close verbatim and no summons to honor.
    this.delegatedToolUseId = null
    this.pendingVerbatimReply = null
    this.summon = null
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

    // PLAN-0.5.3 二：暂存图片随这条用户消息上线（text 之后），消费即清——
    // 早退（无 key / 空文本）在上方 return，暂存留给下一次真正开回合的发送。
    const stagedImages = this.stagedTurnImages
    this.stagedTurnImages = null
    const contentBlocks: ContentBlock[] = [
      { type: 'text', text: userMessage },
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
   * @-summon delegation (召唤专家 → spawn_agent): the mentioned expert runs the
   * task as a sub-agent instead of the conversation re-binding its identity.
   * The user's message is followed by a deterministic spawn_agent tool_use
   * block — byte-for-byte the shape a model-emitted delegation carries — and
   * dispatched through handleToolUseResponse, so every piece of the spawn
   * machinery applies unchanged: the parallel-slot limiter, live progress
   * lines, the sub-conversation link on the card, and stop/pause handling.
   * The expert's conclusion is NOT re-summarized: `delegatedToolUseId` names
   * this call, so execSpawnAgent's delivery reaches continueLoop's verbatim
   * close and the expert's own text becomes the assistant message
   * (用户裁定 2026-09-17:「能不能在主对话中直接输出专家的结论」). On failure the
   * normal envelope → parent path still applies, because a failure report is
   * what the user needs there, not raw partial output.
   */
  startDelegatedLoop = async (userMessage: string, subAgentId: string): Promise<void> => {
    // Guard BEFORE prepareTurn: a delegation without an expert id is a caller
    // bug, and aborting after it would strand an appended user message.
    if (!subAgentId.trim()) return
    const text = await this.prepareTurn(userMessage)
    if (text === null) return
    console.log(`[AgentEngine] startDelegatedLoop: model=${this.opts.model} → spawn_agent ${subAgentId}`)
    const spawnCall: ToolUseBlock = {
      id: `toolu_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      type: 'tool_use',
      name: 'spawn_agent',
      input: { subAgentId, task: text },
      status: 'pending'
    }
    this.delegatedToolUseId = spawnCall.id
    this.messages = [...this.messages, {
      id: generateMsgId(),
      role: 'assistant',
      contentBlocks: [spawnCall],
      createdAt: new Date().toISOString()
    }]
    this.agentStatus = { status: 'executing', toolUseId: spawnCall.id }
    this.notify()
    await this.handleToolUseResponse([spawnCall])
  }

  /**
   * 多专家 @召唤 → 计划模式（用户裁定 2026-09-17:「当@多个专家，能不能进入plan模式，
   * 为多个专家分配任务」）。The turn opens like any other — the @ tokens stay in
   * the user's message (2026-10-09: mention text is message content too) — and
   * the summons ALSO rides the per-turn state block as a brief that makes the
   * plan the turn's shape: create_plan with every summoned expert assigned,
   * dispatch the READY set in one parallel batch, settle with advance_plan,
   * synthesize at the end.
   * Two mechanisms make it binding rather than advisory: create_plan refuses a
   * plan that leaves a summoned expert unassigned, and a turn that ends without
   * a plan is re-issued once (execution-flow's nudge). The engine still plans
   * with the model's own rounds — it never writes the DAG itself — because the
   * split into nodes is exactly the judgement the experts' tasks depend on.
   */
  startPlanningLoop = async (userMessage: string, experts: readonly SummonedExpert[]): Promise<void> => {
    const roster = normalizeSummonedExperts(experts)
    // Guard BEFORE prepareTurn, like startDelegatedLoop: a summons with no
    // expert is a caller bug, and bailing after it would strand the message.
    if (roster.length === 0) return
    // One expert is the delegation path — routed here rather than left to the
    // caller so the two entry points cannot disagree about a one-name roster.
    if (roster.length === 1) return this.startDelegatedLoop(userMessage, roster[0].id)
    const text = await this.prepareTurn(userMessage)
    if (text === null) return
    this.summon = { experts: roster, nudged: false, engaged: false, planAtStart: this.planManager.plan }
    console.log(`[AgentEngine] startPlanningLoop: model=${this.opts.model} → plan mode for ${roster.map((e) => e.id).join(', ')}`)
    await this.continueLoop()
  }

  /**
   * @internal 单专家 @召唤的结论原文交付 — called by execSpawnAgent with the
   * finished expert's text. Accepted only when the id is the delegation THIS
   * engine dispatched: a model-emitted spawn_agent (or any other turn) gets a
   * `false` back and keeps the ordinary result envelope. Accepted text is
   * appended by continueLoop as the turn's own assistant message, so no second
   * LLM round touches it — that round is precisely the information loss the
   * user reported.
   */
  private deliverExpertConclusion = (toolUseId: string, text: string): boolean => {
    if (!this.delegatedToolUseId || toolUseId !== this.delegatedToolUseId) return false
    if (!text.trim()) return false
    this.pendingVerbatimReply = text
    return true
  }

  /**
   * @internal One corrective re-issue for a multi-expert @召唤 whose turn ended
   * without a plan (the model answered in its own words instead of planning).
   * Returns true when the caller must NOT close the turn: an engine-held turn
   * that is about to be re-issued. Bounded to a single nudge — `nudged` is set
   * here, so the second turn end closes normally even if the model ignores
   * both the brief and the correction. Fired from ExecutionFlow's turn end, so
   * the turn's own bookkeeping (clock, status) stays with the one place that
   * owns it.
   */
  nudgeSummonIfUnplanned = (): boolean => {
    const summon = this.summon
    if (!summon || summon.nudged || summon.engaged || this.isCancelled) return false
    summon.nudged = true
    console.log(`[AgentEngine] summons unanswered — re-issuing the turn once (${summon.experts.map((e) => e.id).join(', ')})`)
    setTimeout(() => { void this.continueLoop() }, 0)
    return true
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
    setTimeout(() => { void this.continueLoop() }, 0)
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

    // 单专家 @召唤的收尾：专家自己的结论就是这一轮的答复。Appending it as the
    // assistant message and ending the turn IS the summon — one more LLM round
    // could only re-summarize it, which is the information loss the user
    // reported. It runs before the loop-count check on purpose: no request is
    // issued, so nothing is consumed from the loop budget.
    if (this.pendingVerbatimReply !== null) {
      const text = this.pendingVerbatimReply
      this.pendingVerbatimReply = null
      this.messages = [...this.messages, {
        id: generateMsgId(),
        role: 'assistant',
        contentBlocks: [{ type: 'text', text }],
        createdAt: new Date().toISOString()
      }]
      this.notify()
      this.handleEndTurnResponse(null)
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
      if (this.spawnSystemPrompt) {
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
    // 注明），模型仍可走 ocr/read；只改请求副本，this.messages 一字不动。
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
  private prepareLoopRequest = async (opts: AgentEngineOptions): Promise<{
    apiUrl: string
    headers: Record<string, string>
    resolvedBody: unknown
  }> => {
    const toolManager = opts.toolManager

    // ── Tools (before the prompt: the protocols section is built from the SAME
    // final toolset that ships as schemas, so the prompt never describes a tool
    // the request does not carry) ──────────────────────────────────────────
    const enabledTools = await collectEnabledTools(this, toolManager)
    const toolProtocols = buildToolProtocols(enabledTools)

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
    const backgroundNotices = this.backgroundNotices.length > 0
      ? this.backgroundNotices.map((n) => (n.command ? { pid: n.pid, code: n.code, command: n.command } : { pid: n.pid, code: n.code }))
      : undefined
    // Still-RUNNING background tasks (PLAN-background-tasks E #3): the ledger
    // name rides the same per-turn volatile channel as the finished notices —
    // the model's pid memory is lossy by design (compaction/restart), so the
    // live set re-renders EVERY turn while anything runs.
    const runningEntries = [...this.backgroundCommands.entries()]
    const runningBackgroundTasks = runningEntries.length > 0
      ? (await Promise.all(runningEntries.map(async ([pid, name]) => ({ pid, name, alive: await getHost().execAlive(pid) }))))
          .filter((t) => t.alive)
      : undefined
    const spResult = await buildSystemPrompt({
      opts,
      spawnSystemPrompt: this.spawnSystemPrompt,
      spawnSystemPromptAppendix: this.spawnSystemPromptAppendix,
      messages: this.messages,
      plan: this.planManager.plan,
      summon: this.summon,
      forcedSkills: this.opts.forcedSkills ?? null,
      toolProtocols,
      continuationNudge,
      backgroundNotices,
      runningBackgroundTasks,
      handoffNotice: this.extensionHandoffNotice || undefined,
      // The gauge must report the POST-PIPELINE size of this request, but the
      // pipeline below needs the state block's byte length first — so pass 1
      // ships the SENTINEL and the real section is swapped in after
      // finalMessages exists (one replace; see CONTEXT_GAUGE_SENTINEL). The
      // pre-pipeline reading (last wire anchor + raw tail) is the number the
      // 2026-10-20 fix chose, and it over-reads by exactly the share the
      // nano/light passes compress before anything ships: tool-heavy turns
      // pinned it at 79–96% while the wire carried ~60%, and the model read
      // the gap as exhaustion and began rationing its work
      // (conv_20261021155951: 「上下文只剩不到 4%，我必须小批量并一次成功」).
      contextUsage: { tokens: null, window: this.opts.contextLength || 128_000 },
    })
    if (backgroundNotices) this.backgroundNotices = []
    const systemPrompt = spResult.systemPrompt
    // The state block's MESSAGE is built AFTER the compaction pipeline below:
    // its gauge section is swapped for the real post-pipeline number there
    // (CONTEXT_GAUGE_SENTINEL). fixedOverhead prices the pass-1 text — the
    // sentinel-vs-gauge length delta is a few dozen tokens of noise in the
    // fit walks. Never persisted, never rendered (state-block contract).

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
    // the gauge all speak the wire's units.
    const fixedOverhead = estimateTokens(systemPrompt) + estimateTokens(JSON.stringify(enabledTools)) + (spResult.stateBlock ? estimateTokens(spResult.stateBlock) : 0)
    // The compactor's off-request cuts (prewarm / context_compact) must price
    // in these units or their base diverges from what the next build ships —
    // see lastRequestOverhead.
    this.compactor.lastRequestOverhead = fixedOverhead
    // The trigger line T = y − ask − 5K (engine/window-budget.ts). `y` comes
    // from `opts`, not `this.opts`: this build's own copy may carry a re-aimed
    // window (stream-runner lowers contextLength to what the provider reports).
    const totalWindow = opts.contextLength || 128_000
    const line = fitLineOf(totalWindow, opts.maxTokens)
    // A prewarm in flight is about to freeze a base (review0924 M2's rule,
    // restated structurally): wait it out BEFORE assembling, or this build
    // prices a copy that is already obsolete, then cuts a second time and pays
    // two summarization calls for one head move.
    await this.compactor.awaitPrewarm()
    // Publish the CURRENT build's shallow line for the ring's nano projection.
    // Every request — cut or not — so a moved line reaches the display; a
    // cut-only event would go stale the moment directCut resets the samples.
    // The projection targets the SHALLOW line rather than the deep landing: T
    // is where nano actually stops under the fit-line design, and projecting
    // deeper would under-read occupancy — the one direction the ring must never
    // take (D9 divergence, documented in the PLAN's M5).
    this.epochTarget = line
    const apiMessages = this.compactor.assembleCopy()
    // Price + book this request's growth sample — on EVERY request, cut or
    // not: the curve is what sizes Δ.
    const price = this.compactor.priceRequest(apiMessages, fixedOverhead)
    const summaryBefore = this.compactor.getHistorySummary()

    // Four force sources, resolved into ONE directed cut (D8):
    //   · provider overflow — recast the base under the provider's own number
    //     (first line of defence; the per-request emergency follows only if
    //     the recast can't move anything, see below);
    //   · /compact — the user asked for depth: land at the manual target,
    //     deeper than a passive cut;
    //   · context_compact — the model's one-shot, light depth only (no hard:
    //     D3's two-powers split kept alive — the model can't force a hard cut);
    //   · the passive predicate — `price > T` → the two-tier cut (shallow at
    //     T, deep at T − Δ only past the upgrade gate).
    // Both force flags are one-shot for THIS copy: prewarm already materialized
    // their base, so a flag only re-aims one build when that materialization
    // failed (or raced the build).
    const toolForce = this.pendingToolCompactForce
    const manualForce = this.manualCompactActive
    this.pendingToolCompactForce = false
    this.manualCompactActive = false
    const overflowLimit = this.contextOverflowLimit
    let cutTarget: number | null = null
    if (overflowLimit != null) cutTarget = overflowLimit
    else if (manualForce) cutTarget = totalWindow * EPOCH_MANUAL_TARGET_RATIO
    else if (toolForce) cutTarget = line
    else if (price > line) cutTarget = line

    let pipelineMessages = apiMessages
    let cut: DirectCutResult | null = null
    if (cutTarget != null) {
      // Manual / overflow keep the single-tier promise at `cutTarget`; the
      // passive and tool arms are TWO-tier and land shallow at T, letting the
      // upgrade gate decide whether the head has to move too.
      const twoTier = overflowLimit == null && !manualForce
      const source = overflowLimit != null ? 'overflow' : manualForce ? 'manual' : toolForce ? 'tool' : 'passive'
      cut = await this.compactor.directCut(cutTarget, {
        allowHard: overflowLimit != null || !toolForce,
        overhead: fixedOverhead,
        copy: apiMessages,
        source,
        ...(twoTier ? { shallowTokens: line } : {}),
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
      `[AgentEngine] fit price=${Math.round(price)} line=${Math.round(line)} ` +
      `y=${totalWindow} ask=${outputAsk(opts.maxTokens)} ` +
      `overshoot=${overshoot} Δ=${Math.round(this.compactor.depthFor(totalWindow))} ` +
      `deep=${cut?.cut ? (cut.deep ? 'yes' : 'no') : '-'} ` +
      `cut=${cut?.cut ? 'yes' : 'no'}${manualForce ? '(manual)' : toolForce ? '(tool)' : overflowLimit != null ? '(overflow)' : ''} ` +
      `target=${Math.round(cutTarget ?? line)} → ${Math.round(this.compactor.priceFullCopy(pipelineMessages, fixedOverhead))}` +
      (cut?.cut ? ` [${cut.strategies.join('+')}]` : ''),
    )
    const finalMessages = pipelineMessages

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
        summary: summaryChanged ? summaryAfter : undefined,
      }
      this.emitCompaction(event)
    }

    // The state block is appended AFTER compaction: it is per-turn context, not
    // history — it must never be summarized, truncated or moved off the end.
    // Its gauge section swaps in NOW: finalMessages is what this request
    // actually ships, so copyTokensOf(finalMessages, fixedOverhead) — the
    // copy's content price plus this request's overhead — is the honest
    // occupancy. NOT the anchor readers: both key on the last wire report
    // riding the messages, and after a cut that report prices the PRE-cut
    // request — a 110,535 report kept every reading at ~74% while the copy
    // shipped 54,005 (conv_20261120152212, 2026-11-21). A missing sentinel
    // (older call sites, tests) keeps the block as built.
    // 这一版请求的**输入**价（校准后的 wire 单位；fixedOverhead 已含状态块）。
    // 下面两处共用一份：表盘要它，`max_tokens` 的钳制也要它（见 wireMaxTokens）。
    const requestPrice = this.compactor.priceFullCopy(finalMessages, fixedOverhead)
    let stateBlockText: string | null = spResult.stateBlock
    if (stateBlockText !== null && stateBlockText.includes(CONTEXT_GAUGE_SENTINEL)) {
      // Swap the LAST occurrence, not String.replace's first match: every
      // user-content-bearing section (git paths, project text, disk-read
      // instructions, page title) renders BEFORE the gauge, and only
      // engine-built sections (continuation nudge, clock) follow it — a
      // literal sentinel inside user content must not eat the swap while the
      // real sentinel rides the wire verbatim and the gauge silently
      // disappears.
      const at = stateBlockText.lastIndexOf(CONTEXT_GAUGE_SENTINEL)
      // The RAW copy price rides along for the calibration loop: when this
      // request's usage report lands, wire / raw is the tokenizer factor the
      // next gauge quotes (compactor.copyTokens applies it).
      this.lastBuildCopyEstimate = copyTokensOf(finalMessages, fixedOverhead)
      stateBlockText = stateBlockText.slice(0, at)
        + buildContextWindowSection({ tokens: requestPrice, window: this.opts.contextLength || 128_000 })
        + stateBlockText.slice(at + CONTEXT_GAUGE_SENTINEL.length)
    }
    const stateBlock: AgentMessage | null = stateBlockText !== null
      ? {
          id: generateMsgId(),
          role: 'user',
          contentBlocks: [{ type: 'text', text: stateBlockText }],
          createdAt: new Date().toISOString(),
        }
      : null
    const requestMessages: AgentMessage[] = stateBlock ? [...finalMessages, stateBlock] : finalMessages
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
      stream: true
    })

    // Log request payload for debugging (full detail for spawned sub-agents)
    if (this.spawnSystemPrompt) {
      console.log('=== [SpawnedAgent] FULL SYSTEM PROMPT ===')
      console.log(systemPrompt)
      console.log('=== [SpawnedAgent] API MESSAGES ===')
      console.log(JSON.stringify(apiMessages, null, 2))
      console.log('=== [SpawnedAgent] TOOLS ===')
      console.log(enabledTools.map(t => t.name))
    }
    // Summary only — the full payload is dumped from the main process (see
    // `main/llm/request-dump.ts`), which has the post-hook bytes and a disk to
    // write them to. `prefix` is the fingerprint of what precedes the
    // conversation: two turns with the same one share a cacheable prefix.
    console.log('[LLM Request] model:', opts.model, 'messages:', requestMessages.length, 'tools:', enabledTools?.length ?? 0, 'sysPromptLen:', systemPrompt?.length ?? 0, 'prefix:', prefixFingerprint(systemPrompt, enabledTools), 'stateLen:', spResult.stateBlock?.length ?? 0, 'bodyLen:', JSON.stringify(body).length)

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

    // beforeLlmCall hook (skip for spawned agents)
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
    // Phase guard: only a live LLM stream can be steered. Every other status
    // keeps today's semantics — executing tools are committed, awaiting_* has
    // the composer disabled anyway, and a settled turn is a normal send.
    if (this.agentStatus.status !== 'streaming') {
      return { ok: false, reason: 'not_streaming', status: this.agentStatus.status }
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
  spawnSubAgent = (config: SpawnSubAgentConfig): SubAgentHandle => this.spawnManager.spawnSubAgent(config)
  /** agentId 续聊的父侧路由（2026-10-28）：注册表在 spawn-manager 上。 */
  followUpSubAgent = (subConvId: string, task: string): SubAgentHandle | null =>
    this.spawnManager.followUpCompleted(subConvId, task)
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
    this.continueLoop()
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
    this.loopCount = 0
    this.maxLoopCount = getLoopIterationLimit()
    this.isCancelled = false
    this.pendingToolIds = new Set()
    // A fresh conversation starts with a clean overflow re-aim (the shrunken
    // window belonged to the conversation that earned it) and a clean gated
    // scan watermark.
    this.contextWindowReaim = null
    this.gatedScan = { scannedMsgs: 0, hitCategories: new Set() }
    // A fresh conversation also drops the /compact re-aim: its cut target was
    // computed for a history that no longer exists. The summary cache is
    // cleared with it — a reset leaves nothing for the next conversation's
    // inject to re-key against.
    this.manualCompactActive = false
    this.compactor.seedHistorySummary(undefined, undefined)
    // context_compact's state dies with the conversation too: the one-shot
    // force has no next copy to slim, the per-turn cap has no turn, and the
    // mandated ids named messages this history no longer holds.
    this.pendingToolCompactForce = false
    this.toolCompactUsedThisTurn = false
    this.compactor.clearMandatedToolResultIds()
    // The epoch went with the history: its frozen base points at messages this
    // conversation no longer holds, and its growth curve measured that
    // history's rhythm. One state covers the base, the seam, the growth
    // samples and the baseline price (clearEpoch, PLAN-compaction-epoch D2).
    this.compactor.clearEpoch()
    // A fresh conversation has changed no files yet: the ledger (and the tree
    // rows it paints) go with the history. Emits only if there was anything.
    this.toolExecutor.fileChanges.clear()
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
    // The messages were replaced wholesale — the gated scan's watermark can no
    // longer trust its count, and the overflow re-aim belonged to whatever
    // history just left the engine.
    this.gatedScan = { scannedMsgs: 0, hitCategories: new Set() }
    this.contextWindowReaim = null
    // The history was replaced wholesale: the frozen base and its growth curve
    // describe a conversation that just left — the first post-resume build
    // re-assembles its own seam from the structural wedge (D11: the epoch is
    // not persisted, so a restart pays one full-price request, same as cold).
    this.compactor.clearEpoch()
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
    setTimeout(() => this.continueLoop(), 0)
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
  addToolResult = (toolUseId: string, content: string, isError: boolean, imageData?: string, maxTokens?: number): void => {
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
      if (this.pendingToolIds.delete(toolUseId) && this.pendingToolIds.size === 0 && !this.isAutoExecuting) this.continueLoop()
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
          }
        }
      }
    }

    this.pendingToolIds.delete(toolUseId)
    // 阶段完成协议（2026-11-11）：本批已有合法 finish_stage，且这是最后一个
    // 落地结果（同批的异步命令/审批释放之后）——回合在此结束，不再起 LLM 轮。
    // 先于调度器的拒绝：finish 是阶段级终止信号。
    if (this.pendingToolIds.size === 0 && !this.isAutoExecuting && this.consumeStageFinishTurnEnd()) {
      this.agentStatus = { status: 'completed' }
      this.resolveCompletionIfSpawned('completed')
    } else if (this.pendingToolIds.size === 0 && !this.isAutoExecuting && !this.planScheduler.kick()) this.continueLoop()
    else {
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
  // are ordered stages of ONE cut, not independent gates: price > T decides
  // whether to cut, a cut lands at T − Δ, and each tier is a cap on how much
  // that single pass may take.
  //
  //   1. drop synthetic messages   5. hard truncate (oldest prefix)
  //   2. nano archive tool_results 6. one summary + compensation block
  //   3. strip stale thinking         (verbatim user replays, dropped-read
  //   4. light drop tool cycles       reminders, coverage header)
  //
  // Four force sources resolve into that one cut in prepareLoopRequest:
  // provider overflow, manual /compact (0.60b), the model's context_compact
  // (light depth, no hard), and the passive price > T predicate. Between cuts,
  // schedulePostTurnCompaction materializes the next base predictively once
  // the copy crosses T − Δ, so the request path ships a frozen copy instead
  // of blocking on a summary LLM call. Step floors live next to the steps
  // they guard in engine/context-compactor.ts; the input-side budget (output
  // reservation removed) is engine/window-budget.ts.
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
          // A structured body (three sections) needs more room than the old
          // 500-token prose paragraph — one-shot cost is negligible next to the
          // conversation it serves.
          maxOutputTokens: 900
        }
      )
    } catch (err) {
      console.warn('[AgentEngine] history summary failed, using plain truncation:', err)
      return ''
    }
  }
}
