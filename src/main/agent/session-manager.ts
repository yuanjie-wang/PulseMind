/**
 * Agent session manager (PLAN-0.3.5 M1.4④): hosts AgentEngine instances in
 * the main process, keyed by sessionId. Mirrors the renderer's
 * useChatManagers/useConversationEngine assembly (manager construction,
 * preference loading, engine option building) but with the main-process host
 * and direct service access — no IPC round-trips.
 */
import { platform, release, arch } from 'node:os'
import { AgentEngine, type AgentEngineOptions } from '../../renderer/src/agent/AgentEngine'
import type { AgentMessage, AgentStatus, ContentBlock, ImageBlock, Plan } from '../../renderer/src/types/agent'
import { ToolManager } from '../../renderer/src/tools/ToolManager'
import { SkillManager } from '../../renderer/src/skills/SkillManager'
import { BUILT_IN_SKILLS } from '../../renderer/src/skills/built-in-skills'
import { MemoryManager } from '../../renderer/src/memory/MemoryManager'
import { KnowledgeManager } from '../../renderer/src/knowledge/KnowledgeManager'
import { createLlmAdapter } from '../../renderer/src/llm'
import { SkillKeywordAgent } from '../../renderer/src/agent/one-shot-agent'
import type { PlatformInfo } from '../../shared/types/electron-bridge'
import { setHost } from '../../renderer/src/agent/host'
import { mainHost } from './main-host'
import { bindLiveSkillManager } from './live-skill-registry'
import { logMain, describeError } from '../main-log'
import { loadSessionFileChanges, saveSessionFileChanges } from './session-file-changes-store'
import { resetConversationTaskBaselines } from '../preview/task-baseline'

/** Evict the oldest entries from an insertion-ordered Map once it exceeds
 *  `maxSize`, trimming down to `keepSize`. Unlike `map.clear()`, this preserves
 *  recent keys so the next diff never re-ships every settled block in history
 *  in one multi-MB IPC burst. */
export function trimMapLRU<K, V>(map: Map<K, V>, maxSize: number, keepSize: number): void {
  if (map.size <= maxSize) return
  let toDelete = map.size - keepSize
  for (const key of map.keys()) {
    if (toDelete <= 0) break
    map.delete(key)
    toDelete--
  }
}
import { settingsStore } from '../storage/settings-store'
import { toolPreferencesStore } from '../storage/tool-preferences-store'
import { skillStore } from '../storage/skill-store'
import { SKILLS_DIR, WORKSPACE_DIR } from '../storage'
import { updateConversationOrigin, setConversationProject, getConversationProjectId, getConversationApprovalMode, setConversationApprovalMode, getConversationPlanMode, getConversationWorkMode, getConversationProfileId, setConversationProfile, deriveConvType, listMemorySweepCandidates, getConversation, updateMessageStats, getLastCompaction, setLastCompaction, setConversationWorkspaceDir, getConversationWorkspaceDir, rebindConversationsFromWorkspaceDir as rebindConversationsInDb, addSessionWorktree, listSessionWorktrees, removeSessionWorktreePath } from '../storage/conversation.db'
import { judgeSweepCandidate, nextSweepDelayMs, sweepIntervalMs, SWEEP_ACTIVE_WINDOW_MS, SWEEP_BATCH_LIMIT, SWEEP_MIN_MESSAGES, SWEEP_MIN_DELTA } from '../../shared/memory-sweep'
import { setMemorySweepTrigger, setSopDistillTrigger } from '../ipc/memory.handler'
import { distillSop as runSopDistill, isSopDistilling } from './sop-runner'
import { judgeSopCandidate, sortBySopPriority, SOP_SWEEP_BATCH } from '../../shared/sop-sweep'
import { isLivePage } from '../../shared/memory-pages'
import { listMemoryPages, recordSopFailedAttempt } from '../storage/memory-pages-store'
import { migrateExperiencesToPages, listFlatMemoriesForMigration, fallbackFlatMemoryOps, applyFlatMemoryMigration } from '../services/memory-migration'
import { resolveConversationWorkspace, ensureHostedConversationWorkspace, classifyWorkspaceDirStatus } from '../storage/conversation-workspace'
import { projectStore } from '../storage/project-store'
import { serverManager } from '../mcp/MCPServerManager'
import { composeExpertInstructions, toExpertRefCatalogs, type ExpertRefCatalogs } from '../../shared/expert-context'
import type { ExpertProfile, ExpertRuntimeContext } from '../../shared/types/expert'
import type { PipelineContract } from '../../shared/workflow/contract'
import type { StageFinishConfig } from '../../shared/workflow/finish-tool'
import type { SurfaceDescriptor } from '../../shared/ui-surface/types'
import { sessionSandbox, setSessionBackgroundExitListener, setSessionWorktreeGrantListener, type SessionSandboxContext } from '../sandbox/session-context'
import { resolveRealTarget } from '../sandbox/real-path'
import { svcReapBackgroundPids as reapBackgroundPids, svcReapSessionShells as reapSessionShells, svcExecLogs, svcIsBackgroundPidAlive, svcListBackground } from '../services/terminal'
import { agentClientRegistry } from './client-registry'
import { browserService } from '../browser/BrowserService'
import { diffMessageStats, messageStatsSignature } from '../../shared/agent-session/message-stats'
import { isActiveStatus } from '../../shared/agent-session/mirror'
import { BACKGROUND_NOTICE_MARKER } from '../../shared/background-notice'
import { messageContentSignature } from '../../shared/agent-session/message-content'
import { setLoopIterationLimit } from '../../renderer/src/agent/agent-utils'
import { setSubAgentParallelLimit } from '../../renderer/src/agent/engine/subagent-limiter'
import { pickApprovalMode } from '../../shared/sandbox/policy'
import type { SandboxApprovalMode } from '../../shared/sandbox/policy'
import { DEFAULT_PROJECT_ID, projectWorkspaceDirs } from '../../shared/types/project'
import type { AppSettings, LlmProfile } from '../../shared/types/settings'
import { getBundledRipgrepPath, getPlatformName } from '../services/platform-info'
import { perfTime } from '../perf/perf-log'
import { keepAwake } from '../system/keep-awake'
import { rememberLastUsedApprovalMode, rememberLastUsedProfileId, seedLastUsedDefaults } from './last-used-defaults'
import type { AgentEventData, PlanSnapshot, AgentSessionCreateOptions, PageContext, StatusToolInfo, StatusSnapshot, ModelState, CompactionEvent, SessionFileChange } from '../../shared/agent-protocol'

/** Active working directory first, then every project workspace (deduped,
 *  blank entries dropped). This is the list the write jail, prompt section and
 *  workbench treat as "the session's workspaces". */
function mergeWorkspaceDirs(active: string, ...lists: Array<readonly string[] | undefined>): string[] {
  const out: string[] = []
  for (const raw of [active, ...lists.flatMap((list) => list ?? [])]) {
    const dir = typeof raw === 'string' ? raw.trim() : ''
    if (dir && !out.includes(dir)) out.push(dir)
  }
  return out
}

interface Managers {
  toolManager: ToolManager
  skillManager: SkillManager
  memoryManager: MemoryManager
  knowledgeManager: KnowledgeManager
  skillKeywordAgent: SkillKeywordAgent
  platformInfo: PlatformInfo
}

interface SessionEntry {
  engine: AgentEngine
  agentId: string
  title?: string
  createdAt: string
  /** Client that owns the session: 'local' (desktop UI) or a ws clientId. */
  clientId: string
  /** Per-session engine config that a settings-driven refresh must not clobber:
   *  prompt/tool overrides (also engine instance state) and the approval mode a
   *  session was created with (explicit override for unattended sessions). */
  pinned: {
    systemPromptOverride?: string
    allowedTools?: string[]
    /** Create-time internal expert pack (the assistants): owns this session's
     *  expert identity for its whole life — DB-bound experts never apply. */
    expertProfile?: ExpertProfile
    /** Approval mode the session's creator demanded (derived sessions run
     *  unattended). Set = nothing else can change it, ever. */
    approvalOverride?: SandboxApprovalMode
    /** LLM profile the session's creator demanded (a routine pinned to one
     *  model). Set = refreshOptions re-resolves THIS profile, so a global
     *  model switch cannot move the session off its chosen model. */
    profileId?: string
    /** 流水线阶段的完成协议（2026-11-11）：pinned 全程不变，refreshOptions
     *  原样重挂——阶段会话的 finish_stage 不会因设置刷新而消失。 */
    stageFinish?: StageFinishConfig
  }
  /** The create-time internal assistant pack (derived sessions such as the
   *  form/tool assistants). refreshOptions replaces the option bag wholesale,
   *  so this runtime context is re-attached there. */
  expertState?: ExpertRuntimeContext | null
}

/** Global concurrency guard (M2.2): at most N agent loops run at once.
 *  N is user-configurable (`settings.maxConcurrentLoops`, default 2); extra
 *  asks queue and are scheduled per-session-fairly (fewest active loops first,
 *  oldest arrival breaking ties) so one long-running session cannot starve
 *  every other session. */
const DEFAULT_MAX_CONCURRENT_LOOPS = 2
const MAX_CONCURRENT_LOOPS_CEILING = 16

interface WaitingLoop {
  sessionId: string
  /** Per-entry stop flag: stopExecution marks parked asks so a woken ask
   *  declines a turn that was already settled while it sat in the queue. */
  parked: { stopped: boolean }
  seq: number
  resolve: (granted: boolean) => void
}

type SessionEventSink = (sessionId: string, data: AgentEventData) => void

/** Map the engine's held tool_use blocks onto the wire's compact summaries. */
function statusToolsOf(tools: Array<{ id: string; name: string; input?: unknown }>): StatusToolInfo[] {
  return tools.map((t): StatusToolInfo => ({
    toolUseId: t.id,
    name: t.name,
    detail: JSON.stringify(t.input ?? {}).slice(0, 200),
    ...(t.name === 'ask_user' ? { args: t.input } : {}),
  }))
}

/** Statuses at which emitMessages re-diffs tool runtime state from scratch
 *  (see the reconciliation comment in emitMessages). Deliberately excludes
 *  awaiting_* — the turn is parked mid-decision there, not finished. */
const TERMINAL_SWEEP_STATUSES = new Set(['completed', 'error', 'idle'])

/** Project an engine status onto the wire's status carrier — the ONE place the
 *  live event and the re-attach snapshot agree on which optional fields a word
 *  carries (`error`'s reason; `retrying`'s count, delay and message;
 *  `awaiting_extension`'s reached/cap loop counts — the unattended routine
 *  runner settles on this word and records the numbers in the run row). */
function statusSnapshotOf(status: AgentStatus): StatusSnapshot {
  return {
    status: status.status,
    ...(status.status === 'error' ? { error: status.error } : {}),
    ...(status.status === 'retrying'
      ? { attempt: status.attempt, maxRetries: status.maxRetries, delayMs: status.delay, message: status.message,
          // The overflow re-aim's live window hint (see AgentStatus.contextWindow)
          // — the renderer ring's denominator needs it when the provider just
          // corrected a phantom profile number.
          ...(status.contextWindow != null ? { contextWindow: status.contextWindow } : {}) }
      : {}),
    ...(status.status === 'awaiting_extension' ? { currentCount: status.currentCount, limit: status.limit } : {}),
    ...((status.status === 'awaiting_approval' || status.status === 'awaiting_user_input')
      ? { tools: statusToolsOf(status.tools) }
      : {}),
  }
}

/** 运行中回合的 TurnClock 锚点（2026-11-20「处理时间偏差太大」）：status 事件
 *  与重连快照都捎带（两处 spread 同一 helper，口径不会分叉）。渲染端据此显示
 *  live 总时长、按运行段外推、存档落近似总章。时钟停了不带——undefined 是
 *  「没有回合在跑」，0 会是假话；停靠在等待状态时照带（isActive 为真），
 *  值是排除等待段后的累计，渲染端冻结显示。 */
function turnMsOf(sessions: Map<string, SessionEntry>, sessionId: string): { turnMs?: number } {
  // turnClock 可选读：测试桩引擎与异构宿主不带时钟——不携带即诚实缺席，
  // 绝不因探测报错拖垮状态事件本身。
  const clock = (sessions.get(sessionId)?.engine as { turnClock?: { isActive(): boolean; elapsed(): number } } | undefined)?.turnClock
  return clock?.isActive() ? { turnMs: Math.round(clock.elapsed()) } : {}
}

/** 当前 epoch 切深线（2026-11-22）：随 status 事件与重连快照两处捎带，环的
 *  nano 投影按它给 tail 定价。0 = 引擎还没构建过请求（新会话/重置后）——
 *  渲染端据此回落冷启动线，不把 0 当一条真实的切深线。可选读：桩引擎与异构
 *  宿主不带该字段，缺席即回落，绝不因探测拖垮状态事件。 */
function epochTargetOf(sessions: Map<string, SessionEntry>, sessionId: string): { epochTarget?: number } {
  const target = (sessions.get(sessionId)?.engine as { epochTarget?: number } | undefined)?.epochTarget
  return typeof target === 'number' && target > 0 ? { epochTarget: target } : {}
}

function sessionPlatformInfo(): PlatformInfo {
  const p = platform()
  return {
    platform: p,
    platformName: getPlatformName(p),
    release: release(),
    arch: arch(),
    ripgrepPath: getBundledRipgrepPath(),
  }
}

/** The state block's `## Current Page` source for a desktop session
 *  (2026-11-04): the conversation's OWN built-in browser pane, read live each
 *  time the block is built. Pulled rather than pushed at ask time because the
 *  block rebuilds on every tool-loop iteration — a page the agent just
 *  navigated must not be reported as the one it left. Two values only
 *  (url + title); `source: 'builtin'` is what makes the section name the
 *  `browser` tool instead of the extension's `page_*` family. */
function builtinPageContextProvider(sessionId: string): () => PageContext | null {
  return () => {
    const page = browserService.currentPageOf(sessionId)
    return page ? { url: page.url, title: page.title, source: 'builtin' } : null
  }
}

/**
 * 死 pid 不上屏（2026-12-29，Windows 实报「卡片永远宣称后台运行中」）。
 * tool_use 块上的 backgroundPid 随块持久化；diff 通道（emitToolStatusDiff）
 * 早已用 svcIsBackgroundPidAlive 拦死 pid，但整卷消息载荷原样携带块对象——
 * 重开/重载的镜像从 DB 拿回带 pid 的块，CommandCard 的「后台运行中」行和
 * kill 钮对一个早已退出的进程永远成立。清洗只做在出线的载荷上：纯替换、
 * 不动引擎块本身（引擎侧的 exec_kill 鉴权还读这个字段），判活与 diff 同一扇门。
 * 无 pid 的块走 some() 短路，append 热路径上的常态是零分配。
 */
export function withoutDeadBackgroundPids(messages: AgentMessage[]): AgentMessage[] {
  let out: AgentMessage[] | null = null
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    const blocks = msg.contentBlocks
    if (!blocks?.length) continue
    const carriesPid = blocks.some(
      (b) => b.type === 'tool_use' && (b as { backgroundPid?: number }).backgroundPid != null,
    )
    if (!carriesPid) continue
    let touched = false
    const next = blocks.map((block) => {
      if (block.type !== 'tool_use') return block
      const pid = (block as { backgroundPid?: number }).backgroundPid
      if (typeof pid !== 'number' || pid <= 0 || svcIsBackgroundPidAlive(pid)) return block
      touched = true
      const cleaned = { ...block } as typeof block
      delete (cleaned as { backgroundPid?: number }).backgroundPid
      return cleaned
    })
    if (touched) {
      if (!out) out = messages.slice()
      out[i] = { ...msg, contentBlocks: next }
    }
  }
  return out ?? messages
}

/** Exported for the transport tests (`tests/turn-duration.test.ts`); the app
 *  only ever uses the singleton below. */
export class AgentSessionManagerImpl {
  private sessions = new Map<string, SessionEntry>()
  /** In-flight creations — ask/cancel/history/engineCall await these so a
   *  command that races the create (renderer fires both back-to-back) lands
   *  after the session is registered. */
  private pendingCreates = new Map<string, Promise<void>>()
  private managersPromise: Promise<Managers> | null = null
  private managers: Managers | null = null
  private eventSinks = new Set<SessionEventSink>()
  /** Per-session length of the last 'messages' snapshot for append diffing. */
  private lastSentLen = new Map<string, number>()
  private runningLoops = 0
  private maxConcurrentLoops = DEFAULT_MAX_CONCURRENT_LOOPS
  /** Active loop count per session — the fairness score when scheduling queued asks. */
  private activeLoopsBySession = new Map<string, number>()
  /** Queue of asks waiting for a loop slot. `parked` is the per-entry stop flag:
   *  dispatchEngineCall('stopExecution') marks/declines this session's entries so
   *  a turn settled while queued never starts unobserved (review_20260923 M1). */
  private waitingLoops: WaitingLoop[] = []
  private waitingSeq = 0
  /** Per-session registry of tool_use runtime state (status|exitCode|outputLen) for in-place diffing. */
  private toolStatusRegistry = new Map<string, Map<string, string>>()
  /** Per-session registry of message-level stat signatures (the turn's wall
   *  clock / token counts) for the same in-place diffing. */
  private messageStatsRegistry = new Map<string, Map<string, string>>()
  private messageContentRegistry = new Map<string, Map<string, string>>()

  constructor() {
    // 投递守门计时器（PLAN-background-tasks E #2）：渲染端三触发点（正在看/
    // busy→completed 边沿/切回会话）是「尽力而为」——用户一直不切回、窗口失
    // 焦、或边沿恰好错过，通知就一直躺在引擎队列里。主进程每 30s 扫一遍：有
    // 未投递通知 && 引擎空闲 && 全局槽位有空 && 不在投递中 → 自动开一回合汇
    // 报。deliverBackgroundNotice 自带幂等闸门，与渲染端触发竞态安全。
    this.deliverSweepTimer = setInterval(() => {
      for (const [sessionId, entry] of this.sessions) {
        if (entry.engine.backgroundNotices.length === 0) continue
        if (isActiveStatus(entry.engine.agentStatus)) continue
        if (this.deliveringBackground.has(sessionId)) continue
        if (this.runningLoops >= this.maxConcurrentLoops) continue
        void this.deliverBackgroundNotice(sessionId).catch(() => { /* sweep retries in 30s */ })
      }
    }, 30_000)
    this.deliverSweepTimer.unref()
    // 后台任务唤醒（2026-10-28）：terminal.ts 在后台子进程 exit 的同一拍把
    // (sessionId, pid, code) 推到这里，转发给属主会话的引擎排队——引擎在下一次
    // 请求构建时把未投递的通知渲染进 state block（一次性）。引擎不存在（会话
    // 已关/重建中）就静默丢：exec_logs 的日志尾巴仍是完整的发现通道。
    setSessionBackgroundExitListener((sessionId, pid, code) => {
      try {
        this.sessions.get(sessionId)?.engine.enqueueBackgroundNotice(pid, code)
      } catch (err) {
        console.warn(`[AgentSession] background exit notice failed (${sessionId} pid=${pid}):`, err)
      }
      // 完成事件面（PLAN-background-tasks B）：后台进程退出同拍发 session 事件
      // ——渲染端据此亮侧栏灯/减后台计数/触发投递与系统通知。此前 exit 对 UI
      // 完全不可见（唤醒只搭下一次请求的车）。
      try {
        this.emit(sessionId, { type: 'background_task', phase: 'exit', pid, code })
      } catch (err) {
        console.warn(`[AgentSession] background exit event failed (${sessionId}):`, err)
      }
    })
    // Worktree grant persistence (worktree follow-up, 2026-12-17): git.service
    // reports agent-created trees here (it cannot import the storage layer
    // without dragging the Electron-ABI SQLite chain into plain-Node tests).
    setSessionWorktreeGrantListener((sessionId, treePath) => {
      addSessionWorktree(sessionId, treePath)
    })
  }

  /** Subscribe to session events (the IPC bridge forwards these to renderers). */
  onEvent(sink: SessionEventSink): () => void {
    this.eventSinks.add(sink)
    return () => this.eventSinks.delete(sink)
  }

  private emit(sessionId: string, data: AgentEventData): void {
    // 逐 sink 隔离：一个 sink 抛异常（webContents 正在销毁、ws send 失败）不得
    // 中断兄弟 sink，更不得把异常沿 notify() 掷回引擎——notify 在引擎的结算
    // 路径上被同步调用（handleEndTurnResponse），一个坏 sink 曾因此吞掉
    // resolveCompletionIfSpawned，派发方的 `await waitForCompletion()` 永远
    // 挂起，整回合停在 busy（conv_20260929224057，5 专家评审 4 个不结算、
    // 光标常亮数小时）。
    for (const sink of this.eventSinks) {
      try { sink(sessionId, data) } catch (err) {
        console.warn(`[AgentSession] event sink failed (${sessionId} ${String((data as { type?: string }).type)}):`, err)
      }
    }
  }

  /** Approval precedence, in one place: an explicit per-session override (derived
   *  sessions run unattended) > the conversation's own stored choice (the
   *  composer's 授权 button writes it, as does the panel's) > DEFAULT_APPROVAL_MODE.
   *  Re-read per call, so changing the level takes effect on the conversation's
   *  next message. */
  private effectiveApprovalMode(sessionId: string, entry: SessionEntry): SandboxApprovalMode {
    return pickApprovalMode(entry.pinned.approvalOverride, getConversationApprovalMode(sessionId))
  }

  /** Model precedence, in one place (mirrors effectiveApprovalMode): the
   *  create-time pin (a routine's model choice) > the conversation's own stored
   *  choice (the composer's 模型下拉 writes it, as does the panel's) >
   *  undefined, which resolveProfile resolves to the global default. */
  private effectiveProfileId(sessionId: string, entry: SessionEntry): string | undefined {
    return entry.pinned.profileId ?? getConversationProfileId(sessionId)
  }

  private emitMessages(sessionId: string, messages: AgentMessage[]): void {
    // PLAN-long-task-perf M0-T2: the every-notify full-history diff is one of
    // the two suspects the perf gate watches (B1). The wrapper keeps the body
    // byte-identical and prints one [perf] line per call when the gate is on.
    perfTime(`emitMessages conv=${sessionId} msgs=${messages.length}`, () => this.emitMessagesInner(sessionId, messages))
  }

  private emitMessagesInner(sessionId: string, messages: AgentMessage[]): void {
    const lastLen = this.lastSentLen.get(sessionId) ?? 0
    const previous = this.messageContentRegistry.get(sessionId) ?? new Map<string, string>()
    const content = new Map(messages.map(message => [message.id, messageContentSignature(message)]))
    // Equal-length history replacement is not an append either.
    const replaced = messages.slice(0, lastLen).some(message => previous.size > 0 && !previous.has(message.id))
    if (messages.length >= lastLen && !replaced) {
      const items = messages.slice(lastLen)
      // A zero-item append is a no-op for an up-to-date client, but a client
      // whose mirror is ahead of `lastLen` (it hydrated optimistically before
      // this session existed) would apply it as a truncation to empty and tear
      // its view down. Nothing to append means nothing to send.
      if (items.length > 0) {
        this.emit(sessionId, { type: 'messages_append', fromIndex: lastLen, items: withoutDeadBackgroundPids(items) as unknown[] })
        // The append just delivered these messages' current stats, so record
        // them as sent: the diff below exists for what changes AFTER a message
        // is on the wire, and re-shipping the same numbers on every append
        // would re-render every client for nothing.
        const stats = this.messageStatsRegistry.get(sessionId) ?? new Map<string, string>()
        for (const item of items) stats.set((item as AgentMessage).id, messageStatsSignature(item as AgentMessage))
        this.messageStatsRegistry.set(sessionId, stats)
      }
    } else {
      // Truncation (regeneration/compaction) — ship the full list.
      this.emit(sessionId, { type: 'messages', messages: withoutDeadBackgroundPids(messages) as unknown[] })
      this.toolStatusRegistry.delete(sessionId)
      this.messageStatsRegistry.delete(sessionId)
    }
    if (messages.length >= lastLen && !replaced) {
      const updates = withoutDeadBackgroundPids(messages.slice(0, lastLen).filter(message => previous.get(message.id) !== content.get(message.id)))
      if (updates.length > 0) this.emit(sessionId, { type: 'messages_update', items: updates })
    }
    this.messageContentRegistry.set(sessionId, content)
    this.lastSentLen.set(sessionId, messages.length)
    // Reconciliation point for the diff channels below. Every diff assumes the
    // client saw everything ever shipped — which stops holding the moment a
    // mirror is rebuilt behind the manager's back: a conversation re-open
    // hydrates from DB (runtime fields absent), a renderer reload remounts the
    // hook with empty state, and any single dropped event is never re-sent
    // because the registry says it was. The client cannot ask for a re-diff,
    // so the manager re-diffs from scratch at the one moment the user is
    // guaranteed to be looking at the result: the turn's terminal notify
    // (completed / error, or idle after 停止). Clearing the registries makes
    // THIS emit re-ship every tool block's current runtime state, so a patch
    // lost mid-turn heals here instead of sticking as 执行状态未知 forever.
    const entry = this.sessions.get(sessionId)
    if (entry && TERMINAL_SWEEP_STATUSES.has(entry.engine.agentStatus.status)) {
      this.toolStatusRegistry.delete(sessionId)
      this.messageStatsRegistry.delete(sessionId)
    }
    this.emitToolStatusDiff(sessionId, messages)
    this.emitMessageStatsDiff(sessionId, messages)
  }

  /**
   * tool_use blocks mutate IN PLACE (pending → running → completed, exitCode,
   * terminal output) without changing the messages array length. Diff each
   * block's runtime signature and ship only the changed entries so the
   * renderer's mirror reflects approvals/progress/completion.
   *
   * The spawn link (subConvId/planNodeId) rides the same diff and for the same
   * reason: spawn_agent writes it while executing, i.e. long after the assistant
   * message it belongs to was appended, so a snapshot-only transport would never
   * deliver it — the DAG node click and the card's sub-agent preview both had
   * nothing to open with.
   */
  private emitToolStatusDiff(sessionId: string, messages: AgentMessage[]): void {
    const registry = this.toolStatusRegistry.get(sessionId) ?? new Map<string, string>()
    const updates: Array<{ messageId: string; toolUseId: string; status?: string; exitCode?: number; output?: string; subConvId?: string; planNodeId?: string; backgroundPid?: number; ui?: SurfaceDescriptor }> = []
    for (const msg of messages) {
      for (const block of msg.contentBlocks ?? []) {
        if (block.type !== 'tool_use') continue
        const tu = block as { id?: string; status?: string; exitCode?: number; output?: string; subConvId?: string; planNodeId?: string; backgroundPid?: number; ui?: SurfaceDescriptor }
        const key = `${msg.id}:${tu.id ?? ''}`
        const output = typeof tu.output === 'string' ? tu.output : undefined
        const cappedOutput = output && output.length > 200_000 ? output.slice(0, 200_000) : output
        // DEAD pids stay off the wire (PLAN-background-tasks D): the turn-terminal
        // reconciliation sweep below re-ships every settled block, and a
        // re-shipped backgroundPid would resurrect the renderer's strip row /
        // sidebar running-count for a process whose exit event already fired
        // (and will never fire again). Alive = in backgroundByPid right now —
        // the exit handler deletes membership in the same beat it pushes the
        // session wake. The block KEEPS its field (hydration and the kill
        // button read the mirror/DB copy); only the diff omits it.
        const bgAlive = typeof tu.backgroundPid === 'number' && tu.backgroundPid > 0 && svcIsBackgroundPidAlive(tu.backgroundPid)
        const shippedPid = bgAlive ? tu.backgroundPid : undefined
        // PLAN-ui-surfaces: the card mirror rides the same diff — its presence
        // is part of the signature so the first notify AFTER addToolResult's
        // in-place mirror write ships it (the in-place write itself happens
        // after that notify, exactly like `output`).
        const signature = `${tu.status ?? ''}|${tu.exitCode ?? ''}|${cappedOutput ? cappedOutput.length : 0}|${cappedOutput ? cappedOutput.slice(-80) : ''}|${tu.subConvId ?? ''}|${tu.planNodeId ?? ''}|${shippedPid ?? ''}|${tu.ui ? 1 : 0}`
        if (registry.get(key) === signature) continue
        registry.set(key, signature)
        updates.push({
          messageId: msg.id,
          toolUseId: tu.id ?? '',
          status: tu.status,
          exitCode: tu.exitCode,
          output: cappedOutput,
          subConvId: tu.subConvId,
          planNodeId: tu.planNodeId,
          ...(bgAlive ? { backgroundPid: tu.backgroundPid } : {}),
          ...(tu.ui !== undefined ? { ui: tu.ui } : {}),
        })
      }
    }
    trimMapLRU(registry, 4000, 3500)
    this.toolStatusRegistry.set(sessionId, registry)
    if (updates.length > 0) this.emit(sessionId, { type: 'tool_status', updates })
  }

  /**
   * MESSAGE-level stats mutate in place for the same reason tool blocks do, and
   * one of them defines what the user reads as the task's duration: the engine
   * stamps the turn's wall clock (user send → last output character, thinking
   * and tool rounds included) onto the last assistant message when the turn
   * ends — which is after that message was appended, so the length diff above
   * has already run and would never carry it. Without this the chat showed the
   * final answer's own LLM round (user feedback 2026-09-16).
   */
  private emitMessageStatsDiff(sessionId: string, messages: AgentMessage[]): void {
    const registry = this.messageStatsRegistry.get(sessionId) ?? new Map<string, string>()
    const updates = diffMessageStats(registry, messages)
    trimMapLRU(registry, 4000, 3500)
    this.messageStatsRegistry.set(sessionId, registry)
    if (updates.length > 0) {
      // Persist, don't just announce. The turn total is stamped on an assistant
      // message AFTER that row was inserted, and `upsertMsg` only runs on a full
      // save — one a finished turn no longer triggers — so the number used to
      // reach the renderer's mirror and die there: reopening the conversation
      // read the single-round value straight back out of the DB
      // (用户反馈 2026-11-06，「处理时间只算了一部分」).
      for (const u of updates) {
        updateMessageStats(u.messageId, {
          processingMs: u.processingMs,
          ttftMs: u.ttftMs,
          requestMs: u.requestMs,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          promptCacheHitTokens: u.promptCacheHitTokens,
        })
      }
      this.emit(sessionId, { type: 'message_stats', updates })
    }
  }


  /** Assemble the shared managers once (mirrors useChatManagers.loadPrefs). */
  async ensureManagers(): Promise<Managers> {
    if (this.managers) return this.managers
    if (!this.managersPromise) {
      this.managersPromise = (async () => {
        // Route the whole agent graph through the main-process host BEFORE any
        // engine is constructed (the renderer bridge default throws in main).
        setHost(mainHost)

        const [toolPrefs, skillPrefs, importedDefs] = await Promise.all([
          toolPreferencesStore.get(),
          Promise.resolve(skillStore.get()),
          skillStore.listImported(),
        ])

        const toolManager = new ToolManager()
        toolManager.applyPreferences(toolPrefs)

        const skillManager = new SkillManager()
        for (const def of importedDefs) skillManager.registerSkill(def)
        skillManager.applyPreferences(skillPrefs)

        await skillStore.ensureBuiltInSkills(BUILT_IN_SKILLS).catch((e) =>
          console.error('[session-manager] ensureBuiltInSkills failed:', e)
        )
        const seededPrefs = skillManager.getPreferences()
        if (seededPrefs.skillKeywords) skillStore.set(seededPrefs)

        this.managers = {
          toolManager,
          skillManager,
          memoryManager: new MemoryManager(),
          knowledgeManager: new KnowledgeManager(),
          skillKeywordAgent: new SkillKeywordAgent(),
          platformInfo: sessionPlatformInfo(),
        }
        // UI zip 导入/删除的活体登记口（live-skill-registry）：共享 manager
        // 装配完成即绑入——此后 skills.handler 的 import/delete 才能对这份
        // 注册表做增量，否则只动盘、引擎要重启才看得见。
        bindLiveSkillManager(this.managers.skillManager)
        const startupSettings = await settingsStore.get()
        await this.syncFeatureToggles(this.managers, startupSettings)
        this.syncRunLimits(startupSettings)
        this.seedCompileWatermark(this.managers.memoryManager, startupSettings)
        // P2 (PLAN-memory-extraction-dedup): the merge layer's own sweep — a
        // few minutes after startup so first paint never waits on an LLM call.
        // 页面编译层（M6）：取代旧扁平归并 sweep，同一 3 分钟启动位。
        setTimeout(() => {
          void this.runMemoryCompileSweep().catch((e) => console.warn('[session-manager] memory compile failed:', e))
        }, 3 * 60 * 1000).unref?.()
        this.scheduleMemorySweep()
        // SOP 固化入口（PLAN-experience-sop 刀三）：IPC → 托管无人值守运行
        setSopDistillTrigger((pageId) => runSopDistill(pageId))
        // M5：一次性迁移（幂等旗标）；fire-and-forget，不挡首绘
        void this.runMemoryPagesMigration().catch((e) => console.warn('[memory-migration] failed:', e))
        return this.managers
      })()
    }
    return this.managersPromise
  }

  /** Seed the compile watermark from settings.json (memoryCompileWatermark)。 */
  private seedCompileWatermark(memoryManager: MemoryManager, settings: AppSettings): void {
    const w = settings.memoryCompileWatermark
    memoryManager.seedCompileWatermark({
      lastRunAt: w?.lastRunAt ? new Date(w.lastRunAt).getTime() : 0,
      lastCount: w?.lastCount ?? 0,
      lastAttemptAt: w?.lastAttemptAt ? new Date(w.lastAttemptAt).getTime() : 0,
      lastCursorAt: w?.lastCursorAt ? new Date(w.lastCursorAt).getTime() : 0,
    })
  }

  /** Seed the merge layer's LLM config onto the shared manager. The merge
   *  reads these instance fields; without the pre-seed it ran on whichever
   *  profile the previous sweep left behind (review 2026-10-10 中4).
   *  setConfig refuses to swap the config while a merge is in flight (中5). */
  private seedLlmConfig(memoryManager: MemoryManager, profile: LlmProfile): void {
    memoryManager.setConfig(profile.apiKey ?? '', profile.baseURL, createLlmAdapter(profile.provider ?? 'anthropic'), profile.model, profile.maxTokens)
  }

  /** 页面编译 sweep（M6）：到期则跑一轮 ensurePagesCompiled 并持久化 watermark。
   *  `profile` 缺席（启动定时器）回落活动模型——与代理同一解析序。 */
  async runMemoryCompileSweep(profile?: LlmProfile): Promise<boolean> {
    if (!this.managers) return false
    const memoryManager = this.managers.memoryManager
    const p = profile ?? (await this.resolveActiveLlmProfile())
    if (p) this.seedLlmConfig(memoryManager, p)
    const ran = await memoryManager.ensurePagesCompiled()
    const w = memoryManager.getCompileWatermark()
    // 每次触碰都持久化（含纯尝试）：lastAttemptAt 活过重启是空转帽的前提
    if (w.lastRunAt === 0 && !w.lastAttemptAt && !w.lastCursorAt) return ran
    await settingsStore.update((s0) => ({
      ...s0,
      memoryCompileWatermark: {
        ...(w.lastRunAt !== 0 ? { lastRunAt: new Date(w.lastRunAt).toISOString() } : {}),
        lastCount: w.lastCount,
        ...(w.lastAttemptAt ? { lastAttemptAt: new Date(w.lastAttemptAt).toISOString() } : {}),
        ...(w.lastCursorAt ? { lastCursorAt: new Date(w.lastCursorAt).toISOString() } : {}),
      },
    })).catch((e) => console.warn('[session-manager] compile watermark persist failed:', e))
    return ran
  }

  /** M5 一次性迁移：经验池字节平移 + 扁平记忆确定性落页（LLM 归并进 M6 的
   *  compile pass 波次——本步先保数据连续与可检索）。旧表/旧目录冻结不删。 */
  private async runMemoryPagesMigration(): Promise<void> {
    if (!this.managers) return
    const settings = await settingsStore.get()
    if (settings.memoryPagesMigratedAt) return
    const expCount = migrateExperiencesToPages()
    const flatRows = listFlatMemoriesForMigration()
    const memCount = applyFlatMemoryMigration(fallbackFlatMemoryOps(flatRows))
    await settingsStore.update((s0) => ({ ...s0, memoryPagesMigratedAt: new Date().toISOString() }))
    console.log(`[memory-migration] ${expCount} experience page(s) byte-shifted, ${memCount} flat memorie(s) paged (fallback arm; merge rides the compile-pass wave)`)
  }

  // ── 记忆提取定时清扫（PLAN-memory-wiki M2c）────────────────────────────
  // 用户裁定（2026-10-25）：主时机 = 定时（默认 6h、可设、0=仅手动），
  // afterSession/启动回填退役；游标制补课——应用没跑的时段下次启动自然扫掉。
  private sweepTimer: NodeJS.Timeout | null = null
  private sweepInFlight = false
  /** 最近一次挂表时的调度状态（intervalMs=null = 未挂表：0=仅手动 或 记忆/经验
   *  双开关全关）。applyFeatureToggles 拿新设置重算同款状态做比对，只有真变了
   *  才重排——任意 settings 保存（切主题/改排序）都无条件重挂满间隔，曾把
   *  倒计时一遍遍推回起点（2026-11-01「16h 未提取」的第二根因）。 */
  private armedSweepState: { intervalMs: number | null; enabled: boolean } | null = null
  /** 无可用 profile 的早退警告只发一次（补跑锚不动的空转期防日志刷屏）；成功跑过一轮后复位。 */
  private sweepNoProfileWarned = false

  /** 定时器编排：到点循环；间隔/开关真变才重排（applyFeatureToggles 调用）。
   *  等待时长以持久化 memoryLastSweepAt 为锚（nextSweepDelayMs）——重启与重排
   *  只补剩余时间，已过期 5 分钟内补跑。此前每次启动都重挂满间隔，「游标制
   *  补课——应用没跑的时段下次启动自然扫掉」的原意从未兑现。 */
  scheduleMemorySweep(): void {
    setMemorySweepTrigger(() => this.triggerMemorySweepNow())
    if (this.sweepTimer) { clearTimeout(this.sweepTimer); this.sweepTimer = null }
    void settingsStore.get().then((settings) => {
      const enabled = (settings.memoryEnabled ?? true) || (settings.experienceEnabled ?? true)
      const ms = enabled ? sweepIntervalMs(settings.memoryExtractIntervalHours) : null
      this.armedSweepState = { intervalMs: ms, enabled }
      if (ms === null) return // 0 = 关闭定时仅手动，或双开关全关：不挂表（锚不动，挂了就是 5min 空转循环）
      const anchor = settings.memoryLastSweepAt ? Date.parse(settings.memoryLastSweepAt) : 0
      const delay = nextSweepDelayMs(ms, Number.isFinite(anchor) ? anchor : 0, Date.now())
      this.sweepTimer = setTimeout(() => {
        this.sweepTimer = null
        void this.runMemoryExtractionSweep().catch((e) => console.warn('[memory-sweep] failed:', e))
          .finally(() => this.scheduleMemorySweep()) // 重排下一轮
      }, delay)
      this.sweepTimer.unref?.()
    })
  }

  /** 「立即提取」入口（设置面板按钮）：无视间隔设置跑一轮（资格条件照常生效）。 */
  async triggerMemorySweepNow(): Promise<number> {
    return this.runMemoryExtractionSweep()
  }

  private async runMemoryExtractionSweep(): Promise<number> {
    if (!this.managers || this.sweepInFlight) return 0
    this.sweepInFlight = true
    try {
      const settings = await settingsStore.get()
      const memoryOn = settings.memoryEnabled ?? true
      const experienceOn = settings.experienceEnabled ?? true
      if (!memoryOn && !experienceOn) return 0
      const profile = await this.resolveActiveLlmProfile()
      if (!profile || !profile.apiKey) {
        if (!this.sweepNoProfileWarned) {
          this.sweepNoProfileWarned = true
          console.warn('[memory-sweep] skipped: 没有可用模型（active profile 缺失或无 apiKey）——不落 memoryLastSweepAt，配置模型后按锚自动补跑')
        }
        return 0
      }

      // SOP 自动清扫（PLAN-experience-sop 刀四）：搭提取清扫的车——资格门在
      // shared/sop-sweep（recurrence ≥2 / 24h 退避 / 3 次退役 / use_count 优先），
      // 每轮批 ≤2，fire-and-forget 派发（运行在后台，本 sweep 不等它）。
      await this.runSopDistillSweep(experienceOn)

      const candidates = listMemorySweepCandidates(new Date(Date.now() - SWEEP_ACTIVE_WINDOW_MS).toISOString(), SWEEP_BATCH_LIMIT * 2, SWEEP_MIN_MESSAGES)
      let extracted = 0
      for (const c of candidates) {
        if (extracted >= SWEEP_BATCH_LIMIT) break
        const conv = getConversation(c.id)
        if (!conv) continue
        const messages = (conv.messages ?? []).map((m) => ({ ...m, contentBlocks: m.contentBlocks ?? [] }))
        // 文本消息精确计数（游标同一单位）——SQL 的 msgCount 只是粗筛上界
        const textCount = messages.filter(
          (m) => (m.role === 'user' || m.role === 'assistant') && (m.contentBlocks ?? []).some((b) => b.type === 'text')
        ).length
        const verdict = judgeSweepCandidate({ totalTextMessages: textCount, cursor: c.extractedMsgCount, lastActiveAt: new Date(conv.updatedAt).getTime() }, Date.now())
        if (verdict !== 'extract') continue
        const result = await this.managers.memoryManager.extractAndSaveAll(
          messages, profile.apiKey, profile.baseURL, createLlmAdapter(profile.provider ?? 'anthropic'),
          profile.model, c.id, settings.locale, { memory: memoryOn, experience: experienceOn }, { minDelta: SWEEP_MIN_DELTA, previousSummary: conv.summary, previousKeywords: conv.keywords },
        )
        extracted++
        if (result.pages > 0) console.log(`[memory-sweep] ${c.id}: ${result.pages} page op(s)`)
      }
      // 上次提取时刻落设置（settings.memoryLastSweepAt，渲染端整存时由
      // SETTINGS_SET 保留）：定时与手动「立即提取」同源同款。早退分支（总开关
      // 全关/无可用 profile）不算跑过，不落笔——面板显示的必须是真跑过的时刻；
      // 它同时是下次挂表的调度锚（nextSweepDelayMs），空跑也如实前移。
      console.log(`[memory-sweep] run complete: extracted=${extracted}, candidates=${candidates.length}`)
      this.sweepNoProfileWarned = false
      await settingsStore.update((s) => ({ ...s, memoryLastSweepAt: new Date().toISOString() }))
      return extracted
    } finally {
      this.sweepInFlight = false
    }
  }

  /** SOP 自动清扫（刀四）：从活经验页里选资格页派发固化。批 ≤2、同页在飞跳过；
   *  资格判定与排序的语义在 shared/sop-sweep.ts（vitest 直测）。 */
  private async runSopDistillSweep(experienceOn: boolean): Promise<number> {
    if (!experienceOn) return 0
    // 2027-01-01 用户裁定「不要复制到 skills/」：原自动 skill 毕业补课臂摘除——
    // SOP 经验页只留在经验池（experience/<id>/EXPERIENCE.md + scripts/）。
    const now = Date.now()
    // 停用的经验不进自动固化（用户拨下开关 = 别为它跑无人值守会话）；退役页同排除
    //（园丁判它过时，固化代理不该再为它跑）；无源会话指针的页也排除——distillSop
    // 第一步就会拒绝（无法回溯证据），旧代码让它们每轮被选中、报错、再烧一次
    // sop_attempts（12-20 实测 7 页各烧 1 次）。手动按钮不受此门。
    const candidates = sortBySopPriority(listMemoryPages('experience').filter((p) => isLivePage(p) && p.enabled !== false && !!p.sourceConversationId))
      .filter((p) => judgeSopCandidate({ maturity: p.maturity, recurrence: p.recurrence, attempts: p.sopAttempts, lastAttemptAt: p.sopLastAttemptAt ? Date.parse(p.sopLastAttemptAt) : null }, now) === 'distill')
      .slice(0, SOP_SWEEP_BATCH)
    let dispatched = 0
    for (const c of candidates) {
      if (isSopDistilling(c.id)) continue
      const result = await runSopDistill(c.id)
      if (result.error) {
        console.warn(`[sop-sweep] ${c.id} (${c.title}): ${result.error}`)
        // Early-return failures (no pointer / empty body / no model …) count as
        // failed attempts too — otherwise the same page is reselected every
        // sweep and logs the same error forever. The in-flight mutex is not a
        // failure (the running attempt settles itself).
        if (result.error !== '该经验已在固化中') recordSopFailedAttempt(c.id)
      } else dispatched++
    }
    if (dispatched > 0) console.log(`[sop-sweep] dispatched ${dispatched} distillation run(s)`)
    return dispatched
  }

  /** Active-profile fallback for main-side one-shot LLM calls made outside a
   *  session (the startup merge sweep). Same resolution order as the proxy. */
  private async resolveActiveLlmProfile(): Promise<LlmProfile | undefined> {
    const settings = await settingsStore.get()
    return settings.profiles.find((p) => p.id === settings.activeProfileId) ?? settings.profiles[0]
  }

  /** Mirror the 设置 → 记忆 master switch onto the shared managers.
   *  memoryEnabled maps onto MemoryPreferences (auto capture + prompt injection). */
  private syncFeatureToggles(managers: Managers, settings: AppSettings): void {
    const memoryOn = settings.memoryEnabled ?? true
    managers.memoryManager.setPreferences({ autoCaptureEnabled: memoryOn, autoInjectEnabled: memoryOn })
  }

  /** Mirror the 设置 → 助手设置 run limits onto the engine-side module state:
   *  the loop iteration base and the parallel sub-agent cap. Both engines and
   *  the limiter read module-level values, and every engine this manager
   *  hosts lives in THIS process, so applying at startup and on each settings
   *  save keeps every session on the saved numbers from its next turn /
   *  next dispatch on. */
  private syncRunLimits(settings: AppSettings): void {
    setLoopIterationLimit(settings.maxLoopIterations)
    setSubAgentParallelLimit(settings.maxParallelSubAgents)
    const raw = Number(settings.maxConcurrentLoops)
    const next = Number.isFinite(raw) && raw >= 1
      ? Math.min(MAX_CONCURRENT_LOOPS_CEILING, Math.floor(raw))
      : DEFAULT_MAX_CONCURRENT_LOOPS
    if (next === this.maxConcurrentLoops) return
    this.maxConcurrentLoops = next
    // Raising the cap releases queued asks immediately; lowering simply stops
    // granting until running loops drain below the new ceiling.
    this.grantQueuedLoops()
  }

  /** Increment/decrement a session's active-loop counter (deletes at zero). */
  private changeActiveLoops(sessionId: string, delta: number): void {
    const next = (this.activeLoopsBySession.get(sessionId) ?? 0) + delta
    if (next <= 0) this.activeLoopsBySession.delete(sessionId)
    else this.activeLoopsBySession.set(sessionId, next)
  }

  /** Queue metadata for the session's oldest live (non-stopped) waiter, or
   *  null when the session is not queued. Position is 1-based arrival order;
   *  length counts every live waiter (including this one). */
  private queueInfoOf(sessionId: string): { position: number; length: number } | null {
    const live = this.waitingLoops.filter((w) => !w.parked.stopped)
    const index = live.findIndex((w) => w.sessionId === sessionId)
    return index < 0 ? null : { position: index + 1, length: live.length }
  }

  /** Fair-scheduling pick: the live waiter whose session has the fewest active
   *  loops; ties go to the oldest arrival (waitingLoops is append-ordered). */
  private pickNextWaiterIndex(): number {
    let best = -1
    let bestActive = Number.POSITIVE_INFINITY
    for (let i = 0; i < this.waitingLoops.length; i++) {
      const waiter = this.waitingLoops[i]
      if (waiter.parked.stopped) continue
      const active = this.activeLoopsBySession.get(waiter.sessionId) ?? 0
      if (active < bestActive) {
        bestActive = active
        best = i
      }
    }
    return best
  }

  /** Hand every free slot to the next fair waiter. The slot is reserved here
   *  (counters bumped synchronously before resolving) so back-to-back releases
   *  in one tick can never oversubscribe; the woken ask skips its own bump. */
  private grantQueuedLoops(): void {
    while (this.runningLoops < this.maxConcurrentLoops && this.waitingLoops.length > 0) {
      const index = this.pickNextWaiterIndex()
      if (index < 0) {
        // Only stopped waiters remain — decline them without consuming a slot.
        const stopped = this.waitingLoops.splice(0)
        for (const waiter of stopped) waiter.resolve(false)
        return
      }
      const [waiter] = this.waitingLoops.splice(index, 1)
      if (waiter.parked.stopped) {
        waiter.resolve(false)
        continue
      }
      this.runningLoops += 1
      this.changeActiveLoops(waiter.sessionId, 1)
      waiter.resolve(true)
    }
  }

  /** A running loop settled: release its slot and wake the next fair waiter. */
  private releaseLoopSlot(sessionId: string): void {
    this.runningLoops = Math.max(0, this.runningLoops - 1)
    this.changeActiveLoops(sessionId, -1)
    this.grantQueuedLoops()
  }

  /** Re-apply the master switches and run limits after a settings save
   *  (settings.handler). */
  async applyFeatureToggles(settings: AppSettings): Promise<void> {
    // 只有调度状态真变了（间隔或记忆/经验开关）才重排定时器；挂表状态在
    // scheduleMemorySweep 的异步段才落，armed 为 null（未挂过/竞态窗口）也重排。
    const enabled = (settings.memoryEnabled ?? true) || (settings.experienceEnabled ?? true)
    const next = { intervalMs: enabled ? sweepIntervalMs(settings.memoryExtractIntervalHours) : null, enabled }
    const armed = this.armedSweepState
    if (!armed || armed.intervalMs !== next.intervalMs || armed.enabled !== next.enabled) {
      this.scheduleMemorySweep() // 间隔/开关变更后重排定时器
    }
    const managers = await this.ensureManagers()
    this.syncFeatureToggles(managers, settings)
    this.syncRunLimits(settings)
  }

  /** Resolve the LLM profile to run a session with: `preferredId` (a
   *  create-time pin, e.g. a routine's model choice) when it still resolves,
   *  otherwise the active profile. Falls back to first profile. The list is
   *  the store's merged view — one entry per model, connection fields already
   *  materialized from its 供应商. */
  private async resolveProfile(preferredId?: string): Promise<LlmProfile> {
    const settings = await settingsStore.get()
    const profile = (preferredId ? settings.profiles.find((p) => p.id === preferredId) : undefined)
      ?? settings.profiles.find((p) => p.id === settings.activeProfileId)
      ?? settings.profiles[0]
    if (!profile) throw new Error('未配置模型，请先在设置中添加供应商和模型')
    return profile
  }

  /** The selectable models for a 模型下拉. Deliberately narrowed to what a
   *  client needs to render the list: the profile's credentials and endpoint
   *  never go on the wire. `providerName` (the 供应商 display name) is what
   *  pickers group/prefix by — a model id alone no longer says whose it is.
   *  With `sessionId` the active id is that session's effective model (its own
   *  choice under the create-time pin); without one it is the global default
   *  the unpinned conversations follow. */
  async modelState(sessionId?: string): Promise<ModelState> {
    const settings = await settingsStore.get()
    const ownId = sessionId
      ? (this.sessions.get(sessionId)?.pinned.profileId ?? getConversationProfileId(sessionId))
      : undefined
    const active = (ownId ? settings.profiles.find((p) => p.id === ownId) : undefined)
      ?? settings.profiles.find((p) => p.id === settings.activeProfileId)
      ?? settings.profiles[0]
    return {
      profiles: settings.profiles.map((p) => ({ id: p.id, name: p.name, provider: p.provider, providerName: p.providerName, model: p.model })),
      activeId: active?.id ?? '',
    }
  }

  /** 全局「上次使用」的授权档位与模型：新建普通会话的种子（与桌面端欢迎页
   *  回落同源）。session.list 随件给尚无会话的面板预演；读盘失败返回空对象，
   *  不拖垮列表/快照。模型 id 已删则省略，避免面板显示悬空项。 */
  async lastUsedDefaults(): Promise<{ approvalMode?: SandboxApprovalMode; profileId?: string }> {
    try {
      const settings = await settingsStore.get()
      const profileId =
        settings.lastUsedProfileId && settings.profiles.some((p) => p.id === settings.lastUsedProfileId)
          ? settings.lastUsedProfileId
          : undefined
      return { approvalMode: settings.lastUsedApprovalMode, profileId }
    } catch {
      return {}
    }
  }

  /** Switch the DEFAULT model (`settings.activeProfileId`) — what the settings
   *  panel's picker sets. Sessions that carry a model of their own (create-time
   *  pin or the conversation's `profile_id` column) are deliberately NOT
   *  swept — that is what "default" means. The following sessions are
   *  hot-swapped here because the desktop renderer only refreshes when *it*
   *  changed the setting, and a panel-side default switch must still reach
   *  them. */
  async setActiveProfile(profileId: string): Promise<ModelState> {
    const settings = await settingsStore.get()
    const profile = settings.profiles.find((p) => p.id === profileId)
    if (!profile) throw new Error(`unknown profile: ${profileId}`)
    // 换默认模型也是一次「上次使用」的修改 —— 用户刚表达了想用的模型，否则
    // 新建会话会继续沿用旧值而无视这次修改（桌面设置面板的同一动作在
    // settings.handler 里以「比对旧 activeProfileId」实现）。
    rememberLastUsedProfileId(profile.id)
    if (settings.activeProfileId !== profile.id) {
      await settingsStore.update(s => ({ ...s, activeProfileId: profile.id }))
    }
    for (const [sessionId, entry] of this.sessions) {
      if (this.effectiveProfileId(sessionId, entry)) continue // the session owns its model
      await this.refreshOptions(sessionId).catch((err) => {
        console.warn('[AgentSession] model switch: refresh failed', sessionId, err)
      })
    }
    return this.modelState()
  }

  /** Per-conversation 模型 — the remote equivalent of the desktop composer's
   *  model picker (`setConversationProfile` + `agentSessionRefreshOptions`,
   *  moved here so a ws client cannot fork the semantics). `profileId = null`
   *  unpins: the conversation follows the global default again. Precedence
   *  mirrors setApprovalMode: a create-time pin (a routine's model) outranks
   *  the column, so the answer is the model in force afterwards — for a pinned
   *  session those differ, and the caller must not be told its click took when
   *  the session kept its own model. */
  async setSessionProfile(sessionId: string, profileId: string | null): Promise<ModelState> {
    if (profileId) {
      const settings = await settingsStore.get()
      if (!settings.profiles.some((p) => p.id === profileId)) throw new Error(`unknown profile: ${profileId}`)
      // A real pick on the panel's model dropdown is the user's latest model
      // choice — the next new conversation starts here too. null (回到默认)
      // is an unpin, not a choice, and leaves last-used alone.
      rememberLastUsedProfileId(profileId)
    }
    setConversationProfile(sessionId, profileId)
    await this.refreshOptions(sessionId).catch((err) => {
      console.warn('[AgentSession] model switch: refresh failed', sessionId, err)
    })
    return this.modelState(sessionId)
  }

  /** session.setApprovalMode — the remote 授权 button (PLAN-browser-extension
   *  M4.5). Writes the conversation's stored level, which is the same two steps
   *  the desktop's own 授权 button performs over IPC
   *  (`setConversationApprovalMode` + `agentSessionRefreshOptions`), moved here
   *  so a ws client cannot fork the semantics: the column is the one durable
   *  copy, and `refreshOptions` re-resolves the live engine from it so a change
   *  made mid-run lands on the next tool without waiting for the next ask.
   *
   *  A session whose approval was pinned at creation (a derived/unattended run)
   *  keeps its pin — `effectiveApprovalMode` gives the override precedence, so
   *  writing the column cannot loosen a run that must not be loosened. */
  async setApprovalMode(sessionId: string, mode: SandboxApprovalMode): Promise<SandboxApprovalMode> {
    setConversationApprovalMode(sessionId, mode)
    // The panel's 授权 click is a user modification — the sticky last-used
    // value follows it (the desktop's own click remembers in the IPC door,
    // conversation.handler; the studio's first-create seed never reaches here).
    rememberLastUsedApprovalMode(mode)
    await this.refreshOptions(sessionId).catch((err) => {
      console.warn('[AgentSession] approval switch: refresh failed', sessionId, err)
    })
    // The answer is the level in force afterwards, not the one that was asked
    // for: for a pinned session those differ, and the caller must not be told
    // its click took when the run kept its own level.
    const entry = this.sessions.get(sessionId)
    if (entry) this.syncSandboxApprovalMode(sessionId, entry)
    return entry ? this.effectiveApprovalMode(sessionId, entry) : mode
  }

  /** Drop the creation-time pins once the unattended window is over — the
   *  routine runner calls this when a run settles, so post-run continuations
   *  in the run transcript follow the conversation's own stored choices (the
   *  授权 button's column and the 模型 picker's profile column, which the
   *  runner seeded with the run's context at creation) instead of the run's
   *  frozen values. The pins exist to keep a run nobody is watching from
   *  widening or drifting; a finished run has no such window left to protect.
   *  The profile pin must go with the approval one: while it held, the
   *  composer's own model pick could not take effect (effectiveProfileId gave
   *  the pin precedence), and unlike the approval pin nothing else ever
   *  released it. */
  /** PLAN-extension-handoff（user 2026-11-08 实机反馈「工作区不对」）：hosted
   *  会话的 sandbox 兜底是全局 workspace 根（doCreateSession 的
   *  `workspaceDir || settings.workspaceDir || WORKSPACE_DIR`——isLocalUiSession
   *  门把扩展会话关在铸造路径外），且全局根会被持久化进 row，此后 row 有值即
   *  返回，全局根永远冒充会话独立工作区。移交时调它：把全局根形态当「未分配」
   *  重铸会话自己的目录，并**就地修补活引擎的 sandbox ctx**（下一回合的 exec
   *  兜底就从新目录算）。 */
  async ensureConversationWorkspace(sessionId: string): Promise<string> {
    const ctx = this.sandboxContexts.get(sessionId)
    const dir = await ensureHostedConversationWorkspace(sessionId)
    if (ctx && ctx.workspaceDir !== dir) ctx.workspaceDir = dir
    const entry = this.sessions.get(sessionId)
    if (entry && entry.engine.opts.workspaceDir !== dir) entry.engine.opts.workspaceDir = dir
    return dir
  }

  /** Workspace rebind（worktree parity，2026-12-16；engine opts 补齐 2026-12-17）：
   *  渲染端的 CONVERSATION_SET_WORKSPACE_DIR 原先只写列——对已经跑起来的会话，
   *  「退出绑树 / 恢复到主检出」要等重启才生效。这里持久化 + 就地补丁一次完成：
   *  sandbox ctx 管 jail 判定，engine.opts.workspaceDir 管引擎侧的相对路径解析、
   *  git 默认 cwd、verify 探测与 instructions 路径判定（两者缺一都会让改绑只生效
   *  一半：jail 放行而引擎仍指着旧树）。首消息绑定路径在 ctx 存在前调用——补丁臂
   *  天然 no-op，时序纪律（issue-before-await、startLoop 前落列）不变。 */
  rebindSessionWorkspace(sessionId: string, workspaceDir: string): void {
    setConversationWorkspaceDir(sessionId, workspaceDir)
    const ctx = this.sandboxContexts.get(sessionId)
    if (ctx && ctx.workspaceDir !== workspaceDir) ctx.workspaceDir = workspaceDir
    const entry = this.sessions.get(sessionId)
    if (entry && entry.engine.opts.workspaceDir !== workspaceDir) entry.engine.opts.workspaceDir = workspaceDir
  }

  /** Worktree removal rebind（worktree follow-up, 2026-12-17）：git.handler
   *  used to call the DB UPDATE directly, leaving live sessions' ctx AND
   *  engine opts pointing at the deleted tree path — the next write would
   *  mkdir -p it back as a plain git-less directory. This runs the same DB
   *  rebind, then: (a) follows the row for live sessions whose workspace was
   *  the removed tree (rebindSessionWorkspace patches ctx + engine opts; the
   *  project-bound rows the DB helper deliberately leaves alone are skipped),
   *  (b) strips the removed path from every live session's worktreeDirs
   *  (a stale grant would likewise let a later write resurrect the tree), and
   *  (c) deletes persisted grants for the path in both spellings. */
  async rebindConversationsFromWorkspaceDir(fromDir: string, toDir: string): Promise<number> {
    // Both spellings of the removed path reach the DB UPDATE: rows may store
    // the lexical form (UI creation) or the realpath form (git worktree list
    // normalizes its paths, and startHere binds entry.path from that list).
    const fromSpellings = await this.dirSpellings(fromDir)
    const toSpellings = await this.dirSpellings(toDir)
    let rebound = 0
    for (const spelling of new Set([fromDir, ...fromSpellings])) rebound += rebindConversationsInDb(spelling, toDir)
    for (const spelling of fromSpellings) removeSessionWorktreePath(spelling)
    for (const [sessionId, ctx] of this.sandboxContexts) {
      if (ctx.worktreeDirs.length) {
        ctx.worktreeDirs = ctx.worktreeDirs.filter((d) => !fromSpellings.includes(d))
      }
      if (!fromSpellings.includes(ctx.workspaceDir)) continue
      const rowDir = getConversationWorkspaceDir(sessionId)
      if (rowDir && (rowDir === toDir || toSpellings.includes(rowDir))) {
        this.rebindSessionWorkspace(sessionId, rowDir)
      }
    }
    return rebound
  }

  /** Lexical + realpath spellings of a directory (works even when the path
   *  itself is gone: resolveRealTarget anchors the nearest existing ancestor). */
  private async dirSpellings(dir: string): Promise<string[]> {
    if (!dir) return []
    const r = await resolveRealTarget(dir).catch(() => null)
    const real = r && r.status === 'resolved' ? r.path : null
    return real && real !== dir ? [dir, real] : [dir]
  }

  /** Re-hydrate persisted worktree grants for a session being rebuilt
   *  (worktree follow-up, 2026-12-17): trees the conversation created stay
   *  writable after a restart; missing directories are dropped from the DB so
   *  a grant can never resurrect a tree that was removed externally. */
  private async loadPersistedWorktreeDirs(sessionId: string): Promise<string[]> {
    const paths = listSessionWorktrees(sessionId)
    if (!paths.length) return []
    const { access, realpath } = await import('node:fs/promises')
    const out: string[] = []
    for (const p of paths) {
      const alive = await access(p).then(() => true, () => false)
      if (!alive) {
        removeSessionWorktreePath(p)
        continue
      }
      const real = await realpath(p).catch(() => null)
      for (const spelling of real ? [p, real] : [p]) {
        if (!out.includes(spelling)) out.push(spelling)
      }
    }
    return out
  }

  /** Register an agent/git-created worktree into the session's sandbox ctx by
   *  id (spawn 软隔离，2026-12-16)：子代理的树由 spawn-manager 经 host 创建，
   *  不经过 git.service 的 ALS 注册臂——这里补同款注册（词法 + realpath 双
   *  拼写），父会话 jail 的可写根与 git 写门从下一次判定起放行这棵树。
   *  The grant is also persisted (worktree follow-up, 2026-12-17) so a
   *  restart of the same session re-hydrates it. */
  async registerSessionWorktree(sessionId: string, treePath: string): Promise<void> {
    if (!sessionId || !treePath) return
    addSessionWorktree(sessionId, treePath)
    const ctx = this.sandboxContexts.get(sessionId)
    if (!ctx) return
    const { realpath } = await import('node:fs/promises')
    const real = await realpath(treePath).catch(() => null)
    for (const spelling of real ? [treePath, real] : [treePath]) {
      if (!ctx.worktreeDirs.includes(spelling)) ctx.worktreeDirs.push(spelling)
    }
  }

  /** 阶段会话最近一次合法 `finish_stage`（2026-11-11 完成协议）。
   *  pipeline-engine 结算时先读它、再回落 PIPELINE_RESULT 文本行；普通会话
   *  没有 stageFinish 配置，返回值恒为 null。 */
  getStageFinishRecord(sessionId: string): PipelineContract | null {
    return this.sessions.get(sessionId)?.engine.getStageFinishRecord() ?? null
  }

  releaseRunPins(sessionId: string): void {
    const entry = this.sessions.get(sessionId)
    if (!entry) return
    const hadProfilePin = entry.pinned.profileId !== undefined
    entry.pinned.approvalOverride = undefined
    entry.pinned.profileId = undefined
    entry.engine.opts.approvalMode = this.effectiveApprovalMode(sessionId, entry)
    // The window that was pinned is over — the jail must follow the released
    // level immediately, not only once the next turn re-reads the column.
    this.syncSandboxApprovalMode(sessionId, entry)
    // The approval re-resolution is a cheap synchronous column read; the model
    // rides the full refresh (engine opts carry credentials). In the common
    // case the column holds the very profile the pin did — the runner seeds it
    // at creation — so this is a no-op rebuild, not a model switch.
    if (hadProfilePin) {
      void this.refreshOptions(sessionId).catch((err) => {
        console.warn('[AgentSession] run-pin release: refresh failed', sessionId, err)
      })
    }
  }

  /** Create-result payload for the IPC bridge. `workspaceDangling` rides the
   *  worktree-recovery face (2026-12-16): the resolved workspace_dir points at
   *  a missing directory under a `<repo>.worktrees/` base — reported so the
   *  renderer can offer the honest recovery banner instead of letting the
   *  first file write silently recreate a plain, git-less folder. */
  private async createSessionReport(sessionId: string): Promise<{ sessionId: string; agentId: string; workspaceDir?: string; workspaceDangling?: { repoRoot: string | null } }> {
    const agentId = this.sessions.get(sessionId)!.agentId
    const workspaceDir = this.sandboxContexts.get(sessionId)?.workspaceDir
    if (!workspaceDir) return { sessionId, agentId }
    const st = await classifyWorkspaceDirStatus(workspaceDir)
    if (st.state !== 'missing-worktree') return { sessionId, agentId, workspaceDir }
    return { sessionId, agentId, workspaceDir, workspaceDangling: { repoRoot: st.repoRoot } }
  }

  async createSession(sessionId: string, opts: AgentSessionCreateOptions = {}): Promise<{ sessionId: string; agentId: string; workspaceDir?: string; workspaceDangling?: { repoRoot: string | null } }> {
    if (this.sessions.has(sessionId)) {
      return this.createSessionReport(sessionId)
    }
    const pending = this.pendingCreates.get(sessionId)
    if (pending) {
      await pending
      return this.createSessionReport(sessionId)
    }
    const creation = this.doCreateSession(sessionId, opts)
    this.pendingCreates.set(sessionId, creation)
    creation.then(() => {}, () => {})
    try {
      await creation
    } finally {
      this.pendingCreates.delete(sessionId)
    }
    return this.createSessionReport(sessionId)
  }

  /** Wait for an in-flight creation, then return the entry (throws if absent). */
  private async ensureEntry(sessionId: string): Promise<SessionEntry> {
    const pending = this.pendingCreates.get(sessionId)
    if (pending) await pending
    const entry = this.sessions.get(sessionId)
    if (!entry) throw new Error(`session not found: ${sessionId}`)
    return entry
  }

  private async doCreateSession(sessionId: string, opts: AgentSessionCreateOptions): Promise<void> {
    const managers = await this.ensureManagers()
    const settings = await settingsStore.get()
    // 「新建会话沿用上次选择」：一个没有任何创建期配置的普通会话，把全局的
    // 上次使用值落成自己的列 —— 必须发生在下面 profile/approvalMode 的解析
    // 之前，本次创建就直接以它运行；之后这个会话各持各的，重启或默认切换
    // 都不再漂移（详见 last-used-defaults.ts）。
    seedLastUsedDefaults(sessionId, opts, settings)
    // A create-time profile pin (a routine's model choice) wins when it still
    // resolves; otherwise the conversation's own choice — the model picked on
    // the composer lands on the column before this session exists — and the
    // global default only for a conversation that never chose.
    const profile = await this.resolveProfile(opts.profileId ?? getConversationProfileId(sessionId))
    // Local UI conversations resolve their working directory here (PLAN-0.4.0
    // M8): project-bound ones use the project's fixed workspace, plain ones get
    // a lazily-created timestamped folder under the global workspace. Spawn
    // ids and callers with an explicit workspaceDir keep the old fallback.
    // Gated on clientId because routines/ws extensions create sessions directly
    // and never went through the IPC handler's resolution. Resolving INSIDE
    // doCreateSession matters for ordering: createSession registers the pending
    // create synchronously before awaiting this, so an ask that races the
    // create waits on it instead of failing "session not found" (which lost
    // the first message of every conversation).
    const isLocalUiSession = !opts.clientId || opts.clientId === 'local'
    let workspaceDir = opts.workspaceDir
    if (!workspaceDir && isLocalUiSession && deriveConvType(sessionId) === 'normal') {
      const projectId = opts.projectId ?? getConversationProjectId(sessionId)
      workspaceDir = await resolveConversationWorkspace(sessionId, projectId)
    }
    workspaceDir = workspaceDir || settings.workspaceDir || WORKSPACE_DIR
    // 项目概述 (2026-09-18): the bound project's name/overview ride the state
    // block's `## Project` section (project → workspace hierarchy). Only a real
    // row contributes — the synthesized default project has neither, and the
    // section stays out entirely (若无则忽略). Spawn/derived sessions resolve
    // to 'default' here and are unaffected; spawn prompts carry no state block.
    const boundProjectId = opts.projectId ?? getConversationProjectId(sessionId)
    let projectName: string | undefined
    let projectOverview: string | undefined
    let projectWorkspaces: string[] = []
    if (boundProjectId && boundProjectId !== DEFAULT_PROJECT_ID) {
      const boundProject = await projectStore.get(boundProjectId).catch(() => null)
      if (boundProject) {
        projectName = boundProject.name
        projectOverview = boundProject.overview
        projectWorkspaces = projectWorkspaceDirs(boundProject)
      }
    }
    // The active workspace resolves relative paths/cwd; every project workspace
    // joins the write jail and the workbench (multi-workspace project, 2026-12-31).
    const workspaceDirs = mergeWorkspaceDirs(workspaceDir, opts.workspaceDirs, projectWorkspaces)
    // Approval precedence: an explicit per-session override (derived sessions
    // run unattended) > the conversation's own stored choice > the shared
    // default for a conversation that never chose (全部确认).
    const approvalMode = pickApprovalMode(opts.approvalMode, getConversationApprovalMode(sessionId))

    // D16: compose the create-time internal pack ONCE. The whitelists go to
    // the mirror fields VERBATIM — all three states survive: an EMPTY array
    // stays empty (「一个都不许用」绝不能塌成 undefined 的「不限制」), and
    // undefined stays undefined (工具创建助手的显式不限制——`?? []` 把它反向
    // 塌成「全禁止」，pick_skill 必败，review0920-H2). Anchored by
    // tests/internal-expert-pack.test.ts.
    const pinnedExpert: ExpertRuntimeContext | null = opts.expertProfile
      ? {
          id: opts.expertProfile.id,
          name: opts.expertProfile.name,
          instructions: composeExpertInstructions(opts.expertProfile, this.resolveExpertRefCatalogs()),
          allowedSkills: opts.expertProfile.skillNames,
          allowedMcpServers: opts.expertProfile.mcpServerIds,
        }
      : null

    const engineOptions: AgentEngineOptions = {
      apiKey: profile.apiKey ?? null,
      baseURL: profile.baseURL,
      model: profile.model,
      maxTokens: profile.maxTokens ?? 16384,
      contextLength: profile.contextLength,
      // Not armed on a pinned-override session (review 20261009 中1): the
      // sentinel protocol is taught only by the core prompt and spawn-tool —
      // buildSystemPrompt returns an override VERBATIM, so here the guard
      // would fire on every text-only close after tool work while the model
      // had never been told to write <<TASK_DONE>> (each progress stretch
      // burning one false continuation). Arm ⇔ taught: no override, no flag.
      earlyStopGuard: profile.earlyStopGuard === true && !opts.systemPromptOverride,
      profileId: profile.id,
      adapter: createLlmAdapter(profile.provider ?? 'anthropic'),
      // 连接层缓存开关（2026-11-14）：缺席 = Anthropic 系打 cache_control 断点，
      // 显式 false = 逃生舱（严格网关拒绝未知字段）。openai 规范不消费该参数。
      promptCache: profile.promptCache,
      // 视觉门（PLAN-0.5.3 二）：按会话实际钉住的模型物化，引擎在 prepareTurn
      // 判定。渲染端的 settings.activeProfileId 可能不是这条会话的模型。
      vision: profile.vision,
      myName: settings.myName,
      soul: settings.soul,
      yourName: settings.yourName,
      toolManager: managers.toolManager,
      skillManager: managers.skillManager,
      memoryManager: managers.memoryManager,
      knowledgeManager: managers.knowledgeManager,
      platformInfo: managers.platformInfo,
      workspaceDir,
      workspaceDirs,
      projectName,
      projectOverview,
      skillsDir: SKILLS_DIR,
      approvalMode,
      // 计划模式（2026-12-31）：按会话列解析；与 approvalMode 正交（只读门禁
      // 在 execution-flow，不在审批梯子）。子代理经 spawn 的 opts 展开继承。
      planMode: getConversationPlanMode(sessionId),
      // 工作模式（2027-01-01）：按会话列解析（auto/quality/speed）；纯提示词
      // 引导层，auto 不注入任何指令。子代理经 spawn 的 opts 展开继承。
      workMode: getConversationWorkMode(sessionId),
      locale: settings.locale === 'en' ? 'en' : 'zh',
      // A derived session (prompt override) is not a user conversation: its
      // transcript must not feed the memory/experience pipeline.
      conversationId: sessionId,
      pageContextProvider: builtinPageContextProvider(sessionId),
      systemPromptOverride: opts.systemPromptOverride,
      allowedTools: opts.allowedTools,
      // 阶段完成协议（2026-11-11）：只有 pipeline-engine 传，普通会话缺席。
      stageFinish: opts.stageFinish,
      // D16: an explicitly pinned internal pack (the assistants) rides on top
      // of the pinned override — identity over mechanics. Composed once here;
      // refreshOptions re-attaches the whole set (the mirror fields included,
      // since updateOptions replaces the bag wholesale).
      ...(pinnedExpert
        ? {
            expert: pinnedExpert,
            allowedSkills: pinnedExpert.allowedSkills,
            allowedMcpServers: pinnedExpert.allowedMcpServers,
          }
        : {}),
    }
    const engine = new AgentEngine(engineOptions, this.makeCallbacks(sessionId))
    // P1-B：冷启动的引擎不知道这段历史被压缩过，先把事实从库里灌回去，让已压缩
    // chip 与环形的压缩后投影在首个请求重新锚定之前就是对的。
    engine.lastCompaction = getLastCompaction(sessionId)
    // 工作区树会话改动着色跨重启（2026-12-22）：台账原先只在引擎内存，重启后
    // 新引擎台账为空，树上的改动着色/计数全丢（预览 diff 因有独立基线文件而还在）。
    // 创建时灌回该会话持久化的台账，再登记 session，snapshot/getFileChanges 立刻可用。
    engine.hydrateFileChanges(await loadSessionFileChanges(sessionId))
    this.lastSentLen.set(sessionId, 0)
    this.sessions.set(sessionId, {
      engine,
      agentId: opts.agentId ?? 'default',
      title: opts.title,
      createdAt: new Date().toISOString(),
      clientId: opts.clientId ?? 'local',
      pinned: {
        systemPromptOverride: opts.systemPromptOverride,
        allowedTools: opts.allowedTools,
        expertProfile: opts.expertProfile,
        // Only an explicit request pins the approval mode; an ordinary session
        // keeps following its conversation's own choice — see
        // refreshConversationApproval.
        approvalOverride: opts.approvalMode,
        // Same pin shape for the model: refreshOptions re-resolves THIS id
        // (falling back to active when deleted), so a global 模型 switch
        // never moves a pinned session off its chosen model.
        profileId: opts.profileId,
        // 阶段完成协议（2026-11-11）：只有 pipeline-engine 传，普通会话缺席。
        // 必须进 pin——refreshOptions 重建 option bag 时要把它原样接回。
        stageFinish: opts.stageFinish,
      },
    })
    // Per-session sandbox context: wrapped around every tool-executing entry
    // point (ask / engineCall) so the file-ops and terminal services can
    // adjudicate against the right workspace (PLAN-0.4.0 M3.5). The exec
    // allowlist and background-pid registry are per-session mutable state that
    // dies with this object — a new session never inherits any of them. Worktree
    // grants are the exception (worktree follow-up, 2026-12-17): trees the
    // conversation created via git_worktree_add are persisted in
    // session_worktrees and re-hydrated here (dead paths dropped), so continuing
    // the same conversation after a restart can still write its own tree.
    const persistedWorktreeDirs = await this.loadPersistedWorktreeDirs(sessionId)
    this.sandboxContexts.set(sessionId, { sessionId, workspaceDir, workspaceDirs, approvalMode, execAllowlist: new Set(), backgroundPids: new Set(), worktreeDirs: persistedWorktreeDirs })
    try { updateConversationOrigin(sessionId, opts.clientId ?? 'local', opts.tabKey) } catch { /* origin is best-effort */ }
    if (opts.projectId && opts.projectId !== DEFAULT_PROJECT_ID) {
      try { setConversationProject(sessionId, opts.projectId) } catch { /* best-effort */ }
    }
    const entry = this.sessions.get(sessionId)
    // The create-time internal assistant pack is entry state — refreshOptions
    // re-attaches it (with its mirror fields) on every option rebuild.
    if (entry && pinnedExpert) entry.expertState = pinnedExpert
  }

  /** Drop the create-time tool whitelist (extension→desktop handoff): a
   *  hosted session is born pinned to `PAGE_SESSION_ALLOWED_TOOLS` (page
   *  tools + whitelisted desktop read/write/exec/workflow tools + ask_user;
   *  ws-server sessionCreate), and
   *  handoff moves the conversation to the desktop, whose continuation must
   *  carry the full desktop toolset again. Both halves must go:
   *  `pinned.allowedTools` is what refreshOptions re-attaches, and the
   *  engine's derived set is constructor-only state that updateOptions never
   *  rebuilds. */
  releaseToolWhitelist(sessionId: string): void {
    const entry = this.sessions.get(sessionId)
    if (!entry) return
    entry.pinned.allowedTools = undefined
    entry.engine.clearAllowedTools()
  }

  private sandboxContexts = new Map<string, SessionSandboxContext>()

  /** Mirror the level in force into the live sandbox context. The guard runs
   *  in the services layer and reads ctx.approvalMode per call, so a 授权
   *  switch must land here too — engine opts alone would leave the file jail
   *  at its old setting until the next session creation. Called at creation
   *  (via the literal above), before every ask, on option refresh, and on the
   *  two pin transitions (setApprovalMode / releaseRunPins). */
  private syncSandboxApprovalMode(sessionId: string, entry: SessionEntry): void {
    const ctx = this.sandboxContexts.get(sessionId)
    if (ctx) ctx.approvalMode = this.effectiveApprovalMode(sessionId, entry)
  }

  /** Re-read the conversation's approval level so the 授权 button's choice
   *  lands on the next message instead of being frozen at the session's first
   *  turn. A session pinned at creation (derived/unattended) keeps its pin. */
  private refreshConversationApproval(sessionId: string, entry: SessionEntry): void {
    if (entry.pinned.approvalOverride === undefined) {
      entry.engine.opts.approvalMode = this.effectiveApprovalMode(sessionId, entry)
    }
    this.syncSandboxApprovalMode(sessionId, entry)
  }

  /** 计划模式（2026-12-31）：每次 ask 前重读会话列，保证「批准计划 → 切回
   *  执行模式 → 立刻续发」即使 refreshOptions 竞态也不会以旧模式跑；活会话
   *  的秒切另走 refreshOptions（updateOptions 整包替换，那里同样带回 planMode）。 */
  private refreshConversationPlanMode(sessionId: string, entry: SessionEntry): void {
    entry.engine.opts.planMode = getConversationPlanMode(sessionId)
  }

  /** 工作模式（2027-01-01）：每次 ask 前重读会话列，与计划模式同一条刷新
   *  纪律——活会话的秒切另走 refreshOptions（整包替换同样带回）。 */
  private refreshConversationWorkMode(sessionId: string, entry: SessionEntry): void {
    entry.engine.opts.workMode = getConversationWorkMode(sessionId)
  }

  /** 引用关系（常用技能 / 连接器）的目录：缺省不省略字段就退化成原始 id 注入，
   *  所以这里只在能读到目录时才传，读不到时把字段留空。 */
  private resolveExpertRefCatalogs(): ExpertRefCatalogs {
    const managers = this.managers
    return toExpertRefCatalogs({
      skills: managers?.skillManager.getAll().map((s) => s.definition),
      connectors: serverManager.listServers().map((s) => ({ id: s.id, name: s.name, summary: s.summary })),
    })
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /** Kick off an agent loop; progress arrives as session events. Requests
   *  beyond the global concurrency cap queue FIFO. `pageContext` (the browser
   *  extension's current tab) is per-turn state: it rides on the engine opts
   *  and lands in the prompt's dynamic (non-cached) Current Page section.
   *  `knowledgeBase` (PLAN-knowledge-groups G5) is this turn's @知识库 scope:
   *  staged onto the engine so prepareTurn makes it the turn's retrieval
   *  scope; null (no mention) unscopes. `forcedSkills` is this turn's
   *  $-pinned skill names — staged the same way, consumed for one turn.
   *  `turnOptions.preservePreviewBaseline` keeps the previous user turn's
   *  preview baselines for synthetic continuations (background-notice
   *  delivery, pipeline stage retry prompts) that are not a new user round. */
  async ask(
    sessionId: string,
    content: string,
    pageContext?: PageContext,
    knowledgeBase?: { id: string; name: string } | null,
    forcedSkills?: string[] | null,
    turnOptions?: { preservePreviewBaseline?: boolean },
  ): Promise<void> {
    const entry = await this.ensureEntry(sessionId)
    this.refreshConversationApproval(sessionId, entry)
    this.refreshConversationPlanMode(sessionId, entry)
    this.refreshConversationWorkMode(sessionId, entry)
    entry.engine.opts.pageContext = pageContext
    entry.engine.setKnowledgeBaseScope(knowledgeBase ?? null)
    entry.engine.setForcedSkills(forcedSkills ?? null)
    // Whether page_* tools are on this session's toolset at all: a browser
    // client is connected for it (tool-collection.ts reads this flag). Checked
    // per ask because the binding can come and go with the connection.
    entry.engine.opts.hostedAvailable = agentClientRegistry.isHostedCapable(sessionId)
    const hasLiveWaiters = this.waitingLoops.some((w) => !w.parked.stopped)
    if (this.runningLoops >= this.maxConcurrentLoops || hasLiveWaiters) {
      const position = this.waitingLoops.filter((w) => !w.parked.stopped).length + 1
      this.emit(sessionId, {
        type: 'status',
        status: 'queued',
        attempt: position,
        queuePosition: position,
        queueLength: position,
        queueLimit: this.maxConcurrentLoops,
      })
      // Queued counts as working: the turn gets a slot imminently, and the
      // engine's own statuses only start once it runs (see system/keep-awake.ts).
      keepAwake.update(sessionId, 'queued')
      const parked: { stopped: boolean } = { stopped: false }
      const granted = await new Promise<boolean>((resolve) => {
        this.waitingLoops.push({ sessionId, parked, seq: ++this.waitingSeq, resolve })
      })
      // A stop that landed while this ask sat parked already settled its turn:
      // stopExecution parked the engine at idle and declined the waiter. This
      // ask never took a slot, so it returns without starting a turn.
      if (!granted) return
      // `granted` means grantQueuedLoops already reserved the slot/counters.
    } else {
      this.runningLoops += 1
      this.changeActiveLoops(sessionId, 1)
    }
    // Each user turn is a new review round: drop the previous turn's preview
    // baselines now that this ask owns a slot and is about to start. The next
    // agent mutation captures the current disk state as the new baseline;
    // renderer panes drop cached bases on the paired event below.
    if (!turnOptions?.preservePreviewBaseline) {
      await resetConversationTaskBaselines(sessionId)
      this.emit(sessionId, { type: 'preview_baseline_reset' })
    }
    const sandboxCtx = this.sandboxContexts.get(sessionId)
    const startTurn = () => entry.engine.startLoop(content)
    let turn: Promise<unknown>
    try {
      turn = Promise.resolve(sandboxCtx ? sessionSandbox.run(sandboxCtx, startTurn) : startTurn())
    } catch (err) {
      this.releaseLoopSlot(sessionId)
      this.emit(sessionId, { type: 'error', message: err instanceof Error ? err.message : String(err) })
      return
    }
    void turn
      .catch((err) => {
        this.emit(sessionId, { type: 'error', message: err instanceof Error ? err.message : String(err) })
      })
      .finally(() => {
        this.releaseLoopSlot(sessionId)
      })
  }

  cancel(sessionId: string): void {
    void this.ensureEntry(sessionId).then((entry) => entry.engine.cancelLoop()).catch(() => {})
  }

  async history(sessionId: string): Promise<{ messages: unknown[]; agentId: string }> {
    const entry = await this.ensureEntry(sessionId)
    return { messages: entry.engine.messages as unknown[], agentId: entry.agentId }
  }

  /** Seed a restored conversation's history into the main-hosted engine.
   *  增量形态（2026-12-18）：`resume` 在场时调用方只送 `[fromCount..]` 的尾
   *  段，主侧用自己的镜像前缀合并——大会话切回不再把整份转录过一遍
   *  structured clone。锚点（fromCount + 前缀末条 id）对不上（会话被 LRU
   *  逐出/主侧重启/压缩重写）时**不能**拿尾段整存——那会截断引擎的请求史
   *  ——回 `needFull` 让渲染端补发全量。返回 accepted 数供渲染端记账。 */
  async hydrate(
    sessionId: string,
    messages: AgentMessage[],
    historySummary?: { text: string; firstKeptId: string } | null,
    resume?: { fromCount: number; lastId: string },
  ): Promise<{ accepted: number; needFull?: boolean }> {
    const entry = await this.ensureEntry(sessionId)
    if (resume) {
      const prefix = entry.engine.messages
      const anchorOk = resume.fromCount > 0
        && resume.fromCount <= prefix.length
        && prefix[resume.fromCount - 1]?.id === resume.lastId
      if (!anchorOk) return { accepted: 0, needFull: true }
      const merged = [...prefix.slice(0, resume.fromCount), ...messages]
      entry.engine.loadConversation(merged)
      if (historySummary) {
        entry.engine.seedHistorySummary(historySummary.text, historySummary.firstKeptId)
      }
      entry.engine.loadPlan(sessionId)
      this.lastSentLen.set(sessionId, merged.length)
      this.messageContentRegistry.set(sessionId, new Map(merged.map(message => [message.id, messageContentSignature(message)])))
      return { accepted: merged.length }
    }
    entry.engine.loadConversation(messages)
    if (historySummary) {
      entry.engine.seedHistorySummary(historySummary.text, historySummary.firstKeptId)
    }
    entry.engine.loadPlan(sessionId)
    this.lastSentLen.set(sessionId, messages.length)
    this.messageContentRegistry.set(sessionId, new Map(messages.map(message => [message.id, messageContentSignature(message)])))
    return { accepted: messages.length }
  }

  /** UI snapshot for (re)activating a session. */
  async snapshot(sessionId: string): Promise<{
    messages: AgentMessage[]; status: StatusSnapshot; streamingBlocks: unknown[]; plan: PlanSnapshot | null; fileChanges: SessionFileChange[]; fileTurnStart?: SessionFileChange[]; lastCompaction: CompactionEvent | null
    approvalMode?: SandboxApprovalMode
  } | null> {
    if (!this.sessions.has(sessionId) && !this.pendingCreates.has(sessionId)) return null
    const entry = await this.ensureEntry(sessionId).catch(() => null)
    if (!entry) return null
    // The optional carriers ride INSIDE the status snapshot here exactly as
    // they do on the event stream: a client that re-attaches mid-turn — parked
    // in `error`, or mid-backoff on a retry — has no other carrier and can only
    // show its own fallback. Keeping both paths on the same `status` shape is
    // what the mirror's `snapshot.status` seed reads (turnMs used to be spread
    // at the snapshot top level, where the seed never looked).
    const queue = this.queueInfoOf(sessionId)
    const status: StatusSnapshot = {
      ...(queue
        ? {
            status: 'queued',
            attempt: queue.position,
            queuePosition: queue.position,
            queueLength: queue.length,
            queueLimit: this.maxConcurrentLoops,
          }
        : statusSnapshotOf(entry.engine.agentStatus)),
      // 重连进一个正在跑的回合，客户端的 live 时长立刻有锚点，不用等下一次
      // 状态翻转；时钟停了就缺席。
      ...turnMsOf(this.sessions, sessionId),
      // 重连进会话时环立刻拿到引擎的热态切深线，不必等下一次请求构建；缺席
      // （首次连接/桩引擎）即回落冷启动。
      ...epochTargetOf(this.sessions, sessionId),
    }
    return {
      messages: withoutDeadBackgroundPids(entry.engine.messages),
      status,
      streamingBlocks: entry.engine.streamingBlocks as unknown[],
      plan: entry.engine.plan ?? null,
      fileChanges: entry.engine.getFileChanges(),
      // 桩引擎（测试/探针注入的 duck-typed entry.engine）没有这个新面——缺席
      // 就省略，快照的其余部分照常（SessionSnapshot.fileTurnStart 本就可选）。
      fileTurnStart: typeof entry.engine.getFileTurnStart === 'function' ? entry.engine.getFileTurnStart() : undefined,
      lastCompaction: entry.engine.lastCompaction,
      // The conversation's STORED 授权 choice (the column the composer/panel
      // write) — the same value session.list used to carry per row. Not the
      // effective mode: the override is a derived session's unattended pin,
      // and the picker shows the user's own choice. Undefined when unset —
      // and best-effort like the origin stamp: a column read must not cost
      // the client the still-life it actually asked for.
      approvalMode: this.storedApprovalMode(sessionId),
    }
  }

  private storedApprovalMode(sessionId: string): SandboxApprovalMode | undefined {
    try { return getConversationApprovalMode(sessionId) } catch { return undefined }
  }

  /** Whitelisted engine method calls from the renderer (approvals, loop control…). */
  async engineCall(sessionId: string, method: string, args: unknown[]): Promise<unknown> {
    const entry = await this.ensureEntry(sessionId)
    const sandboxCtx = this.sandboxContexts.get(sessionId)
    const dispatch = () => this.dispatchEngineCall(sessionId, entry, method, args)
    return sandboxCtx ? sessionSandbox.run(sandboxCtx, dispatch) : dispatch()
  }

  private dispatchEngineCall(sessionId: string, entry: { engine: AgentEngine }, method: string, args: unknown[]): unknown {
    const engine = entry.engine as unknown as Record<string, (...a: unknown[]) => unknown>
    switch (method) {
      case 'approveTool': return engine.approveTool(args[0] as string, args[1] as boolean | undefined)
      case 'rejectTool': return engine.rejectTool(args[0] as string)
      case 'killTool': return engine.killTool(args[0] as string)
      case 'respondToTool': return engine.respondToTool(args[0] as string, args[1] as string)
      case 'extendLoop': return engine.extendLoop()
      case 'steer':
        // Mid-stream steering (PLAN-mid-stream-steer M1) deliberately does NOT
        // go through sendUserMessage: the loop semaphore would park the ask
        // behind the very turn it is trying to redirect. The engine's own
        // phase guard rejects what it cannot steer, so a stale client cannot
        // double-dispatch a turn here. `images` (2026-11-29) ride the steering
        // message; the engine gates them (vision + cap) like a normal turn.
        return engine.steer(args[0] as string, args[1] as ImageBlock[] | undefined)
      case 'stopExecution':
        // A stop aimed at a turn still parked on the loop queue cannot cancel
        // a loop — there is none yet — so mark the parked ask instead: when
        // the queue hands it a slot it must decline to start (review_20260923
        // M1). stopExecution itself still parks the engine at idle, which is
        // what the caller settles on.
        for (let i = this.waitingLoops.length - 1; i >= 0; i--) {
          const wait = this.waitingLoops[i]
          if (wait.sessionId !== sessionId) continue
          wait.parked.stopped = true
          this.waitingLoops.splice(i, 1)
          wait.resolve(false)
        }
        return engine.stopExecution()
      case 'resumeExecution': return engine.resumeExecution()
      case 'clearError': return engine.clearError()
      case 'retryLastTurn': return engine.retryLastTurn()
      case 'getHistorySummary': return engine.getHistorySummary()
      // 图片附件（PLAN-0.5.3 二）：发送前暂存到引擎，prepareTurn 消费进下一条
      // 用户消息（与 stagedKnowledgeBaseScope 同款 one-turn 语义）。
      case 'setTurnImages': engine.setTurnImages(args[0] as ImageBlock[]); return undefined
      // 自定义 `/` 命令的展开模板可能长于 4K 输入帽（OpenSpec 约 4-6KB）：
      // 发送方 stage 一次豁免，prepareTurn 消费即清。
      case 'setTurnAllowsOverInputCap': engine.setTurnAllowsOverInputCap(args[0] === true); return undefined
      // 自定义 `/` 命令的原始调用（展示用）：发送方 stage 一次，prepareTurn
      // 消费进用户消息 text 块的 commandInvocation，模型仍读展开后的 text。
      case 'setTurnCommandInvocation': engine.setTurnCommandInvocation(typeof args[0] === 'string' ? args[0] : null); return undefined
      // 运行中「转入后台」（PLAN-background-tasks A）：把一个在飞的前台 exec
      // 迁到 pid 键控后台通道。审批发生在工具派发之前，转后台不新增也不放松
      // 任何门（background:true 与转后台都买不到绕过 write 门——同一不变量）。
      case 'promoteToolToBackground': return engine.promoteToolToBackground(args[0] as string)
      // The 工作区 tree's initial pull (2026-10-28): the desktop client builds its
      // mirror from events alone and never snapshots, so a tree mounted after
      // the writes happened (tab switch, window reload) reads the ledger here.
      case 'getFileChanges': return entry.engine.getFileChanges()
      // The tree's 「只看本轮」 baseline pull (2026-12-27 回合分桶): pairs with
      // getFileChanges the same way the initial pull does — the desktop client
      // builds its store from events alone and never snapshots.
      case 'getFileTurnStart': return entry.engine.getFileTurnStart()
      // 悬浮条的重载播种（2026-12-29）：行原本只活在窗口内存 + 实时事件里，
      // 重载/重开后的窗口永远等不到已跑任务的补发。清单走 ownership 表
      // （svcListBackground），UI 只取 alive 行——死任务由快照侧的死 pid
      // 清洗保持卡片诚实。
      case 'getBackgroundTasks': return svcListBackground(sessionId)
      // Background agent/plan ledger (M3): mirror of live queued/running rows
      // for the floating strip + user cancel entry.
      case 'getBackgroundAgentTasks':
        return [...(entry.engine.backgroundAgentTasks?.values() ?? [])]
          .filter((t) => t.status === 'queued' || t.status === 'running')
          .map((t) => ({ ...t }))
      case 'cancelBackgroundTask':
        return entry.engine.cancelBackgroundTask?.(args[0] as string) ?? false
      // The 改动 tree's per-file diff pull (0.5.3 阶段 C 另一半): the ledger's
      // diff segments live in engine memory only — the `file_changes` event and
      // the snapshot stay counts-only — so the strip reads one file's session
      // diff here, on demand.
      case 'getFileDiff': return entry.engine.getFileDiff(args[0] as string)
      case 'ensureConversationWorkspace': return this.ensureConversationWorkspace(sessionId)
      case 'markExtensionHandoff':
        // PLAN-extension-handoff M3：会话自扩展移交而来，state block 带告知行。
        entry.engine.extensionHandoffNotice = true
        return undefined
      case 'compactNow': return engine.compactNow(args[0] as string | undefined)
      case 'debugSubAgents':
        // Read-only diagnostic (conv_20260930091135: two plan sub-agents parked
        // mid-run for hours and nothing in the system could even SEE their
        // state — spawned engines are not hosted sessions, so snapshot/ask
        // paths return null for them). Surfaces the live stall signature:
        // a wedged sub reads status=executing, pendingToolIds=[], request=null.
        return [...(entry.engine.activeSubAgents ?? new Map()).entries()].map(([spawnId, sub]) => ({
          spawnId,
          subConvId: sub.opts.conversationId,
          title: sub.spawnTitle,
          status: sub.agentStatus,
          currentRequestId: sub.currentRequestId,
          pendingToolIds: sub.pendingToolIds ? [...sub.pendingToolIds] : [],
          isAutoExecuting: sub.isAutoExecuting,
          isCancelled: sub.isCancelled,
          loopCount: sub.loopCount,
          msgCount: sub.messages.length,
          lastMsgAt: sub.messages.length ? sub.messages[sub.messages.length - 1].createdAt : null,
        }))
      case 'reset': entry.engine.reset(); return undefined
      case 'dispose':
        entry.engine.dispose()
        // The engine's scalar process cleanup never covered background pids
        // (by design — they must survive pause/abort/new-command), so the
        // session's own teardown is their only remaining reaper.
        reapBackgroundPids(this.sandboxContexts.get(sessionId)?.backgroundPids ?? [])
        // Same for the persistent shells (review P0-1): the engine's cleanup
        // kills a command in flight, but an idle shell — the session's own and
        // every sub-agent's — only dies here. Keyed by session so the sub-agent
        // shells (session::subConvId) go with their parent.
        reapSessionShells(sessionId)
        this.sessions.delete(sessionId)
        this.lastSentLen.delete(sessionId)
        this.messageContentRegistry.delete(sessionId)
        this.toolStatusRegistry.delete(sessionId)
        this.messageStatsRegistry.delete(sessionId)
        this.sandboxContexts.delete(sessionId)
        // The disposed engine's last status may still read executing (dispose
        // itself can notify), and no further status event will ever arrive for
        // this id — forget it explicitly or the wake lock pins forever.
        keepAwake.forget(sessionId)
        return undefined
      default: throw new Error(`engine method not allowed: ${method}`)
    }
  }

  // ── 后台任务完成投递（PLAN-background-tasks C）─────────────────────────
  // 引擎唤醒只搭下一次用户消息的车（enqueueBackgroundNotice → state block）；
  // 本方法是「前台空闲时主动开一回合汇报」的幂等入口，渲染端三个触发点都调
  // 它。闸门同步判定（主进程单线程下原子）：有未投递通知、引擎非活跃状态、
  // 全局槽位未满（满了不进 waitingLoops FIFO——投递不该排队）、未在投递中。
  private deliveringBackground = new Set<string>()
  /** Idle auto-delivery sweep (#2): retries pending notices every 30s — the
   *  renderer's three triggers are best-effort; this one guarantees the report
   *  lands the moment the engine goes idle, regardless of what the UI does. */
  private deliverSweepTimer: NodeJS.Timeout

  /** Immediate wakeup probe after a background task status change: only wakes
   *  when the session is idle and notices are queued; streaming turns let the
   *  engine drain notices into the next request's state block. */
  notifyBackgroundTaskChanged(sessionId: string): void {
    const entry = this.sessions.get(sessionId)
    if (!entry) return
    // M3 ledger snapshot (event-driven UI update): always push the current
    // queued/running agent+plan rows on a ledger transition, even when there
    // is no completion notice to wake the session for.
    const liveAgentTasks = [...(entry.engine.backgroundAgentTasks?.values() ?? [])]
      .filter((t) => t.status === 'queued' || t.status === 'running')
      .map((t) => ({
        id: t.id,
        kind: t.kind,
        title: t.title,
        status: t.status,
        ...(t.result ? { result: t.result } : {}),
        ...(t.subConversationId ? { subConversationId: t.subConversationId } : {}),
        ...(t.planId ? { planId: t.planId } : {}),
        ...(t.createdAt ? { createdAt: t.createdAt } : {}),
      }))
    this.emit(sessionId, { type: 'background_agents', tasks: liveAgentTasks })
    if (entry.engine.backgroundNotices.length === 0) return
    if (isActiveStatus(entry.engine.agentStatus)) return
    if (this.runningLoops >= this.maxConcurrentLoops) return
    if (this.deliveringBackground.has(sessionId)) return
    void this.deliverBackgroundNotice(sessionId).catch(() => { /* sweep retries later */ })
  }

  /** Deliver every pending background-exit notice as ONE synthetic user turn
   *  (marker-prefixed, so the transcript renders it as a system line, never a
   *  user bubble). The notices STAY on the engine — its own request builder
   *  drains them into the state block on this same turn (双保险), and a turn
   *  the user started in between keeps its normal wake-up. */
  async deliverBackgroundNotice(sessionId: string): Promise<'delivered' | 'busy' | 'nothing'> {
    const entry = this.sessions.get(sessionId)
    if (!entry) return 'nothing'
    if (this.deliveringBackground.has(sessionId)) return 'busy'
    if (entry.engine.backgroundNotices.length === 0) return 'nothing'
    if (isActiveStatus(entry.engine.agentStatus)) return 'busy'
    if (this.runningLoops >= this.maxConcurrentLoops) return 'busy'
    this.deliveringBackground.add(sessionId)
    let consumed: typeof entry.engine.backgroundNotices = []
    try {
      // Consume the queue synchronously before ask(): the synthetic turn
      // carries the full notice, and leaving entries queued let a second wake
      // trigger (progress upsert) pass the idle gate and deliver the same
      // notice twice (observed 2027-01-02: duplicate [[background-notice]]
      // user messages). A failed ask restores them for the periodic sweep.
      consumed = entry.engine.backgroundNotices.splice(0, entry.engine.backgroundNotices.length)
      const notices = [...consumed]
      const sandboxCtx = this.sandboxContexts.get(sessionId)
      const isAgentNotice = (n: { kind?: string }): boolean => n.kind === 'subagent' || n.kind === 'plan'
      const nameOf = (n: { pid?: number; command?: string; title?: string }): string => {
        if (typeof n.title === 'string' && n.title.trim()) return n.title.trim().slice(0, 60)
        const raw = typeof n.command === 'string' ? n.command.trim().split('\n', 1)[0] : ''
        return raw ? (raw.length > 60 ? `${raw.slice(0, 57)}...` : raw) : `pid=${n.pid}`
      }
      const resultOf = (n: { code?: number | null; status?: string }): string => {
        if (typeof n.status === 'string' && n.status) {
          return n.status === 'completed' ? '完成' : n.status === 'failed' ? '失败' : n.status === 'aborted' ? '已取消' : n.status === 'interrupted' ? '已中断' : n.status === 'needs_decision' ? '需要决策' : n.status
        }
        return n.code === 0 ? '成功' : n.code === null ? '已结束' : `失败，退出码 ${n.code}`
      }
      // 首行 = marker 行的唯一可见面：转录系统行只渲染 marker 后的第一行
      // （shared/background-notice.backgroundNoticeBody 取首行），所以「任务名
      // + 执行结果」必须全在这一行里；marker 之下的段是给模型的，不上屏。
      const summary = notices.map((n) => `${nameOf(n)}（${resultOf(n)}）`).join('、')
      const lines: string[] = []
      for (const n of notices) {
        if (isAgentNotice(n)) {
          const detail = typeof (n as { detail?: unknown }).detail === 'string' ? (n as { detail: string }).detail : ''
          const agentId = typeof (n as { agentId?: unknown }).agentId === 'string' && (n as { agentId: string }).agentId
            ? `（agentId: ${(n as { agentId: string }).agentId}）`
            : ''
          lines.push(`- ${n.kind === 'plan' ? '背景计划' : '后台子代理'}「${nameOf(n)}」状态：${resultOf(n)}${agentId}${detail ? `\n\n${detail}` : ''}`)
          continue
        }
        // 内联输出尾 2KB：省一次 exec_logs 工具往返。读走会话沙盒（exec_logs
        // 的 pid 鉴权就是 backgroundPids 会员检查），读不到就如实省略。
        let tail = ''
        try {
          tail = sandboxCtx ? (sessionSandbox.run(sandboxCtx, () => svcExecLogs(n.pid!, 2048)) ?? '') : ''
        } catch { tail = '' }
        lines.push(`- pid=${n.pid}「${nameOf(n)}」退出码 ${n.code ?? 'null'}${tail ? `\n\n输出尾部：\n${tail}` : ''}`)
      }
      const content = [
        `${BACKGROUND_NOTICE_MARKER} 后台任务已完成：${summary}`,
        '',
        '先前转入后台运行的任务已结束：',
        '',
        ...lines,
        '',
        '请向用户简要汇报每个任务的结果（成功/失败与关键输出），不要重新执行这些命令。',
      ].join('\n')
      // ask 自带并发记账（runningLoops / FIFO）与授权/专家上下文刷新；合成
      // 消息即普通回合——转录、持久化、token 记账全部按既有路径走。它不是
      // 用户新回合，保留上一轮预览基线，免得后台任务回报把审阅中的 diff 清掉。
      await this.ask(sessionId, content, undefined, undefined, undefined, { preservePreviewBaseline: true })
      return 'delivered'
    } catch (err) {
      if (consumed.length > 0) entry.engine.backgroundNotices.splice(0, 0, ...consumed)
      throw err
    } finally {
      this.deliveringBackground.delete(sessionId)
    }
  }

  /** Rebuild engine options from current settings/profile and hot-swap them.
   *  Per-session pins (workspace, approval mode, model, prompt/tool overrides)
   *  survive: a settings change must not move a session off its working
   *  directory, flip its approval mode, swap its model, or widen a derived
   *  session's toolset mid-run. */
  async refreshOptions(sessionId: string): Promise<void> {
    const entry = await this.ensureEntry(sessionId).catch(() => null)
    if (!entry) return
    // The sandbox context is read by the file-ops/terminal services, not by the
    // engine — every option rebuild is also the moment the jail's view of the
    // level is re-derived (a no-sandbox switch made elsewhere must land here).
    this.syncSandboxApprovalMode(sessionId, entry)
    const managers = await this.ensureManagers()
    const settings = await settingsStore.get()
    // The session's OWN model re-resolves here — the create-time pin (a
    // routine's model choice) and, beneath it, the conversation's stored
    // choice (`getConversationProfileId`); undefined falls through to the
    // global default inside resolveProfile. This is what makes
    // setActiveProfile's default sweep a no-op for sessions that own a model.
    const profile = await this.resolveProfile(this.effectiveProfileId(sessionId, entry))
    // 项目概述 is re-read here (NOT a session pin, unlike workspaceDir): a
    // project edit mid-conversation lands on the session's next request via
    // the refreshProjectSessions sweep below.
    const boundProjectId = getConversationProjectId(sessionId)
    let projectName: string | undefined
    let projectOverview: string | undefined
    let projectWorkspaces: string[] = []
    if (boundProjectId && boundProjectId !== DEFAULT_PROJECT_ID) {
      const boundProject = await projectStore.get(boundProjectId).catch(() => null)
      if (boundProject) {
        projectName = boundProject.name
        projectOverview = boundProject.overview
        projectWorkspaces = projectWorkspaceDirs(boundProject)
      }
    }
    const activeWorkspaceDir = this.sandboxContexts.get(sessionId)?.workspaceDir ?? settings.workspaceDir ?? WORKSPACE_DIR
    const workspaceDirs = mergeWorkspaceDirs(activeWorkspaceDir, projectWorkspaces)
    const liveCtx = this.sandboxContexts.get(sessionId)
    if (liveCtx) liveCtx.workspaceDirs = workspaceDirs
    entry.engine.updateOptions({
      apiKey: profile.apiKey ?? null,
      baseURL: profile.baseURL,
      model: profile.model,
      maxTokens: profile.maxTokens ?? 16384,
      contextLength: profile.contextLength,
      // Same arm ⇔ taught rule as the constructor (review 20261009 中1): a
      // pinned override is never taught the sentinel, so it is never armed.
      earlyStopGuard: profile.earlyStopGuard === true && !entry.pinned.systemPromptOverride,
      profileId: profile.id,
      adapter: createLlmAdapter(profile.provider ?? 'anthropic'),
      // Same connection-layer cache switch as the constructor path above.
      promptCache: profile.promptCache,
      // 视觉门（PLAN-0.5.3 二）：按会话实际钉住的模型物化，引擎在 prepareTurn
      // 判定。渲染端的 settings.activeProfileId 可能不是这条会话的模型。
      vision: profile.vision,
      myName: settings.myName,
      soul: settings.soul,
      yourName: settings.yourName,
      toolManager: managers.toolManager,
      skillManager: managers.skillManager,
      memoryManager: managers.memoryManager,
      knowledgeManager: managers.knowledgeManager,
      platformInfo: managers.platformInfo,
      workspaceDir: activeWorkspaceDir,
      workspaceDirs,
      projectName,
      projectOverview,
      skillsDir: SKILLS_DIR,
      approvalMode: this.effectiveApprovalMode(sessionId, entry),
      // 计划模式同属 updateOptions 整包替换的字段：漏梗会被设置刷新/模型切换
      // 悄悄清成 undefined（执行模式），计划模式开关必须每次重建都带回。
      planMode: getConversationPlanMode(sessionId),
      // 工作模式（2027-01-01）同属整包替换字段：漏梗会被悄悄清成 auto。
      workMode: getConversationWorkMode(sessionId),
      locale: settings.locale === 'en' ? 'en' : 'zh',
      conversationId: sessionId,
      // Re-attached here too: updateOptions replaces the bag wholesale, and a
      // refresh (settings save, project edit, model switch) must not drop the
      // page the state block reports.
      pageContextProvider: builtinPageContextProvider(sessionId),
      // updateOptions replaces the option bag wholesale — re-attach the pins
      // (and the session-review hooks, which the refresh used to drop).
      systemPromptOverride: entry.pinned.systemPromptOverride,
      allowedTools: entry.pinned.allowedTools,
      expert: entry.expertState ?? undefined,
      // The pack's mirror fields ride with the expert ctx: updateOptions
      // replaces the bag wholesale, so re-deriving them HERE (not inside the
      // engine) is what keeps a pinned pack's whitelists across refreshes —
      // allowedSkills is read live from the bag, allowedMcpServersSet is
      // rebuilt by updateOptions when the key is present.
      allowedSkills: entry.expertState?.allowedSkills,
      allowedMcpServers: entry.expertState?.allowedMcpServers,
      // Re-bound here too: a client can disconnect and reconnect between two
      // refreshes, and updateOptions replaces the bag wholesale.
      hostedAvailable: agentClientRegistry.isHostedCapable(sessionId),
      // 阶段完成协议同属 pin：设置刷新不能把 finish_stage 从阶段会话上摘掉
      // （摘掉后模型会退回文本契约，结算面还会照常兜底，但主通道静默消失）。
      stageFinish: entry.pinned.stageFinish,
    })
  }

  /** 设置里「进 option bag」的那些字段变了（services/option-bag-sync.ts 判定）：
   *  把新袋子推给每一个活着的会话，让改动落在**下一个请求**上，而不是等应用
   *  重启。2026-11-22 的真机病例：改最大上下文只存盘，已打开的会话继续按旧
   *  窗口跑（引擎实例活在 sessions 表里，只有 dispose 才走），用户以为在验
   *  50K，实际还在 150K 上跑。
   *
   *  逐会话兜底：一个会话的 profile 解析失败（模型被删）不该连累其余会话。 */
  async refreshAllSessions(): Promise<number> {
    let refreshed = 0
    // 快照键：refreshOptions → ensureEntry 可能在循环里补条目。
    for (const sessionId of [...this.sessions.keys()]) {
      try {
        await this.refreshOptions(sessionId)
        refreshed++
      } catch (err) {
        console.warn('[AgentSession] settings refresh: failed', sessionId, err)
      }
    }
    return refreshed
  }

  /** A project's name/overview changed (PROJECT_UPDATE): re-read it onto every
   *  live session bound to that project, so the edit takes effect on the very
   *  next request (2026-09-18 立即生效 ruling). Same sweep shape as
   *  setActiveProfile, scoped to the project's own sessions; the derived/
   *  spawn sessions among them carry no state block, and refreshing them is a
   *  harmless no-op. */
  async refreshProjectSessions(projectId: string): Promise<void> {
    for (const sessionId of this.sessions.keys()) {
      if (getConversationProjectId(sessionId) !== projectId) continue
      await this.refreshOptions(sessionId).catch((err) => {
        console.warn('[AgentSession] project update: refresh failed', sessionId, err)
      })
      // A removed extra workspace rebinds its conversations to the primary in
      // the DB; bring the live context along so the next request uses it too.
      const rowDir = getConversationWorkspaceDir(sessionId)
      const ctx = this.sandboxContexts.get(sessionId)
      if (rowDir && ctx && ctx.workspaceDir !== rowDir) {
        try {
          this.rebindSessionWorkspace(sessionId, rowDir)
        } catch (err) {
          console.warn('[AgentSession] project update: workspace rebind failed', sessionId, err)
        }
      }
    }
  }

  /** Map engine callbacks onto protocol session events. */
  private makeCallbacks(sessionId: string) {
    return {
      onMessagesChanged: (messages: AgentMessage[]) => this.emitMessages(sessionId, messages),
      onStatusChanged: (status: AgentStatus) => {
        // 运行期间阻止系统休眠：每个托管会话的状态变化都过这里，working 状态
        // 持有 powerSaveBlocker，停靠/终态释放（见 system/keep-awake.ts）。
        keepAwake.update(sessionId, status.status)
        this.emit(sessionId, {
          type: 'status',
          // The word plus its optional carriers (error reason / retry count,
          // delay and message) — statusSnapshotOf is the same projection the
          // snapshot makes, so a re-attach sees exactly what the event said.
          ...statusSnapshotOf(status),
          ...turnMsOf(this.sessions, sessionId),
          ...epochTargetOf(this.sessions, sessionId),
        })
      },
      onStreamingBlocksChanged: (blocks: ContentBlock[]) => this.emit(sessionId, { type: 'streaming_blocks', blocks: blocks as unknown[] }),
      onPlanChanged: (plan: Plan | null) => this.emit(sessionId, { type: 'plan_update', plan }),
      onFileChangesTurnStart: (turnStart: SessionFileChange[]) => {
        this.emit(sessionId, { type: 'file_turn_start', turnStart })
      },
      onFileChangesChanged: (changes: SessionFileChange[]) => {
        this.emit(sessionId, { type: 'file_changes', changes })
        // Persist the full ledger (counts + sticky set + diff segments) for
        // restart hydration; empty snapshots delete the file.
        const live = this.sessions.get(sessionId)
        if (live) void saveSessionFileChanges(sessionId, live.engine.getFileChangesSnapshot())
      },
      onCompaction: (event: CompactionEvent) => {
        // P1-B: persist before emitting — a live client renders from the event,
        // but only the DB can tell a cold-started engine that this history was
        // compacted, and what the post-compaction baseline was.
        // The write is best-effort and must never gate the emit: a busy / full /
        // read-only DB would otherwise swallow the LIVE event as well (no ring
        // update, no 已压缩 chip) and throw into the compaction call chain.
        // Losing the restart copy costs a stale watermark; losing the emit costs
        // the user the whole feature.
        try {
          setLastCompaction(sessionId, event)
        } catch (err) {
          // logMain, not console.* — a packaged GUI launch (Linux tarball /
          // Windows zip) has no terminal, and this failure is invisible by design:
          // the hook failures hit the same wall on 2026-11-05.
          logMain('WARN', 'AgentSession', `compaction persist failed (${sessionId}): ${describeError(err)}`)
        }
        this.emit(sessionId, { type: 'compaction', event })
      },
    }
  }
}

export const agentSessionManager = new AgentSessionManagerImpl()
