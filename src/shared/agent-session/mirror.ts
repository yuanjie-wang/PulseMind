/**
 * Client-side mirror of a main-hosted session (PLAN-0.3.5 M1.4).
 *
 * Engines live in the main process; every client that shows one keeps a local
 * copy of its observable state and folds the session event stream into it. The
 * reducer here is that fold — shared by the chat client (useConversationEngine),
 * the tool studio client and the browser extension panel so all three interpret
 * the wire protocol identically (PLAN-browser-extension §3.1.4).
 *
 * DOM-free by construction: the extension runs this inside a content script.
 */
import type { AgentMessage, AgentStatus, ContentBlock, Plan, ToolUseBlock } from '../../renderer/src/types/agent'
import type { AgentEventData, CompactionEvent, SessionFileChange, StatusSnapshot } from '../agent-protocol'
import { applyMessagesAppend } from './messages'

export interface SessionState {
  messages: AgentMessage[]
  agentStatus: AgentStatus
  streamingBlocks: ContentBlock[]
  plan: Plan | null
  /** Last known windowed-history summary (best-effort cache for sync saves). */
  historySummary: { firstKeptId: string; text: string } | null
  /** Last compaction pass this session ran (drives the composer's 已压缩 chip
   *  and the ring's post-compaction projection). */
  lastCompaction: CompactionEvent | null
  /** The session's file-change ledger (2026-10-28): what its tools created or
   *  rewrote, sub-agents included — the 工作区 tree's paint source. */
  fileChanges: SessionFileChange[]
  /** Resolved working directory (PLAN-0.4.0 M8), reported back on session create. */
  workspaceDir?: string
  /** 悬空工作区（worktree parity，2026-12-16）：workspace_dir 指向一棵已不
   *  存在的 `<repo>.worktrees/` 树（create 回报的 workspaceDangling）。缺席 =
   *  正常；恢复动作（回主检出/重建树）经 applyWorkspaceChange 清掉。 */
  workspaceDangling?: { repoRoot: string | null }
  /** 运行中回合的 TurnClock 锚点（2026-11-20，StatusSnapshot.turnMs 的镜像）：
   *  渲染端 live 总时长的基数。status 事件缺席该字段时清掉（undefined =
   *  没有回合在跑），与 agentStatus 同一事件原子更新；外推读法见
   *  useChatController 的 turnElapsedMs。 */
  turnMs?: number
  /** turnMs 的产生时刻（status 事件/snapshot 到达的墙钟，2026-12-09）。激活重播
   *  锚点时外推的起点必须回到事件时刻——把旧读数当「现在」的锚点，切回正在跑
   *  的会话计时器就会从旧值重新起算（user「刚开始的阶段，切会话回来重新计时」）。
   *  与 turnMs 同写同清；消费方见 useChatController 的 turnAnchorRef。 */
  turnMsAt?: number
  /** Current epoch cut target for the ring's nano projection (2026-11-22).
   *  Rides the status event, refreshed every request build. Absent until the
   *  first build or on hosts that don't carry it → ring falls back cold. */
  epochTarget?: number
}

export function freshSessionState(): SessionState {
  return { messages: [], agentStatus: { status: 'idle' }, streamingBlocks: [], plan: null, historySummary: null, lastCompaction: null, fileChanges: [] }
}

/** Fold the wire's status carrier into a mirrored status.
 *
 *  The error text IS the payload of a failed status: main's `onStatusChanged`
 *  carries it deliberately (session-manager.ts — "Loop failures carry their
 *  reason") so a client can say why the turn died, and every client renders it
 *  (`agentStatus.error` — ChatView / TranscriptView, the panel's ErrorCard).
 *  A fold that keeps only the status word leaves all of them falling back to
 *  their own copy (Unknown error / 未知错误), which is what turned every engine
 *  failure into a mystery. One place interprets the carrier: the event fold,
 *  the desktop snapshot seed and the panel's snapshot seed all call this.
 *
 *  `retrying` reconstructs the same way, for the same reason: the count is the
 *  payload (user report 2026-09-24 — the banner's (n/max) vanished when the
 *  fold kept only the word). The count is ONE fact: only attempt AND
 *  maxRetries together rebuild it; a partial or absent pair stays the bare
 *  word, so the banner hides its parens rather than rendering `(/)`.
 *  `delay`/`message` default to 0/'' once the pair is there (the countdown
 *  seeds from `delay`, and NaN <= 1 is false — an undefined delay leaked the
 *  interval forever). Every field is left OFF when the wire did not carry it —
 *  the clients' fallback is then honest. */
export function mirroredStatus(snapshot: StatusSnapshot): AgentStatus {
  if (snapshot.status === 'error' && snapshot.error !== undefined) return { status: 'error', error: snapshot.error }
  if (snapshot.status === 'retrying' && snapshot.attempt !== undefined && snapshot.maxRetries !== undefined) {
    return {
      status: 'retrying',
      message: snapshot.message ?? '',
      attempt: snapshot.attempt,
      maxRetries: snapshot.maxRetries,
      delay: snapshot.delayMs ?? 0,
      // The overflow re-aim's live window hint (AgentStatus.contextWindow):
      // optional, present only on the overflow-retry shape.
      ...(snapshot.contextWindow != null ? { contextWindow: snapshot.contextWindow } : {}),
    }
  }
  if (snapshot.status === 'queued') {
    return {
      status: 'queued',
      ...(snapshot.queuePosition != null ? { queuePosition: snapshot.queuePosition } : {}),
      ...(snapshot.queueLength != null ? { queueLength: snapshot.queueLength } : {}),
      ...(snapshot.queueLimit != null ? { queueLimit: snapshot.queueLimit } : {}),
    }
  }
  if ((snapshot.status === 'awaiting_approval' || snapshot.status === 'awaiting_user_input') && snapshot.tools) {
    return {
      status: snapshot.status,
      tools: snapshot.tools.map((t) => {
        let input: Record<string, unknown> = {}
        if (t.args && typeof t.args === 'object') input = t.args as Record<string, unknown>
        else if (t.detail) {
          try {
            const parsed = JSON.parse(t.detail)
            if (parsed && typeof parsed === 'object') input = parsed as Record<string, unknown>
          } catch { /* detail is a truncated preview — keep empty input */ }
        }
        return { type: 'tool_use', id: t.toolUseId, name: t.name, input, status: 'pending' } as ToolUseBlock
      }),
    }
  }
  return { status: snapshot.status } as AgentStatus
}

/** Is a main-side snapshot a live session that must be re-attached instead of
 *  DB-hydrated? Content beats an empty cold session; an active status matters
 *  even with zero messages because the first turn may still be materializing.
 *  A snapshot with neither is indistinguishable from a just-created pending
 *  session — let the DB path rebuild history. */
export function isLiveSessionSnapshot(snap: {
  messages: unknown[]
  status: StatusSnapshot
} | null | undefined): boolean {
  if (!snap || !Array.isArray(snap.messages)) return false
  if (snap.messages.length > 0) return true
  return isActiveStatus(mirroredStatus(snap.status))
}

export function isActiveStatus(status: AgentStatus): boolean {
  // `queued` counts as active: main accepted the ask and is holding it for a
  // global loop slot — the turn WILL run, so a client that treats it as idle
  // (duplicate send, hydrate, teardown) acts on a session that is about to move.
  return status.status === 'queued'
    || status.status === 'streaming'
    || status.status === 'awaiting_approval'
    || status.status === 'awaiting_user_input'
    || status.status === 'executing'
    || status.status === 'awaiting_extension'
    || status.status === 'retrying'
}

/** One entry of the engine's diffed tool_use mutation stream (see the
 *  `tool_status` case in applySessionEvent). */
type ToolStatusUpdate = Extract<AgentEventData, { type: 'tool_status' }>['updates'][number]

/** A block carrying one patch, as a NEW object — the fold never edits a mirrored
 *  block in place (see the tool_status case for why). */
function patchToolUse(block: ToolUseBlock, u: ToolStatusUpdate): ToolUseBlock {
  return {
    ...block,
    ...(u.status !== undefined ? { status: u.status as ToolUseBlock['status'] } : {}),
    ...(u.exitCode !== undefined ? { exitCode: u.exitCode } : {}),
    ...(u.output !== undefined ? { output: u.output } : {}),
    // PLAN-ui-surfaces: the declarative card mirror rides the same diff as
    // `output` — first appearance is guaranteed by the emitter's signature.
    ...(u.ui !== undefined ? { ui: u.ui } : {}),
    // The spawn link arrives after the block did (spawn_agent writes it while
    // executing), which is exactly what this diff exists for.
    ...(u.subConvId !== undefined ? { subConvId: u.subConvId } : {}),
    ...(u.planNodeId !== undefined ? { planNodeId: u.planNodeId } : {}),
    // The promotion envelope (PLAN-background-tasks A): a foreground exec the
    // user moved to background settles with its OS pid after the message was
    // already on the wire — same after-the-append shape as subConvId.
    ...(u.backgroundPid !== undefined ? { backgroundPid: u.backgroundPid } : {}),
  }
}

/** One entry of the engine's diffed message-level stat stream (see the
 *  `message_stats` case in applySessionEvent). */
type MessageStatsUpdate = Extract<AgentEventData, { type: 'message_stats' }>['updates'][number]

/** A message carrying one stats patch, as a NEW object — the identity discipline
 *  `patchToolUse` documents below applies here too: the views that render a
 *  message are memoized on it, so an edit in place reads as "nothing happened". */
function patchMessageStats(msg: AgentMessage, u: MessageStatsUpdate): AgentMessage {
  return {
    ...msg,
    ...(u.processingMs !== undefined ? { processingMs: u.processingMs } : {}),
    ...(u.ttftMs !== undefined ? { ttftMs: u.ttftMs } : {}),
    ...(u.requestMs !== undefined ? { requestMs: u.requestMs } : {}),
    ...(u.inputTokens !== undefined ? { inputTokens: u.inputTokens } : {}),
    ...(u.outputTokens !== undefined ? { outputTokens: u.outputTokens } : {}),
    ...(u.promptCacheHitTokens !== undefined ? { promptCacheHitTokens: u.promptCacheHitTokens } : {}),
  }
}

/** Fold one session event into the mirror. Returns false when the event is one
 *  the mirror does not consume (the richer transport events), so the caller can
 *  skip its own follow-up work. */
export function applySessionEvent(state: SessionState, data: AgentEventData): boolean {
  switch (data.type) {
    case 'messages_append': {
      state.messages = applyMessagesAppend(state.messages, data.fromIndex, data.items as AgentMessage[])
      return true
    }
    case 'messages': {
      state.messages = data.messages as AgentMessage[]
      return true
    }
    case 'messages_update': {
      const byId = new Map((data.items as AgentMessage[]).map(message => [message.id, message]))
      state.messages = state.messages.map(message => {
        const update = byId.get(message.id)
        return update ? { ...message, ...update, contentBlocks: update.contentBlocks.map(block => ({ ...block })) } : message
      })
      return true
    }
    case 'message_stats': {
      // The turn's wall clock is stamped on the final message after it was
      // already appended (shared/agent-session/message-stats.ts) — without this
      // fold the mirror keeps whatever the message carried at append time.
      const byId = new Map(data.updates.map((u) => [u.messageId, u]))
      state.messages = state.messages.map((msg) => {
        const u = byId.get(msg.id)
        return u ? patchMessageStats(msg, u) : msg
      })
      return true
    }
    case 'streaming_blocks': {
      state.streamingBlocks = data.blocks as ContentBlock[]
      return true
    }
    case 'status': {
      state.agentStatus = mirroredStatus(data)
      // turnMs 与状态词同源原子更新：带上 = 回合在跑（停靠等待也算，值是
      // 排除等待段后的累计）；缺席 = 时钟停了，清掉。undefined 直接赋值即
      // 清（键离开 state，持久化/比较语义与 PlanManager.clearCurrentMarker
      // 同一条纪律）。
      state.turnMs = data.turnMs
      state.turnMsAt = data.turnMs === undefined ? undefined : Date.now()
      // epoch 切深线与状态词同事件到达，但与 agentStatus 引用无关：每请求
      // 都会刷新（status 可能是同一个词），故不能挂在 agentStatus 门后面。
      state.epochTarget = data.epochTarget
      return true
    }
    case 'plan_update': {
      // PlanSnapshot is the engine's own Plan (a type alias, not a projection),
      // so the wire bytes are the shape the event names — no cast, no drift.
      state.plan = data.plan ?? null
      return true
    }
    case 'file_changes': {
      state.fileChanges = data.changes ?? []
      return true
    }
    case 'tool_status': {
      // The engine mutates tool_use blocks in place and the wire carries only the
      // diff — patch the mirrored messages by (messageId, toolUseId). The patch
      // REPLACES the touched message and block objects instead of writing into
      // them, because identity is the contract every view that renders a tool
      // block is memoized on: MessageGroup, ExecutionSegment and CommandCard are
      // React.memo, and matchSegment() decides a segment changed by comparing
      // tool_use statuses. A block edited in place keeps its identity, so all of
      // them concluded nothing had happened — which is how an answered question
      // kept its chips and its input box on screen, still clickable, after the
      // answer landed.
      const byMessage = new Map<string, ToolStatusUpdate[]>()
      for (const u of data.updates) {
        const list = byMessage.get(u.messageId)
        if (list) list.push(u)
        else byMessage.set(u.messageId, [u])
      }
      state.messages = state.messages.map((msg) => {
        const updates = byMessage.get(msg.id)
        if (!updates) return msg
        let touched = false
        const blocks = msg.contentBlocks.map((block) => {
          if (block.type !== 'tool_use') return block
          const u = updates.find((x) => x.toolUseId === block.id)
          if (!u) return block
          touched = true
          return patchToolUse(block, u)
        })
        return touched ? { ...msg, contentBlocks: blocks } : msg
      })
      return true
    }
    case 'error': {
      state.agentStatus = { status: 'error', error: data.message }
      return true
    }
    case 'compaction': {
      state.lastCompaction = data.event
      // The summary rides the event so the mirror's persisted copy stays
      // fresh even when the pass ran outside any message change (the
      // post-turn prewarm appends nothing) — persistence reads it from here.
      if (data.event.summary) state.historySummary = data.event.summary
      return true
    }
    case 'background_agents':
      // Transport-only UI snapshot; no mirror state changes.
      return false
    case 'background_task': {
      // exit 携带的唯一镜像变化是「回执翻转」（2026-12-29 Windows 实报）：
      // 工具块上的 backgroundPid 是粘性字段——diff 重发对死 pid 省略该字段，
      // patchToolUse「缺席即不补」让镜像永远保着旧 pid，CommandCard 的
      // 「后台运行中 (pid=N)」行与 kill 钮对一个已退出的进程永远成立
      // （被追踪的包装进程先于负载退出时，卡片还反过来支撑「任务在跑」的
      // 错觉）。exit 到达即摘 pid、按真实退出码落 exitCode（null = 信号杀，
      // 与前台 -1 同约定）。灯计数/投递/通知仍归各客户端自己的订阅管（那些
      // 不是镜像态）——这里只对镜像负责，三客户端同一 fold。
      if (data.phase !== 'exit') return false
      state.messages = state.messages.map((msg) => {
        if (!msg.contentBlocks?.length) return msg
        let msgTouched = false
        const blocks = msg.contentBlocks.map((block) => {
          if (block.type !== 'tool_use') return block
          if ((block as { backgroundPid?: number }).backgroundPid !== data.pid) return block
          msgTouched = true
          const flipped = { ...block, exitCode: data.code ?? -1 } as ToolUseBlock
          delete (flipped as { backgroundPid?: number }).backgroundPid
          return flipped
        })
        return msgTouched ? { ...msg, contentBlocks: blocks } : msg
      })
      return true
    }
    default:
      return false
  }
}

/** Seed a mirror from a main-side snapshot (reactivating a live session). */
export function seedSessionState(state: SessionState, snapshot: {
  messages: unknown[]
  status: StatusSnapshot
  streamingBlocks: unknown[]
  plan: unknown
  /** Optional on the type so an older main (or a test fixture) that omits the
   *  ledger seeds an empty one instead of `undefined`. */
  fileChanges?: unknown
  /** Optional for the same reason (2026-10-31 扩展面板冷附着): a snapshot from
   *  before the field existed seeds whatever the mirror already held — which
   *  for a fresh mirror is null, the honest value. */
  lastCompaction?: unknown
}): void {
  state.messages = snapshot.messages as AgentMessage[]
  state.agentStatus = mirroredStatus(snapshot.status)
  // 快照与事件同一字段（session-manager 的 turnMsOf 两处 spread）：重连进
  // 正在跑的回合，live 时长立刻有锚点。
  state.turnMs = snapshot.status.turnMs
  state.turnMsAt = snapshot.status.turnMs === undefined ? undefined : Date.now()
  state.epochTarget = snapshot.status.epochTarget
  state.streamingBlocks = snapshot.streamingBlocks as ContentBlock[]
  state.plan = (snapshot.plan as Plan | null) ?? null
  state.fileChanges = Array.isArray(snapshot.fileChanges) ? (snapshot.fileChanges as SessionFileChange[]) : []
  state.lastCompaction = (snapshot.lastCompaction as CompactionEvent | null | undefined) ?? null
}
