import React, { useRef, useEffect, useCallback, useMemo, useId, useState } from 'react'
import type { AgentStatus, AgentMessage, ContentBlock, SteerOutcome, ToolUseBlock, Plan } from '../../types/agent'
import type { LlmProfile } from '../../types/settings'
import { Segmented, App as AntdApp } from 'antd'
import { useNewTaskStore, type NewTaskMode } from '../../stores/newTaskStore'
import { useProjectHue, useProjectStore } from '../../stores/projectStore'
import { projectWorkspaceDirs } from '../../../../shared/types/project'
import { useNavigationStore } from '../../stores/navigationStore'
import { SegmentBlock } from '../chat/SegmentView'
import type { SurfaceActionPayload } from '../chat/surfaces/SurfaceCard'
import { buildSegments, createLiveKeys, getSegmentAnchorId, getSegmentKey, stripMessageIdSuffix, type Segment } from '../chat/message-segments'
import { useSegmentEntrance } from '../chat/use-segment-entrance'
import { useTailArrivals } from '../chat/use-tail-arrivals'
import { routineEntryAllowed, routineEntryTargetIndex } from '../chat/routine-entry'
import { ChatBody, CHAT_SCROLLER_EDGE_GAP, COLUMN_ALIGNED_WIDTH } from '../chat/ChatBody'
import { useDeliverables } from '../../hooks/useDeliverables'
import { collectTurnDeliverables, segmentTurnPlacement } from '../chat/deliverables'
import { InputArea, type SendAck } from '../chat/InputArea'
import { projectContextUsed } from '../chat/ContextRing'
import { collectTurnMessageStats, sessionCacheHitRate } from '../../../../shared/agent-session/message-stats'
import { BackgroundTasksStrip } from '../chat/BackgroundTasksStrip'
import { useBackgroundTasksStore } from '../../stores/backgroundTasksStore'
import { MessageNavControls } from '../chat/MessageNavigator'
import { listUserPrompts, isUserPromptMessage } from '../chat/message-navigator'
import type { CompactionEvent } from '../../../../shared/agent-protocol'
import { clampPaneWidth, WORKBENCH_CARD_MARGIN } from '../../../../shared/browser/pane'
import { IMMERSIVE_CARD_RADIUS } from '../../../../shared/ui/layout-widths'
import { WelcomeContent } from '../chat/WelcomeContent'
import { useTailFollow } from '../../../../shared/ui/useTailFollow'
import { useWelcomeShake, playWelcomeEnter } from '../../utils/welcome-shake'
import { useBrowserPaneBinding } from '../../hooks/useBrowserPane'
import { useBrowserPaneStore } from '../../stores/browserPaneStore'
import { useWorkbenchStore, useWorkbenchWidth, useConversationPrimary, activeTabOf, autoOpenTab } from '../../stores/workbenchStore'
import { WorkbenchPane } from '../workbench/WorkbenchPane'
import { BrowserTaskStarter } from '../browser/BrowserTaskStarter'

// Lazy: the file workbench (preview stack: markdown/html/xlsx/pdf/pptx +
// parse5) and the browser chrome are secondary views — parsing them on every
// main-window boot delayed first paint even when neither tab is open.
const WorkspacePane = React.lazy(() => import('../workbench/WorkspacePane').then((m) => ({ default: m.WorkspacePane })))
const BrowserPaneChrome = React.lazy(() => import('../browser/BrowserPaneChrome').then((m) => ({ default: m.BrowserPaneChrome })))
import { usePreviewPaneStore, DRAFT_CONVERSATION_KEY } from '../../stores/previewPaneStore'
import { usePreviewPaneSync } from '../../hooks/usePreviewPaneSync'
import { useCodeIndexTaskPolling } from '../../hooks/useCodeIndexTaskPolling'
import { useTranslation } from '../../i18n/useTranslation'
import type { ConversationListItem } from '../../types/conversation'
import type { SandboxApprovalMode } from '../../../../shared/sandbox/policy'
import type { WorkMode } from '../../../../shared/work-mode'
import { MOTION, TABULAR_NUMS } from '../../theme/tokens'

// ── 预留的收放 tween（2026-12-07，user「右侧边窗口的弹出动画和左侧边栏看上去
// 不一样」）──
// 左侧边栏的收放是 antd Sider 的宽度 tween（`.ant-layout-sider` 的
// `transition: all ${motionDurationMid}` = 0.16s，CSS 缺省 ease），对话列随宽度
// 平滑挤压。右侧 dock 的面板自身不能用宽度（红线：拖拽手柄/预留两方消费），
// 它的入场/退场由 WorkbenchPane 的整块平移动画承担（2026-12-20 裁定「不要
// 做成宽度收缩，而是平移」）；这里补另一半：
// 对话列的预留（paddingRight）只在**开合翻转的那一拍**做同频过渡（同 0.16s
// ease），合成观感就是「右侧一列从窗口边缘滑入、对话列同步让位」。
// 其余时刻保持 1:1 瞬时——拖拽逐帧写宽度、窗口 resize 的 clamp、切会话换宽都
// 不能被 160ms 的过渡拖住（宽度注记里「拖拽必须跟手」的同一条）。
// 类名由翻转窗口挂/摘，与 WorkbenchPane 的留场计时同一节奏；reduced-motion
// 由媒体查询收掉。
const RESERVE_TWEEN_CLASS = 'pm-reserve-tween'
const RESERVE_TWEEN_CSS = `
.${RESERVE_TWEEN_CLASS} { transition: padding-right ${MOTION.base} ease; }
@media (prefers-reduced-motion: reduce) { .${RESERVE_TWEEN_CLASS} { transition: none; } }
`
let reserveTweenCssInjected = false
if (typeof document !== 'undefined' && !reserveTweenCssInjected) {
  const el = document.createElement('style')
  el.textContent = RESERVE_TWEEN_CSS
  document.head.appendChild(el)
  reserveTweenCssInjected = true
}

// --- Props ---

interface ChatViewProps {
  messages: AgentMessage[]
  isRequesting: boolean
  /** The active conversation's last compaction pass — drives the ring's
   *  post-compaction projection and the composer's 已压缩 chip. */
  lastCompaction?: CompactionEvent | null
  /** The engine's CURRENT epoch cut target for the ring's nano projection.
   *  Unlike lastCompaction (cut-only) this refreshes every request, so a
   *  warmed p75 line reaches the ring. Absent on hosted hosts → cold fallback. */
  epochTarget?: number
  /** True while a switched-to conversation is still loading from the DB —
   *  suppresses the welcome screen so it doesn't flash before messages land. */
  isLoadingConversation?: boolean
  agentStatus: AgentStatus
  /** 运行中回合的 live 总时长（null = 没有回合在跑）——转录脚部的实时读数，
   *  收口后由消息上的总章接替（2026-11-20「处理时间偏差太大」）。 */
  turnElapsedMs?: number | null
  streamingBlocks: ContentBlock[]
  hasApiKey: boolean
  /** 应答原样上抛给 InputArea：`{ ok: false }` 时它保留草稿（含附件）。 */
  onSendMessage: (content: string, images?: string[]) => void | Promise<SendAck>
  /** 立即发送 (staged strip): stop the running turn and send this text as a new
   *  turn; false = the send never left (the row restores itself). Absent (or
   *  no conversationId) = the staged queue is off for this view. */
  onSendStaged?: (text: string, images?: string[]) => Promise<boolean>
  /** 流中转向（PLAN-mid-stream-steer M1，B7 方案 A；M2 2026-12-13 扩到工具期）：
   *  steering 相位（streaming / executing / retrying，见下方 steerPhase）下提交
   *  语义改为转向；resolve 的 outcome 为 false 时 InputArea 回落暂存/发送。
   *  `images` 随转向消息上送（2026-11-29，引擎侧统一做 vision 门与 6 张帽）。 */
  onSteer?: (text: string, images?: string[]) => Promise<SteerOutcome>
  /** 从此分叉（2026-12-13）：消息级入口（用户气泡悬停条 / 末段 ⋯ 菜单）把
   *  该消息 id 上抛，宿主复制前缀成新会话并切过去。可选：未传的宿主不渲染
   *  入口，与旧样一致。 */
  onForkFromMessage?: (messageId: string, opts?: { newWorktree?: boolean }) => void
  onCancel: () => void
  onApproveTool: (toolUseId: string) => void
  onRejectTool: (toolUseId: string) => void
  onKillTool?: (toolUseId: string) => void
  onRespondToTool?: (toolUseId: string, response: string) => void
  /** PLAN-ui-surfaces: structured-card actions (以此提问) enter the conversation
   *  through the host's single send contract. Optional — hosts without it
   *  render read-only cards. */
  onSurfaceAction?: (payload: SurfaceActionPayload) => void
  onClearError: () => void
  /** 运行中「转入后台」（PLAN-background-tasks A）。Optional：未传的宿主
   *  （popout 等）渲染的命令卡不带该按钮。 */
  onPromoteTool?: (toolUseId: string) => void
  onRetryLast?: () => void
  profiles?: LlmProfile[]
  activeProfileId?: string
  onSelectProfile?: (profileId: string) => void
  /** Forwarded to InputArea's model menu (管理模型 entry). Absent = no entry. */
  onManageModels?: () => void
  onExtendLoop?: () => void
  onResumeExecution?: () => void
  onStopExecution?: () => void
  onSaveConversation?: () => void
  greeting?: string | null
  conversationId?: string
  conversationTitle?: string
  planScrollToMsgId?: string | null
  /** Called once the plan jump has been performed so the parent can clear the
   *  request — without this the scroll effect keeps re-running on every
   *  message/window change and yanks the viewport back to the step. */
  onPlanScrollHandled?: () => void
  /** The active conversation's plan (workbench 计划 tab + slim status strip). */
  plan?: Plan | null
  /** Plan DAG node click → jump to the node's conversation round. */
  onPlanJump?: (msgId: string) => void
  /** Plan DAG node click → open the node's linked sub-agent session view.
   *  When provided it takes precedence over onPlanJump. */
  onOpenPlanNode?: (nodeId: string) => void
  /** Which plan nodes open something (cursor + tooltip affordance). */
  canOpenNode?: (nodeId: string) => boolean
  /** Open a plan node's delivered report file (PLAN-plan-exchange 表达面). */
  onOpenNodeReport?: (nodeId: string) => void
  /** spawn_agent card's 查看子代理会话 icon → open that sub-agent's session in
   *  the same view the DAG drill-in uses (`SubAgentSessionView`). The chat is
   *  the other entry point: a spawn with no plan node (a plain loop, or a single
   *  plain loop) has no node to click, so the card is the only way in. */
  onOpenSubAgent?: (subConvId: string, title: string) => void
  /** The plan node whose sub-agent session the host is showing in the drill-in
   *  (App owns subAgentView) — the work-plan panel highlights that card, so the
   *  graph answers 「我在读哪个模块」. Null = no drill-in open, or the viewed
   *  session belongs to no node (a plain spawn). */
  highlightPlanNodeId?: string | null
  /** 存为任务: distill the whole conversation into a routine draft and jump
   *  to the routine editor (see useChatController.extractRoutine). Main-chat
   *  only — every other host renders the transcript without this, so the
   *  toolbar button exists exactly where this prop arrives. */
  onExtractRoutine?: () => void | Promise<void>
  contextLength?: number
  /** 压缩线 T = `y − 输出申请 − 5K`：引擎触发压缩的那条线，环上的刻度线画在
   *  它上面。由宿主用 `fitLineOf` 算好传下来，组件层不自己减 —— 刻度与触发线
   *  必须是同一个数（方案 A / PLAN-compaction-fit-line M5）。缺失即不画刻度：
   *  拿不到模型 maxTokens 的宿主（routine 工作台）宁可不显示，也不猜一个
   *  会与引擎不符的边界。 */
  fitLine?: number
  /** Resolved working directory of the active conversation (M8.5); shown above
   *  the message list once the main-side session creation reports back. */
  workspaceDir?: string
  /** 悬空工作区（worktree parity，2026-12-16）+ 恢复落定回写：驱动转录底部的
   *  恢复横幅与 composer 的退出绑树动作。 */
  workspaceDangling?: { repoRoot: string | null }
  onWorkspaceResolved?: (dir: string) => void
  /** Conversation list feeding the welcome page's quick entries. */
  conversations: ConversationListItem[]
  /** Switch to a conversation picked from the welcome page's quick entries. */
  onOpenConversation: (key: string) => void
  /** Effective tool-approval level for the composer's 授权 button. */
  approvalMode?: SandboxApprovalMode
  onChangeApprovalMode?: (mode: SandboxApprovalMode) => void
  /** 计划模式（只读规划）：composer 的「计划/执行」开关与读取态。透传给两处
   *  InputArea；ChatView 自己另出一支计划条（只读徽标 + 可批准时的执行按钮）。 */
  planMode?: boolean
  onChangePlanMode?: (enabled: boolean) => void
  /** 「按此计划执行」：宿主先切回执行模式再自动续发。返回 Promise 让按钮能
   *  等到落库 + 刷新完成再恢复可点。 */
  onApprovePlan?: () => void | Promise<void>
  /** 工作模式（2027-01-01）：composer 的自动/质量优先/速度优先选择，透传给
   *  两处 InputArea。 */
  workMode?: WorkMode
  onChangeWorkMode?: (mode: WorkMode) => void
  /** Suppress the composer while the host overlays this column (the sub-agent
   *  drill-in): the floating Composer is absolute with zIndex 10 inside this
   *  root, so it would paint above the overlay and cover the overlay's tail —
   *  the streaming cursor. display:none via InputArea, never a conditional
   *  render: the draft lives inside the component. */
  hideComposer?: boolean
  /** The project (immersive) window renders the file surface ITSELF (a
   *  WorkspacePane to the left), so this column must not also dock the
   *  workbench: WorkbenchPane is absolutely positioned inside this root and
   *  would paint over the conversation. Hides the pane, its paddingRight
   *  reserve, and the slim plan strip (its click would open a pane nobody can
   *  see). The browser/plan surfaces stay reachable in the main window — the
   *  honest gap recorded in AGENTS.md. */
  hideWorkbench?: boolean
  /** The project window is bound to a project: the welcome form's 对话/项目
   *  switcher would let a task escape into a chat-mode conversation, so it is
   *  hidden there (the host has already pinned the project). */
  hideTaskSwitcher?: boolean
  /** 卡片形态（2026-11-03 主窗裁定，参考沉浸卡片语言）：对话列与右侧工作台
   *  各成一张圆角卡（四周 5px 边距、列间 5px gap、圆角 8、1px
   *  separator-faint 边框）。主窗 App.tsx 与「会话弹出窗口」PopoutApp 都传入
   *  （2026-11-04 用户裁定：两个窗口统一）；项目沉浸窗口不传——它有自己的
   *  ProjectExplorer 三列卡。 */
  card?: boolean
  /** Compact draft surface (project window, 2026-10-30 用户裁定「新建会话不引入
   *  welcome 页面」): replaces the whole WelcomeContent (logo / greeting /
   *  suggestions / project cards) with the host's own hint block — the project
   *  window knows the name and the hue, and none of the welcome machinery
   *  means anything inside a pinned project. The composer below stays as-is. */
  welcomeHint?: React.ReactNode
  /** browser 模式任务入口（PLAN-layout-modes 二期）：welcome URL 表单回车/
   *  点历史项 → 宿主铸容器会话 + 绑定浏览器主视图 + 开页签。必填
   *  （review_20261105 中1）：可选曾让 PopoutApp 漏传静默成 noop，编译器
   *  兜底——所有宿主（App / PopoutApp）都必须提供真通道。 */
  onBrowserTaskStart: (url: string) => void
}

// --- Message grouping lives in chat/message-segments (shared with the tool studio) ---

// CHAT_SCROLLER_EDGE_GAP moved to chat/ChatBody (PLAN-layout-modes): both of
// the conversation column's hosts (primary card / side dock) scroll there.
// ChatView's welcome region still insets the same edge and imports it.

// --- Main component ---

function ChatView({
  messages,
  isRequesting,
  lastCompaction,
  epochTarget,
  isLoadingConversation,
  agentStatus,
  turnElapsedMs,
  streamingBlocks,
  onSendMessage,
  onSendStaged,
  onSteer,
  onForkFromMessage,
  onCancel,
  onApproveTool,
  onRejectTool,
  onKillTool,
  onPromoteTool,
  onRespondToTool,
  onSurfaceAction,
  hasApiKey,
  onClearError,
  onRetryLast,
  onExtendLoop,
  onResumeExecution,
  onStopExecution,
  onSaveConversation: _onSaveConversation,
  conversationId,
  conversationTitle,
  profiles,
  activeProfileId,
  onSelectProfile,
  onManageModels,
  greeting,
  planScrollToMsgId,
  onPlanScrollHandled,
  contextLength,
  fitLine,
  workspaceDir,
  workspaceDangling,
  onWorkspaceResolved,
  conversations,
  onOpenConversation,
  approvalMode,
  onChangeApprovalMode,
  planMode,
  onChangePlanMode,
  onApprovePlan,
  workMode,
  onChangeWorkMode,
  hideComposer,
  hideWorkbench,
  hideTaskSwitcher,
  card,
  welcomeHint,
  onBrowserTaskStart,
  plan,
  onPlanJump,
  onOpenPlanNode,
  onOpenSubAgent,
  highlightPlanNodeId,
  onExtractRoutine,
  canOpenNode,
  onOpenNodeReport,
}: ChatViewProps): React.ReactElement {
  const uid = useId()
  const { t } = useTranslation()
  const taskMode = useNewTaskStore((s) => s.mode)
  const setTaskMode = useNewTaskStore((s) => s.setMode)
  const newTaskProjectId = useNewTaskStore((s) => s.projectId)
  const viewKind = useNavigationStore((s) => s.view.kind)
  // The welcome composer re-focuses whenever the new-task state (re)enters:
  // the chat view becoming visible again, or the 对话/项目 form changing.
  // Mount-time autoFocus alone misses a welcome surface that never unmounts
  // (the chat view stays mounted while other top-level views show).
  const welcomeFocusToken = `${viewKind}:${taskMode}:${newTaskProjectId ?? ''}`
  // Staged-message queue wiring for both InputArea sites: keyed by the open
  // conversation — absent with none (the first message IS the row's
  // materialization, so nothing can be staged ahead of it) or when the
  // controller didn't hand us the interrupt path (feature off). Memoized so
  // the identity survives the streaming ticks — InputArea is React.memo and
  // one unstable prop would defeat it wholesale.
  const staging = useMemo(
    () => (onSendStaged && conversationId ? { convId: conversationId, onSendNow: onSendStaged } : undefined),
    [onSendStaged, conversationId],
  )
  // Context usage for the input area's ring: the projected size once a
  // compaction pass ran (the copy the model actually sees, plus everything
  // appended since), otherwise the same live estimate the compactor reads.
  // Both numbers ride along: `contextLength` is the total window (the ring's
  // displayed denominator, 方案 A), `fitLine` is the trigger line T — where
  // nano actually stops, which is the depth the tail projection may assume.
  // A ring priced against the TOTAL window would ask nano for a depth the
  // pipeline never cuts to; priced against the deep landing it would assume
  // more reclaim than a ride delivers. T is the one honest target
  // (PLAN-compaction-fit-line D9).
  const contextUsed = useMemo(
    () => projectContextUsed(messages, lastCompaction, contextLength, fitLine, epochTarget),
    [messages, lastCompaction, contextLength, fitLine, epochTarget],
  )
  // The other half of the context panel's story: how much of what we ship is
  // already cached. Reads the same `messages` the ring does and leans on the
  // aggregator for the sidecar exclusions and the clamp, so this figure agrees
  // with the `[LLM Cache] session=…` log line instead of drifting from a second
  // implementation. Memoised on the array identity the store already keeps.
  const cacheHit = useMemo(() => sessionCacheHitRate(messages), [messages])
  // The spawn tree's delivered files (hydrated at terminal status — see
  // useDeliverables): the per-child map the per-turn cards attribute with.
  const childDeliverables = useDeliverables(conversationId, messages, agentStatus)
  const animName = `ecg-scroll-${uid.replace(/[:.]/g, '')}`
  const scrollRef = useRef<HTMLDivElement>(null)
  // 对话区离开底部 → 悬浮按钮组（回到底部 + 上/下一条）出现，回到底部即
  // 消失（用户裁定：滑动之后才出现）。翻面来源是引擎的跟随状态（意图判定），
  // 不再是 handleScroll 里的几何读数。
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  // Tail following lives in utils/tail-follow.ts — it replaced the geometric
  // isNearBottomRef, which stalled mid-stream when one commit grew more than the
  // threshold, and turned any small scroll-up inside that threshold into a
  // magnetic band. Declaration order matters: `awayFromBottom` must exist before
  // the callback that writes it.
  const follow = useTailFollow(() => scrollRef.current, {
    onFollowingChange: (f) => setAwayFromBottom(!f),
    // 提问卡的表单窗口（2026-12-30，user「切换问题时不要上下移动页面」）：
    // awaiting_user_input 期间没有流式尾部可钉，settle 循环对卡片高度变化的
    // 自动钉底会把整页拖着位移——否决之。显式动作（回到底部 / 发送后的
    // resume / jump）与滚动意图语义（按钮、重挂、释放）不受影响；提问卡自己
    // 在点击时锚定视口位置（CommandCard captureAnchor），离开等待态自动恢复。
    shouldSnap: () => agentStatus.status !== 'awaiting_user_input',
  })
  // The welcome composer's half of the 新建任务 guidance shake (the picker's
  // half lives in ProjectCards): the wrapper — not InputArea itself, so the
  // component never remounts and the draft survives — wiggles once per click.
  const composerShakeRef = useRef<HTMLDivElement | null>(null)
  useWelcomeShake('composer', composerShakeRef)
  // 两形态的 composer 入场（ProjectCards 的 root 同期播一份）：形态 token
  // 变化即从下方浮入一次。未挂载时 ref 为 null（卸载即置空），no-op——更换
  // 后输入框退场、无动画可播。transform+opacity 不动布局。
  useEffect(() => {
    playWelcomeEnter(composerShakeRef.current, 'below')
  }, [taskMode, newTaskProjectId])
  // 两个 InputArea 挂载点共用的发送包装（先钉回底部跟随再上抛）——稳定引用是
  // InputArea 的 memo 生效的前提。
  const sendMessageAndPin = useCallback(
    (content: string, images?: string[]) => {
      follow.resume()
      // 应答原样上抛：InputArea 靠它决定这次提交之后要不要清草稿。
      return onSendMessage(content, images)
    },
    [follow, onSendMessage],
  )

  // 项目模式未选项目时 Composer 拒绝发送（灰按钮 + Enter 静默）——这次拒绝的
  // 回答：选择区摇晃一次（复用新建任务的 guidance shake，指向「缺的是项目」）
  // + 一条 toast 说清原因。sendBlocked 只在欢迎页传，会话内挂载点不接。
  // toast 以 composer 所在列水平居中：antd 的 message holder 是 body 级 fixed、
  // 恒居中于整个窗口，而外壳不对称（左侧栏 + 右侧 workbench 面板），窗口中心
  // ≠ 聊天列中心，toast 看起来就是歪的。整条 notice（position:relative）平移
  // 列中心与窗口中心之差即可——不动 holder 的盒模型（它的 padding/box-sizing
  // 是 antd 的实现细节），也不与 move-up 动画的 transform 相冲突。
  const { message: antdMessage } = AntdApp.useApp()
  const handleBlockedSend = useCallback(() => {
    // rect 先读：requestShake 起的 ±10px 动画不应污染锚点测量。
    const rect = composerShakeRef.current?.getBoundingClientRect()
    useNewTaskStore.getState().requestShake('projectPicker')
    const dx = rect ? rect.left + rect.width / 2 - window.innerWidth / 2 : 0
    antdMessage.open({
      // 同 key 复开：连按 Enter 的每次拒绝都刷新同一条通知并重置其时钟，
      // 而不是叠出一摞（review_20261008 低6）。
      key: 'send-blocked-project',
      type: 'warning',
      content: t('welcome.selectProjectFirst'),
      style: dx ? { position: 'relative', left: dx } : undefined,
    })
  }, [antdMessage, t])

  // 重发 (2026-11-05): the user bubble's hover toolbar hands its prompt text
  // back up here and it goes out as a NEW turn. Lightweight by design — the
  // transcript is never rewound, so the original turn stays in place (a rewind
  // would need an engine primitive; session-manager's whitelist only offers
  // retryLastTurn). A live turn refuses with a toast instead of queueing: the
  // engine would accept the ask, and the same prompt answered twice is never
  // what 重发 means.
  const handleResendUserMessage = useCallback(
    (text: string, images?: string[]) => {
      if (!text.trim()) return
      const busy = isRequesting || agentStatus.status === 'awaiting_approval' || agentStatus.status === 'awaiting_user_input'
      if (busy) {
        antdMessage.open({ key: 'resend-busy', type: 'warning', content: t('chatView.resendBusy') })
        return
      }
      // The original message's own image blocks ride along (2026-11-29): its
      // stored text still carries the [file:] markers, so a text-only resend
      // would ship pointers to pictures the new turn does not include.
      sendMessageAndPin(text, images)
    },
    [isRequesting, agentStatus.status, antdMessage, t, sendMessageAndPin],
  )

  // ── Windowed rendering ──
  // Only the latest PAGE_SIZE segments render initially; older segments are
  // prepended lazily on scroll-up (extraTop = extra segments above the tail).
  // The live tail stays rendered so streaming / new messages always show.
  const PAGE_SIZE = 50
  const [extraTop, setExtraTop] = useState(0)
  const loadMoreRef = useRef<() => void>(() => {})
  const loadMoreBusyRef = useRef(false)

  // Windowing only — following is the engine's job now (hooks/useTailFollow →
  // utils/tail-follow): it owns the scroll listener, decides from INTENT, and
  // recognises its own writes so a growth spurt is never read as "the user
  // scrolled up". What is left here is purely about the rendered slice: drop
  // the widened window while following, lazily load one more page at the top.
  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    // A jump's smooth scroll sweeps past the top on its way down; those frames
    // must not widen the window or queue history pages.
    if (suppressJumpScrollRef.current) return
    if (follow.isFollowing()) {
      setExtraTop(0)
      return
    }
    if (el.scrollTop < 150) {
      loadMoreRef.current()
    }
  }, [follow])

  const prevConvIdRef = useRef(conversationId)
  // In-app browser pane (A-M5): live state from the host store + the
  // binding that pushes what is on screen and hides/restores the guest host.
  const browserPane = useBrowserPaneStore((s) => s.update)
  const paneRootRef = useRef<HTMLDivElement | null>(null)
  const browserPaneBinding = useBrowserPaneBinding(conversationId, paneRootRef)

  // ── Message navigator (定位我的消息, PLAN-message-navigator) ──
  // 用户消息的有序锚点：上/下一条步进按钮的数据源。memo key 是廉价 ids 签名
  // 而非 messages 引用：每条 messages_update（工具状态翻转、消息提交）都换
  // 新 messages，锚点数组若随之换新，navTopSlot（InputArea 的 memo 入参）就
  // 被击穿，MessageNavControls 的滚动监听反复解绑/重绑——正是 :423 声明的
  // 「topSlot 必须引用稳定」契约要防的事（review_20261006 中3）。签名 =
  // 候选消息的 id 串，谓词与 listUserPrompts 同源（isUserPromptMessage）；
  // deps 相等时 React 原样返回上一个数组，引用天然稳定。
  const promptIdsKey = useMemo(
    () =>
      messages
        .filter(isUserPromptMessage)
        .map((m) => m.id)
        .join('\u0000'),
    [messages],
  )
  const userPrompts = useMemo(
    () => listUserPrompts(messages),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the ids signature above: the anchors change only when the user-prompt set changes
    [promptIdsKey],
  )
  // 导航器发起的跳转请求：{id, seq} 而非裸 id——连续点同一条也要逐次触发
  // 跳转 effect（plan 面板靠父级清 prop 达成同一效果，这里用 seq 自持）。
  const [navJump, setNavJump] = useState<{ id: string; seq: number } | null>(null)
  const navJumpSeqRef = useRef(0)
  const handleNavJump = useCallback((id: string) => {
    navJumpSeqRef.current += 1
    setNavJump({ id, seq: navJumpSeqRef.current })
  }, [])
  // 步进的目标测算与置灰判定都住在 MessageNavControls（measureStepTarget，
  // 点击与渲染共用一份）；这里只承接命中的跳转请求。
  // Right-side workbench (PLAN-workbench): one docked pane hosting the file
  // preview, the browser and the plan DAG behind tool tabs. Open state is per
  // conversation — this one's flag, with the draft key for a not-yet-created row.
  const wbKey = conversationId ?? DRAFT_CONVERSATION_KEY
  const workbenchOpenRaw = useWorkbenchStore((s) => s.openByConversation[wbKey] ?? false)
  // hideWorkbench (project window): the file surface lives in the host's own
  // explorer column, so this column has no pane to open. Folding it into the
  // effective flag keeps ONE source of truth for the reserve, the strip and
  // the auto-open effects below (the store read stays unconditional — rules of
  // hooks; the flag is static per window either way).
  const workbenchOpen = workbenchOpenRaw && !hideWorkbench
  // 预留 tween 的翻转窗口（模块头部的 RESERVE_TWEEN_CSS 注记同源）：渲染期
  // 调整翻转（React 官方模式，同 WorkbenchPane 的留场翻转），唯一的 effect
  // 是摘类计时器（setState 只在回调里跑）。计数当 nonce：窗口内再次翻转会
  // 重置计时器，快速开合时第二段的过渡不会被子掉上一段的表。
  const [reserveTween, setReserveTween] = useState(0)
  const [reserveOpen, setReserveOpen] = useState(workbenchOpen)
  if (workbenchOpen !== reserveOpen) {
    setReserveOpen(workbenchOpen)
    setReserveTween((n) => n + 1)
  }
  useEffect(() => {
    if (reserveTween === 0) return
    const t = window.setTimeout(() => setReserveTween(0), Number.parseFloat(MOTION.base) * 1000 + 60)
    return () => window.clearTimeout(t)
  }, [reserveTween])
  // 与面板自身同一个读数口子（useWorkbenchWidth）：reserve 和 pane 宽度必须
  // 取同一个会话的值，否则会出现缝或覆盖（宽度是会话标量，与 tab 无关）。
  const workbenchWidth = useWorkbenchWidth(wbKey)
  const workbenchTab = useWorkbenchStore((s) => activeTabOf(s, wbKey))
  // 视图模式（PLAN-layout-modes 二期裁定「模式跟任务走」）：主视图归属决定
  // 这张 ChatView 的主卡放什么（对话 / 工作区 / 浏览器），以及对话降级到侧栏
  // 时的 chatSlot 注入。按会话读——DRAFT 无条目恒 'chat'，新建对话天然回
  // 整页 welcome。
  const primary = useConversationPrimary(wbKey)
  useEffect(() => {
    usePreviewPaneStore.getState().switchConversation(conversationId ?? null)
  }, [conversationId])
  // The file tab resolves tool-relative paths against this conversation's
  // workspace; keep the store in sync for the entry-point helpers.
  useEffect(() => {
    usePreviewPaneStore.getState().setWorkspaceDir(workspaceDir ?? null)
  }, [workspaceDir])
  // A fresh browser session (tab count 0 → N) is the main process telling us
  // the browser tool went to work — bring the workbench up on its tab. The
  // ref is keyed to the conversation and only same-conversation pushes may
  // seed it: the pushed update is scoped to the pane's conversation, so an
  // unkeyed 0→N also fires when the user switches to a conversation that
  // already has tabs, or re-fires when a non-chat view's (tabs: []) push
  // decays the count and the user comes back.
  const prevBrowserTabsRef = useRef<{ convKey: string; count: number } | null>(null)
  useEffect(() => {
    if (browserPane.conversationId !== (conversationId ?? null)) return
    const count = browserPane.tabs.length
    const prev = prevBrowserTabsRef.current
    if (prev && prev.convKey === wbKey && prev.count === 0 && count > 0) {
      // autoOpenTab：浏览器优先模式下浏览器已是主卡，不再弹 dock / 翻侧栏。
      autoOpenTab(wbKey, 'browser')
    }
    prevBrowserTabsRef.current = { convKey: wbKey, count }
  }, [browserPane.tabs.length, browserPane.conversationId, wbKey, conversationId])
  // While the browser tab is frontmost the chat column reserves the workbench
  // width; other tabs hide the guest host via the browserActive flag inside
  // useBrowserPaneBinding. The deps are the
  // primitives actually consumed — the binding object itself is a fresh
  // literal every render, and keying on it re-ran this effect (one
  // browserPaneSetWidth IPC) after every render, whose pane update re-rendered
  // ChatView, closing a render↔main IPC loop for as long as the browser tab
  // stayed frontmost.
  const { pushWidth, chatAreaWidth } = browserPaneBinding
  useEffect(() => {
    if (workbenchOpen && workbenchTab === 'browser') {
      pushWidth(workbenchWidth, chatAreaWidth)
    }
  }, [workbenchOpen, workbenchTab, workbenchWidth, pushWidth, chatAreaWidth])
  // write → auto-open, write/edit → refresh open tabs (D3/D7)
  usePreviewPaneSync(conversationId, workspaceDir)
  // Workspace index builds are background tasks (2027-01-02): poll every
  // workspace root here so the floating strip surfaces progress even when the
  // right-hand workspace pane is closed. Same root source the workbench uses
  // (active workspace + project's extra roots, synced into previewPaneStore).
  const indexWorkspaceDir = usePreviewPaneStore((s) => s.workspaceDir)
  const indexWorkspaceDirs = usePreviewPaneStore((s) => s.workspaceDirs)
  const indexRoots = useMemo(() => {
    const list = indexWorkspaceDirs.length > 0 ? indexWorkspaceDirs : indexWorkspaceDir ? [indexWorkspaceDir] : []
    return [...new Set(list.filter((dir): dir is string => !!dir))]
  }, [indexWorkspaceDirs, indexWorkspaceDir])
  useCodeIndexTaskPolling(indexRoots)
  // Slim status strip above the composer (W8): the workbench's 计划 tab owns
  // the full DAG — this only reminds that a plan is running while folded.
  const planSettled = plan ? plan.nodes.filter((n) => n.status !== 'pending').length : 0
  const planTotal = plan?.nodes.length ?? 0
  // 后台任务条要不要占位（PLAN-background-tasks D）：布尔选择器只在「有无
  // 运行中任务」翻面时触发 ChatView 重渲染——行级增删/标签变化不进这里。
  // 只看**本会话**的行（2026-11-09 用户实锤「后台任务跨会话了」）：别的会话
  // 在跑不占本对话的槽；空/未物化的 conversationId 查不到键，?.length 兜 false。
  const hasBgTasks = useBackgroundTasksStore((s) => !!s.byConversation[conversationId ?? '']?.length || !!s.agentsByConversation[conversationId ?? '']?.length)
  const hasIndexTasks = useBackgroundTasksStore((s) => s.indexTasks.length > 0)
  const pendingScrollRef = useRef(false)
  // 从未落过底的首水合也按切换处理（2026-10-31 弹窗裁定「会话区滚动条滚动到
  // 底部」）：弹窗的 conversationId 首帧即到位（activeConvKey 回退 convId），
  // prevConvIdRef 看不到切换，消息水合走的是一次性 settle——内容在之后几帧持
  // 续长高（XMarkdown 首帧 null、代码块/图片更晚），单次 settle 早已结束，最终
  // 停在半途。首次消息落地走 switch 路径 = resume + settle 追到高度稳定，与主窗
  // 打开会话同一条路。只影响「本挂载的第一次」，此后一切照旧。
  const landedOnceRef = useRef(false)

  useEffect(() => {
    const isConvSwitch = prevConvIdRef.current !== conversationId || !landedOnceRef.current
    if (isConvSwitch) {
      pendingScrollRef.current = true
      prevConvIdRef.current = conversationId
      setExtraTop(0)
      // 切会话 = 离开导航器的上下文：收回悬浮导航组、弃未完成的跳转请求
      // （与 landing 复位同一个块——这个 effect 本来就是会话切换的总复位点）。
      setAwayFromBottom(false)
      setNavJump(null)
    }

    if (messages.length === 0) return

    if (pendingScrollRef.current) {
      // Conversation switch: always land at the tail, regardless of where the
      // previous conversation was scrolled — the previous viewport's follow
      // state must not veto this. resume() snaps synchronously (the DOM is
      // already committed, so the switch never paints at the old offset) and
      // then keeps the tail while the height settles — the settle loop replaces
      // the old bottom-pinner frame for frame.
      pendingScrollRef.current = false
      setExtraTop(0)
      landedOnceRef.current = true
      follow.resume()
      return
    }

    // Every other commit is just growth: the hook reports it to the engine on
    // each render (settle), so only the window collapse is left to do here.
    if (follow.isFollowing()) setExtraTop(0)
  }, [messages, streamingBlocks, follow, conversationId])

  // When streaming completes, the final chunk's Markdown body often commits a
  // render AFTER the status flips (XMarkdown returns null on its first pass), so
  // the growth is reported by a later commit rather than this one. Nudging the
  // engine here just extends the settle window across that gap — no scroll of our
  // own, the engine already snaps on every commit while following.
  const prevStatusRef = useRef(agentStatus.status)
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = agentStatus.status
    if (prev === 'streaming' && agentStatus.status === 'completed') follow.settle()
  }, [agentStatus.status, follow])

  const isStreaming = agentStatus.status === 'streaming'
  const isAwaitingExtension = agentStatus.status === 'awaiting_extension'
  const isAwaitingContinue = agentStatus.status === 'awaiting_continue'
  const isError = agentStatus.status === 'error'
  const isRetrying = agentStatus.status === 'retrying'
  // 转向相位（PLAN-mid-stream-steer M2，2026-12-13）：streaming 走 abort 重发，
  // executing / retrying 走引擎缓冲（工具批/重试链跑着时插话只改方向，不打断）。
  const steerPhase = isStreaming || agentStatus.status === 'executing' || isRetrying
  const [retryCountdown, setRetryCountdown] = useState(0)
  useEffect(() => {
    // A thin wire (older main, or the pair never arrived) carries no delay:
    // seeding from undefined gives NaN, and `NaN <= 1` is false — the interval
    // would tick for the rest of the turn while the seconds never render.
    if (agentStatus.status !== 'retrying' || !Number.isFinite(agentStatus.delay)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- seeds the countdown from the wire status; the interval below owns every tick after
      setRetryCountdown(0)
      return
    }
    setRetryCountdown(Math.ceil(agentStatus.delay / 1000) - 1)
    const interval = setInterval(() => {
      setRetryCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(interval)
          return 0
        }
        return prev - 1
      })
    }, 1000)
    return () => clearInterval(interval)
  }, [isRetrying ? agentStatus.attempt : -1])

  const hasMessages = messages.length > 0

  // The two halves of this view are mutually exclusive, and they take the
  // composer's project from different places: on the welcome form it is the pick
  // (project mode only), past it the conversation's own project. Naming the test
  // keeps the project source in step with whichever one actually renders.
  // Welcome 只在「这条会话真的什么都没发生」时出现（2026-12-04 收紧）：
  // 首发消息发出后、主进程第一个事件到达前，转录还是空的、status 还是 idle，
  // 但草稿已经被清空、会话已经物化——只按 hasMessages/isStreaming 判，卡顿
  // 机器上就会"消息发出去了，界面还停在 welcome"（用户实报）。isRequesting
  // 覆盖 queued（等全局并发槽位）/streaming/executing/retrying/审批停靠，以及
  // controller 侧「ask 已发出、主进程还没回声」的那一拍；isError 让首个事件
  // 就是失败的回合落到转录面的错误卡（welcome 页没有任何错误出口）。
  const isWelcomeForm = !hasMessages && !isStreaming && !isLoadingConversation && !isRequesting && !isError
  // Which project the composer belongs to. On the welcome form it is the pick,
  // and only in project mode — a plain conversation, or project mode before a
  // card is chosen, keeps the app's black button (which is how the color
  // arriving reads as "this task now belongs to Alpha"). Past the first message
  // it is the conversation's own project, so the color stays with the task
  // instead of dropping back to black. `conversations` carries that binding
  // optimistically from materialization (useChatController writes the row before
  // the loop starts), so it is there on the chat view's first frame; a
  // conversation in the default project has no `projectId` at all and stays
  // black, as it should — nobody chose that project.
  const activeConversationProjectId = conversationId ? conversations.find((c) => c.key === conversationId)?.projectId : undefined
  const composerProjectId = isWelcomeForm ? (taskMode === 'project' ? (newTaskProjectId ?? undefined) : undefined) : activeConversationProjectId
  // The identity color the send button wears, from the project store — the same
  // hue the project card's wash and check icon use.
  const composerProjectHue = useProjectHue(composerProjectId)
  // Multi-workspace roots for the workbench/preview store: the project's full
  // workspace list, active workspace first. Single-workspace projects collapse
  // to the same [workspaceDir] the store already carried.
  const composerProject = useProjectStore((s) => {
    if (!composerProjectId || composerProjectId === 'default') return undefined
    return s.projects.find((p) => p.id === composerProjectId)
  })
  useEffect(() => {
    const dirs: string[] = []
    if (workspaceDir) dirs.push(workspaceDir)
    if (composerProject) {
      for (const dir of projectWorkspaceDirs(composerProject)) {
        if (!dirs.includes(dir)) dirs.push(dir)
      }
    }
    usePreviewPaneStore.getState().setWorkspaceDirs(dirs)
  }, [workspaceDir, composerProject])

  // Accumulate streaming tool_use blocks across renders so OpenAI's per-delta
  // tool_call chunks don't appear as scattered execution segments.
  const streamingToolAccumRef = useRef<Map<string, ToolUseBlock>>(new Map())
  /** Live-tail key registry (message-segments' LiveKeys): keeps one React key
   *  alive across the streaming→settled boundary so a finished paragraph is
   *  reconciled, not remounted. Per-view on purpose — keys never leave it. */
  const liveKeysRef = useRef(createLiveKeys())

  useEffect(() => {
    if (!isStreaming) streamingToolAccumRef.current.clear()
  }, [isStreaming])

  // Structural sharing: reuse previous Segment objects when underlying messages
  // haven't changed. Messages are append-only, so old segments never mutate.
  const cachedSegmentsRef = useRef<readonly Segment[]>([])

  const allSegments = useMemo((): Segment[] => {
    /* eslint-disable react-hooks/refs -- structural-sharing caches, not UI state (same pattern as TranscriptView) */
    const segs = buildSegments({
      messages,
      isStreaming,
      streamingBlocks,
      cached: cachedSegmentsRef.current,
      streamingToolAccum: streamingToolAccumRef.current,
      liveKeys: liveKeysRef.current,
    })
    cachedSegmentsRef.current = segs
    /* eslint-enable react-hooks/refs */
    return segs
  }, [messages, isStreaming, streamingBlocks])

  // Windowed render slice: always includes the live tail, optionally prepending
  // extraTop older segments above it. Keeps DOM size bounded for long threads.
  const windowTop = Math.max(0, allSegments.length - PAGE_SIZE - extraTop)
  const renderedSegments = allSegments.slice(windowTop)

  // 离开底部期间新到达的段数（2026-12-22）：「回到底部」圆钮带一个量。规则见
  // use-tail-arrivals（与 TranscriptView 同一份）。
  const newBelowCount = useTailArrivals(allSegments.length, awayFromBottom, conversationId)

  // topSlot 也是 InputArea 的 memo 入参，同样必须引用稳定。
  // The strip is a POINTER to the workbench's 计划 tab, so it only exists
  // where that pane can show (hideWorkbench would make its click a no-op).
  const planStrip = useMemo(
    () =>
      plan && !plan.completed && planTotal > 0 && !workbenchOpen && !hideWorkbench ? (
        <div
          onClick={() => useWorkbenchStore.getState().openTab(wbKey, 'plan')}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            height: 26,
            padding: '0 12px',
            borderRadius: 999,
            background: 'var(--pm-elevated)',
            border: '1px solid var(--pm-pop-border)',
            boxShadow: 'var(--pm-shadow-soft)',
            fontSize: 11,
            color: 'var(--pm-text-body)',
            cursor: 'pointer',
            ...TABULAR_NUMS,
          }}
        >
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--pm-link)', flexShrink: 0 }} />
          <span>
            {plan?.mode === 'direct' ? t('chatView.planListRunning') : t('chatView.planPlanRunning')} · {planSettled}/{planTotal}
          </span>
          <span style={{ color: 'var(--pm-link)' }}>{t('chatView.view')}</span>
        </div>
      ) : null,
    [plan, planTotal, planSettled, workbenchOpen, wbKey, hideWorkbench, t],
  )
  // 回到底部：平滑滚回尾部（用户裁定：点击后要有滚动动画）并重新接上跟随。
  // 落点在点击瞬间就固定为当时的 scrollHeight，而流式期间尾部还在长——动画
  // 走完时落点已经落后。引擎的 jump() 自己挂 hold 窗口，窗口到期后由 settle
  // 循环按帧接管尾部（旧实现为此挂了一枚 bottom-pinner），这里只需压住窗口化
  // 的早退：平滑滚动会扫过顶部，那些帧不该触发懒加载与 extraTop 塌缩。
  const bottomSuppressTimerRef = useRef<ReturnType<typeof setTimeout>>()
  const jumpToBottom = useCallback(() => {
    // eslint-disable-next-line react-hooks/immutability -- 同步置守卫，防动画中途的滚动事件触发塌缩
    suppressJumpScrollRef.current = true
    clearTimeout(bottomSuppressTimerRef.current)
    bottomSuppressTimerRef.current = setTimeout(() => {
      suppressJumpScrollRef.current = false
    }, 700)
    // 落地后必须继续钉住尾巴（review_20261006 中4）：引擎的 jump() 记下
    // holdUntil，动画期间的中间位置不算用户滚动，hold 到期后 settle 循环重新
    // 接管——旧的二次钉底 pinner（utils/bottom-pin）因此退役。
    follow.jump()
  }, [follow])
  // 「前往」待审批的那一条（2026-12-22，InputArea 上方的待办提示条）：转写里
  // 最后一个审批条滚到视口中央——已经完整可见时不动（用户正看着它）。滚上去
  // 意味着离开底部，先 release()，否则跟随引擎会把这次滚动当成抖动再拉回
  // 尾巴。没有审批条 = 等待回答（提问卡在转写末尾），走回到底部。
  const locatePending = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const areas = scroller.querySelectorAll<HTMLElement>('[data-approval-area]')
    const target = areas.length > 0 ? areas[areas.length - 1] : null
    if (!target) {
      jumpToBottom()
      return
    }
    const rect = target.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()
    const fullyVisible = rect.top >= box.top && rect.bottom <= box.bottom
    if (fullyVisible) return
    follow.release()
    target.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [follow, jumpToBottom])
  // 提问卡可见性门（2026-12-30，user「ask_user 在屏幕视区中时提示条不应出现」）：
  // 等待回答期间在转写滚动容器里盯住待答提问卡（data-ask-pending，与审批条的
  // data-approval-area 同一先例），卡片任一像素进入可视区即隐藏输入框上方的
  // 「有一个问题等你回答」——卡片就在眼前，条子是噪音；用户滚走再恢复。
  // 只门提示条：isAwaitingInput 对输入框的锁不受影响（答案必须走提问卡）。
  // 清门与「卡片缺席=视区外」都走 rAF 置位——effect 体内不直接 setState
  // （react-hooks/set-state-in-effect），IO 回调本就是异步置位。
  const isAwaitingInput = agentStatus.status === 'awaiting_user_input'
  // 提问不停车（2027-01-01）：纯 ask 挂起解锁输入框（并行回合），混合批
  // （ask + held 审批块）保持锁。判据 = 转录里有无 'pending' 态 tool_use 块：
  // ask 块穿 'queued'，held 块穿 'pending'——块状态即混合/纯ask 的单源区分。
  const parallelInputAllowed = useMemo(
    () => isAwaitingInput && !messages.some(m => m.contentBlocks.some(b => b.type === 'tool_use' && b.status === 'pending')),
    [isAwaitingInput, messages]
  )
  const [askPendingInView, setAskPendingInView] = useState(false)
  useEffect(() => {
    let raf = 0
    const clearGate = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => setAskPendingInView(false))
    }
    if (!isAwaitingInput) {
      clearGate()
      return () => cancelAnimationFrame(raf)
    }
    const scroller = scrollRef.current
    if (!scroller || typeof IntersectionObserver === 'undefined') return
    let io: IntersectionObserver | null = null
    let observed: HTMLElement | null = null
    const syncTarget = () => {
      const pendingAsk = scroller.querySelector<HTMLElement>('[data-ask-pending]')
      if (pendingAsk === observed) return
      io?.disconnect()
      io = null
      observed = pendingAsk
      if (!pendingAsk) {
        clearGate()
        return
      }
      io = new IntersectionObserver((entries) => setAskPendingInView(entries.some((e) => e.isIntersecting)), { root: scroller, threshold: 0 })
      io.observe(pendingAsk)
    }
    syncTarget()
    // 卡片节点可能晚于等待状态落 DOM、或因分组/恢复被重挂：DOM 变化时重新
    // 对位观察对象，否则旧节点摘除后门会永远停在 false（提示条反而常驻）。
    const mo = typeof MutationObserver === 'undefined' ? null : new MutationObserver(syncTarget)
    mo?.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-ask-pending'] })
    return () => {
      mo?.disconnect()
      io?.disconnect()
      cancelAnimationFrame(raf)
    }
  }, [isAwaitingInput, conversationId])
  // 计划模式条（2026-12-31，计划模式）：只读徽标常显（计划模式 + 有消息 +
  // 无覆盖层）；「按此计划执行」仅在回合落定（idle/completed 且不在请求中）
  // 且最后一条是 assistant 消息时出现——计划模式的产出是模型正文里的计划，
  // 没有可写的半截工具调用可续，批准后由宿主切回执行模式并续发。按钮点击
  // 期间自持 disabled（onApprovePlan 内部的落库+刷新是异步的），防双击。
  const [planApproving, setPlanApproving] = useState(false)
  const handleApprovePlan = useCallback(async () => {
    if (!onApprovePlan || planApproving) return
    setPlanApproving(true)
    try {
      await onApprovePlan()
    } finally {
      setPlanApproving(false)
    }
  }, [onApprovePlan, planApproving])
  const planApprovalBar = useMemo(() => {
    if (!planMode || hideComposer || !hasMessages) return null
    const lastMessage = messages[messages.length - 1]
    const settled = !isRequesting && (agentStatus.status === 'idle' || agentStatus.status === 'completed')
    const canApprove = settled && lastMessage?.role === 'assistant' && onApprovePlan !== undefined
    return (
      <div
        data-plan-approval=""
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 8,
          height: 26,
          padding: '0 10px 0 12px',
          borderRadius: 999,
          background: 'var(--pm-elevated)',
          border: '1px solid var(--pm-pop-border)',
          boxShadow: 'var(--pm-shadow-soft)',
          fontSize: 11,
          color: 'var(--pm-text-body)',
          ...TABULAR_NUMS,
        }}
      >
        <span data-plan-mode-badge="" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--pm-link)', flexShrink: 0 }} />
          {t('chatView.planMode.badge')}
        </span>
        {canApprove && (
          <button
            type="button"
            data-plan-approve=""
            disabled={planApproving}
            onClick={() => void handleApprovePlan()}
            style={{
              height: 20,
              padding: '0 8px',
              borderRadius: 999,
              border: '1px solid var(--pm-link)',
              background: 'var(--pm-link-bg)',
              color: 'var(--pm-link)',
              fontSize: 11,
              fontWeight: 600,
              cursor: planApproving ? 'default' : 'pointer',
              opacity: planApproving ? 0.55 : 1,
              fontFamily: 'inherit',
            }}
          >
            {t('chatView.planMode.approve')}
          </button>
        )}
      </div>
    )
  }, [
    planMode,
    hideComposer,
    hasMessages,
    messages,
    isRequesting,
    agentStatus.status,
    onApprovePlan,
    planApproving,
    handleApprovePlan,
    t,
  ])
  // topSlot 也是 InputArea 的 memo 入参，同样必须引用稳定：计划条与悬浮导
  // 航组合一个 slot——计划条/后台任务条**左对齐**（2026-11-08 用户裁定：居中
  // 与【回到底部】圆钮冲突），回到底部居中、步进对右侧，互不占位——
  // stripAbove 让位机制随之退役。条子包一层 flex-start 恢复收缩（直接放进
  // 块级 wrapper 会拉伸成通栏条）；按钮组自带与输入卡片同宽同心的卡框，
  // right:0 即卡片右缘。
  const navTopSlot = useMemo(
    () =>
      planStrip || awayFromBottom || hasBgTasks || hasIndexTasks || planApprovalBar ? (
        <div style={{ position: 'relative', width: '100%' }}>
          {/* 计划条左缘 = 输入卡左缘（2026-11-08 用户裁定「和消息输入区的
              左侧对齐」）：navTopSlot 槽横跨 Composer 根（floating 1000px），
              卡本身帽宽 COMPOSER_MAX_WIDTH=952 再居中——条子盒收到同一帽宽
              再 margin auto 居中，盒左缘即卡左缘（MessageNavControls 的卡框
              同一套数学）。 */}
          {planStrip && <div style={{ maxWidth: 952, margin: '0 auto', display: 'flex', justifyContent: 'flex-start' }}>{planStrip}</div>}
          {planApprovalBar && <div style={{ maxWidth: 952, margin: '0 auto', display: 'flex', justifyContent: 'flex-start' }}>{planApprovalBar}</div>}
          {/* 后台任务条（PLAN-background-tasks D）：行级变化自订阅 store、不进
              本 memo 的依赖——只有「有无任务」的翻面（hasBgTasks）才重建槽
              （槽必须在有任务时存在，否则条子随 null 一起消失）；「topSlot
              引用稳定」契约保住。conversationId 穿线取数键（会话作用域，
              2026-11-09 实锤「跨会话」），进依赖——只在换会话时重建一拍。 */}
          <BackgroundTasksStrip conversationId={conversationId} onOpenSubAgent={onOpenSubAgent} />
          <MessageNavControls
            visible={awayFromBottom}
            prompts={userPrompts}
            onJumpToBottom={jumpToBottom}
            onJumpPrompt={handleNavJump}
            newCount={newBelowCount}
          />
        </div>
      ) : null,
    [planStrip, planApprovalBar, awayFromBottom, hasBgTasks, hasIndexTasks, userPrompts, jumpToBottom, handleNavJump, conversationId, newBelowCount, onOpenSubAgent],
  )

  // Newly arrived segments play the entrance animation; hydration renders
  // settled (see the hook — conversationId resets it if a conversation ever
  // swaps under this still-mounted view).
  const freshSegKeys = useSegmentEntrance(allSegments, conversationId)

  // Per-turn deliverables (2026-09-19): rows derived from the FULL message
  // list, keyed on its identity — deliberately NOT on allSegments, which is
  // rebuilt per streamed token, so the per-turn derivation is not re-paid per
  // token. Placement comes from the segments instead (cheap index math), and
  // the card mounts at the turn's end: INSIDE the last message (above its
  // 对话工具条, via MessageGroup's aboveActions slot) when the turn closes on
  // assistant text, or as a sibling block after the last segment otherwise.
  const turnRows = useMemo(() => collectTurnDeliverables(messages, childDeliverables, { workspaceDir }), [messages, childDeliverables, workspaceDir])
  const turnPlacement = useMemo(() => segmentTurnPlacement(allSegments), [allSegments])

  // 回合级统计聚合（2026-11-21 user ruling「期望要回合级的聚合」）：每回合全部
  // LLM 请求的 Σtoken + 完成时间，按回合最后一条 assistant 消息 id 键控。与
  // turnRows 同一份键纪律（messages 身份，不是逐 token 重建的 allSegments）。
  // renderSegment 只把聚合递给回合最后一段（turnPlacement 的 lastSegmentOfTurn
  // 且非 live 轮），中间叙述段用 hideStats 撤掉统计行——重复的单请求值比没有
  // 更误导。liveTurn 在此提前（renderSegment 的 useMemo 依赖它）。
  const liveTurn = !routineEntryAllowed(agentStatus.status) ? turnPlacement.turnOf[turnPlacement.turnOf.length - 1] : undefined
  const turnStatsById = useMemo(() => collectTurnMessageStats(messages), [messages])

  // 存为任务 rides exactly one action row — the conversation's last settled
  // assistant message, and only while a turn is settled (routine-entry.ts).
  // `null` takes the prop away from every segment, so streaming/execution tails
  // and parked states simply render the rows they always did.
  const routineEntryIndex = useMemo(() => {
    if (!onExtractRoutine || !routineEntryAllowed(agentStatus.status)) return null
    return routineEntryTargetIndex(allSegments)
  }, [onExtractRoutine, agentStatus.status, allSegments])

  // Lazy-load one more page of older segments on scroll-up. The segment that was
  // topmost is used as a scroll anchor: after React prepends the older segments,
  // scrollTop is restored so the content doesn't visibly jump.
  const loadMore = useCallback(() => {
    if (loadMoreBusyRef.current) return
    const el = scrollRef.current
    if (!el) return
    if (windowTop <= 0) return
    const topSeg = renderedSegments[0]
    const anchorId =
      topSeg?.type === 'single' ? topSeg.msg.id.replace(/__\w+$/, '') : topSeg?.type === 'execution' ? topSeg.msgs[0]?.id?.replace(/__\w+$/, '') : undefined
    if (!anchorId) return
    const anchorEl = document.getElementById(`chat-msg-${anchorId}`)
    const anchorTop = anchorEl ? anchorEl.getBoundingClientRect().top : null

    loadMoreBusyRef.current = true
    setExtraTop((e) => Math.min(allSegments.length, e + PAGE_SIZE))

    // Double rAF: wait for React to commit the new segments before restoring scroll.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        loadMoreBusyRef.current = false
        const elAfter = scrollRef.current
        const anchorAfter = document.getElementById(`chat-msg-${anchorId}`)
        if (elAfter && anchorAfter && anchorTop !== null) {
          elAfter.scrollTop += anchorAfter.getBoundingClientRect().top - anchorTop
        }
      }),
    )
  }, [windowTop, renderedSegments, allSegments.length])

  // handleScroll is stable (deps: []) and reads the latest loadMore via this
  // ref; the effect keeps the ref in sync after every render. loadMore itself
  // decides whether older segments exist (windowTop > 0).
  useEffect(() => {
    loadMoreRef.current = loadMore
  })

  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null)
  // Stable ref for the plan-jump-done callback so the effect below never needs it
  // in deps (the parent's inline arrow would otherwise re-run the effect every render).
  const onPlanScrollHandledRef = useRef(onPlanScrollHandled)
  // eslint-disable-next-line react-hooks/refs -- latest-callback mirror for the jump effect below (see the comment above)
  onPlanScrollHandledRef.current = onPlanScrollHandled
  // Timers live in refs and are only cancelled on unmount, not on effect re-runs:
  // the parent clears planScrollToMsgId right after the jump (see below), which
  // re-runs this effect and would otherwise cancel the pending highlight clear.
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout>>()
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout>>()
  // Set while a jump's smooth scroll is animating so handleScroll doesn't
  // collapse the widened window mid-animation (see handleScroll).
  const suppressJumpScrollRef = useRef(false)
  useEffect(
    () => () => {
      clearTimeout(highlightTimerRef.current)
      clearTimeout(scrollTimerRef.current)
    },
    [],
  )

  // Map any message id to the chat-msg-* anchor of its segment. Execution
  // segments merge several assistant messages but expose only one DOM anchor
  // (msgs[0].id), so plan steps whose advance_plan lives deeper in a segment
  // must resolve to that anchor to be locatable. Keyed on `messages` (not
  // `allSegments`): streaming synthetic tail blocks are never jump targets, so
  // skipping rebuilds during 80ms streaming ticks avoids O(N) Map churn.
  const msgIdToAnchorRef = useRef(new Map<string, string>())
  useEffect(() => {
    const map = new Map<string, string>()
    for (const seg of allSegments) {
      if (seg.type === 'execution') {
        const anchor = seg.msgs[0].id.replace(/__\w+$/, '')
        for (const m of seg.msgs) map.set(m.id.replace(/__\w+$/, ''), anchor)
      } else if (seg.type === 'single') {
        const id = seg.msg.id.replace(/__\w+$/, '')
        map.set(id, id)
      }
    }
    msgIdToAnchorRef.current = map
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only committed `messages` changes create/move jump anchors
  }, [messages])

  // Unified scroll-to-message for both jump sources: the plan panel's node
  // click (parent-driven via planScrollToMsgId) and the message navigator's
  // stepper buttons (internal navJump). Either way: widen the windowed
  // transcript if the target isn't mounted, then smooth-scroll it to center;
  // the plan source additionally pulse-highlights the target (the stepper's
  // landing is its own feedback — no highlight, user 2026-10-04).
  //
  // Latest-value mirrors for the effect below: its deps are ONLY the two jump
  // requests. The old deps carried allSegments/windowTop/extraTop — each of
  // which changes per streamed token — so every token re-ran the effect,
  // clearing + re-arming the 100ms timer and re-setting the suppress guard:
  // a stepper click during streaming was deferred for as long as tokens kept
  // coming, and a landing that fired late yanked the viewport back after the
  // user had scrolled away (review_20261006 中2, the behavior face of P2-41).
  // The widen continuation re-checks via rAF instead of effect re-runs.
  const jumpSegsRef = useRef(allSegments)
  const jumpWindowTopRef = useRef(windowTop)
  const jumpExtraTopRef = useRef(extraTop)
  useEffect(() => {
    jumpSegsRef.current = allSegments
    jumpWindowTopRef.current = windowTop
    jumpExtraTopRef.current = extraTop
  })
  useEffect(() => {
    const isPlan = !!planScrollToMsgId
    const requested = planScrollToMsgId ?? navJump?.id
    if (!requested) return
    let disposed = false
    let raf = 0
    // attempt(widenRetries): mount check → widen → scroll, re-checked after the
    // widen's render commits. WIDEN_RETRIES is slack for the commit, not a poll:
    // one frame is the normal case (React commits before the next paint).
    const WIDEN_RETRIES = 20
    const attempt = (widenRetries: number): void => {
      if (disposed) return
      const segs = jumpSegsRef.current
      const winTop = jumpWindowTopRef.current
      const extra = jumpExtraTopRef.current
      // The map (and every DOM anchor) is keyed on the STRIPPED id; the
      // navigator hands over AgentMessage.id as-is, so strip before the
      // lookup — a suffixed prompt (staged flow) used to miss the map AND
      // the DOM, silently bailing the widen before it started.
      const targetId = msgIdToAnchorRef.current.get(requested.replace(/__\w+$/, '')) ?? requested
      // If the target segment is above the rendered window, widen it so the target's
      // anchor mounts; the retry below re-checks once the DOM catches up, then scrolls.
      const anchor = document.getElementById(`chat-msg-${targetId}`)
      if (!anchor) {
        const targetIdx = segs.findIndex((seg) => getSegmentAnchorId(seg) === targetId)
        if (targetIdx >= 0 && targetIdx < winTop) {
          setExtraTop(Math.max(extra, segs.length - PAGE_SIZE - targetIdx))
          if (widenRetries > 0) {
            raf = requestAnimationFrame(() => attempt(widenRetries - 1))
            return
          }
        }
        // Target segment isn't loaded and can't be widened to — stop retrying.
        if (isPlan) onPlanScrollHandledRef.current?.()
        else setNavJump(null)
        return
      }
      // 高亮脉冲只属于计划面板的节点跳转（用户裁定：步进定位到消息后不用
      // 高亮——落点本身已经是反馈）。设置与 2s 清除必须在同一个门里：上一版
      // 只门住了清除，nav 跳转仍会置高亮且永不清除。
      if (isPlan) {
        setHighlightedMsgId(targetId)
        highlightTimerRef.current = setTimeout(() => setHighlightedMsgId(null), 2000)
      }
      clearTimeout(scrollTimerRef.current)
      // Suppress near-bottom collapse while the smooth scroll runs. Must be set
      // synchronously (not in a timeout) so handleScroll never fires mid-scroll.
      // (attempt runs from the effect, outside render — no immutability gate here.)
      suppressJumpScrollRef.current = true
      scrollTimerRef.current = setTimeout(() => {
        document.getElementById(`chat-msg-${targetId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        // Let handleScroll resume normal near-bottom collapse / lazy-load once the
        // smooth scroll has settled, and clear the request so this effect stops
        // re-running on later message/window changes (lazy-load, new messages,
        // approval dialogs) — which previously yanked the viewport back to the step
        // after the user scrolled away and re-widened the window after it was
        // collapsed to the tail. Clearing also lets the same target be re-clicked
        // later to jump again.
        setTimeout(() => {
          suppressJumpScrollRef.current = false
        }, 700)
        if (isPlan) onPlanScrollHandledRef.current?.()
        else setNavJump(null)
      }, 100)
    }
    attempt(WIDEN_RETRIES)
    return () => {
      disposed = true
      cancelAnimationFrame(raf)
    }
  }, [planScrollToMsgId, navJump])

  // ── Render helpers ──

  const renderSegment = useCallback(
    (seg: Segment, index: number, aboveActions?: React.ReactNode) => {
      // 回合级统计的落点（2026-11-21 user ruling）：回合最后一段且回合已落定
      // （非 live 轮——运行中没有「完成时间」可言）才拿到聚合；同回合的其余
      // assistant 段 hideStats 撤行。execution 段的展开体 MessageGroup 恒
      // actions='none'，统计行本来就不渲染，两个 prop 对它是空操作。
      const isAssistantSingle = seg.type === 'single' && seg.msg.role === 'assistant'
      const segTurn = turnPlacement.turnOf[index]
      const turnSettled = segTurn !== liveTurn
      const isTurnFinal = turnPlacement.lastSegmentOfTurn[segTurn] === index
      const turnStats = isAssistantSingle && isTurnFinal && turnSettled ? turnStatsById.get(stripMessageIdSuffix(seg.msg.id)) : undefined
      return (
        <SegmentBlock
          seg={seg}
          nextSeg={allSegments[index + 1]}
          isLastSegment={index === allSegments.length - 1}
          highlightedMsgId={highlightedMsgId}
          isRequesting={isRequesting}
          awaitingApproval={agentStatus.status === 'awaiting_approval'}
          enter={freshSegKeys.has(getSegmentKey(seg))}
          turnStats={turnStats}
          hideStats={isAssistantSingle && !(isTurnFinal && turnSettled) ? true : undefined}
          onApproveTool={onApproveTool}
          onRejectTool={onRejectTool}
          onKillTool={onKillTool ?? onRejectTool}
          onPromoteTool={onPromoteTool}
          onRespondToTool={onRespondToTool}
          onSurfaceAction={onSurfaceAction}
          conversationId={conversationId}
          conversationTitle={conversationTitle}
          onOpenSubAgent={onOpenSubAgent}
          onExtractRoutine={routineEntryIndex === index ? onExtractRoutine : undefined}
          onResendUserMessage={handleResendUserMessage}
          onForkFromMessage={onForkFromMessage}
          aboveActions={aboveActions}
        />
      )
    },
    [
      highlightedMsgId,
      allSegments,
      isRequesting,
      agentStatus.status,
      freshSegKeys,
      turnPlacement,
      liveTurn,
      turnStatsById,
      onApproveTool,
      onRejectTool,
      onKillTool,
      onPromoteTool,
      onRespondToTool,
      onSurfaceAction,
      conversationId,
      conversationTitle,
      routineEntryIndex,
      onExtractRoutine,
      handleResendUserMessage,
      onForkFromMessage,
      onOpenSubAgent,
    ],
  )

  // ── Render ──

  // Welcome page only when the conversation is genuinely untouched — no turn in
  // flight (isRequesting covers queued + the ask-sent/echo-pending window) and
  // no failure to show (the welcome form has no error surface). While a
  // conversation switch is still loading its messages from the DB, skip the
  // welcome screen — falling through to the (empty) message view keeps the
  // layout stable so the loaded content replaces it without a visible flash.
  // 视图模式：仅对话优先保留这条整页 welcome 早退（它的 DOM 被探针钉死）；
  // 文件/浏览器优先下 welcome 走下面的布局返回，紧凑版由侧栏 chatSlot 的
  // ChatBody welcome 臂承接。
  if (isWelcomeForm && primary === 'chat') {
    return (
      <div
        style={{
          height: '100%',
          background: 'var(--pm-bg)',
          display: 'flex',
          flexDirection: 'column',
          // 卡片形态：外层让出 5px 窗口边距（border-box 防 100%+10 溢出），
          // 卡盒在下面的 wrapper 上。非卡片形态零改动。
          ...(card ? ({ padding: WORKBENCH_CARD_MARGIN, boxSizing: 'border-box' } as React.CSSProperties) : {}),
        }}
      >
        {/* 卡片形态的公共盒：圆角边框 + 裁切（沉浸对话卡同款，IMMERSIVE_CARD
            的镜像——那张表在 WorkspacePane，不跨文件共享样式对象）。 */}
        <div
          // 氛围背景住在这里——switcher 带 + welcome 列的公共父级（2026-12-18
          // user「切换按钮的背景还是纯色……应该是同一个大背景」）：整面
          // interior 一张连续的底，切换器不再坐在纯色带上。backgroundColor 与
          // backgroundImage 分开写——--pm-welcome-ambient 是逗号连接的渐变
          // 列表，恰是 background-image 的值；卡片形态的边框/圆角/裁切原样。
          style={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            backgroundColor: 'var(--pm-bg)',
            backgroundImage: 'var(--pm-welcome-ambient)',
            ...(card
              ? ({
                  boxSizing: 'border-box',
                  border: '1px solid var(--pm-separator-faint)',
                  borderRadius: IMMERSIVE_CARD_RADIUS,
                  overflow: 'hidden',
                } as React.CSSProperties)
              : {}),
          }}
        >
          {/* Task form switcher (M8.4-rev): 对话 / 项目, its own top band so
            short windows can never slide the content over it (it used to be
            absolutely pinned, and the centered logo overlapped it). Drives the
            same store the welcome page panels and handleRequest consume.
            Bottom padding stays SMALL: the switcher-to-logo breathing room is
            an elastic spacer inside WelcomeContent (flex-grow, capped), not a
            fixed band — a fixed 144px here sat outside the scroll region and
            squeezed the logo on short windows.
            Hidden in the project window (hideTaskSwitcher): the host already
            pinned the project, and the switcher would let a task escape into a
            chat-mode conversation outside it. */}
          {!hideTaskSwitcher && (
            <div data-welcome-switcher style={{ flexShrink: 0, display: 'flex', justifyContent: 'center', padding: '16px 0 8px' }}>
              <Segmented
                className="task-switch"
                size="large"
                value={taskMode}
                onChange={(v) => setTaskMode(v as NewTaskMode)}
                options={[
                  { label: t('welcome.modeChat'), value: 'chat' },
                  { label: t('welcome.modeProject'), value: 'project' },
                  { label: t('welcome.modeBrowser'), value: 'browser' },
                ]}
              />
            </div>
          )}

          {/* Welcome content: auto-margin centering that degrades to scrolling
            when the window is too short (alignItems:center would clip the top
            under the switcher instead). Same right inset as the transcript
            scroller — this edge is the window's native resize border too. */}
          {/* scrollbarGutter: 'stable'（2026-12-30）：滚动条宽度恒定保留，welcome
              内容列的中轴不随滚动条出现横跳；下方输入框包裹按同一保留量收宽
              （COLUMN_ALIGNED_WIDTH）——两列共轴，与 ChatBody 同刀同规。 */}
          <div
            data-welcome-region
            style={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', marginRight: CHAT_SCROLLER_EDGE_GAP, scrollbarGutter: 'stable' }}
          >
            {/* The compact draft surface (welcomeHint) fills the region itself —
              the host centers its own copy, and none of the welcome machinery
              (logo / greeting / suggestions / project cards) mounts. */}
            {welcomeHint ?? (
              <WelcomeContent
                onBrowserTaskStart={onBrowserTaskStart}
                greeting={greeting}
                hasApiKey={hasApiKey}
                animName={animName}
                conversations={conversations}
                onOpenConversation={onOpenConversation}
                onStarterSend={hasApiKey ? sendMessageAndPin : undefined}
              />
            )}
          </div>

          {/* 输入框可见性（2026-11-04 两形态裁定）：chat 恒显；project 仅在
              已选项目后出现（未选 = 输入框整块退场，卡片网格是唯一入口——
              同 browser 先例，条件渲染而非 display:none）；browser 恒隐。
              形态完全由 newTaskStore.projectId 派生，选中即挂载（focusToken
              含 projectId，自动聚焦），「更换」= setProjectId(null) 回形态一。
              手打文字活在 InputArea 的本地 state，卸载即失（刻意：一次性草稿
              通道已随「点一下即发送」退役，没有第二条路径可漂移）。灰钮拒发
              的旧路径只剩 dock 窄面（ChatBody welcome 臂，那里没有项目卡可
              点）。
              **未配置 API 密钥时整块退场**（2026-11-04 用户裁定「对话模式隐藏
              对话输入区」）：没有密钥，发送必然失败，输入框只是诱饵——位置
              由 WelcomeContent 的 ApiKeyGuide 卡接管；chat 与 project 两形态
              同门（选中项目的输入框同样发不出去），transcript 形态的输入框
              不受影响（历史会话仍可读、可改归档，配置后立刻可用）。 */}
          {hasApiKey && (taskMode === 'chat' || (taskMode === 'project' && !!newTaskProjectId)) && (
            <div
              ref={composerShakeRef}
              data-welcome-shake="composer"
              style={{ flexShrink: 0, padding: '0 24px 16px', maxWidth: 1048, margin: '0 auto', width: COLUMN_ALIGNED_WIDTH }}
            >
              <InputArea
                key={conversationId ?? 'new'}
                draftSlot={conversationId ?? 'new'}
                layout="inline"
                focusToken={welcomeFocusToken}
                gitProjectId={composerProjectId}
                workspaceDir={workspaceDir}
                conversationId={conversationId}
                onWorkspaceResolved={onWorkspaceResolved}
                sendAccentHue={composerProjectHue}
                staging={staging}
                isRequesting={isRequesting}
                isStreaming={isStreaming}
                steerPhase={steerPhase}
                isAwaitingApproval={agentStatus.status === 'awaiting_approval'}
                isAwaitingInput={agentStatus.status === 'awaiting_user_input'}
                parallelInputAllowed={parallelInputAllowed}
                pendingAskInView={askPendingInView}
                hasMessages={hasMessages}
                onSendMessage={sendMessageAndPin}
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
          )}
          <style>{`
          /* Task switcher: enlarged capsule (M8.4-rev) — !important beats antd's
             own item/thumb radii, which would otherwise square off the pill */
          .task-switch { padding: 4px; border-radius: 999px !important; }
          .task-switch .ant-segmented-item { border-radius: 999px !important; }
          .task-switch .ant-segmented-thumb { border-radius: 999px !important; }
          .task-switch .ant-segmented-item-label { padding: 8px 34px !important; font-size: 16px; font-weight: 600; }
          /* 浅色模式摘掉灰色胶囊轨道（user 2026-12-18）：welcome 底已是白+氛围
             光晕，灰轨道是块多余的色块。选中态靠白 thumb 自己立住——antd 默认
             thumb 阴影太淡，白对白会隐形，补 --pm-shadow-soft 让浮丸可读。
             暗色轨道保留（暗底上轨道是控件的识别色，user 未点名动它）。 */
          html:not([data-theme='dark']) .task-switch.ant-segmented { background: transparent !important; }
          html:not([data-theme='dark']) .task-switch .ant-segmented-thumb { box-shadow: var(--pm-shadow-soft) !important; }
        `}</style>
        </div>
      </div>
    )
  }

  // Chat view（视图模式布局返回：主卡按 primary 切换，dock 永在右侧）。
  // ChatBody 的两份宿主——chat-primary 在主卡、其余模式经 chatSlot 进
  // WorkbenchPane 的对话 tab。每次渲染只落一个宿主；换宿主重挂可接受
  // （状态在上方 hooks 与 store，滚动重置后 follow-tail 自动落底）。
  // 浏览器任务的静态开场（用户裁定 2026-11-04）：零消息的浏览器容器没有
  // 转录可读，侧栏对话 tab 本来是纯空白。只在「浏览器主视图 + 一句话都没说
  // + 没有回合在跑」时出现——它不是消息，不落库、不进上下文；用户一开口
  // （乐观消息即刻到）就让位给转录。建议 chip 直接发送（同日追加裁定）：空态
  // 上点建议就是要它跑起来，不再要求用户按第二下。没有 API 密钥时窄面挂的是
  // ApiKeyGuide、没有可发的地方 → 不传 onSend，chip 整组不渲染。
  const emptySlot =
    primary === 'browser' && !hasMessages && !isRequesting && !isStreaming && !isError ? (
      <BrowserTaskStarter conversationId={conversationId} onSend={hasApiKey ? sendMessageAndPin : undefined} />
    ) : undefined
  const chatBody = (
    <ChatBody
      // 浏览器主视图下 dock 对话 tab 不出 welcome 窄面（切换器不该出现在
      // 纯浏览视图里）；composer 照常——侧栏对话是浏览器任务的持续输入面
      // （三期修正裁定：去掉的是 welcome 页浏览器模式的自由输入框）。
      welcome={isWelcomeForm && primary !== 'browser'}
      narrow={primary !== 'chat'}
      emptySlot={emptySlot}
      scrollRef={scrollRef}
      onScroll={handleScroll}
      tail={follow}
      renderedSegments={renderedSegments}
      windowTop={windowTop}
      turnPlacement={turnPlacement}
      turnRows={turnRows}
      liveTurn={liveTurn}
      renderSegment={renderSegment}
      isRequesting={isRequesting}
      steerPhase={steerPhase}
      workspaceDir={workspaceDir}
      workspaceDangling={workspaceDangling}
      onWorkspaceResolved={onWorkspaceResolved}
      gitProjectId={composerProjectId}
      agentStatus={agentStatus}
      turnElapsedMs={turnElapsedMs}
      isError={isError}
      isRetrying={isRetrying}
      retryCountdown={retryCountdown}
      isAwaitingContinue={isAwaitingContinue}
      isAwaitingExtension={isAwaitingExtension}
      onClearError={onClearError}
      onRetryLast={onRetryLast}
      onStopExecution={onStopExecution}
      onResumeExecution={onResumeExecution}
      onExtendLoop={onExtendLoop}
      conversationId={conversationId}
      hideComposer={hideComposer}
      hasMessages={hasMessages}
      parallelInputAllowed={parallelInputAllowed}
      pendingAskInView={askPendingInView}
      navTopSlot={navTopSlot}
      onLocatePending={locatePending}
      onSendMessage={sendMessageAndPin}
      onSteer={onSteer}
      onCancel={onCancel}
      staging={staging}
      profiles={profiles}
      activeProfileId={activeProfileId}
      onSelectProfile={onSelectProfile}
      onManageModels={onManageModels}
      contextUsed={contextUsed}
      contextLength={contextLength}
      fitLine={fitLine}
      cacheHit={cacheHit}
      lastCompaction={lastCompaction}
      sendAccentHue={composerProjectHue}
      approvalMode={approvalMode}
      onChangeApprovalMode={onChangeApprovalMode}
      planMode={planMode}
      onChangePlanMode={onChangePlanMode}
      workMode={workMode}
      onChangeWorkMode={onChangeWorkMode}
      greeting={greeting}
      taskMode={taskMode}
      newTaskProjectId={newTaskProjectId}
      onTaskModeChange={setTaskMode}
      welcomeFocusToken={welcomeFocusToken}
      composerShakeRef={composerShakeRef}
      onSendBlocked={handleBlockedSend}
      hasApiKey={hasApiKey}
    />
  )

  return (
    <div
      ref={paneRootRef}
      className={reserveTween > 0 ? RESERVE_TWEEN_CLASS : undefined}
      style={{
        position: 'relative',
        height: '100%',
        background: 'var(--pm-bg)',
        // flex column：卡片形态的对话卡带 margin，块流的 margin 塌陷会把
        // 根自己推出容器（根无 padding/border 挡），flex 容器不塌陷。
        display: 'flex',
        flexDirection: 'column',
        // Reserve the workbench strip so chat content never flows under the
        // docked pane (PLAN-workbench W1: one width, one reserve — the old
        // browser+preview additive stack is gone). Transitions只有开合翻转的
        // 那一拍（reserveTween 类，模块头部同源）：与面板的平移滑入同频，
        // 对话列像左侧边栏一样平滑让位；其余时刻（拖拽 1:1、resize clamp、
        // 切会话换宽）瞬时。The reserve clamps the stored
        // width like the pane itself does: a persisted width larger than
        // today's chat area (window moved/shrunk, or the 2026-10-06 zoom era
        // 3× viewport drag) must not eat the whole column. 卡片形态再加一个
        // 卡边距：对话卡右缘 = 工作台卡左缘 − 列间 gap 5。
        paddingRight: workbenchOpen ? clampPaneWidth(workbenchWidth, chatAreaWidth) + (card ? WORKBENCH_CARD_MARGIN : 0) : 0,
      }}
    >
      {/* 卡片形态（2026-11-03 主窗裁定，参考沉浸卡片语言）：对话列收进一张
          圆角卡——boxSizing border-box（沉浸卡的 lesson：clamp 数学不被 +2
          打破）、裁切防内容溢出圆角。scroller 与浮动 Composer（absolute，
          锚自己的 relative wrapper）都搬进卡内，Composer 底缘即卡内容盒底。
          非卡片形态（项目沉浸窗口——它的三列卡在 ProjectExplorer，以及测试
          宿主）结构同形、零额外样式。 */}
      <div
        style={
          card
            ? {
                flex: 1,
                minHeight: 0,
                minWidth: 0,
                margin: WORKBENCH_CARD_MARGIN,
                display: 'flex',
                flexDirection: 'column',
                boxSizing: 'border-box',
                background: 'var(--pm-bg)',
                border: '1px solid var(--pm-separator-faint)',
                borderRadius: IMMERSIVE_CARD_RADIUS,
                overflow: 'hidden',
              }
            : { flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }
        }
      >
        {/* 主卡内容按视图模式切换：chat = 对话列（ChatBody，与抽取前逐字节
          同构）；files = 目录树+预览（WorkspacePane 工作台形态拉宽，自带
          DRAFT key 兜底）；browser = 浏览器 chrome 整卡（webview host 按实测
          slot 叠在 chrome 以下）。 */}
        {primary === 'chat' ? (
          chatBody
        ) : primary === 'files' ? (
          <React.Suspense fallback={null}>
            <WorkspacePane conversationId={conversationId} />
          </React.Suspense>
        ) : primary === 'browser' ? (
          <React.Suspense fallback={null}>
            <BrowserPaneChrome pane={browserPane} onAction={browserPaneBinding.action} />
          </React.Suspense>
        ) : null}
      </div>

      {/* The workbench pane rides at ROOT level — a sibling of the card, not
          inside it: it carries its own card box in the card form, and the
          non-card host (the project immersive window) keeps the flush dock. */}
      {!hideWorkbench && (
        <WorkbenchPane
          conversationId={conversationId}
          chatAreaWidth={browserPaneBinding.chatAreaWidth}
          card={card}
          plan={plan ?? null}
          onPlanJump={onPlanJump}
          onOpenPlanNode={onOpenPlanNode}
          canOpenNode={canOpenNode}
          onOpenNodeReport={onOpenNodeReport}
          highlightPlanNodeId={highlightPlanNodeId}
          browserPane={browserPane}
          onBrowserAction={browserPaneBinding.action}
          onBrowserWidth={(w) => browserPaneBinding.pushWidth(w, browserPaneBinding.chatAreaWidth)}
          chatSlot={primary !== 'chat' ? chatBody : undefined}
        />
      )}
    </div>
  )
}

export default ChatView
