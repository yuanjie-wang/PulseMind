/**
 * Transcript view: the same message stream the main chat renders
 * (chat/message-segments + chat/SegmentView), minus the chat's windowing and
 * plan-jump machinery — for short, settled or live conversations that always
 * follow the tail (tool studio, routine run records, the expert editor's
 * conversational form filler).
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AgentStatus, AgentMessage, ContentBlock, ToolUseBlock } from '../../types/agent'
import { buildSegments, createLiveKeys, getSegmentKey, stripMessageIdSuffix, type Segment } from './message-segments'
import { SegmentBlock, MESSAGE_COLUMN_INSET } from './SegmentView'
import { useSegmentEntrance } from './use-segment-entrance'
import type { MessageActions } from './MessageGroup'
import { collectTurnMessageStats, lastTurnStartAt } from '../../../../shared/agent-session/message-stats'
import { TurnElapsedLine } from './TurnElapsedLine'
import { isWaitingOnUserStatus } from '../../agent/engine/turn-clock'
import { ErrorDisplay } from './ErrorDisplay'
import { JumpToBottomButton } from './MessageNavigator'
import { useTailArrivals } from './use-tail-arrivals'
import { DayDivider, dayDateFormatter, dayDividerLabel, opensNewDay, segmentDayKey } from './day-divider'
import { useTranslation } from '../../i18n/useTranslation'
import { ENTER_ANIM } from './motion'
import { useTailFollow } from '../../../../shared/ui/useTailFollow'
import { MESSAGE_COLUMN_MAX_WIDTH } from '../../../../shared/ui/layout-widths'
import { computeTranscriptWindow, initialTranscriptWindow, EST_SEGMENT_HEIGHT, type TranscriptSegmentWindow } from '../../utils/transcript-window'

export interface TranscriptViewProps {
  messages: AgentMessage[]
  agentStatus: AgentStatus
  streamingBlocks: ContentBlock[]
  isRequesting: boolean
  restoring: boolean
  emptyHint?: string
  /** Rich empty state — replaces the text hint when the caller needs more than
   *  one line (e.g. the expert editor's starter chips). */
  emptyContent?: React.ReactNode
  /** Rendered while `restoring` with no messages yet (D10): the restore window
   *  used to be a three-way blank — no hint, no composer disable, nothing. */
  restoringHint?: React.ReactNode
  /** Assistant action row (copy / download / favorite + token stats).
   *  Pass 'viewOnly' for transcripts that are not a stored conversation: the row
   *  stays, minus the entries that write message metadata or fork, because its
   *  message id resolves to nothing. */
  actions?: MessageActions
  /** Horizontal padding of the message column — 24 in the full-width chat (it
   *  pairs with the composer's cap); a narrow host passes 0 so the bubbles and
   *  the composer are the same width. */
  contentInset?: number
  /** Conversation identity for the entrance rule: a host that swaps whole
   *  conversations under this still-mounted view (the sub-agent session view
   *  flipping nodes) passes the id, so a switch reads as an open (history, no
   *  entrance wave) instead of a burst of animations. A host that remounts per
   *  conversation needs nothing. */
  entranceKey?: string
  /** 活会话转写区的运行指示开关——单源配方（2026-12-08 user「几个助手的对
   *  话转写区的风格和主对话区不一致了」把 12-07 只落在下钻的翻案收口到这里）：
   *  传 true = 光标熄灭（渐变文本即运行指示，主对话 2026-11-21 同款退役），
   *  且 isRequesting 期间在 foot 位（段流后、错误卡前，跟随尾部）挂「执行中，
   *  已运行 X」行——起点 = lastTurnStartAt(messages)（回合统计同一条「谁开口」
   *  规则），等人（审批/提问/暂停）= isWaitingOnUserStatus(agentStatus) 时读数
   *  冻结、换「已暂停」，与主对话徽章同一语义。对象形态给 paused 覆写：下钻
   *  宿主的状态章是合成的 idle，冻结树（停止→awaiting_continue）的真相只在
   *  宿主手里。不传 = 只读宿主（工作流运行页）：isRequesting 恒 false，什么
   *  都不会画。闪烁光标家族随本刀全仓退役（组件文件已删，负扫钉死）。 */
  turnIndicator?: boolean | { paused?: boolean }
  /** Conversation id of the transcript's own session — threaded to the
   *  assistant action row's 「存到知识库」 (full_20261011 M5-P1): without it
   *  the save action's blank-id guard no-ops silently and the two embedded
   *  hosts (form assist, sub-agent preview) showed a button that did
   *  nothing. Omit for viewOnly transcripts that are not stored rows. */
  conversationId?: string
  onApproveTool: (toolUseId: string, alwaysAllow?: boolean) => void
  onRejectTool: (toolUseId: string) => void
  onKillTool: (toolUseId: string) => void
  /** 运行中「转入后台」(PLAN-background-tasks A). Optional. */
  onPromoteTool?: (toolUseId: string) => void
  onRespondToTool: (toolUseId: string, response: string) => void
  onClearError: () => void
  onRetry: () => void
}

export function TranscriptView({
  messages,
  agentStatus,
  streamingBlocks,
  isRequesting,
  restoring,
  emptyHint,
  emptyContent,
  restoringHint,
  actions = 'full',
  contentInset = MESSAGE_COLUMN_INSET,
  entranceKey,
  conversationId,
  turnIndicator,
  onApproveTool,
  onRejectTool,
  onKillTool,
  onPromoteTool,
  onRespondToTool,
  onClearError,
  onRetry,
}: TranscriptViewProps): React.ReactElement {
  const scrollRef = useRef<HTMLDivElement>(null)
  // Tail following lives in utils/tail-follow.ts: intent decides (a wheel/key/touch
  // away releases on the spot, at any distance), and the settle loop chases growth
  // that lands after the commit. This host used to keep its own followRef/pinnedRef
  // geometry — the source of both user reports (stalls mid-stream, a magnetic band
  // on scroll-up).
  const [following, setFollowing] = useState(true)
  const follow = useTailFollow(() => scrollRef.current, { onFollowingChange: setFollowing })
  const isStreaming = agentStatus.status === 'streaming'

  // Streaming tool_use chunks accumulate across renders (same rule as the chat).
  const accumRef = useRef<Map<string, ToolUseBlock>>(new Map())
  useEffect(() => { if (!isStreaming) accumRef.current.clear() }, [isStreaming])

  /** Live-tail key registry — see message-segments' LiveKeys. Per-view. */
  const liveKeysRef = useRef(createLiveKeys())

  // Segment/stream caches live in refs on purpose: they are render-time
  // memoization inputs, never UI state (same pattern as ChatView).
  const cachedRef = useRef<readonly Segment[]>([])
  const segments = useMemo((): Segment[] => {
    /* eslint-disable react-hooks/refs -- structural-sharing caches, not UI state */
    const segs = buildSegments({
      messages,
      isStreaming,
      streamingBlocks,
      cached: cachedRef.current,
      streamingToolAccum: accumRef.current,
      liveKeys: liveKeysRef.current,
    })
    cachedRef.current = segs
    /* eslint-enable react-hooks/refs */
    return segs
  }, [messages, isStreaming, streamingBlocks])

  // Newly arrived segments play the entrance animation; hydration renders
  // settled (see the hook). Layout-effect driven, so the animation style is on
  // the element before its first paint.
  const freshSegKeys = useSegmentEntrance(segments, entranceKey)

  // ── Segment virtualization ──
  // A long transcript used to mount every segment on each streaming chunk;
  // content-visibility skipped off-screen paint but not React rendering.
  // Render only the viewport window (+ overscan) plus the tail, with measured
  // heights cached per segment key and spacer divs preserving scroll geometry.
  const segmentKeys = useMemo(() => segments.map((seg) => getSegmentKey(seg)), [segments])
  const [viewportHeight, setViewportHeight] = useState(0)
  const [measureVersion, setMeasureVersion] = useState(0)
  const [windowRange, setWindowRange] = useState<TranscriptSegmentWindow>(() =>
    initialTranscriptWindow(segments.length)
  )
  const heightsRef = useRef<Map<string, number>>(new Map())
  const heightStatsRef = useRef({ sum: 0, count: 0 })
  const scrollTopRef = useRef(0)

  const measureRenderedSegments = useCallback(() => {
    const root = scrollRef.current
    if (!root) return
    let changed = false
    const stats = heightStatsRef.current
    const heights = heightsRef.current
    root.querySelectorAll<HTMLElement>('[data-pm-seg-key]').forEach((el) => {
      const key = el.dataset.pmSegKey
      if (!key) return
      const h = el.getBoundingClientRect().height || el.offsetHeight
      if (h <= 0) return
      const prev = heights.get(key)
      if (prev === undefined || Math.abs(prev - h) > 0.5) {
        if (prev === undefined) stats.count += 1
        stats.sum += h - (prev ?? 0)
        heights.set(key, h)
        changed = true
      }
    })
    if (changed) setMeasureVersion((v) => v + 1)
  }, [])

  const recalcWindow = useCallback(() => {
    const root = scrollRef.current
    const vh = viewportHeight || root?.clientHeight || 0
    const stats = heightStatsRef.current
    const estimate = stats.count > 0 ? stats.sum / stats.count : EST_SEGMENT_HEIGHT
    const next = computeTranscriptWindow({
      keys: segmentKeys,
      heights: heightsRef.current,
      viewportHeight: vh,
      scrollTop: scrollTopRef.current,
      following,
      estimate,
    })
    setWindowRange((prev) =>
      prev.start === next.start && prev.end === next.end
        && Math.abs(prev.topSpacer - next.topSpacer) < 0.5
        && Math.abs(prev.middleSpacer - next.middleSpacer) < 0.5
        ? prev
        : next
    )
  }, [segmentKeys, viewportHeight, following])

  // Measure after every commit (layout pass, before paint) and recalc the
  // window once those heights or the segment list change.
  useLayoutEffect(() => {
    measureRenderedSegments()
  })
  useLayoutEffect(() => {
    recalcWindow()
  }, [recalcWindow, measureVersion])

  // Viewport height + async item growth (late markdown/images). Re-observe the
  // rendered wrappers whenever the segment set or window changes.
  useEffect(() => {
    const root = scrollRef.current
    if (!root) return
    const syncViewport = (): void => {
      const h = root.clientHeight
      setViewportHeight((prev) => (prev === h ? prev : h))
    }
    syncViewport()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      syncViewport()
      measureRenderedSegments()
    })
    ro.observe(root)
    root.querySelectorAll<HTMLElement>('[data-pm-seg-key]').forEach((el) => ro.observe(el))
    return () => ro.disconnect()
  }, [measureRenderedSegments, segmentKeys, windowRange.start, windowRange.end])

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    scrollTopRef.current = e.currentTarget.scrollTop
    if (!following) recalcWindow()
  }, [following, recalcWindow])

  // ── 回合级统计（2026-12-07，user「转写区 UX 和主对话保持一致」）──
  // 主对话按「回合最后一段且回合已落定」下发聚合、中间段撤行（ChatView
  // renderSegment）；此前的 TranscriptView 宿主回落成逐消息统计——每条
  // assistant 各显自己那次请求的数字，下钻/运行记录因此和主对话长得不一样。
  // Segment 级的回合规则与 collectTurnMessageStats 相同：一条非 tool_result
  // 的 user 段开新回合；回合最后一段 assistant 'single' 拿聚合，其余撤行；
  // 尾回合要等运行落定（无 live 段、引擎不再请求）才显示——运行中没有
  // 「完成时间」可言。
  const turnStatsById = useMemo(() => collectTurnMessageStats(messages), [messages])
  const turnPlacements = useMemo(() => {
    const finalKeys = new Set<string>()
    const hiddenKeys = new Set<string>()
    let lastAssistantKey: string | null = null
    for (const seg of segments) {
      if (seg.type === 'single' && seg.msg.role === 'user' && !(seg.msg.contentBlocks ?? []).some((b) => b.type === 'tool_result')) {
        if (lastAssistantKey) finalKeys.add(lastAssistantKey)
        lastAssistantKey = null
        continue
      }
      if (seg.type === 'single' && seg.msg.role === 'assistant') {
        if (lastAssistantKey) hiddenKeys.add(lastAssistantKey)
        // live 尾段本身不拿聚合（运行中没有完成时刻），也不挡回合收敛。
        lastAssistantKey = seg.live === undefined ? getSegmentKey(seg) : null
      }
    }
    const runLive =
      isRequesting ||
      segments.some((s2) =>
        s2.type === 'single'
          ? s2.live !== undefined
          : s2.type === 'execution' && s2.msgs.some((m) => m.id === 'streaming-exec' || m.id === 'streaming-think'))
    if (lastAssistantKey) {
      if (runLive) hiddenKeys.add(lastAssistantKey)
      else finalKeys.add(lastAssistantKey)
    }
    return { finalKeys, hiddenKeys }
  }, [segments, isRequesting])

  // ── Stable tool handlers (user 2026-11-09「对话区上下滚动有卡顿」) ──
  // The segment family memoizes on prop identity: message-segments reuses cached
  // segment objects (「cached segment objects keep their identity so React.memo
  // can skip them」) and MessageGroup / ExecutionSegment are React.memo — so the
  // transcript only re-renders the segment that changed... as long as the props
  // it hands down keep their identity. Most hosts pass fresh arrows every
  // render (`onApproveTool={(id, always) => session.engineCall('approveTool', …)}`,
  // FormAssistColumn's exact shape), which replaced the whole prop set on every
  // streamed chunk and re-rendered EVERY message in the thread. The engine
  // mirrors to the renderer once per frame while streaming, so a long thread
  // spent its frame budget re-rendering settled markdown: the frame never
  // finished, and scrolling (which competes for the same main thread) read as
  // jank. Measured in scripts/probe-transcript-perf.mjs: one chunk cost 12.4ms
  // instead of 2.4ms on a 22-message thread, and the gap grows with the thread.
  //
  // Forwarding through a ref keeps the identity constant while still calling the
  // LATEST prop — a stale closure would be a worse bug than the jank (the
  // assistant's 新会话 swaps the session under a still-mounted column, and a
  // cached arrow would drive the old one). Written in a layout effect, not in
  // render: it is a ref, and events can only fire after the commit anyway.
  const handlersRef = useRef({ onApproveTool, onRejectTool, onKillTool, onPromoteTool, onRespondToTool })
  useLayoutEffect(() => {
    handlersRef.current = { onApproveTool, onRejectTool, onKillTool, onPromoteTool, onRespondToTool }
  })
  const approveTool = useCallback((id: string, alwaysAllow?: boolean) => handlersRef.current.onApproveTool(id, alwaysAllow), [])
  const rejectTool = useCallback((id: string) => handlersRef.current.onRejectTool(id), [])
  const killTool = useCallback((id: string) => handlersRef.current.onKillTool(id), [])
  const promoteTool = useCallback((id: string) => handlersRef.current.onPromoteTool?.(id), [])
  const respondToTool = useCallback((id: string, response: string) => handlersRef.current.onRespondToTool(id, response), [])

  // Two landings need to (re)attach to the tail because nothing re-renders after
  // them while the height keeps growing (XMarkdown renders null on its first
  // pass; code blocks and images fill in later) — and both are the user landing
  // here, not reading history, so they re-follow deliberately. `resume()` snaps
  // and starts the settle loop, which is what bottom-pin used to provide.
  // History arriving: a run record, a sub-agent session or a 新会话's fresh
  // thread hydrating into this still-mounted view. A live turn settling: the
  // final chunk's markdown body often commits a render after the status flips.
  const prevHasMessagesRef = useRef(false)
  const hasMessages = messages.length > 0
  const prevStreamingRef = useRef(false)
  useEffect(() => {
    if (!hasMessages) {
      prevHasMessagesRef.current = false
      return
    }
    if (prevHasMessagesRef.current) return
    prevHasMessagesRef.current = true
    follow.resume()
  }, [follow, hasMessages])
  useEffect(() => {
    const was = prevStreamingRef.current
    prevStreamingRef.current = isStreaming
    if (was && !isStreaming) follow.resume()
  }, [follow, isStreaming])

  const segCount = segments.length
  const winStart = Math.min(windowRange.start, segCount)
  const winEnd = Math.min(windowRange.end, segCount)
  const tailOutside = segCount > 0 && winEnd < segCount
  const { t, locale } = useTranslation()
  // 日期分隔线（2026-12-22）：相邻两段跨了日历日才出一条，规则见 day-divider。
  const formatDate = useMemo(() => dayDateFormatter(locale), [locale])
  const dayLabel = (key: string): string => dayDividerLabel(key, { t, formatDate })
  // 「回到底部」（2026-12-22）：此前 following 只喂虚拟窗口，滚上去之后没有任何
  // 回去的控件——例程运行记录、子代理、工具工作室这些宿主只能手动拖回来。
  // 与主对话同一个圆钮（JumpToBottomButton）+ 同一份新到达计数。
  const newCount = useTailArrivals(segCount, !following, entranceKey)

  const renderSegment = (seg: Segment, i: number): React.ReactElement => {
    const segKey = getSegmentKey(seg)
    const isLastSegment = i === segCount - 1
    const isAssistantSingle = seg.type === 'single' && seg.msg.role === 'assistant'
    const turnFinal = isAssistantSingle && turnPlacements.finalKeys.has(segKey)
    const block = (
      <SegmentBlock
        key={segKey}
        seg={seg}
        nextSeg={segments[i + 1]}
        isLastSegment={isLastSegment}
        isRequesting={isRequesting}
        awaitingApproval={agentStatus.status === 'awaiting_approval'}
        actions={actions}
        contentInset={contentInset}
        conversationId={conversationId}
        turnStats={turnFinal ? turnStatsById.get(stripMessageIdSuffix(seg.msg.id)) : undefined}
        hideStats={isAssistantSingle && !turnFinal ? true : undefined}
        enter={freshSegKeys.has(segKey)}
        onApproveTool={approveTool}
        onRejectTool={rejectTool}
        onKillTool={killTool}
        onPromoteTool={onPromoteTool ? promoteTool : undefined}
        onRespondToTool={respondToTool}
      />
    )
    // Settled off-screen rows in long sub-agent/routine transcripts skip
    // layout & paint until scrolled near the viewport. Keep the live/tail
    // segment unwrapped even with content-visibility; the measurement wrapper
    // is unavoidable for virtualization but carries no style on those rows.
    const wrapStyle: React.CSSProperties | undefined =
      isLastSegment || (seg.type === 'single' && seg.live !== undefined)
        ? undefined
        : { contentVisibility: 'auto', containIntrinsicSize: 'auto 80px' }
    // 第一段之前不画线；没有时间戳的段（流式尾段）不开新的一天。
    const prevDay = i > 0 ? segmentDayKey(segments[i - 1]) : null
    const divider = opensNewDay(prevDay, segmentDayKey(seg)) ? <DayDivider label={dayLabel(segmentDayKey(seg) as string)} /> : null
    return (
      <React.Fragment key={segKey}>
        {divider}
        <div data-pm-seg-key={segKey} style={wrapStyle}>
          {block}
        </div>
      </React.Fragment>
    )
  }

  const renderedRows: React.ReactElement[] = []
  for (let i = winStart; i < winEnd; i += 1) renderedRows.push(renderSegment(segments[i], i))
  if (tailOutside) renderedRows.push(renderSegment(segments[segCount - 1], segCount - 1))

  return (
    <div style={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex' }}>
    <div ref={scrollRef} onScroll={handleScroll} style={{ flex: 1, overflow: 'auto', padding: '12px 0 8px' }}>
      {!hasMessages && restoring && restoringHint}
      {!hasMessages && !restoring && (emptyContent ?? (
        <div style={{ padding: '0 14px', color: 'var(--pm-text-muted)', fontSize: 13, whiteSpace: 'pre-wrap', lineHeight: 1.7 }}>
          {emptyHint}
        </div>
      ))}
      {winStart > 0 && (
        <div aria-hidden="true" style={{ height: windowRange.topSpacer }} />
      )}
      {renderedRows.slice(0, winEnd - winStart)}
      {tailOutside && winEnd < segCount - 1 && windowRange.middleSpacer > 0 && (
        <div aria-hidden="true" style={{ height: windowRange.middleSpacer }} />
      )}
      {tailOutside && renderedRows[renderedRows.length - 1]}
      {/* 运行指示单源（turnIndicator）：isRequesting 期间画「执行中，已运行 X」
          行；等人（paused 覆写，或 agentStatus 的等待态）冻结读数换「已暂停」
          ——两态都亮行，落定两态皆灭，与主对话徽章同一语义。紧贴分支取最后
          一段是否执行段（执行段根自带 8px 下外边距，-8 抵掉）。 */}
      {turnIndicator
        && (isRequesting || (typeof turnIndicator === 'object' && turnIndicator.paused === true))
        && (
          <TurnElapsedLine
            startedAt={lastTurnStartAt(messages)}
            paused={typeof turnIndicator === 'object' ? turnIndicator.paused === true : isWaitingOnUserStatus(agentStatus.status)}
            tight={segments.length > 0 && segments[segments.length - 1].type === 'execution'}
            contentInset={contentInset}
          />
        )}
      {agentStatus.status === 'error' && (
        <div style={{ maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '0 auto', padding: '0 24px' }}>
          <ErrorDisplay
            message={'error' in agentStatus ? agentStatus.error : t('chatView.unknownError')}
            onDismiss={onClearError}
            onRetry={onRetry}
          />
        </div>
      )}
    </div>
      {!following && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 12,
            height: 36,
            // The wrapper is a passive alignment frame; only the button takes the pointer.
            pointerEvents: 'none',
            animation: ENTER_ANIM,
          }}
        >
          <JumpToBottomButton
            onClick={() => follow.jump()}
            newCount={newCount}
            label={
              newCount > 0
                ? t('chatView.navigator.toBottomNew', { count: String(newCount) })
                : t('chatView.navigator.toBottom')
            }
          />
        </div>
      )}
    </div>
  )
}
