import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentMessage, AgentStatus, ContentBlock, ImageBlock, Plan, SteerOutcome } from '../types/agent'
import type { AgentEngineOptions } from '../agent/AgentEngine'
import type { AgentEventData } from '../../../shared/agent-protocol'
import type { ToolManager } from '../tools/ToolManager'
import type { SkillManager } from '../skills/SkillManager'
import type { MemoryManager } from '../memory/MemoryManager'
import type { KnowledgeManager } from '../knowledge/KnowledgeManager'
import type { LlmAdapter } from '../llm/adapter'
import type { PlatformInfo } from '../types/electron'
import type { HooksConfig } from '../types/hooks'
import { applySessionEvent, freshSessionState, seedSessionState, type SessionState } from '../../../shared/agent-session/mirror'
import { useSessionFileChangesStore } from '../stores/sessionFileChangesStore'
import type { SessionFileChange } from '../../../shared/agent-protocol'
import { useBackgroundTasksStore, backgroundTaskLabel, type BackgroundAgentTaskRow } from '../stores/backgroundTasksStore'
import { usePopoutWatchStore, isPoppedOut } from '../stores/popoutWatchStore'
import { useConvLightsStore, statusToLight } from '../stores/convLightsStore'
import { usePreviewPaneStore } from '../stores/previewPaneStore'
import type { CompactionEvent } from '../../../shared/agent-protocol'
import { isBackgroundNoticeText } from '../../../shared/background-notice'
import { SYNC_COALESCE_MS } from '../agent/engine/engine-constants'

// ── Client-side session state ────────────────────────────────────────
// Engines are hosted in the main process (M1.4 session manager); this hook is
// a protocol client that mirrors their observable state (see
// shared/agent-session/mirror) and forwards commands over the agent-session IPC
// channels.

// ── Sidebar status light (user ruling 2026-09-30) ──
// 状态灯的四色映射与折叠 helpers 住在 stores/convLightsStore（灯的权威状态
// 所在）；此处 re-export 维持既有导入面（8 个组件 + 3 个测试文件从这里拿）。
export type { ConversationLight } from '../stores/convLightsStore'
export { statusToLight, foldConvLight, clearUnreadLight } from '../stores/convLightsStore'

// ── 增量 hydrate（2026-12-18）──
// 主侧镜像已持有 [0..count) 前缀时，切回会话只送尾段——大会话（千条/数 MB
// 转录）不再每次切换把整份历史过一遍 structured clone。锚点 = 前缀条数 +
// 前缀末条 id，两级校验：本地先验（tracker.lastId 是否等于当前 messages 同
// 位 id——压缩重写/fork 重铸 id 即失配）→ 主进程再验（LRU 逐出/主侧重启即
// 失配，回 needFull）→ 渲染端补发全量。任何失配都退回「整存整 replace」的
// 旧语义，永不截断引擎的请求史。按进程记账（主窗/popout 各一套，对应各自
// 的主侧会话状态）。HYDRATE_TAIL_MIN：小会话全量一发更省事，不为几十条消息
// 付协议往返。
const HYDRATE_TAIL_MIN = 24
const hydrateTracker = new Map<string, { count: number; lastId: string }>()

function sendHydrate(convId: string, msgs: AgentMessage[], summary: { text: string; firstKeptId: string } | null): void {
  const t = hydrateTracker.get(convId)
  const tailOk = !!t
    && t.count >= HYDRATE_TAIL_MIN
    && t.count <= msgs.length
    && t.lastId === (msgs[t.count - 1]?.id ?? '')
  const resume = tailOk && t ? { fromCount: t.count, lastId: t.lastId } : undefined
  void window.electronAPI.agentSessionHydrate(convId, resume ? msgs.slice(resume.fromCount) : msgs, summary, resume)
    .then((r) => (r?.needFull
      // 主侧丢了前缀（LRU 逐出/重启）——补发全量，同一句 IPC 语义整存。
      ? window.electronAPI.agentSessionHydrate(convId, msgs, summary, undefined)
      : r))
    .then((r) => {
      hydrateTracker.set(convId, { count: r?.accepted || msgs.length, lastId: msgs[msgs.length - 1]?.id ?? '' })
    })
    .catch(() => { /* hydrate 是尽力而为：失败不动记账，下次失配自然走全量 */ })
}

/**
 * Facade returned by getOrCreateEngine — preserves the AgentEngine surface the
 * rest of the renderer consumes (persistence, controller) while every call is
 * forwarded to the main-hosted engine over the agent-session IPC channels.
 */
export interface SessionEngineHandle {
  readonly messages: AgentMessage[]
  readonly agentStatus: AgentStatus
  /** 运行中回合的 TurnClock 锚点（2026-11-20）：status 事件捎带、缺席时
   *  undefined。live 显示与存档快照经 useChatController 外推消费。 */
  readonly turnMs?: number
  /** turnMs 的产生时刻（镜像 turnMsAt，2026-12-09）：激活重播锚点时，外推的
   *  at 必须回到事件时刻而不是现在——否则切回正在跑的会话就是从旧值重新计时。 */
  readonly turnMsAt?: number
  readonly epochTarget?: number
  /** 最近一次压缩事件：上下文环的投影基准，与 turnMs/epochTarget 同属
   *  「活动会话」状态，切换路径必须一起重播或清空。 */
  readonly lastCompaction: CompactionEvent | null
  readonly streamingBlocks: ContentBlock[]
  readonly plan: Plan | null
  getHistorySummary(): { firstKeptId: string; text: string } | null
  /** Explicit /compact [指示词] — resolves with the compaction event for UI
   *  feedback, or null when there was nothing to drop / a turn is in flight. */
  compactNow(instruction?: string): Promise<CompactionEvent | null>
  reset(): void
  loadConversation(messages: AgentMessage[]): void
  seedHistorySummary(text?: string, firstKeptId?: string): void
  /** 冷打开时把 hydrateConversation 带回的持久化压缩事实种进镜像（累计
   *  次数/释放量随事件落库）。live 事件同等非空时不覆盖——事件比库新。 */
  seedLastCompaction(event: CompactionEvent | null): void
  loadPlan(convId: string): void
  startLoop(userMessage: string, knowledgeBase?: { id: string; name: string } | null, forcedSkills?: string[] | null): Promise<void>
  /** 图片附件（PLAN-0.5.3 二）：发送前暂存，prepareTurn 消费进下一条用户
   *  消息。one-turn 语义——消费即清，prepareTurn 早退不消费。 */
  setTurnImages(blocks: ImageBlock[]): void
  /** 自定义 `/` 命令展开的提示词模板可能超过 4K 输入帽；one-turn 豁免，
   *  prepareTurn 消费即清。 */
  setTurnAllowsOverInputCap(allow: boolean): void
  /** 自定义 `/` 命令（含 /init）的原始调用；one-turn 展示标记，prepareTurn
   *  消费进用户消息 text 块的 commandInvocation（模型仍读展开后的 text）。 */
  setTurnCommandInvocation(invocation: string | null): void
  approveTool(toolUseId: string, alwaysAllow?: boolean): void
  rejectTool(toolUseId: string): void
  killTool(toolUseId: string): void
  /** 运行中「转入后台」(PLAN-background-tasks A): the call's outcome rides the
   *  event stream (the block settles with a backgroundPid); the promise only
   *  carries the { ok, error? } ack for a failure toast. */
  promoteToolToBackground(toolUseId: string): Promise<{ ok: boolean; error?: string }>
  respondToTool(toolUseId: string, response: string): void
  extendLoop(): void
  /** Mid-stream steering (PLAN-mid-stream-steer M1): resolve with the engine's
   *  structured outcome — false means the caller must fall back (stage/send).
   *  `images` (2026-11-29) ride the steering message; the engine gates them
   *  (vision + cap) with the same helper a normal turn uses. */
  steer(text: string, images?: ImageBlock[]): Promise<SteerOutcome>
  stopExecution(): void
  resumeExecution(): void
  clearError(): void
  retryLastTurn(): void
  cancelLoop(): void
  dispose(): void
  updateOptions(_opts: AgentEngineOptions): void
}

export interface UseConversationEngineOptions {
  apiKey: string | null
  baseURL: string
  model: string
  maxTokens: number
  contextLength?: number
  profileId?: string
  adapter: LlmAdapter
  myName: string
  soul: string
  yourName: string
  workspaceDir?: string
  hooks?: HooksConfig
  locale?: 'zh' | 'en'
  // Injected managers — accepted for interface compatibility; engine assembly
  // now happens in the main-process session manager.
  toolManager: ToolManager
  skillManager: SkillManager
  memoryManager: MemoryManager
  knowledgeManager: KnowledgeManager
  skillsDir: string
  platformInfo: PlatformInfo | undefined
  /** Called when a non-active engine transitions to 'completed' status. */
  onBackgroundComplete?: (convId: string) => void
  /** A background task of this conversation exited (PLAN-background-tasks B/C):
   *  the delivery/notification orchestrator's trigger. Fires for EVERY exit,
   *  watched or not — the orchestrator decides (active + focused + idle →
   *  deliver; else notify). */
  onBackgroundTaskExit?: (convId: string, pid: number, code: number | null) => void
  /** A session's turn reached a terminal status ('completed' / 'error') —
   *  fires for EVERY session; the controller orchestrates the OS notification
   *  (watching/focus/popout/background-notice-turn gates). */
  onTurnComplete?: (
    convId: string,
    status: 'completed' | 'error',
    detail: { error?: string; fromBackgroundNotice: boolean },
  ) => void
  /** Called when a tool/skill state changes (e.g. install_skill). */
  onSkillStateChange?: () => void
}

// ── Mirror eviction (12h-run memory bound) ──
// Every conversation the desktop chat ever OPENED this run keeps a full
// SessionState mirror (all messages, all blocks) in statesRef — and its
// main-hosted engine holds the same transcript again — with no eviction path,
// so a long session that visits many conversations grows renderer AND main
// memory monotonically. The cap bounds the cache; the sweep (in
// useConversationPersistence's 10s tick) drops the OLDEST-IDLE mirrors past
// it. Reopening an evicted conversation follows the ordinary cold-open path
// (hydrate from DB), so eviction costs a rehydrate, never data: candidates
// are terminal-status only, and the persistence gate refuses anything the
// verified-save ledger has not covered.
export const MAX_CACHED_CONVERSATIONS = 20

export const TERMINAL_EVICTABLE_STATUSES: AgentStatus['status'][] = ['idle', 'completed', 'error']

/** Pure candidate policy (tests drive this directly): non-active conversations
 *  whose mirrored status can no longer move, oldest-touch first. Live statuses
 *  are never candidates — their events must keep flowing for the sidebar
 *  lights, the background-completion callbacks and the approval cards.
 *  `poppedOut` (optional) excludes conversations with a popout window attached:
 *  the popout is a live client of the mirror — evicting (disposing the
 *  main-hosted engine) under it would kill the view the user is looking at. */
export function selectEvictionCandidates(
  entries: Array<{ id: string; status: AgentStatus['status']; touchedAt: number }>,
  activeId: string,
  poppedOut?: ReadonlySet<string>,
): string[] {
  return entries
    .filter((e) => e.id !== activeId && !(poppedOut?.has(e.id)) && TERMINAL_EVICTABLE_STATUSES.includes(e.status))
    .sort((a, b) => a.touchedAt - b.touchedAt)
    .map((e) => e.id)
}

export function useConversationEngine(options: UseConversationEngineOptions) {
  const statesRef = useRef<Map<string, SessionState>>(new Map())
  const enginesRef = useRef<Map<string, SessionEngineHandle>>(new Map())
  const touchTimesRef = useRef<Map<string, number>>(new Map())
  const activeEngineIdRef = useRef<string>('')
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [agentStatus, setAgentStatus] = useState<AgentStatus>({ status: 'idle' })
  const [turnMs, setTurnMs] = useState<number | undefined>(undefined)
  const [epochTarget, setEpochTarget] = useState<number | undefined>(undefined)
  const [streamingBlocks, setStreamingBlocks] = useState<ContentBlock[]>([])
  const [plan, setPlan] = useState<Plan | null>(null)
  const [lastCompaction, setLastCompaction] = useState<CompactionEvent | null>(null)
  // ── 侧栏状态灯与后台运行中计数（PLAN-background-tasks B）──
  // 已迁 zustand（stores/convLightsStore）：灯/计数的引擎事件写点不再过 React
  // 渲染路径，读侧只有画灯的叶子组件订阅——App 根与 AppLayout 不再因后台
  // 会话的事件重渲染（那会换掉 children 引用、击穿 AppLayout 的 memo，级联
  // 进 ViewHost 的整页）。内存态、不落盘，与原 useState 同命（重启回归零）。
  const bgPidsRef = useRef<Map<string, Set<number>>>(new Map())

  // ── 已受理、尚未回声的发送（2026-12-04）──
  // 发送那一刻界面已经离开 welcome（会话已物化、草稿已清空），而镜像（以及
  // 它喂给 React 的 status/messages）要等主进程的第一个事件才动：建会话、
  // 刷 options、装配引擎这几步在卡顿机器上能拖出好几秒，排队时更久。这段空窗
  // 里关掉 welcome 的唯一依据就是「这条 ask 已经发出去了」——所以按会话记下
  // 它，主进程对该会话的第一个镜像事实（status / messages / error）到达即清。
  // 不用定时器：那是在猜主进程的节奏，而事件就是主进程亲口说的「收到了」。
  // 失败臂（ask 的 catch 已把 error 状态写进镜像）也清，错误态由 welcome 门
  // 的 isError 分支接管。
  const [pendingAsks, setPendingAsks] = useState<Record<string, boolean>>({})
  // workspaceDir / workspaceDangling live on the ref-held mirror; bumping this
  // counter after an async resolution or a local rebind re-renders the host so
  // getWorkspaceDir() consumers (composer picker, workbench, preview) see the
  // new value immediately instead of waiting for the next event.
  const [, setWorkspaceRevision] = useState(0)
  const clearPendingAsk = useCallback((convId: string) => {
    setPendingAsks((prev) => {
      if (!prev[convId]) return prev
      const next = { ...prev }
      delete next[convId]
      return next
    })
  }, [])

  // ── Session registry ──
  const ensureSession = useCallback((convId: string): SessionState => {
    touchTimesRef.current.set(convId, Date.now())
    let st = statesRef.current.get(convId)
    if (!st) {
      const fresh = freshSessionState()
      statesRef.current.set(convId, fresh)
      // Main resolves the conversation's working directory here (M8): project
      // conversations get their project workspace, plain ones a timestamped
      // folder under the global workspace. Report it back for UI display.
      window.electronAPI.agentSessionCreate(convId)
        .then((r) => {
          if (r?.workspaceDir) fresh.workspaceDir = r.workspaceDir
          // 悬空工作区随 create 回报（worktree parity，2026-12-16）：存在与否
          // 都写——重复 ensure 时旧值不能残留。
          fresh.workspaceDangling = r?.workspaceDangling
          setWorkspaceRevision((n) => n + 1)
        })
        .catch(() => { /* session create failures surface via ask */ })
      st = fresh
    }
    return st
  }, [])

  const makeHandle = useCallback((convId: string, st: SessionState): SessionEngineHandle => {
    // forcedSkills rides the ask — the turn's $-pinned skills, staged main-side
    // like knowledgeBase.
    const ask = (content: string, knowledgeBase?: { id: string; name: string } | null, forcedSkills?: string[] | null) => {
      // 空文本在主进程不会成回合（prepareTurn 早退），挂 pending 会永远等不到
      // 回声——只对真会开跑的 ask 记「在飞」。
      if (content.trim()) setPendingAsks((prev) => (prev[convId] ? prev : { ...prev, [convId]: true }))
      return window.electronAPI.agentSessionAsk(convId, content, knowledgeBase, forcedSkills).catch((err: unknown) => {
        // A failed ask (session creation blew up, profile missing, …) must be
        // visible in the conversation, not swallowed as an unhandled rejection
        // — that silence is how a dead first message used to look like nothing.
        st.agentStatus = { status: 'error', error: err instanceof Error ? err.message : String(err) }
        if (activeEngineIdRef.current === convId) setAgentStatus(st.agentStatus)
        // 失败也是「回声」：镜像已是 error，pending 的职责到此为止（否则
        // welcome 门会为一个不会开跑的回合永远关着）。
        clearPendingAsk(convId)
      })
    }
    return {
    get messages() { return st.messages },
    get agentStatus() { return st.agentStatus },
    get turnMs() { return st.turnMs },
    get turnMsAt() { return st.turnMsAt },
    get epochTarget() { return st.epochTarget },
    get lastCompaction() { return st.lastCompaction },
    get streamingBlocks() { return st.streamingBlocks },
    get plan() { return st.plan },
    getHistorySummary() { return st.historySummary },
    compactNow(instruction?: string) {
      return window.electronAPI.agentSessionEngineCall(convId, 'compactNow', [instruction ?? null])
        .then((v) => (v ?? null) as CompactionEvent | null)
    },
    reset() {
      st.messages = []
      st.agentStatus = { status: 'idle' }
      // 空引擎没有在跑的回合：锚点必须一起清，否则下一次激活把它当活值重播。
      st.turnMs = undefined
      st.turnMsAt = undefined
      // 切深线与压缩基准同理：重置后的引擎没有「会切到 X」也没有压缩事件，
      // 留着就是把上一个会话的读数当这个会话的事实。
      st.epochTarget = undefined
      st.lastCompaction = null
      st.streamingBlocks = []
      st.plan = null
      st.historySummary = null
      st.fileChanges = []
      useSessionFileChangesStore.getState().drop(convId)
      // 增量 hydrate 的记账随镜像一起清：主侧引擎的旧消息并未跟着 reset，
      // 记账清空后下一次 hydrate 走全量整存整 replace，语义与旧版一致。
      hydrateTracker.delete(convId)
    },
    loadConversation(msgs: AgentMessage[]) {
      st.messages = msgs
      sendHydrate(convId, msgs, null)
    },
    seedHistorySummary(text?: string, firstKeptId?: string) {
      if (text === undefined) return
      st.historySummary = { text, firstKeptId: firstKeptId ?? '' }
      sendHydrate(convId, st.messages, { text, firstKeptId: firstKeptId ?? '' })
    },
    seedLastCompaction(event: CompactionEvent | null) {
      // 库里的持久化事件只在镜像还没有 live 事件时种下：hydrate 期间到达的
      // 压缩事件比库新，覆盖它会把累计统计回退。
      if (event == null || st.lastCompaction != null) return
      st.lastCompaction = event
      if (activeEngineIdRef.current === convId) setLastCompaction(event)
    },
    loadPlan(_convId: string) {
      // The main-side hydrate loads the persisted plan alongside history.
    },
    startLoop(userMessage: string, knowledgeBase?: { id: string; name: string } | null, forcedSkills?: string[] | null) {
      return ask(userMessage, knowledgeBase, forcedSkills)
    },
    setTurnImages(blocks: ImageBlock[]) {
      void window.electronAPI.agentSessionEngineCall(convId, 'setTurnImages', [blocks])
    },
    setTurnAllowsOverInputCap(allow: boolean) {
      void window.electronAPI.agentSessionEngineCall(convId, 'setTurnAllowsOverInputCap', [allow])
    },
    setTurnCommandInvocation(invocation: string | null) {
      void window.electronAPI.agentSessionEngineCall(convId, 'setTurnCommandInvocation', [invocation])
    },
    approveTool: (toolUseId, alwaysAllow) => { void window.electronAPI.agentSessionEngineCall(convId, 'approveTool', [toolUseId, alwaysAllow === true]) },
    rejectTool: (toolUseId) => { void window.electronAPI.agentSessionEngineCall(convId, 'rejectTool', [toolUseId]) },
    killTool: (toolUseId) => { void window.electronAPI.agentSessionEngineCall(convId, 'killTool', [toolUseId]) },
    promoteToolToBackground: (toolUseId) =>
      window.electronAPI.agentSessionEngineCall(convId, 'promoteToolToBackground', [toolUseId]) as Promise<{ ok: boolean; error?: string }>,
    respondToTool: (toolUseId, response) => { void window.electronAPI.agentSessionEngineCall(convId, 'respondToTool', [toolUseId, response]) },
    extendLoop: () => { void window.electronAPI.agentSessionEngineCall(convId, 'extendLoop', []) },
    steer: (text: string, images?: ImageBlock[]) =>
      window.electronAPI.agentSessionEngineCall(convId, 'steer', [text, images]) as Promise<SteerOutcome>,
    stopExecution: () => { void window.electronAPI.agentSessionEngineCall(convId, 'stopExecution', []) },
    resumeExecution: () => { void window.electronAPI.agentSessionEngineCall(convId, 'resumeExecution', []) },
    clearError: () => { void window.electronAPI.agentSessionEngineCall(convId, 'clearError', []) },
    retryLastTurn: () => { void window.electronAPI.agentSessionEngineCall(convId, 'retryLastTurn', []) },
    cancelLoop() { void window.electronAPI.agentSessionCancel(convId) },
  dispose() { void window.electronAPI.agentSessionEngineCall(convId, 'dispose', []) },
    updateOptions(_opts: AgentEngineOptions) {
      // Options are rebuilt main-side; the client only signals WHEN they change.
      void window.electronAPI.agentSessionRefreshOptions(convId)
    },
    }
  }, [clearPendingAsk])

  const getOrCreateEngine = useCallback((convId: string): SessionEngineHandle => {
    let handle = enginesRef.current.get(convId)
    if (!handle) {
      const st = ensureSession(convId)
      handle = makeHandle(convId, st)
      enginesRef.current.set(convId, handle)
    }
    return handle
  }, [ensureSession, makeHandle])

  // ── Coalesced, slice-aware sync of the ACTIVE conversation ──
  // The mirror replaces every slice BY REFERENCE on the events that touch it
  // (shared/agent-session/mirror), so reference comparison is the exact
  // "did this slice change" test. Copying all four slices on every mirrored
  // event — the shape before 2026-09-29 — made a streaming_blocks-only tick
  // (~12.5/s under the engine's NOTIFY_COALESCE_MS) rebuild the messages/plan
  // identity too, and every [messages, …] useMemo downstream (allSegments,
  // turnRows'「not re-paid per token」contract, the ring's estimate) re-paid
  // per tick anyway. The rAF/80ms schedule caps this leg at the cadence the
  // engine leg already uses; document.hidden skips rAF, which never fires in
  // a hidden window.
  const lastSyncedRef = useRef<{ messages?: AgentMessage[]; agentStatus?: AgentStatus; streamingBlocks?: ContentBlock[]; plan?: Plan | null; epochTarget?: number }>({})
  // The pending sync carries the session it was scheduled FOR. The scheduler
  // only accepts the active conversation's events, but the flush fires up to
  // one coalesce window (~80ms) later — after 新建任务 / a sidebar switch has
  // already cleared or replaced React's slices for the NEW active conversation.
  // Without the ownership check that stale flush re-pushes the OLD
  // conversation's messages/running status into the new view: the welcome page
  // comes back as the old transcript mid-run, or the draft view freezes on a
  // spinner no live event will ever settle (measured 2026-10-24, user report
  // 「新建会话后视图错乱继续」).
  const pendingSyncRef = useRef<{ sessionId: string; st: SessionState } | null>(null)
  const syncTimerRef = useRef<ReturnType<typeof setTimeout>>()
  const lastSyncAtRef = useRef(0)

  const flushActiveSync = useCallback(() => {
    if (syncTimerRef.current) { clearTimeout(syncTimerRef.current); syncTimerRef.current = undefined }
    const pending = pendingSyncRef.current
    pendingSyncRef.current = null
    if (!pending) return
    // Drop a sync whose session stopped being the active one between schedule
    // and flush: every switch path (activateEngine / handleSelectConversation /
    // createNewConversation) writes activeEngineIdRef before the pending timer
    // can fire, so this is the single choke point that covers all of them.
    if (pending.sessionId !== activeEngineIdRef.current) return
    const st = pending.st
    lastSyncAtRef.current = Date.now()
    const last = lastSyncedRef.current
    if (st.messages !== last.messages) {
      last.messages = st.messages
      setMessages([...st.messages])
    }
    if (st.streamingBlocks !== last.streamingBlocks) {
      last.streamingBlocks = st.streamingBlocks
      setStreamingBlocks([...st.streamingBlocks])
    }
    if (st.agentStatus !== last.agentStatus) {
      last.agentStatus = st.agentStatus
      setAgentStatus(st.agentStatus)
      // turnMs 与 agentStatus 同一事件原子更新，跟着同一次 flush 过 React。
      setTurnMs(st.turnMs)
    }
    // 切深线每请求刷新，但 status 词可能不变（executing→executing），不能
    // 挂在上面的 agentStatus 门里 —— 独立比较，独立过 React。
    if (st.epochTarget !== last.epochTarget) {
      last.epochTarget = st.epochTarget
      setEpochTarget(st.epochTarget)
    }
    if (st.plan !== last.plan) {
      last.plan = st.plan
      setPlan(st.plan ? { ...st.plan, nodes: st.plan.nodes.map((n) => ({ ...n })) } : null)
    }
  }, [])

  const scheduleActiveSync = useCallback((sessionId: string, st: SessionState) => {
    pendingSyncRef.current = { sessionId, st }
    if (syncTimerRef.current) return
    const since = Date.now() - lastSyncAtRef.current
    syncTimerRef.current = setTimeout(() => {
      syncTimerRef.current = undefined
      if (document.hidden) { flushActiveSync(); return }
      requestAnimationFrame(() => flushActiveSync())
    }, since >= SYNC_COALESCE_MS ? 0 : SYNC_COALESCE_MS - since)
  }, [flushActiveSync])

  /** Sidebar badge count = live background exec pids + live background
   *  sub-agent/plan ledger rows. All three writers (tool_status diff,
   *  background_task exit, background_agents snapshot) go through this one
   *  fold so one class of task never overwrites the other's count. */
  const syncBgRunningCount = useCallback((sessionId: string) => {
    const pids = bgPidsRef.current.get(sessionId)?.size ?? 0
    const agents = useBackgroundTasksStore.getState().agentsByConversation[sessionId]?.length ?? 0
    useConvLightsStore.getState().setRunningCount(sessionId, pids + agents)
  }, [])

  /** Rehydrate the live background agent/plan rows when a conversation is
   *  opened (main keeps them in the engine ledger; renderer events alone would
   *  miss rows started before this window attached). */
  const pullBackgroundAgents = useCallback((convId: string) => {
    void window.electronAPI.agentSessionEngineCall(convId, 'getBackgroundAgentTasks', [])
      .then((list) => {
        if (!Array.isArray(list)) return
        useBackgroundTasksStore.getState().setAgentTasks(convId, list as BackgroundAgentTaskRow[])
        syncBgRunningCount(convId)
      })
      .catch(() => { /* no live session / old host */ })
  }, [syncBgRunningCount])

  // ── Global session event subscription ──
  useEffect(() => {
    // History-summary poll throttle: this refresh rode EVERY mirrored event
    // (~12.5 IPC round-trips/s during streaming) for a cache only the 10s
    // sweep and the turn-end saves read. Compaction events carry the summary
    // in-band, so 2s staleness here is invisible.
    const summaryPolledAt = new Map<string, number>()
    const unsub = window.electronAPI.onAgentSessionEvent(({ sessionId, data: raw }) => {
      const data = raw as AgentEventData
      // ── background_task exit (PLAN-background-tasks B/C) ──
      // Handled BEFORE the mirror gate: the event carries no transcript change
      // (mirror folds it to false), and the light/count bookkeeping must run
      // even when this window holds no mirror for the session (a popout drove
      // the exec). Side effects here: running-count decrement, the delivery/
      // notification callback, and — for a NON-active conversation — the
      // unread-style light. Watching the conversation at event time counts as
      // read (the same rule the completed light uses), so no green for the
      // active view; the delivery path takes over there.
      if (data.type === 'background_task' && data.phase === 'exit') {
        const pids = bgPidsRef.current.get(sessionId)
        pids?.delete(data.pid)
        // 悬浮面板的行同步退场（PLAN-background-tasks D）：与计数同一拍。
        useBackgroundTasksStore.getState().remove(sessionId, data.pid)
        syncBgRunningCount(sessionId)
        // 未看本会话 → 亮既有未读绿点（「后台任务完成了」是「回合完成了」的
        // 同族信号）。本会话正被看着时不亮——投递编排负责播报。
        if (activeEngineIdRef.current !== sessionId) {
          useConvLightsStore.getState().keepOrMarkUnread(sessionId)
        }
        onBackgroundTaskExitRef.current?.(sessionId, data.pid, data.code)
        // 粘性回执翻转（2026-12-29）：exit 在镜像门前 return，fold 里的块翻转
        // （mirror.ts background_task case：摘死 pid、落真实退出码）必须在这
        // 里补跑——不然 CommandCard 的「后台运行中」行与 kill 钮永远挂着死
        // pid。本窗口没有镜像（popout 驱动的 exec）就无事可做；活跃会话把
        // React 同步与翻转同一拍冲出去。
        const stBg = statesRef.current.get(sessionId)
        if (stBg && applySessionEvent(stBg, data) && activeEngineIdRef.current === sessionId) {
          pendingSyncRef.current = { sessionId, st: stBg }
          flushActiveSync()
        }
        return
      }
      // ── new user turn → drop the previous turn's preview baselines ──
      // Handled BEFORE the mirror gate: a popout/project window may hold the
      // mirror, yet every window's preview store must invalidate its cached
      // bases for this conversation when the main process starts a new round.
      if (data.type === 'preview_baseline_reset') {
        usePreviewPaneStore.getState().resetAgentDiffBases(sessionId)
        return
      }
      // ── new user turn → the ledger's turn baseline (2026-12-27 回合分桶) ──
      // Same pre-gate placement: every window's tree store needs the baseline
      // even when THIS window holds no mirror for the session (popout drove
      // the ask, the main window shows the 工作区 tree).
      if (data.type === 'file_turn_start') {
        useSessionFileChangesStore.getState().setTurnStart(sessionId, data.turnStart ?? [])
        return
      }
      // ── background agent/plan ledger snapshot (M3) ──
      // Handled BEFORE the mirror gate: this is transport-only UI state (no
      // transcript fold), and every window sees the session's ledger even
      // when it holds no mirror for it. The store drives the floating strip,
      // the sidebar running badge, and the spawn card's live marker.
      if (data.type === 'background_agents') {
        const tasks = Array.isArray(data.tasks) ? data.tasks : []
        useBackgroundTasksStore.getState().setAgentTasks(sessionId, tasks as BackgroundAgentTaskRow[])
        syncBgRunningCount(sessionId)
        return
      }
      const st = statesRef.current.get(sessionId)
      if (!st) return
      // Terminal-turn detection (OS notification): compare against the status
      // the mirror held before this event so a repeated/replayed completed or
      // error never fires twice.
      const prevStatus = st.agentStatus.status
      // Recency for the mirror-eviction sweep (selectEvictionCandidates): the
      // last event a conversation mirrored is the last time it was alive.
      touchTimesRef.current.set(sessionId, Date.now())
      // Transport-only events (token/tool_start/spawn_progress/…) are not
      // mirrored; the follow-up below must not run for them.
      if (!applySessionEvent(st, data)) return

      // 主进程第一次以镜像事实（status / messages / error）回应这条会话 =
      // 它收下了那条 ask：pendingAsk 的使命结束，后续「在跑」由镜像自己的
      // status 说。`error` 是独立的终局事件类型（startTurn 抛错走它，不经
      // status），不在这里清就会把「正在发送…」永远挂在错误卡旁边。只认这四
      // 类：token/spawn_progress 是传输层（可能是上一回合的迟到尾巴），拿它们
      // 清会把 welcome 又放回来。
      //
      // 清与镜像过 React 必须同一拍（2026-12-16 user「发送会话首条消息后，
      // welcome 会闪现」）：镜像 fold 只写 ref，React 的 messages/agentStatus
      // 走 coalesced sync（setTimeout+rAF，最长 ~80ms 后才到）。只清不同步的
      // 话，clear 独占一帧渲染——那一帧里 pendingAsk 已摘、React 还端着空的
      // messages/idle status，welcome 门五个条件全假 → welcome 闪回一帧到
      // 80ms。本窗口正看着该会话时同步 flush（ask 失败臂 setAgentStatus +
      // clear 同一回调的既有配方），React 把两件事并成一次原子渲染；不活跃
      // 会话没有门在读它的 pendingAsk（isRequesting 只读活跃 key），照旧即时清。
      if (data.type === 'status' || data.type === 'messages' || data.type === 'messages_append' || data.type === 'error') {
        if (activeEngineIdRef.current === sessionId) {
          pendingSyncRef.current = { sessionId, st }
          flushActiveSync()
        }
        clearPendingAsk(sessionId)
      }

      // The 工作区 tree reads the ledger off a store, not the mirror (the mirror
      // is a ref here and four component layers away from the tree) — mirror
      // the fold's result into it so both say the same thing.
      if (data.type === 'file_changes') useSessionFileChangesStore.getState().set(sessionId, st.fileChanges)

      // 后台运行计数 +1（PLAN-background-tasks B）：diff 把 backgroundPid 送过
      // 线的那一拍登记——去重靠 pid 集合（同 pid 的重复 diff/重放是 no-op）。
      if (data.type === 'tool_status') {
        let added = false
        for (const u of data.updates) {
          if (typeof u.backgroundPid !== 'number' || u.backgroundPid <= 0) continue
          let pids = bgPidsRef.current.get(sessionId)
          if (!pids) { pids = new Set(); bgPidsRef.current.set(sessionId, pids) }
          if (!pids.has(u.backgroundPid)) { pids.add(u.backgroundPid); added = true }
          // 悬浮面板登记（PLAN-background-tasks D）：任务名取镜像里这个 tool_use
          // 块的命令（tool_status 已在同一拍 patch 进镜像，applySessionEvent 先
          // 于本分支跑）——与工具卡同一个对象，不另设推导。块找不到（重放乱序）
          // 回落 pid 字面量。
          const msg = st.messages.find((m) => m.id === u.messageId)
          const block = msg?.contentBlocks?.find(
            (b) => b.type === 'tool_use' && (b as { id?: string }).id === u.toolUseId,
          ) as { name?: string; input?: unknown } | undefined
          useBackgroundTasksStore.getState().upsert(sessionId, {
            pid: u.backgroundPid,
            label: block ? backgroundTaskLabel(block.input, block.name ?? '') : `pid=${u.backgroundPid}`,
            startedAt: Date.now(),
          })
        }
        if (added) {
          syncBgRunningCount(sessionId)
        }
      }

      if (data.type === 'status') {
        // The light IS the mirrored status, read through statusToLight. 已读 is
        // judged AT EVENT TIME — watching the conversation when the status
        // lands — never "opened it once" (that marking ate every background
        // completion: a conversation you had sent a message in and left stayed
        // read forever, so its green dot could never light). Watching through
        // a popout window counts as watching too (ruling 2026-10-30): the
        // popout registry reports it here, so a turn finished in front of the
        // popout never lights the main window's sidebar green.
        const isRead = activeEngineIdRef.current === sessionId || isPoppedOut(sessionId)
        const light = statusToLight(st.agentStatus.status, isRead)
        useConvLightsStore.getState().foldLight(sessionId, light)
        if (st.agentStatus.status === 'completed' && activeEngineIdRef.current !== sessionId) {
          options.onBackgroundComplete?.(sessionId)
        }
      }

      // 普通回合终局（completed / error）→ 系统通知编排。`error` 事件是独立
      // 终局类型（startTurn 抛错走它，不经 status），两路都接；只在状态真的
      // 发生变化时触发。后台通知自动投递产生的合成回合不重复提醒（进程退出
      // 时那条通知已发过）。
      if (data.type === 'status' || data.type === 'error') {
        const nextStatus = st.agentStatus.status
        if (nextStatus !== prevStatus && (nextStatus === 'completed' || nextStatus === 'error')) {
          const lastUser = [...st.messages].reverse().find((m) => m.role === 'user')
          const firstText = lastUser?.contentBlocks.find(
            (b) => b.type === 'text' && typeof (b as { text?: string }).text === 'string',
          )
          const fromBackgroundNotice = isBackgroundNoticeText((firstText as { text?: string } | undefined)?.text)
          const error = st.agentStatus.status === 'error' ? st.agentStatus.error : undefined
          onTurnCompleteRef.current?.(sessionId, nextStatus, { error, fromBackgroundNotice })
        }
      }

      // Best-effort refresh of the cached history summary (fire-and-forget,
      // per-session 2s throttle).
      const now = Date.now()
      if (now - (summaryPolledAt.get(sessionId) ?? 0) > 2000) {
        summaryPolledAt.set(sessionId, now)
        void window.electronAPI.agentSessionEngineCall(sessionId, 'getHistorySummary', [])
          .then((v) => { st.historySummary = (v as SessionState['historySummary']) ?? null })
          .catch(() => {})
      }

      // React state follows only the ACTIVE conversation — coalesced and
      // slice-aware (see scheduleActiveSync above).
      if (activeEngineIdRef.current === sessionId) {
        if (data.type === 'compaction') setLastCompaction(data.event)
        scheduleActiveSync(sessionId, st)
      }
    })
    return () => {
      unsub()
      if (syncTimerRef.current) { clearTimeout(syncTimerRef.current); syncTimerRef.current = undefined }
    }
    // options.onBackgroundComplete is bridged through a ref below — not a dep.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const onBackgroundCompleteRef = useRef(options.onBackgroundComplete)
  // eslint-disable-next-line react-hooks/refs -- latest-callback mirror bridged into the mount-only subscription above
  onBackgroundCompleteRef.current = options.onBackgroundComplete
  const onBackgroundTaskExitRef = useRef<UseConversationEngineOptions['onBackgroundTaskExit']>(undefined)
  // eslint-disable-next-line react-hooks/refs, react-hooks/immutability -- latest-callback mirror bridged into the mount-only subscription above
  onBackgroundTaskExitRef.current = options.onBackgroundTaskExit
  const onTurnCompleteRef = useRef<UseConversationEngineOptions['onTurnComplete']>(undefined)
  // eslint-disable-next-line react-hooks/refs, react-hooks/immutability -- latest-callback mirror bridged into the mount-only subscription above
  onTurnCompleteRef.current = options.onTurnComplete

  /** The read receipt, callable from BOTH activation paths: this hook's
   *  activateEngine (the send path's activator) and persistence's
   *  handleSelectConversation (every sidebar/welcome switch — it drives
   *  activeEngineIdRef directly and never routes through activateEngine). */
  const markConversationRead = useCallback((convId: string) => {
    useConvLightsStore.getState().clearUnread(convId)
  }, [])

  /** Mark a conversation as the active one (keeps the ref in sync with callers). */
  const activateEngine = useCallback((convId: string) => {
    activeEngineIdRef.current = convId
    touchTimesRef.current.set(convId, Date.now())
    pullBackgroundAgents(convId)
    // Opening the conversation is the read receipt: its 未读 light goes out.
    // Later completions judge 已读 against the new active id — watching a turn
    // finish stays dark, walking away and letting it finish lights green.
    markConversationRead(convId)
    // A pending coalesced flush belongs to the PREVIOUS conversation — drop it,
    // and seed the sync ledger from what this activation delivers so the first
    // post-switch event doesn't re-push slices React already has.
    if (syncTimerRef.current) { clearTimeout(syncTimerRef.current); syncTimerRef.current = undefined }
    pendingSyncRef.current = null
    lastSyncedRef.current = {}
    // Rehydrate React state from the mirrored session (events keep it fresh).
    const st = statesRef.current.get(convId)
    if (st) {
      setMessages([...st.messages])
      setAgentStatus(st.agentStatus)
      setStreamingBlocks([...st.streamingBlocks])
      setPlan(st.plan ? { ...st.plan, nodes: st.plan.nodes.map((n) => ({ ...n })) } : null)
      lastSyncedRef.current = { messages: st.messages, agentStatus: st.agentStatus, streamingBlocks: st.streamingBlocks, plan: st.plan, epochTarget: st.epochTarget }
      setEpochTarget(st.epochTarget)
      // turnMs 是 React 侧的唯一读数（useChatController 的徽章），与 agentStatus
      // 同属「活动会话」状态：不清就带着上一个会话的锚点过去，徽章在新会话里
      // 永远外推（2026-11-24 user report「有后台任务在跑，前台对话还在计时」）。
      // 上一会话仍在跑时这里恢复它自己的活锚点，切回来读数不断档。
      setTurnMs(st.turnMs)
      setLastCompaction(st.lastCompaction)
    } else {
      // A conversation this app-run never touched has no mirror — every piece
      // of active-conversation state must reset, or the previous
      // conversation's compaction chip survives the switch.
      // 全切片重置（串台 2026-12-15）：这里原先只清了三个 chip 维度，
      // messages/agentStatus/streamingBlocks/plan 留着上一条会话的内容。
      // 常规切换路径（handleSelectConversation）随后会显式 setMessages 所以
      // 没露馅；扩展移交收养（adoptHandoffTask）只依赖本函数换视图——
      // adoptConversation 是「只种镜像不推 React」的路径，而移交会话空闲无
      // 事件，旧转录永远不会被自愈，浏览器面板开着新页面、转录区挂着上一条
      // 会话的内容。
      setMessages([])
      setAgentStatus({ status: 'idle' })
      setStreamingBlocks([])
      setPlan(null)
      setLastCompaction(null)
      setEpochTarget(undefined)
      setTurnMs(undefined)
    }
  }, [markConversationRead, pullBackgroundAgents])

  /** Seed a mirror from a main-side snapshot WITHOUT touching React state —
   *  the caller orders this before activateEngine (whose rehydrate pushes the
   *  seeded slices into React). Two consumers:
   *  • the popout window attaching to a LIVE session (snapshot has content);
   *  • the main window ADOPTING a conversation a popout opened (single-writer
   *    saves: the main window needs the mirror so its 10s sweep persists the
   *    conversation, without switching its own view onto it).
   *  ensureSession also fires the idempotent createSession, so a seed alone
   *  is enough to have both the session and the mirror exist. */
  const seedSessionSnapshot = useCallback((key: string, snapshot: {
    messages: unknown[]
    status: { status: string; error?: string; attempt?: number; maxRetries?: number; delayMs?: number; message?: string; epochTarget?: number; turnMs?: number }
    streamingBlocks: unknown[]
    plan: unknown
    fileChanges?: unknown
    fileTurnStart?: unknown
    lastCompaction?: unknown
  }) => {
    const st = ensureSession(key)
    seedSessionState(st, snapshot)
    useSessionFileChangesStore.getState().set(key, st.fileChanges)
    if (Array.isArray(snapshot.fileTurnStart)) {
      useSessionFileChangesStore.getState().setTurnStart(key, snapshot.fileTurnStart as SessionFileChange[])
    }
  }, [ensureSession])

  /** Seed a mirror from DB rows (the snapshot came back empty — no live
   *  session content). Same consumers, cold branch. Never touches the
   *  main-hosted engine: hydrating THAT is the engine handle's loadConversation
   *  job, which the caller drives explicitly. */
  const seedSessionHistory = useCallback((key: string, msgs: AgentMessage[], summary?: { text: string; firstKeptId: string } | null) => {
    const st = ensureSession(key)
    st.messages = msgs
    st.agentStatus = { status: 'idle' }
    if (summary) st.historySummary = summary
  }, [ensureSession])

  // ── Signal option changes to the main-hosted engines ──
  const prevOptionsRef = useRef<Partial<typeof options>>({})
  /* eslint-disable react-hooks/refs -- render-time diff against the previous options to decide whether the refresh effect below fires; the diff IS the signal by design */
  const optionsChanged =
    prevOptionsRef.current.apiKey !== options.apiKey ||
    prevOptionsRef.current.baseURL !== options.baseURL ||
    prevOptionsRef.current.model !== options.model ||
    prevOptionsRef.current.maxTokens !== options.maxTokens ||
    prevOptionsRef.current.profileId !== options.profileId ||
    prevOptionsRef.current.myName !== options.myName ||
    prevOptionsRef.current.soul !== options.soul ||
    prevOptionsRef.current.yourName !== options.yourName ||
    prevOptionsRef.current.locale !== options.locale
  if (optionsChanged) {
    prevOptionsRef.current = {
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      model: options.model,
      maxTokens: options.maxTokens,
      profileId: options.profileId,
      myName: options.myName,
      soul: options.soul,
      yourName: options.yourName,
      locale: options.locale
    }
  }
  /* eslint-enable react-hooks/refs */
  useEffect(() => {
    if (!optionsChanged) return
    for (const convId of enginesRef.current.keys()) {
      void window.electronAPI.agentSessionRefreshOptions(convId)
    }
  }, [
    options.apiKey, options.baseURL, options.model, options.maxTokens,
    options.profileId,
    options.myName, options.soul, options.yourName,
    options.locale, optionsChanged
  ])

  // ── Engine method proxies (active conversation) ──
  const callActive = useCallback((method: string, ...args: unknown[]) => {
    const convId = activeEngineIdRef.current
    if (!convId) return
    void window.electronAPI.agentSessionEngineCall(convId, method, args)
  }, [])

  const approveTool = useCallback((toolUseId: string, alwaysAllow?: boolean) => callActive('approveTool', toolUseId, alwaysAllow === true), [callActive])
  const rejectTool = useCallback((toolUseId: string) => callActive('rejectTool', toolUseId), [callActive])
  const killTool = useCallback((toolUseId: string) => callActive('killTool', toolUseId), [callActive])
  /** 转入后台 needs the OUTCOME back (the failure toast), like steer — not the
   *  fire-and-forget callActive. */
  const promoteToolToBackground = useCallback((toolUseId: string): Promise<{ ok: boolean; error?: string }> => {
    const convId = activeEngineIdRef.current
    if (!convId) return Promise.resolve({ ok: false, error: 'no active conversation' })
    return window.electronAPI.agentSessionEngineCall(convId, 'promoteToolToBackground', [toolUseId]) as Promise<{ ok: boolean; error?: string }>
  }, [activeEngineIdRef])
  const respondToTool = useCallback((toolUseId: string, response: string) => callActive('respondToTool', toolUseId, response), [callActive])
  const extendLoop = useCallback(() => callActive('extendLoop'), [callActive])
  /** Mid-stream steering needs the OUTCOME back (the UI stages the text when
   *  the engine rejected), so it cannot ride the fire-and-forget callActive.
   *  Images ride the same IPC args (2026-11-29): this proxy is what the chat
   *  controller actually calls, so a text-only signature here would drop every
   *  steering attachment before it ever reaches the facade above. */
  const steer = useCallback((text: string, images?: ImageBlock[]): Promise<SteerOutcome> => {
    const convId = activeEngineIdRef.current
    if (!convId) return Promise.resolve({ ok: false, reason: 'not_streaming' })
    return window.electronAPI.agentSessionEngineCall(convId, 'steer', [text, images]) as Promise<SteerOutcome>
  }, [activeEngineIdRef])
  const stopExecution = useCallback(() => callActive('stopExecution'), [callActive])
  const resumeExecution = useCallback(() => callActive('resumeExecution'), [callActive])
  const clearError = useCallback(() => callActive('clearError'), [callActive])
  const retryLast = useCallback(() => callActive('retryLastTurn'), [callActive])
  const cancelLoop = useCallback(() => {
    const convId = activeEngineIdRef.current
    if (convId) void window.electronAPI.agentSessionCancel(convId)
  }, [activeEngineIdRef])

  /** Resolved working directory of a conversation (M8), undefined until the
   *  main-side session creation reports back. */
  const getWorkspaceDir = useCallback((convId: string): string | undefined =>
    statesRef.current.get(convId)?.workspaceDir, [])
  /** 悬空工作区标记（worktree parity，2026-12-16）：create 回报的
   *  workspaceDangling，驱动 ChatView 的恢复横幅；undefined = 正常。 */
  const getWorkspaceDangling = useCallback((convId: string): { repoRoot: string | null } | undefined =>
    statesRef.current.get(convId)?.workspaceDangling, [])
  /** 恢复动作落定后的本地回写（回主检出 / 重建树成功）：更新缓存的
   *  workspaceDir 并清掉悬空标记——地址栏与横幅立即跟随，不等下一次
   *  session create。DB 列由 IPC 调用方自己落，这里只动镜像缓存。 */
  const applyWorkspaceChange = useCallback((convId: string, dir: string): void => {
    const st = statesRef.current.get(convId)
    if (!st) return
    st.workspaceDir = dir
    st.workspaceDangling = undefined
    setWorkspaceRevision((n) => n + 1)
  }, [])

  // ── Mirror eviction (MAX_CACHED_CONVERSATIONS, 12h-run memory bound) ──
  // Mechanism only — the policy (when/what) lives in the persistence sweep,
  // which owns the verified-save ledger. `dispose` tears the MAIN-hosted
  // engine down too: an evicted conversation's transcript lives on in SQLite,
  // and re-opening follows the ordinary cold-open path (createSession +
  // hydrate from DB). Same-renderer IPC is ordered, so a re-open racing the
  // dispose lands after it.
  const evictEngine = useCallback((convId: string) => {
    enginesRef.current.get(convId)?.dispose()
    enginesRef.current.delete(convId)
    statesRef.current.delete(convId)
    touchTimesRef.current.delete(convId)
    // 在飞的发送随会话一起作废：镜像没了，那条 ask 的回声再也不会被折进来，
    // 留着 pending 只会让这个 id 复活时顶着一个注定不动的「正在发送」。
    clearPendingAsk(convId)
    useSessionFileChangesStore.getState().drop(convId)
    // 悬浮面板的行随镜像一起退场（PLAN-background-tasks D）：引擎已 dispose，
    // 后台进程的 exit 事件不会再被本窗口的行消费。
    useBackgroundTasksStore.getState().drop(convId)
  }, [clearPendingAsk])

  const listEvictionCandidates = useCallback((): string[] => {
    const entries: Array<{ id: string; status: AgentStatus['status']; touchedAt: number }> = []
    for (const [id, st] of statesRef.current) {
      entries.push({ id, status: st.agentStatus.status, touchedAt: touchTimesRef.current.get(id) ?? 0 })
    }
    const popped = usePopoutWatchStore.getState().byConversation
    return selectEvictionCandidates(entries, activeEngineIdRef.current, new Set(Object.keys(popped)))
  }, [])

  return {
    enginesRef,
    activeEngineIdRef,
    messages,
    agentStatus,
    turnMs,
    streamingBlocks,
    plan,
    /** 已发出、主进程还没回声的 ask（2026-12-04）：welcome 门据此把「消息
     *  出去了、首个事件还没到」的空窗算成在跑，别把用户退回 welcome。 */
    pendingAsks,
    markConversationRead,
    getOrCreateEngine,
    activateEngine,
    seedSessionSnapshot,
    seedSessionHistory,
    getWorkspaceDir,
    getWorkspaceDangling,
    applyWorkspaceChange,
    evictEngine,
    listEvictionCandidates,
    // State setters exposed for external load/restore operations
    setMessages,
    setAgentStatus,
    setTurnMs,
    setEpochTarget,
    setLastCompaction,
    setStreamingBlocks,
    setPlan,
    // Last compaction pass of the active conversation (composer chip + ring
    // projection); null until the engine compacts something.
    lastCompaction,
    // Current epoch cut target for the ring's nano projection (warm p75 line).
    epochTarget,
    // Engine proxies
    approveTool,
    rejectTool,
    killTool,
    promoteToolToBackground,
    respondToTool,
    cancelLoop,
    extendLoop,
    steer,
    stopExecution,
    resumeExecution,
    clearError,
    retryLast
  }
}
