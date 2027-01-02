// ── ChatBody (PLAN-layout-modes 2026-11-03) ──
// The conversation column's INNER content, extracted from ChatView so the
// same wiring can render in either host of the view-mode layout: the primary
// card (对话优先, ChatView's own card wrapper — byte-identical to the
// pre-extraction DOM) or the side dock's 对话 tab (文件/浏览器优先, passed to
// WorkbenchPane as the chatSlot node). All the conversation wiring — scroll
// tracking, segment building, deliverables, nav jumps, browser binding —
// stays in ChatView; this component is the render face those hooks feed.
//
// Two arms:
//   • transcript (default): scroller + per-turn deliverable cards + streaming
//     cursor + error/retry/pause/extension banners + the floating composer.
//     No wrapper of its own — the fragment mounts straight under the host's
//     card box, so the positioned-ancestor chain the floating Composer
//     anchors against is the host's card (primary) or the dock card (side).
//   • narrow welcome (welcome && narrow): the side chat's empty state — task
//     switcher + a compact centered greeting (the 952-wide WelcomeContent is
//     a primary-column surface) + the inline composer. Chat-primary keeps its
//     own welcome early-return in ChatView, untouched.
//
// Remounting between hosts is accepted (PLAN-layout-modes): conversation
// state lives in ChatView's hooks and the stores, so a host switch only
// resets the scroll position — the follow-tail effect lands the fresh mount
// at the bottom anyway.

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Segmented } from 'antd'
import type { AgentStatus, SteerOutcome } from '../../types/agent'
import type { LlmProfile } from '../../types/settings'
import type { CompactionEvent } from '../../../../shared/agent-protocol'
import type { SandboxApprovalMode } from '../../../../shared/sandbox/policy'
import type { WorkMode } from '../../../../shared/work-mode'
import type { Segment } from './message-segments'
import { getSegmentKey, liveTurnAwaitingFirstOutput } from './message-segments'
import { DayDivider, dayDateFormatter, dayDividerLabel, opensNewDay, segmentDayKey } from './day-divider'
import { ErrorDisplay } from './ErrorDisplay'
import { WorktreeDanglingBanner } from './WorktreeDanglingBanner'
import { ExtensionPrompt, SubAgentStopPrompt } from './ExtensionPrompt'
import { ComposerGround } from './ComposerGround'
import { TurnDeliverablesCard } from './TurnDeliverablesCard'
import type { collectTurnDeliverables, segmentTurnPlacement } from './deliverables'
import { InputArea, type SendAck } from './InputArea'
import { SelectionToolbar } from './SelectionToolbar'
import { ApiKeyGuide } from '../welcome/ApiKeyGuide'
import { useTranslation } from '../../i18n/useTranslation'
import { ensureSegmentKeyframes } from './ExecutionSegment'
import { isWaitingOnUserStatus } from '../../agent/engine/turn-clock'
import { formatDurationHms } from '../../../../shared/ui/message-stats'
import { TurnStopwatchIcon } from './TurnStopwatchIcon'
import type { NewTaskMode } from '../../stores/newTaskStore'
import type { TailFollow } from '../../../../shared/ui/useTailFollow'
import type { CacheHitRate } from '../../../../shared/agent-session/cache-hit-rate'
import { MESSAGE_COLUMN_MAX_WIDTH } from '../../../../shared/ui/layout-widths'

// The chat scrollers are inset from the pane's right edge by this much. The
// 6px global scrollbar paints flush at the container edge, and that edge is a
// native drag surface the scrollbar must not touch: with the workbench closed
// it is the OS resize border (~4-5px, kept by titleBarStyle:'hidden') — it
// swallows pointer events before they reach the page, so of the 6px scrollbar
// only ~1px actually scrolled and every grab became a window resize; with the
// workbench open the pane's 6px col-resize drag handle sits flush against the
// scrollbar's right edge, one stray pixel into a pane-width drag. The gap
// clears both, and 6 is the floor the 6px pane drag handle allows — keep it
// there so the thumb sits as close to the edge as it can stay grabbable.
// (Lives here now — both hosts' scrollers need it, and ChatView's welcome
// region imports it from this module.)
export const CHAT_SCROLLER_EDGE_GAP = 6

/** 与转写列共轴的盒子（浮动 Composer 的对齐包装、welcome 的输入框/引导卡
 *  包裹）共同的宽度声明：右侧让出滚动容器同款的边缘隙（CHAT_SCROLLER_EDGE_GAP）
 *  + 细滚动条宽（--pm-scrollbar-gutter，启动时量出——utils/scrollbar-gutter.ts）。
 *  滚动容器侧由 `scrollbar-gutter: stable` 把滚动条宽度恒定保留，两侧的
 *  `margin: 0 auto` 才永远落在同一条中轴上（2026-12-30 user「输入区看着偏右」：
 *  此前输入框以面板全宽居中，消息列以 (面板−边缘隙−滚动条) 居中，恒偏右
 *  (6+滚动条)/2 ≈ 7px，且滚动条出现瞬间消息列还会横跳半个滚动条宽）。
 *  改 CHAT_SCROLLER_EDGE_GAP 或换滚动条模式时，本式与三处滚动容器的
 *  scrollbar-gutter 必须同进退——钉在 tests/composer-alignment.test.ts。 */
export const COLUMN_ALIGNED_WIDTH = `calc(100% - ${CHAT_SCROLLER_EDGE_GAP}px - var(--pm-scrollbar-gutter, 0px))`

/** Breathing room between the newest message's bottom and the top edge of the
 *  floating composer slot. The slot is measured, so this is NOT a guess at its
 *  height — it only keeps the last line off the strip's rounded corner and
 *  drop shadow. */
const TRANSCRIPT_TAIL_GAP = 8

/** 徽章退场 linger（2026-11-28 四刀 user「消失时要带过渡动画」）：回合收口时
 *  `turnElapsedMs` 变 null，徽章块必须先在原位把 opacity 走到 0，再（这么久
 *  之后）卸载——与 CentersPage 导入进度条同一套 linger 语义：透明期仍在 DOM，
 *  卸载才让位。 */
const TURN_BADGE_FADE_MS = 260

/** staging 载荷（ChatView memo 后传入；与 InputArea 的 props 同形）。 */
interface Staging {
  convId: string
  onSendNow: (text: string) => Promise<boolean>
}

interface ChatBodyProps {
  /** welcome 表单（无消息且非流式）：narrow 形态渲染紧凑欢迎面。 */
  welcome: boolean
  /** 侧栏 dock 形态（视图模式 ≠ chat，对话住在 WorkbenchPane 的对话 tab）。
   *  welcome 时走紧凑面；transcript 形态下目前与主卡无差异，保留字段让
   *  两个宿主的分叉点显式化（窄宽样式后续都挂在这里）。 */
  narrow?: boolean
  // ── transcript ──
  scrollRef: React.RefObject<HTMLDivElement>
  onScroll: () => void
  /** The host's tail-follow engine — the single source of truth for "is the
   *  user still following the tail?". Optional so a host that renders this face
   *  without one keeps working; the re-pin below then simply does not fire. */
  tail?: TailFollow
  renderedSegments: Segment[]
  windowTop: number
  turnPlacement: ReturnType<typeof segmentTurnPlacement>
  turnRows: ReturnType<typeof collectTurnDeliverables>
  /** 未落定的 live 轮（本轮产物卡等落定才出，ChatView 按 routineEntryAllowed 算）。 */
  liveTurn: number | undefined
  renderSegment: (seg: Segment, index: number, aboveActions?: React.ReactNode) => React.ReactNode
  isRequesting: boolean
  /** 转向相位（PLAN-mid-stream-steer M2，2026-12-16 接线补全）：ChatView 按
   *  `status ∈ {streaming, executing, retrying}` 算好传入，转发给主 composer 的
   *  InputArea——M2 只接了 welcome 臂，缺了这根线主 composer 的工具期
   *  Ctrl+Enter 插嘴回落 isStreaming，到不了引擎缓冲。 */
  steerPhase?: boolean
  workspaceDir?: string
  /** 悬空工作区（worktree parity，2026-12-16）：workspace_dir 指向一棵已被
   *  外部删除的 `<repo>.worktrees/` 树时，由 session create 回报点亮恢复横幅
   *  ——赶在下一次文件写入把树路径静默重建为普通空目录之前给用户出路。 */
  workspaceDangling?: { repoRoot: string | null }
  /** 恢复动作落定后的本地回写（更新缓存 workspaceDir、清悬空标记），并随
   *  composer 的 GitBranchButton 下行（退出绑树共用同一回写）。 */
  onWorkspaceResolved?: (dir: string) => void
  /** Id of the project this composer belongs to. The git branch picker uses
   *  it to resolve the PROJECT's directory (not the conversation's timestamped
   *  workspace); undefined for plain conversations keeps the picker hidden. */
  gitProjectId?: string
  // ── status banners ──
  agentStatus: AgentStatus
  /** 运行中回合的 live 总时长（null = 没有回合在跑）：引擎 TurnClock 锚点 +
   *  运行段外推（useChatController），等待/暂停冻结；收口即消失——统计行不再
   *  有耗时段可接替（2026-11-21 裁定：完成时间戳 + 回合聚合 token 上位）。 */
  turnElapsedMs?: number | null
  isError: boolean
  isRetrying: boolean
  retryCountdown: number
  isAwaitingContinue: boolean
  isAwaitingExtension: boolean
  onClearError: () => void
  onRetryLast?: () => void
  onStopExecution?: () => void
  onResumeExecution?: () => void
  onExtendLoop?: () => void
  // ── composer ──
  conversationId?: string
  /** drill-in 覆盖：composer display:none 但保持挂载（草稿契约），永不卸载。 */
  hideComposer?: boolean
  /** messages.length > 0（首轮流式刚开始时可为 false——autoFocus 语义跟随它）。 */
  hasMessages: boolean
  /** 待答提问卡已在视区内（2026-12-30）：ChatView 的 IntersectionObserver 算出
   *  （盯 [data-ask-pending]），转发给两处 InputArea 门「有一个问题等你回答」
   *  条——卡片在眼前时不出条。缺省 false = 条照常出（TranscriptView 复用宿主
   *  等无 ChatView 观察者的形态不受影响）。 */
  pendingAskInView?: boolean
  /** 提问不停车（2027-01-01）：纯 ask 挂起解锁输入框（并行回合）。ChatView
   *  按「awaiting 且转录无 'pending' 态 tool_use 块」计算，转发给两处
   *  InputArea；缺省 false = 混合批/复用宿主维持现状锁。 */
  parallelInputAllowed?: boolean
  /** 空转录的占位内容（浏览器任务：打开页面的静态开场）。只在没有任何
   *  segment 时渲染——消息一到就让位给转录，不参与滚动高度之外的布局。 */
  emptySlot?: React.ReactNode
  navTopSlot: React.ReactNode
  /** 输入框上方待办提示条的「前往」（2026-12-22）：宿主把审批条滚到可见处。 */
  onLocatePending?: () => void
  onSendMessage: (content: string, images?: string[]) => void | Promise<SendAck>
  onSteer?: (text: string, images?: string[]) => Promise<SteerOutcome>
  onCancel: () => void
  staging?: Staging
  profiles?: LlmProfile[]
  activeProfileId?: string
  onSelectProfile?: (profileId: string) => void
  /** Forwarded to InputArea's model menu (管理模型 entry). Absent = no entry. */
  onManageModels?: () => void
  contextUsed?: number
  contextLength?: number
  /** Forwarded verbatim to InputArea → ContextRing (压缩线 T，方案 A / D9)。
   *  Optional: a host that cannot resolve the model's maxTokens omits it and the
   *  ring draws no tick rather than guessing a boundary the engine disagrees with. */
  fitLine?: number
  /** Forwarded verbatim to InputArea → ContextRing; see that prop for why it is
   *  optional (a caller without history omits it and the ring drops the line). */
  cacheHit?: CacheHitRate
  lastCompaction?: CompactionEvent | null
  sendAccentHue?: number
  approvalMode?: SandboxApprovalMode
  onChangeApprovalMode?: (mode: SandboxApprovalMode) => void
  /** 计划模式（只读规划）：透传给两处 InputArea 的「计划/执行」开关。 */
  planMode?: boolean
  onChangePlanMode?: (enabled: boolean) => void
  /** 工作模式（2027-01-01）：透传给两处 InputArea 的自动/质量优先/速度优先选择。 */
  workMode?: WorkMode
  onChangeWorkMode?: (mode: WorkMode) => void
  // ── narrow welcome ──
  greeting?: string | null
  taskMode: NewTaskMode
  newTaskProjectId: string | null
  onTaskModeChange: (mode: NewTaskMode) => void
  welcomeFocusToken: string
  composerShakeRef: React.MutableRefObject<HTMLDivElement | null>
  onSendBlocked: () => void
  /** 已配置 API 密钥：false 时窄欢迎面的输入框退场、改出引导卡（与主卡的
   *  hasApiKey 门同一裁定——没有密钥发送必然失败）。 */
  hasApiKey: boolean
}

/** 秒表徽标（2026-11-21，user 提供的 animated-clock-icon.html 设计）：表盘 +
 *  4 主刻度 + 顶部表冠 + 指针绕轴转动，纯色 `--pm-text-muted`（2026-11-21
 *  二次裁定：多色改纯色，与徽章文字同灰阶一体）。14px 适配口径与参考文件的
 *  小档一致（刻度只留主位）；转动复用 segment header 的 pulsemind-spin——
 *  动画定义仍然只此一份。`running`=false（等人冻结）指针停转，与冻结的数字
 *  同源。 */
export function ChatBody({
  welcome,
  isRequesting,
  steerPhase,
  scrollRef,
  onScroll,
  tail,
  renderedSegments,
  windowTop,
  turnPlacement,
  turnRows,
  liveTurn,
  renderSegment,
  workspaceDir,
  workspaceDangling,
  onWorkspaceResolved,
  gitProjectId,
  agentStatus,
  turnElapsedMs,
  isError,
  isRetrying,
  retryCountdown,
  isAwaitingContinue,
  isAwaitingExtension,
  onClearError,
  onRetryLast,
  onStopExecution,
  onResumeExecution,
  onExtendLoop,
  conversationId,
  hideComposer,
  hasMessages,
  pendingAskInView,
  parallelInputAllowed,
  emptySlot,
  navTopSlot,
  onLocatePending,
  onSendMessage,
  onSteer,
  onCancel,
  staging,
  profiles,
  activeProfileId,
  onSelectProfile,
  onManageModels,
  contextUsed,
  contextLength,
  fitLine,
  cacheHit,
  lastCompaction,
  sendAccentHue,
  approvalMode,
  onChangeApprovalMode,
  planMode,
  onChangePlanMode,
  workMode,
  onChangeWorkMode,
  greeting,
  taskMode,
  newTaskProjectId,
  onTaskModeChange,
  welcomeFocusToken,
  composerShakeRef,
  onSendBlocked,
  hasApiKey,
}: ChatBodyProps): React.ReactElement {
  const { t, locale } = useTranslation()
  const formatDate = useMemo(() => dayDateFormatter(locale), [locale])
  // Badge 共用 segment header 的圆环/淡入动画——keyframes 的模块副作用挂在
  // ChatView 的 SegmentBlock 链上，这里显式兜底（无 segment 的宿主也有动画）。
  useEffect(() => {
    ensureSegmentKeyframes()
  }, [])
  // live 时长徽章的上间距按前驱自适应（2026-11-28 三刀起：执行段前紧贴、其他前驱
  // 保持 10px 常规留白，见徽章块的负外边距注释）。
  const prevIsExecutionSegment = renderedSegments.length > 0 && renderedSegments[renderedSegments.length - 1].type === 'execution'
  // 发送后的空窗期（2026-11-28 user report）：模型首个 token 到达之前转录里只有
  // 用户消息，屏幕上只剩时长徽章，没有任何「在干活」的痕迹。自动重试有自己的
  // 横幅当占位，不叠加第二行提示。
  // 引擎被用户按住时不算空窗（2026-11-28 五刀 user「手动停止后【正在思考中，
  // 请稍候】还在，让人以为任务没停」）：手动停止是**冻结而非收口**（2026-09-29
  // 裁定，cancelLoop → pauseExecution），`turnMs` 故意保持存活，所以光看 prop
  // 分不出「在等模型」与「在等你」。这些状态（停止 / 审批 / 提问 / 扩展）各自
  // 已经渲染自己的卡片，再写「正在思考中」就是谎话。
  const parkedOnUser = isWaitingOnUserStatus(agentStatus.status)
  const awaitingFirstOutput = turnElapsedMs != null && !parkedOnUser && agentStatus.status !== 'retrying' && liveTurnAwaitingFirstOutput(renderedSegments)

  // ── 徽章退场（2026-11-28 四刀 user「消失时要带过渡动画」）──
  // 回合收口那一帧 `turnElapsedMs` 直接变 null，徽章块会整块瞬间消失。`shownMs`
  // 是读数镜面：收口那一帧没有 prop 可画，靠它把最后读数冻在屏幕上，opacity
  // 走到 0 后再卸载（TURN_BADGE_FADE_MS）。它每秒随 tick 更新带来的额外一帧只
  // 重渲染本组件的骨架（segment 树是 memo 的），换来退场不必在渲染期读 ref /
  // setState——react-hooks 7 把两者都当反模式。
  const [shownMs, setShownMs] = useState<number | null>(turnElapsedMs ?? null)
  useEffect(() => {
    if (turnElapsedMs != null) {
      setShownMs(turnElapsedMs)
      return
    }
    if (shownMs == null) return
    // cleanup 同时兜住「淡出中又开始新回合」与组件卸载（计时器不留在身后）。
    const timer = setTimeout(() => setShownMs(null), TURN_BADGE_FADE_MS)
    return () => clearTimeout(timer)
  }, [turnElapsedMs, shownMs])
  const badgeMs = turnElapsedMs ?? shownMs
  const badgeFading = turnElapsedMs == null && shownMs != null

  // ── 占位行退场（2026-11-28 五刀；2026-11-30 区分「换位」与「收场」）──
  // 手动停止把状态切到 awaiting_continue，占位判据当帧就关掉；但「任务已暂停」
  // 卡片排在徽章块下方，34px 的占位行若同帧消失，卡片会突然上跳一格。与徽章
  // 同一套 linger：镜面 `shownPlaceholder` 让行留在场上，opacity 走到 0 的同一条
  // transition 顺带把行高 34 → 0 收掉，卡片平滑跟进。
  //
  // **输出到达是「换位」不是「收场」（2026-11-30 user「由 segment 替代时会有
  // 抖动的过程」）**：首个 token 到达的那一帧，上方会同时长出新的 segment /
  // assistant 行（≈34px，和占位行同高），占位行若再花 260ms 收高，徽章就被新行
  // 顶下 34px、又随占位收缩浮回来——一上一下就是那下抖动。所以只有**没有替代行**
  // 的三种收场（停住 / 收口 / 自动重试）才 linger；被内容替代时同帧卸载，
  // 新行正好顶住占位行的高度，净位移 ≈0（执行段的 8px 下边距由徽章块的负外边距
  // 抵掉，端到端只剩 ~2px，见下方 `prevIsExecutionSegment`）。
  const placeholderHandedOff = !awaitingFirstOutput && turnElapsedMs != null && !parkedOnUser && agentStatus.status !== 'retrying'
  const [shownPlaceholder, setShownPlaceholder] = useState(awaitingFirstOutput)
  useEffect(() => {
    if (awaitingFirstOutput) {
      setShownPlaceholder(true)
      return
    }
    if (!shownPlaceholder) return
    // 换位：渲染门已同帧摘掉行（见下），镜面下帧清掉即可，不排计时器。
    if (placeholderHandedOff) {
      setShownPlaceholder(false)
      return
    }
    const timer = setTimeout(() => setShownPlaceholder(false), TURN_BADGE_FADE_MS)
    return () => clearTimeout(timer)
  }, [awaitingFirstOutput, shownPlaceholder, placeholderHandedOff])
  const renderPlaceholder = awaitingFirstOutput || (shownPlaceholder && !placeholderHandedOff)
  const placeholderFading = !awaitingFirstOutput && shownPlaceholder && !placeholderHandedOff

  // ── Above-card reserve (2026-11-04) ──
  // The floating composer's aboveCard slot (stage strip, plan strip) is
  // absolutely positioned, so it paints OVER the transcript rather than
  // pushing it — the newest message ended up under the strip (user report
  // 「暂存消息会遮挡底部的最新消息」). InputArea measures the slot's persistent
  // content and reports height+gap here; the spacer below adds it to the
  // composer reserve. Hooks sit before the welcome early-return so the hook
  // order stays stable across the two arms.
  // ── 选中文字工具栏的「提问」通道（2026-11-06）──
  // 选中文字 → 引用 chip 挂到 Composer 上沿。InputArea 的引用是自己 state，
  // 外部只能靠一个 token 化的请求对象递进去（token 变了才消费一次，否则
  // 每次宿主重渲染都会重新插入同一段引用）。
  const [quoteRequest, setQuoteRequest] = useState<{ token: number; text: string; conv: string | undefined } | null>(null)
  const quoteTokenRef = useRef(0)
  const handleAskSelection = useCallback(
    (text: string) => {
      quoteTokenRef.current += 1
      setQuoteRequest({ token: quoteTokenRef.current, text, conv: conversationId })
    },
    [conversationId],
  )
  /** 请求被吃下之后立刻收回。这条不是锦上添花：InputArea 带着
   *  key={conversationId}，换会话会重建，它内部「已消费」的 ref 随之归零——
   *  宿主这边若还留着旧请求，重建后的新实例就会把它当成新请求再消费一遍，
   *  A 会话摘下的引用于是跑到 B 会话里去了（2026-11-06 用户实测）。请求是
   *  一次性事件，用完即弃，重建后便无物可重放。 */
  const handleQuoteConsumed = useCallback((): void => setQuoteRequest(null), [])
  /** 引用属于它被摘下的那段对话：只把「属于当前会话」的请求递下去。写进对象
   *  而不是在渲染期比对/清状态，是因为状态要能跨渲染存活——派生出来的这个
   *  值天然跟着 conversationId 变，换会话那一帧就已经是 null 了。 */
  const activeQuoteRequest = quoteRequest && quoteRequest.conv === conversationId ? quoteRequest : null

  // 工作区编辑器选区右键 → 原生菜单「提问」（2027-01-01）：dispatcher 经
  // CustomEvent 递来原文，与转录选区工具条共用同一条引用通道（quoteRequest）。
  useEffect(() => {
    const onAskSelection = (event: Event): void => {
      const text = (event as CustomEvent<unknown>).detail
      if (typeof text === 'string' && text.trim()) handleAskSelection(text)
    }
    window.addEventListener('pulsemind-ask-selection', onAskSelection)
    return () => window.removeEventListener('pulsemind-ask-selection', onAskSelection)
  }, [handleAskSelection])

  const [aboveCardReserve, setAboveCardReserve] = useState(0)
  // The composer card's own band (root padding + card height), measured by
  // Composer. 160 was a one-line card plus slack and is the FLOOR, not the
  // number: the Sender autosizes, so a multi-row draft (or header chips) grows
  // the card ~22px per row and the last message slid under both the card and
  // the staged strip above it (user report, same sentence, second round).
  const [composerBand, setComposerBand] = useState(0)
  const prevPadRef = useRef(0)
  // No local "at the tail?" read any more: the host's tail-follow engine is the
  // single source of truth (this was the second of three drifting thresholds —
  // 100px here, 100px in ChatView, 80px in TranscriptView). Measuring a gap here
  // after the reserve changed would always read "away from the tail", because the
  // padding growth IS what pushed it away; the engine remembers the user's intent,
  // which is the thing the re-pin below actually needs.
  const handleScroll = useCallback(() => {
    onScroll()
  }, [onScroll])
  // The spacer's total: the measured card band (never less than the 160 band
  // the layout was designed around) plus the above-card slot's persistent
  // content. One number, because the re-pin below must fire on growth from
  // EITHER source — typing a new draft row at the tail hides the newest
  // message exactly like staging a row does.
  const composerPad = Math.max(160, composerBand + TRANSCRIPT_TAIL_GAP) + aboveCardReserve
  // The composer's ground (ComposerGround): as tall as the band the reserve
  // stands on, plus the tail gap — the WHOLE strip is the fade now (user
  // 2026-12-07「直接渐变到输入区的上方」), transparent at its top edge.
  const composerFadeHeight = Math.max(160, composerBand) + TRANSCRIPT_TAIL_GAP
  // Padding alone does not keep the newest message visible: at the tail the
  // extra reserve lands BELOW the fold, so the last message stays exactly where
  // it was and still reads as covered. Growing the pad therefore re-pins to
  // the bottom — only for a reader who was at the tail; someone scrolled up to
  // read history must not be yanked down because a message was staged.
  useLayoutEffect(() => {
    const prev = prevPadRef.current
    prevPadRef.current = composerPad
    if (prev === composerPad) return
    if (!tail?.isFollowing()) return
    // snap + settle, not snap alone: the reserve lands in stages (the above-card
    // slot has its own observer, and an ask-user card keeps laying out its rows
    // after the first measurement), so a single write leaves the card's bottom
    // under the fold. settle() holds the tail while the rest of the height lands.
    tail.snap()
    tail.settle()
  }, [composerPad, tail])

  // ── 紧凑 welcome（侧栏对话的空态；主卡 welcome 在 ChatView 的早退分支）──
  if (welcome) {
    // 窄面只提供有出口的档位（review_20261105 中2）：BrowserTaskPanel 只存在
    // 于整页 welcome（ChatView 的早退分支），窄面没有 URL 表单——「浏览器」
    // 档在这里是点了没反应的死档。主卡 welcome 若把 mode 留在 browser（store
    // 是全局单例），窄面按 chat 显示——composer 本就以 chat 形态工作，点任
    // 一档即把真实档位写回 store。
    const narrowMode = taskMode === 'browser' ? 'chat' : taskMode
    return (
      <>
        {/* Task form switcher: 对话/项目两档（browser 只在整页 welcome 有
            出口，见上方 narrowMode）。task-switch 的胶囊样式是全局 CSS——
            主卡早退分支渲染同一张 <style>，两处各自携带保证哪个宿主先挂载
            都有样式。 */}
        <div data-welcome-switcher style={{ flexShrink: 0, display: 'flex', justifyContent: 'center', padding: '12px 0 4px' }}>
          <Segmented
            className="task-switch"
            size="large"
            value={narrowMode}
            onChange={(v) => onTaskModeChange(v as NewTaskMode)}
            options={[
              { label: t('welcome.modeChat'), value: 'chat' },
              { label: t('welcome.modeProject'), value: 'project' },
            ]}
          />
        </div>
        <div
          data-welcome-region
          style={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', marginRight: CHAT_SCROLLER_EDGE_GAP, scrollbarGutter: 'stable' }}
        >
          <div style={{ margin: 'auto', textAlign: 'center', padding: '0 24px' }}>
            {greeting && <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--pm-text-strong)' }}>{greeting}</div>}
            <div style={{ marginTop: 6, fontSize: 12, color: 'var(--pm-text-quiet)' }}>{t('welcome.modeChat')}</div>
          </div>
        </div>
        {/* 窄面的输入框同样按密钥门（2026-11-04）：没有密钥时换成引导卡——
            空态只剩一句问候、连「为什么不能输入」都没有，比灰钮更差。 */}
        {hasApiKey ? (
          <div
            ref={composerShakeRef}
            data-welcome-shake="composer"
            style={{ flexShrink: 0, padding: '0 16px 12px', maxWidth: 1048, margin: '0 auto', width: COLUMN_ALIGNED_WIDTH }}
          >
            <InputArea
              key={conversationId ?? 'new'}
              draftSlot={conversationId ?? 'new'}
              layout="inline"
              focusToken={welcomeFocusToken}
              gitProjectId={gitProjectId}
              workspaceDir={workspaceDir}
              sendBlocked={taskMode === 'project' && !newTaskProjectId}
              onSendBlocked={onSendBlocked}
              sendAccentHue={sendAccentHue}
              staging={staging}
              isRequesting={isRequesting}
              isStreaming={agentStatus.status === 'streaming'}
              isAwaitingApproval={agentStatus.status === 'awaiting_approval'}
              isAwaitingInput={agentStatus.status === 'awaiting_user_input'}
              parallelInputAllowed={parallelInputAllowed}
              pendingAskInView={pendingAskInView}
              hasMessages={false}
              onSendMessage={onSendMessage}
              onCancel={onCancel}
              profiles={profiles}
              activeProfileId={activeProfileId}
              onSelectProfile={onSelectProfile}
              onManageModels={onManageModels}
              contextUsed={contextUsed}
              contextLength={contextLength}
              fitLine={fitLine}
              cacheHit={cacheHit}
              lastCompaction={lastCompaction}
              approvalMode={approvalMode}
              onChangeApprovalMode={onChangeApprovalMode}
              planMode={planMode}
              onChangePlanMode={onChangePlanMode}
              workMode={workMode}
              onChangeWorkMode={onChangeWorkMode}
            />
          </div>
        ) : (
          <div style={{ flexShrink: 0, padding: '0 16px 12px', maxWidth: 1048, margin: '0 auto', width: COLUMN_ALIGNED_WIDTH }}>
            <ApiKeyGuide compact />
          </div>
        )}
        <style>{`
          .task-switch { padding: 4px; border-radius: 999px !important; }
          .task-switch .ant-segmented-item { border-radius: 999px !important; }
          .task-switch .ant-segmented-thumb { border-radius: 999px !important; }
          .task-switch .ant-segmented-item-label { padding: 8px 34px !important; font-size: 16px; font-weight: 600; }
        `}</style>
      </>
    )
  }

  // ── transcript 形态：scroller + 横幅 + 浮动 composer。fragment 直挂宿主的
  //    卡盒；浮动 Composer 的定位链仍经 InputArea 自己的 relative wrapper，
  //    但外面多一层共轴宽度包装（InputArea 处的 data-pm-composer-align，
  //    2026-12-30）——定位链与抽取前一致，宽度对齐滚动容器的内容盒。──
  return (
    <>
      <div
        ref={scrollRef}
        data-pm-chat-scroll
        onScroll={handleScroll}
        // overflowAnchor: none — when content above the viewport grows after a
        // conversation opens (markdown bodies, images, tool blocks), Chrome's
        // scroll anchoring would otherwise adjust scrollTop to keep the old
        // anchor node stable and drag the view off the tail.
        // marginRight: CHAT_SCROLLER_EDGE_GAP — keeps the scrollbar clear of
        // the native resize border / the workbench pane's drag handle (see the
        // constant's note). 卡内同理（沉浸对话卡同款，滚动条与卡缘的既有关系）。
        // scrollbarGutter: 'stable' — 滚动条宽度恒定保留（空转录也不塌），
        // 内容列的中轴不再随滚动条出现横跳半个滚动条宽；浮动 composer 的
        // 共轴包装（COLUMN_ALIGNED_WIDTH）按同一保留量收宽（2026-12-30）。
        style={{
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          overflowAnchor: 'none',
          marginRight: CHAT_SCROLLER_EDGE_GAP,
          scrollbarGutter: 'stable',
        }}
      >
        <div style={{ height: 24 }} />

        {/* 空转录占位（浏览器任务的静态开场）：消息一到 segment 就非空，
            占位随之退场；它与转录共用同一个 scroller，滚动条关系不变。 */}
        {renderedSegments.length === 0 && emptySlot}

        {/* 「已发出、还没有可渲染内容」的占位（2026-12-04）：welcome 在发送
            那一刻就让位了（草稿已清、会话已物化），主进程的第一条消息却要等
            建会话/装配引擎走完；排队等全局槽位时这段空窗可以是分钟级。空白
            转录会被读成「什么都没发生」，至少把状态说出来。 */}
        {renderedSegments.length === 0 && !emptySlot && isRequesting && (
          <div
            data-pm-pending-turn
            style={{ maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '0 auto', padding: '4px 24px', color: 'var(--pm-text-quiet)', fontSize: 13 }}
          >
            {agentStatus.status === 'queued' ? t('chatView.pendingTurn.queued') : t('chatView.pendingTurn.sending')}
          </div>
        )}

        {renderedSegments.map((seg, i) => {
          const abs = windowTop + i
          // 日期分隔线（2026-12-22）：窗口内相邻两段跨了日历日才出一条（规则见
          // day-divider）；窗口首段的前一段不在切片里，不据此画线。
          const segDay = segmentDayKey(seg)
          const divider =
            i > 0 && opensNewDay(segmentDayKey(renderedSegments[i - 1]), segDay) ? (
              <DayDivider label={dayDividerLabel(segDay as string, { t, formatDate })} inset={24} />
            ) : null
          const turn = turnPlacement.turnOf[abs]
          // 本轮产物卡等轮次完全落定（2026-10-25 用户裁定）：轮次未落定时最后一轮
          // 是 live 轮——文件行随 tool_result 逐个到齐，卡会跟着流式尾巴逐帧下坠、
          // 行数中途变化；落定（idle/completed/error，routine-entry 同一套判定）
          // 后才一次性出现。更早的轮次是已落定的历史，照常出卡。
          const turnDeliverable = turn !== undefined && turn !== liveTurn && turnPlacement.lastSegmentOfTurn[turn] === abs ? turnRows[turn] : undefined
          const card =
            turnDeliverable && turnDeliverable.rows.length > 0 ? (
              <TurnDeliverablesCard deliverable={turnDeliverable} conversationId={conversationId} workspaceDir={workspaceDir} />
            ) : null
          // A turn closing on assistant text mounts the card INSIDE the message
          // (above its 对话工具条); otherwise the card is a sibling block after
          // the turn's last segment — the column wrapper keeps the sibling's
          // footprint aligned with the slotted one (24px inset + 16px margin).
          const cardInMessage = seg.type === 'single' && seg.msg.role === 'assistant'
          return (
            <React.Fragment key={getSegmentKey(seg)}>
              {divider}
              {renderSegment(seg, abs, cardInMessage ? card : undefined)}
              {!cardInMessage && card && <div style={{ maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '0 auto', padding: '0 24px' }}>{card}</div>}
            </React.Fragment>
          )
        })}

        {/* data-pm-composer-spacer: the probe's measuring point — the reserve's
            real geometry is verified in scripts/probe-above-card-reserve.mjs. */}
        <div data-pm-composer-spacer="" style={{ minHeight: 1, paddingBottom: composerPad }}>
          {/* 160 = the floating composer's own band (root padding + card).
              aboveCardReserve = the above-card slot's persistent height + gap
              — without it the stage strip paints over the newest message. */}
          {/* 运行中回合的 live 总时长：运行时跟着走、等人时冻结（2026-11-20
              「处理时间偏差太大，会让用户觉得我们在欺骗」）；收口后不再有时长
              接替——2026-11-21 裁定把统计行的耗时段退役（scopes 混装），工具条
              改显示完成时间戳 + 回合聚合 token（MessageGroup turnStats）。
              样式与 segment 的收起 header 同一套（2026-11-21：同款 14×14 圆环
              spinner、13px/22px 文本、34px 行高、0 10px 内边距）；左对齐进消
              息列。图标与数字同源：运行转、等待冻结不转——转着的圈配冻结的
              数字是谎话。
              徽章是滚动内容（2026-11-21 四刀 user ruling「翻历史时跟随滚走」
              ——sticky 底缘方案因此退役）：画位的防跳保证不在 CSS 侧，在
              tail-follow 的 pre-paint snap（settle() 同步钉尾，见
              shared/tail-follow.ts）——stale 帧在机制上不出现，徽章与整段
              转录一起钉在尾部。 */}
          {badgeMs != null && (
            <div
              data-pm-turn-status
              style={{
                maxWidth: MESSAGE_COLUMN_MAX_WIDTH,
                // 段→徽章的距离 = 占位行→徽章的距离（2026-11-28 三刀 user「这两行
                // 的间距很棒，需要将【execution segment】和徽章的间距也调整为这个
                // 距离」）：占位与徽章是两条紧贴的 34px 行（间距 0），所以上方是执行
                // 段时也要紧贴——段根自带 `margin: '8px 0'`（ExecutionSegment.tsx 根
                // 节点，经 SegmentBlock 塌出到本块之前），用 -8 的负上外边距抵掉它、
                // 上内边距归零；两数同源，动段的边距这里必须跟着动（钉子见
                // tests/turn-placeholder.test.ts）。
                margin: prevIsExecutionSegment ? '-8px auto 0' : '0 auto',
                // 非执行段收尾（刚发出的用户消息等）保持 10px 常规留白，与旧的
                // 「上方是段时收窄」语义方向一致，只是收窄到头。
                padding: prevIsExecutionSegment ? '0 24px 4px' : '10px 24px 4px',
                // 收口退场（2026-11-28 四刀）：冻住最后读数、fade 到 0，计时器到点
                // 才整块卸载——见上方 shownMs 的说明。
                opacity: badgeFading ? 0 : 1,
                transition: `opacity ${TURN_BADGE_FADE_MS}ms ease`,
                pointerEvents: badgeFading ? 'none' : undefined,
              }}
            >
              {/* 空窗期占位（2026-11-28）：首个 token 之前没有任何 segment 承载
                  「正在等模型」，只剩徽章的数字在走。**行式与 segment 收起头
                  逐项一致**（2026-11-28 二刀 user「样式应该和 segment 头一致，
                  需要有个 loading 的图标，另外应该在执行时长的上方」）：34px
                  行高、0 10px 内边距、14×14 圆环 spinner（同款 two-tone 边框 +
                  pulsemind-spin）、13px/22px muted 文本。排在徽章上方——先
                  「我在等」，再「等了多久」。
                  退场（2026-11-28 五刀 / 2026-11-30）：停住、收口、自动重试这些
                  「没有替代行」的收场，行不是硬删——opacity 与高度（34 → 0）走
                  同一条 260ms transition，下方卡片平滑跟进；被首个 segment/文本
                  替代时相反，同帧卸载（占位行的位置就是新行要占的位置，留着淡出
                  反而会把徽章顶下去再浮回来）。见上方 shownPlaceholder 的说明。 */}
              {renderPlaceholder && (
                <div
                  data-pm-turn-placeholder
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    height: placeholderFading ? 0 : 34,
                    padding: '0 10px',
                    overflow: 'hidden',
                    opacity: placeholderFading ? 0 : 1,
                    transition: `opacity ${TURN_BADGE_FADE_MS}ms ease, height ${TURN_BADGE_FADE_MS}ms ease`,
                  }}
                >
                  <div
                    style={{
                      width: 14,
                      height: 14,
                      border: '2px solid var(--pm-border-soft)',
                      borderTopColor: 'var(--pm-ink)',
                      borderRadius: '50%',
                      animation: 'pulsemind-spin 1s linear infinite',
                      flexShrink: 0,
                      marginRight: 6,
                      willChange: 'transform',
                    }}
                  />
                  <span
                    style={{
                      fontSize: 13,
                      lineHeight: '22px',
                      color: 'var(--pm-text-muted)',
                      animation: 'pulsemind-fade-in 0.25s ease-out',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      minWidth: 0,
                    }}
                  >
                    {t('chatView.turnThinking')}
                  </span>
                </div>
              )}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  height: 34,
                  padding: '0 10px',
                  overflow: 'hidden',
                }}
              >
                <TurnStopwatchIcon running={!isWaitingOnUserStatus(agentStatus.status)} />
                <span
                  style={{
                    fontSize: 13,
                    lineHeight: '22px',
                    color: 'var(--pm-text-muted)',
                    animation: 'pulsemind-fade-in 0.25s ease-out',
                  }}
                  data-pm-turn-elapsed
                >
                  {/* 被用户按住时改口径（2026-11-28 五刀）：时钟冻结、图标已停，
                      文案还写「执行中」就是第三处谎话。与「任务已暂停」卡片对齐。 */}
                  {t(parkedOnUser ? 'chatView.turnElapsedPaused' : 'chatView.turnElapsed', {
                    time: formatDurationHms(badgeMs, locale),
                  })}
                </span>
              </div>
            </div>
          )}
          {/* 脚部 StreamingCursor 已退役（2026-11-21 user ruling）：运行指示由
              上方「本回合已运行 X」徽章承担。正文流式尾巴的内联 caret 保留
              ——它标记「文字还在流」，不是运行态；TranscriptView 宿主（工具
              studio / 表单助手 / 例行转写，无徽章）仍用脚部光标。 */}

          {/* Dangling-worktree banner (worktree parity, 2026-12-16): the bound
              tree was deleted outside the app — resolve BEFORE the first write
              silently recreates a plain, git-less folder on the tree path.
              挂在转录底部（ErrorDisplay 同带），恢复动作不随滚动丢失。 */}
          {workspaceDangling && workspaceDir && conversationId && (
            <div style={{ maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '0 auto', padding: '0 24px' }}>
              <WorktreeDanglingBanner
                convId={conversationId}
                workspaceDir={workspaceDir}
                dangling={workspaceDangling}
                onResolved={(dir) => onWorkspaceResolved?.(dir)}
              />
            </div>
          )}

          {/* Error state */}
          {isError && (
            <div style={{ maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '0 auto', padding: '0 24px' }}>
              <ErrorDisplay message={'error' in agentStatus ? agentStatus.error : t('chatView.unknownError')} onDismiss={onClearError} onRetry={onRetryLast} />
            </div>
          )}

          {/* Retry indicator */}
          {isRetrying && (
            <div style={{ maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '0 auto', padding: '0 24px' }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  padding: '8px 16px',
                  margin: '0 16px',
                  background: 'var(--pm-retry-bg)',
                  border: '1px solid var(--pm-retry-border)',
                  borderRadius: 8,
                  fontSize: 12,
                  color: 'var(--pm-retry-ink)',
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ff9500" strokeWidth="2.5" strokeLinecap="round" style={{ flexShrink: 0 }}>
                  <circle cx="12" cy="12" r="10" stroke="var(--pm-retry-border)" strokeWidth="2.5" />
                  <path d="M12 2a10 10 0 0 1 10 10" strokeDasharray="31.4 31.4" strokeDashoffset="0">
                    <animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="0.7s" repeatCount="indefinite" />
                  </path>
                </svg>
                <span>
                  {t('chatView.retrying')}
                  {/* The count is the payload of this banner — but only when it
                      actually arrived: undefined keys render `(/)`, so the
                      parens ride behind key presence, not truthiness. */}
                  {'attempt' in agentStatus && 'maxRetries' in agentStatus && ` (${agentStatus.attempt}/${agentStatus.maxRetries})`}
                  {retryCountdown > 0 && <span style={{ marginLeft: 8, color: 'var(--pm-text-muted)' }}>{retryCountdown}s</span>}
                </span>
              </div>
            </div>
          )}

          {/* Pause — resume or fully stop */}
          {isAwaitingContinue && (
            <div style={{ maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '0 auto', padding: '0 24px' }}>
              <SubAgentStopPrompt onConfirm={onStopExecution} onResume={onResumeExecution} />
            </div>
          )}

          {/* Loop extension prompt */}
          {isAwaitingExtension && (
            <div style={{ maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '0 auto', padding: '0 24px' }}>
              <ExtensionPrompt
                currentCount={'currentCount' in agentStatus ? agentStatus.currentCount : 50}
                limit={'limit' in agentStatus ? agentStatus.limit : 50}
                onExtend={onExtendLoop}
                onStop={onClearError}
              />
            </div>
          )}
        </div>

        {/* The floating composer's ground (see ComposerGround). */}
        {!hideComposer && <ComposerGround height={composerFadeHeight} />}
      </div>

      {/* 选中文字工具栏（portal 到 body，位置相对视口）：「复制」人人都有，
          「提问」把选中文字递进 Composer——它只在这个宿主里有落点
          （TranscriptView 的复用宿主没有输入框，那里不传 onAsk）。 */}
      <SelectionToolbar containerRef={scrollRef} onAsk={handleAskSelection} />

      {/* 共轴包装（2026-12-30，user「输入区看着偏右」）：浮动 Composer 的定位
          链到 InputArea 自己的 relative wrapper——原来以面板全宽居中，而消息列
          在滚动容器的内容盒（右让 CHAT_SCROLLER_EDGE_GAP + scrollbar-gutter
          恒定保留的滚动条宽）里居中，输入框因此恒偏右 ~7px。包装把自身宽度收
          到同一个内容盒，InputArea 的 wrapper 作其块级子盒子自然跟随，两列重新
          共轴。高度不受影响：Composer 根是 absolute，包装与本行原先的挂载点
          一样是零高的列尾 flex 项。宽度公式见 COLUMN_ALIGNED_WIDTH。 */}
      <div data-pm-composer-align style={{ width: COLUMN_ALIGNED_WIDTH }}>
        <InputArea
          key={conversationId ?? 'new'}
          draftSlot={conversationId ?? 'new'}
          hidden={hideComposer}
          gitProjectId={gitProjectId}
          workspaceDir={workspaceDir}
          conversationId={conversationId}
          onWorkspaceResolved={onWorkspaceResolved}
          quoteRequest={activeQuoteRequest}
          onQuoteConsumed={handleQuoteConsumed}
          isRequesting={isRequesting}
          isStreaming={agentStatus.status === 'streaming'}
          steerPhase={steerPhase}
          isAwaitingApproval={agentStatus.status === 'awaiting_approval'}
          isAwaitingInput={agentStatus.status === 'awaiting_user_input'}
          parallelInputAllowed={parallelInputAllowed}
          pendingAskInView={pendingAskInView}
          hasMessages={hasMessages}
          topSlot={navTopSlot}
          onLocatePending={onLocatePending}
          onAboveCardReserve={setAboveCardReserve}
          onCardBand={setComposerBand}
          // No extra right inset: the host's reserve already ends the in-flow
          // wrapper at the pane's left edge, and the composer is absolute
          // INSIDE that wrapper — an inset here would deduct the pane twice.
          onSendMessage={onSendMessage}
          onSteer={onSteer}
          onCancel={onCancel}
          profiles={profiles}
          activeProfileId={activeProfileId}
          onSelectProfile={onSelectProfile}
          onManageModels={onManageModels}
          contextUsed={contextUsed}
          contextLength={contextLength}
          fitLine={fitLine}
          cacheHit={cacheHit}
          lastCompaction={lastCompaction}
          // The conversation's project keeps coloring the send button after the
          // first message — the color belongs to the task, not to the welcome form.
          sendAccentHue={sendAccentHue}
          staging={staging}
          approvalMode={approvalMode}
          onChangeApprovalMode={onChangeApprovalMode}
          planMode={planMode}
          onChangePlanMode={onChangePlanMode}
          workMode={workMode}
          onChangeWorkMode={onChangeWorkMode}
        />
      </div>
    </>
  )
}
