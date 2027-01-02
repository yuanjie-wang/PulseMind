import React, { useState, useRef, useEffect } from 'react'
import { XMarkdown } from '@ant-design/x-markdown'
import { useLatexConfig } from './lazy-latex'
import {
  CopyOutlined,
  CheckOutlined,
  BookOutlined,
  BookFilled,
  DownloadOutlined,
  RightOutlined,
  DownOutlined,
  ArrowDownOutlined,
  ArrowUpOutlined,
  HourglassOutlined,
  CloseOutlined,
  AimOutlined,
  EyeOutlined,
  ScheduleOutlined,
  EllipsisOutlined,
  LoadingOutlined,
  ReloadOutlined,
  BranchesOutlined,
  ApartmentOutlined,
  BellOutlined
} from '@ant-design/icons'
import { Dropdown, Tooltip } from 'antd'
import type { MenuProps } from 'antd'

import { useTranslation } from '../../i18n/useTranslation'
import { notify, notifyFailure } from '../../utils/notify'
import { PRESS_CLASS, PRESS_ROW_CLASS } from '../common/press'
import { useAnimatedNumber } from '../../hooks/useAnimatedNumber'
import { isBackgroundNoticeText, backgroundNoticeBody } from '../../../../shared/background-notice'
import { parseCommandInvocation } from '../../../../shared/chat-commands'
import { describeSentAtText, describeSentAt, describeSentAtTitle, type SentAt } from '../../utils/relative-time'
import { cacheHitRate, formatDurationHms, formatTokenCount } from '../../../../shared/ui/message-stats'
import type { TurnMessageStats } from '../../../../shared/agent-session/message-stats'
import type { AgentMessage, TextBlock, ToolUseBlock, ToolResultBlock, ThinkingBlock, ImageBlock } from '../../types/agent'
import CommandCard, { AskUserBatchCard } from '../terminal/CommandCard'
import { ApprovalArea } from './ApprovalArea'
import { toolDetailSummary, toolDisplayName, subAgentSessionTitle } from './tool-summary'
import { CodeBlock } from './CodeBlock'
import { LocalImage } from './LocalImage'
import { MARKDOWN_TASK_LIST_COMPONENTS } from './MarkdownTaskList'
import { localFileUrl } from '../../../../shared/preview/local-file-url'
import { stripImageFileRefs } from '../../../../shared/image-refs'
import { AssistantMarkdown } from './assistant-markdown'
import { ThinkingBlockView, ThinkingRedactedRow } from './ThinkingBlockView'
import { FileRefChip } from './FileRefChip'
import { openInPreviewPane } from '../../stores/previewPaneStore'
import { useBackgroundTasksStore } from '../../stores/backgroundTasksStore'
import { enqueueCompileForFile } from '../knowledge/compile-queue'
import { createKnowledgeSaveAction } from './knowledge-save'
import { stripMessageIdSuffix } from './message-segments'
import { useMarkdownThemeClass } from '../../theme/mode'
import { CODE_FONT } from '../../theme/tokens'
import { MESSAGE_CARD_INSET_X, MESSAGE_PROSE_MAX_WIDTH } from '../../../../shared/ui/layout-widths'
import { CollapseBody, POP_ANIM, SHAKE_ANIM } from './motion'
import { hoverCardStyles } from '../common/hover-card'
import { UserMessageClamp } from './UserMessageClamp'
import { SurfaceCard, type SurfaceActionPayload } from './surfaces/SurfaceCard'
import { isSurfaceDescriptor } from '../../../../shared/ui-surface/validate'

// --- Bubble styles ---

const userBubbleStyle: React.CSSProperties = {
  background: 'var(--pm-sunk)',
  color: 'var(--pm-ink)',
  borderRadius: 12,
  padding: '8px 14px',
  maxWidth: '70%',
  fontSize: 14,
  lineHeight: 1.6,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word'
}

const assistantBubbleStyle: React.CSSProperties = {
  borderRadius: 12,
  // No vertical padding (user ruling 2026-10-25): this wrapper sometimes holds
  // a whole multi-tool_use slice, sometimes a single thinking row — its own
  // padding stacked onto the rows' margins and made the spacing uneven. The
  // rows carry exactly their own margins now.
  padding: 0,
  width: '100%',
  fontSize: 14,
  lineHeight: 1.6
}

/** 用户气泡悬停工具条 (2026-11-05): 复制 / 重发 glyph buttons — the assistant
 *  row's recipe one size down, so a bubble does not carry a second full-height
 *  action row. Reveal and opacity live in the global `.pm-user-tools` rules
 *  (src/renderer/index.html), not here. */
// 回合统计 count-up（手感批次 B）：数字从 0 短滚到终值。hook 放独立小组件
// 而非 MessageGroup 体内——组件体在统计渲染之前有早退 return，hooks 规则
// 不允许条件调用（lint rules-of-hooks 抓过）；小组件的生命周期自成一体。
// since = 回合完成时刻：历史水合（>15s）直显不动画（useAnimatedNumber 契约）。
function TweenedTokenStat({ value, since }: { value: number; since?: string }): React.ReactElement {
  const shown = useAnimatedNumber(value, { since })
  return <>{formatTokenCount(Math.round(shown))}</>
}

const userToolBtnStyle: React.CSSProperties = {
  background: 'transparent',
  border: 'none',
  cursor: 'pointer',
  color: 'var(--pm-text-faint)',
  fontSize: 13,
  padding: '2px 6px',
  borderRadius: 6,
  lineHeight: 1,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  transition: 'color 0.2s, background 0.15s'
}

/** User-bubble markdown config. The bubble's `whiteSpace: pre-wrap` inherits into
 *  the markdown tree, and the x-markdown Parser emits \n between block elements
 *  (inside <ul>, around <blockquote>…), which pre-wrap renders as a phantom blank
 *  line each (a 3-item list measured 198px vs 110px under normal). The md wrapper
 *  resets to `normal` and `breaks` re-encodes the newlines the user actually typed
 *  as <br>, so soft breaks keep rendering as line breaks while the parser's own
 *  block separators collapse away. */
const USER_MD_BASE: NonNullable<React.ComponentProps<typeof XMarkdown>['config']> = { breaks: true }
const USER_MD_COMPONENTS = { code: CodeBlock, img: LocalImage, ...MARKDOWN_TASK_LIST_COMPONENTS }
const FLEX_COL: React.CSSProperties = { display: 'flex', flexDirection: 'column' }

function UserMarkdownText({ text }: { text: string }): React.ReactElement {
  const config = useLatexConfig(text, USER_MD_BASE)
  return (
    <FileRefChip
      text={text}
      xmarkdownStyle={FLEX_COL}
      config={USER_MD_BASE}
      textRenderer={(t) => <XMarkdown content={t} style={FLEX_COL} components={USER_MD_COMPONENTS} config={config} />}
    />
  )
}

/** A custom slash-command turn shows the invocation the user typed
 *  (`/review src/a.ts`), while the expanded prompt template stays in the
 *  block's `text` for the model only. */
function CommandInvocationText({ invocation }: { invocation: string }): React.ReactElement {
  const { name, args } = parseCommandInvocation(invocation)
  return (
    <div
      data-command-invocation=""
      style={{
        display: 'flex',
        alignItems: 'baseline',
        flexWrap: 'wrap',
        gap: 8,
        fontFamily: CODE_FONT,
        fontSize: 13,
        lineHeight: 1.5,
        whiteSpace: 'normal',
      }}
    >
      <span style={{ color: 'var(--pm-ink)', fontWeight: 600 }}>{name}</span>
      {args && (
        <span style={{ color: 'var(--pm-text-muted)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {args}
        </span>
      )}
    </div>
  )
}

// --- Helpers ---

function hasDisplayableContent(msg: AgentMessage): boolean {
  return msg.contentBlocks.some(
    (b) => b.type === 'text' || b.type === 'tool_use' || b.type === 'thinking' || b.type === 'redacted_thinking' || b.type === 'image' || (b.type === 'tool_result' && b.imageData)
  )
}

// 耗时 / Token / cache-hit 的措辞真源在 shared/ui/message-stats.ts（review
// 20261103 中6：面板私有副本漏掉 2026-11-01 的 min/k 档，同一条消息两侧
// 显示漂移）。消费点已改顶部 import，禁止再落本地实现。

// ── Collapsible tool_use block ────────────────────────────────────────

function CollapsibleToolBlock({
  block,
  conversationId,
  onApproveTool,
  onRejectTool,
  onKillTool,
  onPromoteTool,
  onRespondToTool,
  onSurfaceAction,
  onOpenSubAgent,
  completedFromResult = false,
  receiving = false,
  awaitingApproval = true
}: {
  block: ToolUseBlock
  /** Owning conversation — looks up the live background ledger row for a
   *  background spawn_agent call so the card keeps a running indicator/stop
   *  action until the ledger settles (same lifecycle as exec's backgroundPid). */
  conversationId?: string
  onApproveTool?: (toolUseId: string, alwaysAllow?: boolean) => void
  onRejectTool?: (toolUseId: string) => void
  onKillTool?: (toolUseId: string) => void
  /** 运行中「转入后台」(PLAN-background-tasks A): only meaningful for a live
   *  foreground exec — the host decides availability, the card renders the
   *  button beside 终止 when the handler is present and the block is running. */
  onPromoteTool?: (toolUseId: string) => void
  onRespondToTool?: (toolUseId: string, response: string) => void
  /** PLAN-ui-surfaces: the host's structured-action send channel (main chat
   *  only). Absent (nested transcripts) ⇒ the card's 回传 buttons hide. */
  onSurfaceAction?: (payload: SurfaceActionPayload) => void
  /** Open a spawn card's sub-conversation in the host's session view. Absent
   *  means the host has no drill-in (a nested transcript), so no icon shows. */
  onOpenSubAgent?: (subConvId: string, title: string) => void
  completedFromResult?: boolean
  receiving?: boolean
  /** The engine is parked on its held calls (`agentStatus: 'awaiting_approval'`).
   *  Defaults to true so a caller that predates this prop keeps the old rule —
   *  a pending call carrying approve handlers is one the user must answer. */
  awaitingApproval?: boolean
}): React.ReactElement {
  const { t } = useTranslation()
  // PLAN-ui-surfaces: a valid descriptor swaps the card body for the native
  // surface (invalid → null → plain output view). ui only lands at result
  // time, so streaming/needs-action states can never carry one — but the
  // needsAction guard stays as belt-and-braces.
  const surface = block.ui && isSurfaceDescriptor(block.ui) ? block.ui : null
  // The detail half only — the bold span beside it already names the verb, and
  // `toolBlockSummary` would print it a second time (「运行命令  运行命令 · …」).
  const summary = toolDetailSummary(block)
  // A call the ladder is holding: `pending` *and* the engine parked on it. The
  // parked half matters — a tool still being generated is 'pending' too, and it
  // has nothing to approve yet.
  const needsAction = block.status === 'pending' && !!onApproveTool && awaitingApproval
  // SurfaceDescriptor 结果也收在工具行里：展开 execution_segment 后先看到
  // 各工具行，用户点开对应行才渲染表格卡（user 2027-01-02：展开
  // execution_segment 后 SurfaceDescriptor 表格不用自动展开）。仅 ask_user
  // 默认展开。
  const [collapsed, setCollapsed] = useState(block.name !== 'ask_user')

  // Status-settlement feedback: the header glyph pops when a LIVE call completes
  // and shakes when one fails/rejected. A history load mounts the glyph already
  // settled — the effect only fires on a status CHANGE after mount, so opening
  // an old conversation never replays the pop.
  const [settleFx, setSettleFx] = useState<'pop' | 'shake' | null>(null)
  const prevStatusRef = useRef(block.status)
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = block.status
    if (prev === block.status) return
    const failed = block.status === 'rejected' || (block.status === 'completed' && block.exitCode !== undefined && block.exitCode !== 0)
    setSettleFx(block.status === 'completed' && !failed ? 'pop' : failed ? 'shake' : null)
  }, [block.status, block.exitCode])

  // File preview button (PLAN-preview-pane): completed write/edit calls with
  // a file path open the file in the chat's right preview pane.
  const inputFilePath = typeof block.input?.file_path === 'string' ? (block.input.file_path as string) : ''
  const toolSucceeded = (block.status === 'completed' || (block.status === undefined && completedFromResult)) && block.exitCode === undefined
  const previewableFile = (block.name === 'write' || block.name === 'edit') && inputFilePath && toolSucceeded ? inputFilePath : null

  // ── Sub-agent session link ──
  // The link is a wire field (ToolUseBlock.subConvId): spawn_agent runs in the
  // main-hosted engine, so the card holds an ID and nothing else. The session
  // itself is rendered by components/subagent/SubAgentSessionView — the same
  // chat/TranscriptView the main conversation uses — so the card only hands the
  // ID up; it deliberately reads no transcript of its own. That is what the
  // hand-rolled preview Modal here used to do (a second, worse message
  // renderer), and it never could go deeper than one level: a sub-conversation
  // is read back from the DB without the wire fields, so a nested spawn card
  // has no subConvId to offer.
  const subConvId = block.subConvId
  const canOpenSession = block.name === 'spawn_agent' && !!subConvId && !!onOpenSubAgent
  // Live background spawn_agent marker (M3 visualization): the tool card
  // settles 'completed' the moment the background envelope returns, so
  // liveness comes from the session's live ledger snapshot (agentsByConversation)
  // matched by subConvId. When the ledger removes the row the marker drops and
  // the ordinary success face returns.
  const liveBackgroundAgentTask = useBackgroundTasksStore((s) => {
    if (!conversationId || block.name !== 'spawn_agent' || !block.subConvId) return undefined
    return s.agentsByConversation[conversationId]?.find(
      (t) => t.subConversationId === block.subConvId && (t.status === 'queued' || t.status === 'running'),
    )
  })
  const backgroundAgent = liveBackgroundAgentTask
    ? {
        status: liveBackgroundAgentTask.status,
        progress: typeof liveBackgroundAgentTask.result?.progress === 'string'
          ? liveBackgroundAgentTask.result.progress
          : undefined,
      }
    : undefined

  return (
    // 单侧下边距（间距不均，user 2027-01-01）：'2px 0' 的上下边距在折叠行为上
    // 分裂——同一执行组内的多工具行是普通块级兄弟，2px+2px 塌缩成 2px；跨
    // MessageGroup 边界（__think / __exec 切片各自己的 flex 根）时边距被 flex
    // 容器扣住不塌缩，2+2=4px。单工具回合看不出差别，一带并行工具批中缝就窄
    // 一截。只保留下边距后两种容器都给出恒定 4px。
    <div style={{ marginBottom: 4 }}>
      {/* Collapsible header bar */}
      <div
        data-tool-head={block.id}
        className={PRESS_ROW_CLASS}
        onClick={() => setCollapsed(!collapsed)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '3px 10px',
          lineHeight: 1.4,
          // No grey chip (2026-10-25, with the thinking unification): the head
          // is a plain row; only a HELD call paints its warn tint, hover is
          // the one-step fill.
          background: needsAction ? 'var(--pm-warn-bg)' : 'transparent',
          borderRadius: 6,
          cursor: 'pointer',
          fontSize: 13,
          color: 'var(--pm-text-body)',
          userSelect: 'none',
          border: needsAction ? '1px solid var(--pm-warn-border)' : '1px solid transparent',
          transition: 'background 0.15s'
        }}
        onMouseEnter={(e) => { e.currentTarget.style.background = needsAction ? 'var(--pm-warn-bg-hover)' : 'var(--pm-fill-hover)' }}
        onMouseLeave={(e) => { e.currentTarget.style.background = needsAction ? 'var(--pm-warn-bg)' : 'transparent' }}
      >
        {/* Status indicator. Glyph ladder (user 2026-09-30): hourglass = not
            yet executing ('pending' — generating or held — and 'queued'),
            spinner = actually executing, check/close = settled. The pair is
            the terminal family's own status
            palette (#4ec9b0 / #f44747, CommandCard's skin) and stays literal on
            purpose — that family is dark in both modes and is not part of the
            theme migration; both values already read on a light or dark fill. */}
        <span
          style={{
            fontSize: 14,
            lineHeight: 1,
            flexShrink: 0,
            width: 18,
            textAlign: 'center',
            animation: settleFx === 'pop' ? POP_ANIM : settleFx === 'shake' ? SHAKE_ANIM : undefined
          }}
        >
          {backgroundAgent ? <LoadingOutlined spin style={{ color: 'var(--pm-link)' }} /> : block.status === undefined && completedFromResult ? <CheckOutlined style={{color:'#4ec9b0'}} /> : block.status === undefined ? <ArrowDownOutlined style={{color:'var(--pm-text-muted)'}} /> : block.status === 'running' ? <LoadingOutlined spin /> : block.status === 'completed' ? (block.exitCode === 0 ? <CheckOutlined style={{color:'#4ec9b0'}} /> : <CloseOutlined style={{color:'#f44747'}} />) : block.status === 'rejected' ? <CloseOutlined style={{color:'#f44747'}} /> : <HourglassOutlined />}
        </span>
        {/* Tool name — the human verb (PLAN-tool-ux T1); the object stays in the detail half */}
        <span style={{ fontWeight: 600, color: 'var(--pm-text-strong)', flexShrink: 0, fontSize: 12 }}>{toolDisplayName(block.name, t)}</span>
        {/* Detail (object / k=v) — no label, the bold span carries it */}
        {summary && (
          <span style={{
            color: 'var(--pm-text-muted)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
            fontSize: 12
          }}>
            {summary}
          </span>
        )}
        {/* Live background sub-agent indicator — the collapsed header keeps
            saying it is running after the spawn envelope settled. */}
        {backgroundAgent && (
          <span style={{ color: 'var(--pm-link)', fontSize: 11, flexShrink: 0, fontWeight: 500 }}>
            {t('commandCard.backgroundAgentRunning')}
          </span>
        )}
        {/* Action hint for pending tools */}
        {needsAction && (
          <span style={{ color: 'var(--pm-warn)', fontSize: 11, flexShrink: 0, fontWeight: 500 }}>
            {t('commandCard.awaitingApproval')}
          </span>
        )}
        {/* Receiving hint for streaming tool blocks */}
        {block.status === undefined && !completedFromResult && (
          <span style={{ color: 'var(--pm-text-muted)', fontSize: 11, flexShrink: 0, fontWeight: 500 }}>
            {receiving ? t('messageGroup.generating') : t('messageGroup.statusUnknown')}
          </span>
        )}
        {/* File preview button */}
        {previewableFile && (
          <span
            className={PRESS_CLASS}
            onClick={(e) => {
              e.stopPropagation()
              openInPreviewPane(previewableFile)
            }}
            style={{ flexShrink: 0, lineHeight: 1, cursor: 'pointer' }}
          >
            <EyeOutlined style={{ color: 'var(--pm-text-quiet)', fontSize: 14 }} title={t('messageGroup.previewFile')} />
          </span>
        )}
        {/* Sub-agent session link — hands the ID to the host, which opens the
            one session view. Never a second transcript renderer here. */}
        {canOpenSession && (
          <span
            className={PRESS_CLASS}
            data-open-subagent={subConvId}
            onClick={(e) => {
              e.stopPropagation()
              onOpenSubAgent!(subConvId!, subAgentSessionTitle(block))
            }}
            style={{ flexShrink: 0, lineHeight: 1, cursor: 'pointer' }}
          >
            <EyeOutlined style={{ color: 'var(--pm-text-quiet)', fontSize: 14 }} title={t('messageGroup.viewSubagent')} />
          </span>
        )}
        {/* Expand/collapse icon */}
        <span style={{ color: 'var(--pm-text-faint)', fontSize: 11, flexShrink: 0 }}>
          {collapsed ? <RightOutlined /> : <DownOutlined />}
        </span>
      </div>

      {/* The decision, below the collapsed header: 运行/跳过 for a held call without
          opening the card (which is where they otherwise live, one layer down).
          While the card is open it carries them itself, so the two never stack. */}
      {collapsed && needsAction && onRejectTool && (
        <ApprovalArea
          blocks={[block]}
          onApproveTool={onApproveTool}
          onRejectTool={onRejectTool}
        />
      )}

      {/* Full CommandCard when expanded. A read-only host (the sub-agent session
          view, the expert editor's preview) passes no approve/kill handlers, so
          the card renders without its action buttons. The body grows open
          through CollapseBody (@starting-style, see motion.tsx); closing is the
          plain unmount it always was. */}
      <CollapseBody open={!collapsed}>
        {surface && !needsAction ? (
          // PLAN-ui-surfaces: the native card replaces the terminal body — the
          // header above (glyph / name / summary) stays exactly as it was.
          // 等宽三卡（2026-12-31，user「ask user、ui卡片、html卡片，三者要等宽，
          // 都要居中」）：工具块内的 ui 卡与 ask 卡（askCardStyle）、正文
          // ```ui / HTML 卡（pm-chat-prose 的水平 padding）同一档内收
          // （MESSAGE_CARD_INSET_X）；内收落在宿主而不是 SurfaceCard 本体——
          // 围栏路径复用同一张卡，卡上再加边距会叠成两层。
          <div style={{ margin: `0 ${MESSAGE_CARD_INSET_X}px` }}>
            <SurfaceCard descriptor={surface} onSurfaceAction={onSurfaceAction} />
          </div>
        ) : needsAction && onRejectTool ? (
          <CommandCard
            block={block}
            onApprove={() => onApproveTool(block.id)}
            onReject={() => onRejectTool(block.id)}
            onToolResponse={onRespondToTool}
          />
        ) : (block.status === 'running' || block.backgroundPid != null || !!backgroundAgent) && onKillTool ? (
          // A background block carries its own kill: killTool routes
          // backgroundPid blocks through execKill (P0-3), and background
          // spawn_agent blocks through cancelBackgroundTask — that is why the
          // button survives past 'completed'.
          <CommandCard
            block={block}
            backgroundAgent={backgroundAgent}
            onKill={() => onKillTool(block.id)}
            onPromote={block.status === 'running' && block.backgroundPid == null && onPromoteTool ? () => onPromoteTool(block.id) : undefined}
            onToolResponse={onRespondToTool}
          />
        ) : (
          <CommandCard block={block} backgroundAgent={backgroundAgent} />
        )}
      </CollapseBody>

    </div>
  )
}

// --- Component ---

/** Which buttons the assistant action row offers. 'viewOnly' is for transcripts
 *  whose messages are not stored: the knowledge entry and fork/routine entries
 *  need a persisted conversation/message id, so they have nothing to write to.
 *  Copy, download and the token/time stats work on the message itself. */
export type MessageActions = 'full' | 'viewOnly' | 'none'

export const MessageGroup = React.memo(function MessageGroup({
  msg,
  actions = 'full',
  aboveActions,
  turnStats,
  hideStats,
  onApproveTool,
  onRejectTool,
  onRespondToTool,
  onSurfaceAction,
  onKillTool,
  onPromoteTool,
  conversationId,
  conversationTitle,
  onOpenSubAgent,
  onExtractRoutine,
  onResendUserMessage,
  onForkFromMessage,
  awaitingApproval = true,
  live
}: {
  msg: AgentMessage
  actions?: MessageActions
  /** A node rendered between the bubble and the action toolbar — the turn
   *  deliverables card mounts here (2026-09-19), so a turn that ends with text
   *  shows 「本轮产物」 ABOVE its 对话工具条. Optional; a host passing nothing
   *  renders exactly as before. */
  aboveActions?: React.ReactNode
  /** 回合级统计聚合（2026-11-21 user ruling「期望要回合级的聚合」）：本回合全部
   *  LLM 请求的 Σtoken 与完成时间，挂在回合最后一条 assistant 段上。缺省（无
   *  回合结构的宿主：tool studio / 表单助手转录）回落为本消息自己的值——单请求
   *  轮里两者相等，语义不变。 */
  turnStats?: TurnMessageStats
  /** 撤掉统计行（回合中间的叙述段）：聚合只出现在回合最后一段，中间段各自再
   *  显示一次单请求值就是重复计数。缺省 false（不感知回合的宿主照旧显示）。 */
  hideStats?: boolean
  onApproveTool: (toolUseId: string, alwaysAllow?: boolean) => void
  onRejectTool: (toolUseId: string) => void
  onRespondToTool?: (toolUseId: string, response: string) => void
  /** PLAN-ui-surfaces: the structured-card send channel. Only the main chat
   *  host passes it; nested transcripts render 回传-less cards, as before. */
  onSurfaceAction?: (payload: SurfaceActionPayload) => void
  onKillTool: (toolUseId: string) => void
  /** 运行中「转入后台」(PLAN-background-tasks A). Optional: hosts without the
   *  handler (popout, previews) render the card without the button. */
  onPromoteTool?: (toolUseId: string) => void
  conversationId?: string
  conversationTitle?: string
  /** Open a spawn_agent card's sub-conversation in the host's session view
   *  (`components/subagent/SubAgentSessionView`). Optional: a host with no
   *  drill-in renders the card without the icon, exactly as before. */
  onOpenSubAgent?: (subConvId: string, title: string) => void
  /** 存为任务: distill this conversation into a routine draft and open the
   *  routine editor with it. Conversation-scoped, so only the chat's LAST
   *  action row carries it (ChatView's routine-entry gating). Optional: hosts
   *  without the entry — the sub-agent preview, the extension panel's mirror —
   *  render the row without the button, exactly as before. */
  onExtractRoutine?: () => void | Promise<void>
  /** 重发 (2026-11-05): re-send this user message's text as a NEW turn. The
   *  bubble's hover toolbar renders the button only when a host hands a send
   *  channel down (ChatView — and PopoutApp/embedded chats through it); the
   *  sub-agent preview, the expert editor and tool studio render 复制 alone,
   *  exactly as before. Lightweight by design: the transcript is never touched,
   *  so this APPENDS a turn rather than rewinding one. A true rewind would need
   *  an engine primitive — session-manager's whitelist only offers
   *  retryLastTurn, which covers the last turn alone. */
  onResendUserMessage?: (text: string, images?: string[]) => void
  /** 从此分叉（2026-12-13）：把这条消息（含）之前的转写复制成一条新会话并切
   *  过去。用户气泡悬停工具条与末段 assistant 的 ⋯ 菜单各挂一个入口；只有
   *  ChatView（及其宿主）传这个 prop，其它宿主按旧样渲染。 */
  onForkFromMessage?: (messageId: string, opts?: { newWorktree?: boolean }) => void
  /** 流式尾段 (2026-11-13, step 2): the round is still streaming this text, so
   *  the block body renders through AssistantMarkdown's live path. The point of
   *  routing the tail through THIS component instead of giving it its own
   *  streaming view is that the landed paragraph mounts the identical tree —
   *  `live` going undefined is a props change, not a type change. Optional:
   *  every settled render passes nothing and behaves exactly as before. */
  live?: { toolsStarted?: boolean }
  /** The engine is parked awaiting approval (see CollapsibleToolBlock). */
  awaitingApproval?: boolean
}): React.ReactElement | null {
  const [favorited, setFavorited] = useState(msg.favorited ?? false)
  const [copied, setCopied] = useState(false)
  // Pop flag for the favorite glyph a user action turns "on". Hydration can
  // mount the message already favorited — the flag, not the state, decides
  // whether the glyph pops, so opening an old conversation doesn't replay a
  // burst of pops; only a click does.
  const [favoritedPop, setFavoritedPop] = useState(false)
  // One-way knowledge entry (PLAN-settings-restructure P2): the save is not
  // reversible from here — delete only via the Knowledge Center. A visible
  // failure must allow a retry, so the saved state is only flipped after the
  // backend resolves (an in-flight save is latched against double clicks).
  const [savingFavorite, setSavingFavorite] = useState(false)
  const favoriteLatch = useRef({ pending: false, saved: false })
  // 存为任务's latch — up with the other hooks, above the early return:
  // a streaming message can gain displayable content mid-flight, and a hook
  // below that gate would change the hook count between renders.
  const [extractingRoutine, setExtractingRoutine] = useState(false)
  const { t, locale } = useTranslation()
  // The markdown theme family is a class, not a variable (theme/mode.ts).
  const mdClass = useMarkdownThemeClass()

  if (!hasDisplayableContent(msg)) return null

  const isUser = msg.role === 'user'

  // ── 后台任务完成通知行（PLAN-background-tasks C）──
  // The delivery turn's content is a synthetic user message with a marker
  // prefix; the transcript renders it as a slim system row, never a user
  // bubble (「纤细系统样式行」裁定). One look at the FIRST text block decides.
  const firstUserText = isUser
    ? msg.contentBlocks.find((b) => b.type === 'text' && typeof (b as { text?: string }).text === 'string')
    : undefined
  const isBackgroundNotice = isUser && isBackgroundNoticeText((firstUserText as { text?: string } | undefined)?.text)
  if (isBackgroundNotice) {
    return (
      <div
        data-background-notice=""
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
          margin: '12px 0',
          padding: '0 24px',
          color: 'var(--pm-text-faint)',
          fontSize: 12,
          lineHeight: 1.5,
        }}
      >
        <BellOutlined style={{ fontSize: 12, color: 'var(--pm-text-faint)', flexShrink: 0 }} />
        <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {backgroundNoticeBody(((firstUserText as { text?: string }).text) || '')}
        </span>
      </div>
    )
  }
  // Segments rename their message copy (`__text`/`__exec`/`__ask`); the mirror —
  // and therefore the messages row — holds the bare id. Every backend write
  // below (fork callbacks, knowledge capture) must address the bare id or the
  // row lookup misses.
  const persistedMsgId = stripMessageIdSuffix(msg.id)

  // The message's own text: a user bubble carries text blocks too, and the
  // hover toolbar's 复制 needs them. `assistantText` stays '' for a user message
  // on purpose — 下载 and the knowledge save key off it and must never act on
  // a prompt.
  const messageText = msg.contentBlocks
    .filter((b) => b.type === 'text')
    .map((b) => (b as TextBlock).commandInvocation ?? (b as TextBlock).text)
    .join('\n')
  const assistantText = isUser ? '' : messageText

  const handleCopy = async () => {
    if (!messageText) return
    try {
      await navigator.clipboard.writeText(messageText)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch (err) {
      // 复制失败要看得见（2026-12-12 Nielsen 审查 P2）：只进 console 时用户
      // 以为复制成功，粘贴出来是空的。
      notifyFailure('message.copy', err, t('common.copyFailed'))
    }
  }

  const handleDownload = async () => {
    if (!assistantText) return
    const title = conversationTitle || 'message'
    const safeName = title.replace(/[<>:"/\\|?*]/g, '_')
    try {
      const { filePath, canceled } = await window.electronAPI.showSaveDialog({
        defaultName: `${safeName}.md`,
        filters: [{ name: 'Markdown', extensions: ['md'] }]
      })
      if (canceled || !filePath) return
      await window.electronAPI.writeFile({
        filePath,
        content: assistantText
      })
    } catch (err) {
      notifyFailure('message.download', err, t('common.downloadFailed'))
    }
  }

  // ── Star = one-way entry into the knowledge base ────────────────────────
  // Toasts go through the shared notify outlet: inside the app root it is the
  // App-scoped antd instance; in hosts without an antd App ancestor
  // (sub-agent previews, probes) it falls back to antd's static methods.
  const handleSaveToKnowledge = createKnowledgeSaveAction({
    save: (input) => window.electronAPI.knowledgeWriteFavorite(input),
    // Backend owns the marker; always enqueue even before the panel mounts.
    enqueue: (file) => { if (file.status === 'raw') enqueueCompileForFile(file.id) },
    pending: setSavingFavorite,
    success: () => { setFavorited(true); setFavoritedPop(true); notify.success(t('chatView.favorited')) },
    error: (err) => {
      console.warn('[MessageGroup] Knowledge save failed:', err)
      notify.error(`${t('chatView.error')}: ${err instanceof Error ? err.message : String(err)}`)
    }
  // eslint-disable-next-line react-hooks/refs -- the in-flight click latch handed to the action factory; a latch is not UI state
  }, favoriteLatch.current)

  // 存为任务 runs once per click: while the await is in flight the latch
  // keeps the button inert (same contract as the knowledge save above), the
  // spinner standing in for the LLM round-trip. The routine editor is the
  // review surface — this button only distills and jumps.
  const handleExtractRoutine = async (): Promise<void> => {
    if (!onExtractRoutine || extractingRoutine) return
    setExtractingRoutine(true)
    try {
      await onExtractRoutine()
    } finally {
      setExtractingRoutine(false)
    }
  }

  // ── Narrow-column collapse (2026-10-31 user ruling) ──────────────────────
  // The stats group always stays fully visible; the action buttons yield. The
  // inline buttons and the ⋯ trigger below are both always mounted — the
  // global @container rules in src/renderer/index.html (class .pm-msg-actions)
  // decide who is visible, so there is no JS measurement and the favorite
  // state can never desync between the inline button and the menu item. The
  // overlay mounts INSIDE the row so the menu items obey the same queries —
  // the 收藏 item is visible only in the narrowest tier, where its inline
  // button is hidden. viewOnly hosts (two buttons, ~310px worst case) sit
  // under the 320px column floor and never collapse: their row is byte-identical.
  // 分叉双入口（worktree parity，2026-12-16）：「从此分叉」原样复制工作区；
  // 「落新工作树」给「回到当时重试」一个互不踩的文件语境。三处菜单（⋯ 溢出、
  // user 右键、assistant 右键）同一组项；悬停快分叉钮保持原语义不跟随。
  const forkMenuItems: MenuProps['items'] = onForkFromMessage
    ? [
        {
          icon: <BranchesOutlined />,
          key: 'fork',
          label: t('chatView.forkFromHere'),
          onClick: () => onForkFromMessage(persistedMsgId)
        },
        {
          icon: <ApartmentOutlined />,
          key: 'fork-worktree',
          label: t('chatView.forkFromHereNewWorktree'),
          onClick: () => onForkFromMessage(persistedMsgId, { newWorktree: true })
        }
      ]
    : []

  const overflowMenuItems: MenuProps['items'] = [
    {
      icon: <DownloadOutlined />,
      key: 'download',
      label: t('chatView.download'),
      onClick: () => { void handleDownload() }
    },
    {
      icon: favorited ? <BookFilled /> : <BookOutlined />,
      key: 'favorite',
      className: 'pm-msg-menu-fav',
      label: favorited ? t('chatView.favorited') : t('chatView.favorite'),
      disabled: favorited || savingFavorite,
      onClick: () => {
        void handleSaveToKnowledge({
          content: assistantText,
          messageId: persistedMsgId,
          conversationId,
          title: conversationTitle,
          writable: actions === 'full',
          favorited
        })
      }
    },
    ...(onExtractRoutine
      ? [{
          icon: extractingRoutine ? <LoadingOutlined /> : <ScheduleOutlined />,
          key: 'routine',
          label: extractingRoutine ? t('chatView.routineExtracting') : t('chatView.saveAsRoutine'),
          disabled: extractingRoutine,
          onClick: () => { void handleExtractRoutine() }
        }]
      : []),
    ...forkMenuItems
  ]

  const btnBase: React.CSSProperties = {
    background: 'transparent',
    border: 'none',
    cursor: 'pointer',
    fontSize: 14,
    padding: '4px 8px',
    borderRadius: 6,
    lineHeight: 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    transition: 'color 0.2s, background 0.15s'
  }

  // ask_user batch merge (2026-10-06): several asks dispatched in ONE turn all
  // land in this message, and N separate cards bury the guidance. When there
  // are 2+, they render as ONE AskUserBatchCard at the first ask block's
  // position (the map returns null for the rest); a single ask keeps the plain
  // CommandCard.
  const askBlocks = isUser
    ? []
    : (msg.contentBlocks.filter((b) => b.type === 'tool_use' && (b as ToolUseBlock).name === 'ask_user') as ToolUseBlock[])
  const firstAskIdx = askBlocks.length > 1
    ? msg.contentBlocks.findIndex((b) => b.type === 'tool_use' && (b as ToolUseBlock).name === 'ask_user')
    : -1

  // 图片附件在气泡里已经有预览（下面的 image 分支）；buildMessage 为每个附件
  // 拼的同路径 [file:] 文本是同一个附件的第二张脸，显示侧剥掉（存储文本与
  // wire 保留——非 vision 模型靠它回落 ocr）。见 shared/image-refs。
  const userImagePaths = isUser
    ? msg.contentBlocks.filter((b) => b.type === 'image').map((b) => (b as ImageBlock).path)
    : []

  // 发送时间 (2026-11-06): the hover toolbar's leading item — 日期＋时分,
  // "11月6日 18:02". A pure function of the message, so this render path needs
  // no clock: react-hooks purity rejects Date.now() during render, and the
  // alternative (a clock threaded down from ChatView) would invalidate the memo
  // of every MessageGroup on every tick and re-render the whole transcript once
  // a minute for a fact that changes once a day. The year — the only part a clock
  // could prove redundant — rides on the <time> title instead. null (missing or
  // unparsable createdAt — conversations persisted before the field) renders
  // nothing, so those messages keep the toolbar they have today.
  const sentAt = isUser ? describeSentAtText(msg.createdAt, t) : null
  const sentAtTitle = sentAt ? describeSentAtTitle(msg.createdAt, t) : null

  // ── 气泡右键菜单（2026-12-16 P0 右键四刀）──
  // 悬停工具条/动作行都是 hover 才出现的次级入口，右键把同一批动作带到鼠标
  // 处。user = 复制/重发/从此分叉（props 缺席的宿主自动缺项）；assistant =
  // 复制/下载 + full 档的收藏 + 存为任务/从此分叉——可见性口径与下方
  // 动作行同一条条件（actions !== 'none' 且非 ask_user-only：这类消息没有可
  // 复制的正文，右键不挂菜单），⋯ 溢出菜单的项集按原样平移。每一项配图标。
  const assistantMenuOpen = !isUser && actions !== 'none' && !msg.contentBlocks.every((b) => b.type === 'tool_use' && (b as ToolUseBlock).name === 'ask_user')
  const bubbleMenu: MenuProps = isUser
    ? {
        items: [
          { icon: <CopyOutlined />, key: 'copy', label: t('chatView.copy'), disabled: !messageText, onClick: () => { void handleCopy() } },
          ...(onResendUserMessage
            ? [{
                icon: <ReloadOutlined />,
                key: 'resend',
                label: t('chatView.resend'),
                // 与悬停钮同参：消息已带的图片随重发一起走（见按钮处注释）。
                onClick: () => onResendUserMessage(messageText, userImagePaths.length > 0 ? userImagePaths : undefined)
              }]
            : []),
          ...forkMenuItems
        ]
      }
    : {
        items: [
          { icon: <CopyOutlined />, key: 'copy', label: t('chatView.copy'), disabled: !messageText, onClick: () => { void handleCopy() } },
          { icon: <DownloadOutlined />, key: 'download', label: t('chatView.download'), disabled: !assistantText, onClick: () => { void handleDownload() } },
          ...(actions === 'full'
            ? [
                {
                  icon: favorited ? <BookFilled /> : <BookOutlined />,
                  key: 'favorite',
                  label: favorited ? t('chatView.favorited') : t('chatView.favorite'),
                  disabled: favorited || savingFavorite,
                  onClick: () => {
                    void handleSaveToKnowledge({
                      content: assistantText,
                      messageId: persistedMsgId,
                      conversationId,
                      title: conversationTitle,
                      writable: actions === 'full',
                      favorited
                    })
                  }
                }
              ]
            : []),
          ...(onExtractRoutine
            ? [{
                icon: extractingRoutine ? <LoadingOutlined /> : <ScheduleOutlined />,
                key: 'routine',
                label: extractingRoutine ? t('chatView.routineExtracting') : t('chatView.saveAsRoutine'),
                disabled: extractingRoutine,
                onClick: () => { void handleExtractRoutine() }
              }]
            : []),
          ...forkMenuItems
        ]
      }

  return (
    <div
      // The user side stacks bubble → hover toolbar in a right-aligned COLUMN
      // (2026-11-05): a column with alignItems is what puts the toolbar under
      // the bubble at the same right edge, where the old row + justifyContent
      // had no second line to place it on. The class is the hover scope for the
      // `.pm-user-tools` CSS rules — no React state, so MessageGroup's memo
      // boundary stands and a pointer crossing bubbles re-renders nothing.
      // Assistant bubbles keep the left-aligned column unchanged.
      className={isUser ? 'pm-user-msg' : undefined}
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: isUser ? 'flex-end' : 'flex-start',
        marginBottom: isUser ? 16 : 0
      }}
    >
      <Dropdown menu={bubbleMenu} trigger={['contextMenu']} disabled={!isUser && !assistantMenuOpen}>
      <div style={isUser ? userBubbleStyle : assistantBubbleStyle}>
        <UserMessageClamp enabled={isUser}>
        {msg.contentBlocks.map((block, i) => {
          if (isUser && block.type === 'text') {
            const textBlock = block as TextBlock
            // display:flex on XMarkdown root hides whitespace-only text nodes
            // (including the trailing \n the Parser adds after </p>), eliminating
            // the ~22px gap without changing content or breaking markdown
            const shownText = stripImageFileRefs(textBlock.text, userImagePaths)
            // 纯图片消息：文本块只剩被剥掉的 [file:] 标记，连空 markdown 容器
            // 一起省掉（autoSummary 标签还要用它，不能跳）。
            if (!textBlock.commandInvocation && !shownText.trim() && !msg.autoSummary) return null
            return (
              <div
                key={i}
                className={textBlock.commandInvocation ? undefined : mdClass}
                style={{ padding: 0, whiteSpace: 'normal' }}
              >
                {msg.autoSummary && (
                  <div style={{ fontSize: 11, color: 'var(--pm-text-quiet)', marginBottom: 4, fontWeight: 500 }}>
                    {t('autoSummary.label') || 'Auto Summary'}
                  </div>
                )}
                {textBlock.commandInvocation
                  ? <CommandInvocationText invocation={textBlock.commandInvocation} />
                  : <UserMarkdownText text={shownText} />}
              </div>
            )
          }
          if (isUser && block.type === 'image') {
            // PLAN-0.5.3 二：随消息上线的图片附件。LocalImage 支持 local-file://
            // （经 IPC 读盘）与 data:（带 data 缓存时直渲染），点击进 ImageViewer。
            // 路径必须走 localFileUrl 构造：手拼 `file://${path}` 在含 % 的路径上
            // 触发 serve 端 fail-closed 遍历门（403）、含 #/? 的路径被切进
            // fragment/query 读错文件（图片附件路径来自任意用户目录，不是只读
            // 我们自己的 tmp）。
            const img = block as ImageBlock
            return (
              <div key={i} style={{ margin: '8px 0', maxWidth: '100%' }}>
                {/* 预览是缩略图（2026-11-28 user「有点大」再「320还是有点大」）：宽高
                    双向钳在 160，点开进 ImageViewer 看原图。LocalImage 默认在前、
                    这里在后覆盖。 */}
                <LocalImage
                  src={img.data ? `data:${img.mediaType};base64,${img.data}` : localFileUrl(img.path)}
                  alt={img.path.split(/[\\/]/).pop() || 'image'}
                  style={{ maxWidth: 160, maxHeight: 160, borderRadius: 8, border: '1px solid var(--pm-border-soft)' }}
                />
              </div>
            )
          }
          if (isUser && block.type === 'tool_result') {
            const tr = block as ToolResultBlock
            if (tr.imageData) {
              return (
                <div key={i} style={{ margin: '8px 0', maxWidth: '100%' }}>
                  {/* Click → ImageViewer → 下载: a screenshot the user can
                      actually take out of the app. LocalImage passes data:
                      URLs through untouched, so no temp file is needed. */}
                  <LocalImage
                    src={`data:image/png;base64,${tr.imageData}`}
                    alt="Screenshot"
                    style={{ maxWidth: 160, maxHeight: 160, borderRadius: 8, border: '1px solid var(--pm-border-soft)' }}
                  />
                </div>
              )
            }
            if (tr.content) {
              return (
                <div key={i} style={{
                  margin: '8px 0',
                  padding: '8px 10px',
                  background: 'var(--pm-well)',
                  borderRadius: 6,
                  border: '1px solid var(--pm-border-soft)',
                  fontSize: 12,
                  lineHeight: 1.6,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                  maxHeight: 400,
                  overflowY: 'auto'
                }}>
                  {tr.content}
                </div>
              )
            }
          }
          if (!isUser) {
            if (block.type === 'text') {
              return (
                <div
                  key={i}
                  className={`${mdClass} pm-chat-prose`}
                  // 左右对称内收（2026-12-31，user「ui卡片的左右两侧边距不一致」→
                  // 同日「ask user、ui卡片、html卡片，三者要等宽，都要居中」）：
                  // 建仓起这里只有 paddingLeft: 12，正文内的 ```ui / HTML 卡片
                  // 落出来左 12 右 0；这一层 padding 就是围栏卡的唯一内收
                  // （MESSAGE_CARD_INSET_X），与 ask 卡、工具块 ui 卡同档等宽。
                  style={{ padding: `0 ${MESSAGE_CARD_INSET_X}px`, '--pm-chat-prose-width': `${MESSAGE_PROSE_MAX_WIDTH}px` } as React.CSSProperties}
                >
                  <FileRefChip
                    text={block.text}
                    // 流式与落地走同一个文本体（2026-11-13, step 2）：`live` 只是
                    // props，落地时变 undefined，React 原地更新而不再卸载整棵
                    // markdown 子树 —— 最后一段文字不再重排的根就在这里。
                    textRenderer={(t) => (
                      <AssistantMarkdown
                        text={t}
                        live={live}
                      />
                    )}
                  />
                </div>
              )
            }
            if (block.type === 'tool_use') {
              const tb = block as ToolUseBlock
              if (tb.name === 'ask_user') {
                if (firstAskIdx >= 0 && i !== firstAskIdx) return null
                return (
                  <div key={i}>
                    {askBlocks.length > 1
                      ? <AskUserBatchCard blocks={askBlocks} onToolResponse={onRespondToTool} />
                      : <CommandCard block={tb} onToolResponse={onRespondToTool} />}
                  </div>
                )
              }
              return (
                <CollapsibleToolBlock
                  key={i}
                  block={tb}
                  conversationId={conversationId}
                  receiving={msg.id === 'streaming-exec'}
                  onApproveTool={onApproveTool}
                  onRejectTool={onRejectTool}
                  onKillTool={onKillTool}
                  onPromoteTool={onPromoteTool}
                  onRespondToTool={onRespondToTool}
                  onSurfaceAction={onSurfaceAction}
                  onOpenSubAgent={onOpenSubAgent}
                  awaitingApproval={awaitingApproval}
                />
              )
            }
            if (block.type === 'thinking') {
              // streaming prop 曾从未接线（994596d 起缺席）：ThinkingBlockView 拿到
              // undefined 就走完成态——直播中的深度思考行一直亮绿勾（2026-12-15
              // 用户报告「明明还在输出，看上去是打勾的完成态」），预览也走已落定
              // 形态而不是活的尾巴。与上一行工具卡的 receiving 同源判定：只有
              // 'streaming-think' 直播切片转圈，提交后的 `__think` 切片打勾。
              return <ThinkingBlockView key={i} block={block as ThinkingBlock} streaming={msg.id === 'streaming-think'} />
            }
            if (block.type === 'redacted_thinking') {
              return <ThinkingRedactedRow key={i} />
            }
          }
          return null
        })}
        </UserMessageClamp>
      </div>
      </Dropdown>

      {/* 用户气泡悬停工具条 (2026-11-05): 复制 / 重发. Always MOUNTED at a fixed
          22px and only its opacity flips (the global .pm-user-tools rules) —
          mounting it on demand shoved everything below down a row every time
          the pointer crossed a bubble. 重发 needs a host send channel, so hosts
          without one (sub-agent preview, expert editor, tool studio) render
          复制 alone. The 22px is also what keeps the toolbar's hover zone
          contiguous with the bubble's bottom edge. */}
      {isUser && (
        <div className="pm-user-tools" style={{ display: 'flex', alignItems: 'center', gap: 2, height: 22, marginTop: 2 }}>
          {/* 时间在左、按钮在右；整行仍与气泡右边缘对齐，靠的是外壳那条
              alignItems: flex-end，这一行不用自己定位。tabular-nums 让冒号
              两侧不随字形宽度抖动；行高 22px 是工具条给的常量，这段文字不会
              再把下面的转录顶下去一行。日期一律显示（11px 下的「11月6日
              18:02」），因为悬停工具条原本就是这一行的场景，而只给时间的话
              翻回三天前的对话就完全无从判断是哪一天。 */}
          {sentAt && (
            <time
              dateTime={msg.createdAt}
              title={sentAtTitle ?? undefined}
              style={{ fontSize: 11, color: 'var(--pm-text-faint)', fontVariantNumeric: 'tabular-nums', marginRight: 4, whiteSpace: 'nowrap', userSelect: 'none' }}
            >
              {sentAt}
            </time>
          )}
          <Tooltip title={t('chatView.copy')}>
            <button
              className={PRESS_CLASS}
              style={userToolBtnStyle}
              onClick={handleCopy}
              aria-label={t('chatView.copy')}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--pm-hover)' }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
            >
              {copied ? <CheckOutlined /> : <CopyOutlined />}
            </button>
          </Tooltip>
          {onResendUserMessage && (
            <Tooltip title={t('chatView.resend')}>
              <button
                className={PRESS_CLASS}
                data-testid="user-msg-resend"
                style={userToolBtnStyle}
                // Images the message already carried ride the resend (2026-11-29):
                // the stored text keeps the [file:] markers, so a text-only resend
                // would send a message that points at pictures it no longer ships.
                onClick={() => onResendUserMessage(messageText, userImagePaths.length > 0 ? userImagePaths : undefined)}
                aria-label={t('chatView.resend')}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--pm-hover)' }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
              >
                <ReloadOutlined />
              </button>
            </Tooltip>
          )}
          {onForkFromMessage && (
            <Tooltip title={t('chatView.forkFromHere')}>
              <button
                className={PRESS_CLASS}
                data-testid="user-msg-fork"
                style={userToolBtnStyle}
                onClick={() => onForkFromMessage(persistedMsgId)}
                aria-label={t('chatView.forkFromHere')}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--pm-hover)' }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
              >
                <BranchesOutlined />
              </button>
            </Tooltip>
          )}
        </div>
      )}

      {/* Action buttons — only on the last assistant message of each loop, hidden for ask_user-only messages.
          Narrow-column collapse (2026-10-31, amended 2026-11-22): the buttons yield first (⋯ overflow
          trigger + collapse classes, global @container rules on .pm-msg-actions in src/renderer/index.html),
          and below 440px the token stats group (上下文信息) hides with them — the completion timestamp is
          what stays. flexWrap remains only as a safety net for pathological stats (a six-digit token count)
          in the wide tier; the tiers keep the row single-line down to the chat column's 320px floor. */}
      {aboveActions}
      {!isUser && actions !== 'none' && !msg.contentBlocks.every(b => b.type === 'tool_use' && (b as ToolUseBlock).name === 'ask_user') && (
        <div
          className="pm-msg-actions"
          style={{
            display: 'flex',
            // The row is a flex item of the message's column (alignItems:
            // flex-start → shrink-to-fit). container-type: inline-size makes
            // the content invisible to the container's own sizing, so the
            // shrink-to-fit width collapses to 0 and every @container query
            // reads the narrowest tier — stretch to the full column instead.
            alignSelf: 'stretch',
            // Responsive (2026-10-30, stats arm reversed 2026-11-22): the chat
            // column's floor is a real 320px now (the workbench pane's ceiling
            // became chat − 320). Below 440px the buttons collapse into ⋯ and
            // the token group hides (index.html @container rules) — flexWrap
            // stays only for the wide tier's pathological stats (a six-digit
            // token count); rowGap keeps any wrapped line off the icons.
            flexWrap: 'wrap',
            gap: 2,
            rowGap: 4,
            marginTop: 6,
            marginBottom: 16,
            paddingLeft: 0,
          }}
        >
          <Tooltip title={t('chatView.copy')}>
            <button
              className={PRESS_CLASS}
              style={{ ...btnBase, color: 'var(--pm-text-faint)' }}
              onClick={handleCopy}
              aria-label={t('chatView.copy')}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--pm-hover)' }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
            >
              {copied ? <CheckOutlined style={{ animation: POP_ANIM }} /> : <CopyOutlined />}
            </button>
          </Tooltip>
          <Tooltip title={t('chatView.download')}>
            <button
              className={actions === 'full' ? `pm-msg-btn-collapse ${PRESS_CLASS}` : PRESS_CLASS}
              style={{ ...btnBase, color: 'var(--pm-text-faint)' }}
              onClick={handleDownload}
              aria-label={t('chatView.download')}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--pm-hover)' }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
            >
              <DownloadOutlined />
            </button>
          </Tooltip>
          {actions === 'full' && (
            <>
              {onForkFromMessage && (
                <Tooltip title={t('chatView.forkFromHere')}>
                  <button
                    className={`pm-msg-btn-collapse ${PRESS_CLASS}`}
                    data-testid="assistant-msg-fork"
                    aria-label={t('chatView.forkFromHere')}
                    style={{ ...btnBase, color: 'var(--pm-text-faint)' }}
                    // 悬停快分叉（2026-12-17）：与用户气泡悬停钮同语义
                    // ——复制 [0..本条] 不带落树，落树走右键/⋯ 菜单的显式入口。
                    onClick={() => onForkFromMessage(persistedMsgId)}
                    onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--pm-hover)' }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
                  >
                    <BranchesOutlined />
                  </button>
                </Tooltip>
              )}
              <button
                className={`pm-msg-btn-fav ${PRESS_CLASS}`}
                data-testid="knowledge-save"
                aria-label={favorited ? t('chatView.favorited') : t('chatView.favorite')}
                style={{ ...btnBase, color: favorited ? 'var(--pm-text-soft)' : 'var(--pm-text-faint)', cursor: savingFavorite ? 'wait' : 'pointer', opacity: savingFavorite ? 0.6 : 1 }}
                onClick={() => {
                  // One-way: already saved → nothing to do. While a save is in
                  // flight the action is latched (no double click can issue a
                  // second write). viewOnly/none hosts never reach here.
                  if (favorited || savingFavorite) return
                  void handleSaveToKnowledge({
                    content: assistantText,
                    messageId: persistedMsgId,
                    conversationId,
                    title: conversationTitle,
                    writable: actions === 'full',
                    favorited
                  })
                }}
                title={favorited ? t('chatView.favorited') : t('chatView.favorite')}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--pm-hover)' }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
              >
                {favorited ? <BookFilled style={favoritedPop ? { animation: POP_ANIM } : undefined} /> : <BookOutlined />}
              </button>
              {onExtractRoutine && (
                <button
                  className={`pm-msg-btn-collapse ${PRESS_CLASS}`}
                  data-testid="routine-extract"
                  aria-label={extractingRoutine ? t('chatView.routineExtracting') : t('chatView.saveAsRoutine')}
                  style={{ ...btnBase, color: 'var(--pm-text-faint)', cursor: extractingRoutine ? 'wait' : 'pointer', opacity: extractingRoutine ? 0.6 : 1 }}
                  onClick={() => { void handleExtractRoutine() }}
                  title={extractingRoutine ? t('chatView.routineExtracting') : t('chatView.saveAsRoutine')}
                  onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--pm-hover)' }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
                >
                  {extractingRoutine ? <LoadingOutlined /> : <ScheduleOutlined />}
                </button>
              )}
              {/* ⋯ overflow trigger — always mounted, visible only inside the
                  collapse tiers (global .pm-msg-overflow rules). Its overlay
                  mounts into the action row itself so the @container queries
                  reach the menu items (the 收藏 item is tier-3 only). Hover
                  opens it (2026-11-01 user ruling, the conversation-row menu's
                  trigger); the horizontal ⋯ glyph, not the vertical ⋮. */}
              <Dropdown
                menu={{ items: overflowMenuItems }}
                trigger={['hover']}
                getPopupContainer={(trigger) => trigger.parentElement ?? document.body}
              >
                <button
                  className={`pm-msg-overflow ${PRESS_CLASS}`}
                  data-testid="msg-actions-more"
                  aria-label={t('chatView.moreActions')}
                  style={{ ...btnBase, color: 'var(--pm-text-faint)' }}
                  title={t('chatView.moreActions')}
                >
                  <EllipsisOutlined />
                </button>
              </Dropdown>
            </>
          )}

          {/* 统计行（2026-11-21 user ruling「把耗时去掉，改为最终完成输出的
              时间，和输入消息的时间对应；期望要回合级的聚合」）：耗时段退役
              （ scopes 混装——token 是单请求的、耗时是整轮的），换成完成时间的
              日历戳，与用户气泡悬停工具条的发送时间同形同位；token 读 turnStats
              （回合 Σ），无回合结构的宿主回落为本消息自己的值。中间叙述段由
              hideStats 整行撤掉——聚合只出现在回合最后一段。
              2026-11-22 user ruling「当前时间移动到上下文信息后，增加竖线分
              割」：时间从行首挪到 token（上下文信息）之后，与 token 之间补一
              条竖线——行序 = 按钮 | token | 时间。同日二刀「宽度不足时隐藏
              上下文信息」：token 组（前导竖线 + 三段 token）包进
              pm-msg-stats-tokens，窄档（<440px，与按钮收 ⋯ 同一档）整体隐藏，
              时间戳保留——token 组缺席时（只有完成时间、无用量上报的宿主）
              前导竖线不落单。 */}
          {(() => {
            if (hideStats) return null
            const stats = turnStats ?? msg
            // completedAt 只在 TurnMessageStats 上（AgentMessage 无此字段），
            // union 上的取值必须走可选链回落 msg.createdAt——tsc 的约束，钉在
            // tests/turn-message-stats.test.ts。
            const completedStamp = turnStats?.completedAt ?? msg.createdAt
            const doneAt = describeSentAtText(completedStamp, t)
            if (!doneAt && stats.inputTokens == null && stats.outputTokens == null && stats.promptCacheHitTokens == null) return null
            // 与下方实际渲染面一致：cache-hit 段以 inputTokens 存在为前提，
            // 所以「有 token 可显」= input 或 output 任一存在。
            const hasTokens = stats.inputTokens != null || stats.outputTokens != null
            // 「本轮信息」说明面板（2026-12-04 user）：上行、下行、缓存命中率
            // 与完成时间任一处悬停都浮出同一块——token 是回合 Σ（与行内同源），
            // 命中率沿用 token 加权口径（不是每请求比例的算术平均），开始时间
            // 是回合开头那条普通用户消息的 createdAt，结束时间是回合最后一条
            // assistant 的 createdAt，经历时长 = 两者之差。面板只解释既有事实，
            // 不读时钟（render 纯度），缺字段显示破折号而不是编一个值。
            const missing = '—'
            const started = describeSentAt(turnStats?.startedAt)
            const ended = describeSentAt(completedStamp)
            const startMs = turnStats?.startedAt ? Date.parse(turnStats.startedAt) : NaN
            const endMs = completedStamp ? Date.parse(completedStamp) : NaN
            const elapsedMs =
              Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null
            const stamped = (s: SentAt | null): string =>
              s ? t('chatView.sentAtDateWithYear', { year: s.year, month: s.month, day: s.day, time: s.clockSeconds }) : missing
            const cacheRate =
              stats.promptCacheHitTokens != null && stats.inputTokens != null && stats.inputTokens > 0
                ? cacheHitRate(stats.promptCacheHitTokens, stats.inputTokens)
                : missing
            const panelLabel: React.CSSProperties = { opacity: 0.72 }
            const panelValue: React.CSSProperties = { textAlign: 'right', fontVariantNumeric: 'tabular-nums' }
            const turnPanel = (
              <div
                data-pm-turn-stats-panel
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'auto auto',
                  columnGap: 20,
                  rowGap: 3,
                  fontSize: 12,
                  lineHeight: 1.6,
                  minWidth: 210,
                  padding: '5px 12px'
                }}
              >
                <div style={{ gridColumn: '1 / -1', fontWeight: 600, marginBottom: 2 }}>{t('chatView.turnStatsTitle')}</div>
                <span style={panelLabel}>{t('chatView.inputTokens')}</span>
                <span style={panelValue}>{stats.inputTokens != null ? formatTokenCount(stats.inputTokens) : missing}</span>
                <span style={panelLabel}>{t('chatView.outputTokens')}</span>
                <span style={panelValue}>{stats.outputTokens != null ? formatTokenCount(stats.outputTokens) : missing}</span>
                <span style={panelLabel}>{t('chatView.turnStatsCacheHit')}</span>
                <span style={panelValue}>{cacheRate}</span>
                <span style={panelLabel}>{t('chatView.turnStatsStartedAt')}</span>
                <span style={panelValue}>{stamped(started)}</span>
                <span style={panelLabel}>{t('chatView.turnStatsEndedAt')}</span>
                <span style={panelValue}>{stamped(ended)}</span>
                <span style={panelLabel}>{t('chatView.turnStatsDuration')}</span>
                <span style={panelValue}>{elapsedMs != null ? formatDurationHms(elapsedMs, locale) : missing}</span>
              </div>
            )
            return (
              <Tooltip title={turnPanel} placement="top" mouseEnterDelay={0.12} arrow={false} styles={hoverCardStyles(380)}>
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    // Wraps internally as a second safety net: a column narrower
                    // than the stats' own min-content (a hand-shrunk main window)
                    // breaks the segments across lines instead of clipping them.
                    flexWrap: 'wrap',
                    gap: 12,
                    rowGap: 4,
                    marginLeft: 6,
                    color: 'var(--pm-text-faint)',
                    fontSize: 12,
                    lineHeight: 1,
                    // Tooltip-only row: `help` instead of the text I-beam `auto`
                    // renders over selectable-looking spans.
                    cursor: 'help',
                    // Timestamps and token counts align their digit columns across
                    // neighboring messages instead of jittering with each render.
                    fontVariantNumeric: 'tabular-nums'
                  }}
                >
                  {hasTokens && (
                    <span className="pm-msg-stats-tokens" style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }}>
                      <span style={{ color: 'var(--pm-separator)' }}>|</span>
                      {stats.inputTokens != null && (
                        <span><ArrowUpOutlined style={{fontSize:11,marginRight:2}} /><TweenedTokenStat value={stats.inputTokens} since={completedStamp} /></span>
                      )}
                      {stats.outputTokens != null && (
                        <span><ArrowDownOutlined style={{fontSize:11,marginRight:2}} /><TweenedTokenStat value={stats.outputTokens} since={completedStamp} /></span>
                      )}
                      {stats.promptCacheHitTokens != null && stats.inputTokens != null && stats.inputTokens > 0 && (
                        <span><AimOutlined style={{fontSize:11,marginRight:2}} />{cacheHitRate(stats.promptCacheHitTokens, stats.inputTokens)}</span>
                      )}
                    </span>
                  )}
                  {doneAt && (
                    <>
                      <span style={{ color: 'var(--pm-separator)' }}>|</span>
                      <time
                        dateTime={completedStamp}
                        style={{ fontSize: 12, whiteSpace: 'nowrap', userSelect: 'none' }}
                      >
                        {doneAt}
                      </time>
                    </>
                  )}
                </span>
              </Tooltip>
            )
          })()}
        </div>
      )}
    </div>
  )
})
