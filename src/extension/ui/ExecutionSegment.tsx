/** Execution segment — the panel's port of components/chat/ExecutionSegment.
 *
 * A tool_use ↔ tool_result cycle (thinking included) folds into one collapsible
 * band whose header carries the live state: spinner / settled check, the
 * reasoning tail while receiving, the activity narrative with the edit-diff
 * badge when done, and the amber 待批准 state with an identity-bearing approval
 * strip when the engine parks on a held call. Expanding opens the segment body
 * (CollapseBody's 1fr grid) with the same message renderer the flat transcript
 * used; held calls then hand the decision down to their own tool cards, never
 * showing both the segment strip and the card buttons at once.
 *
 * The panel cannot reuse the desktop component (antd icons, renderer stores);
 * this mirrors its state derivation and visual values with plain markup and the
 * zh strings the desktop's i18n resolves to. The grouping that feeds it is the
 * desktop's own pure module (message-segments.ts), so segment boundaries and
 * live-tail merging never fork. */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { ContentBlock, ToolUseBlock } from '../../shared/types/agent'
import type { SessionState } from '../../shared/agent-session/mirror'
import type { EditChangesSummary } from '../../shared/tool-display/edit-diff'
import { summarizeEditChanges } from '../../shared/tool-display/edit-diff'
import { Icon } from './icons'
import { toolBlockSummary, toolDetailSummary, toolDisplayName } from './format'
import { trustedOnly } from './trusted'

type Message = SessionState['messages'][number]

/** Mirrors the desktop's per-block memo: building the diff model runs an LCS,
 *  and the segment's messages re-render on every streamed tick while the block
 *  object itself persists. The failed flag joins the key because the same block
 *  turns from no-result-yet to error-result without being replaced. */
const editChangesCache = new WeakMap<ToolUseBlock, { failed: boolean; summary: EditChangesSummary | null }>()

function editChangesOf(block: ToolUseBlock, failed: boolean): EditChangesSummary | null {
  const hit = editChangesCache.get(block)
  if (hit && hit.failed === failed) return hit.summary
  const summary = summarizeEditChanges([{ name: block.name, status: block.status, input: block.input, isError: failed }])
  editChangesCache.set(block, { failed, summary })
  return summary
}

function contentBlocksToTexts(blocks: ContentBlock[]): string[] {
  const texts: string[] = []
  for (const block of blocks) {
    if (block.type === 'thinking') {
      const line = block.thinking.replace(/\n+/g, ' ').trim()
      if (line) texts.push(line)
    } else if (block.type === 'redacted_thinking') {
      texts.push('Thinking redacted')
    } else if (block.type === 'text') {
      const line = block.text.replace(/\n+/g, ' ').trim()
      if (line) texts.push(line)
    } else if (block.type === 'tool_use') {
      texts.push(toolBlockSummary(block))
    }
  }
  return texts
}

/** The live reasoning tail's rotation cadence (desktop 700ms): slow enough that
 *  the header reads calm, fast enough that the tail still feels alive. */
const LIVE_TAIL_ROTATE_MS = 700

/** Trailing-edge display clock for the streamed tail: the raw text changes on
 *  every ~80ms tick, so the header only advances at most once per interval —
 *  the final tail still lands after the stream stops. */
function useRotatingTail(text: string, minIntervalMs = LIVE_TAIL_ROTATE_MS): string {
  const [shown, setShown] = useState(text)
  const lastAtRef = useRef(0)
  const textRef = useRef(text)
  useEffect(() => {
    textRef.current = text
    const now = performance.now()
    const elapsed = now - lastAtRef.current
    if (elapsed >= minIntervalMs) {
      lastAtRef.current = now
      setShown(text)
      return
    }
    const timer = setTimeout(() => {
      lastAtRef.current = performance.now()
      setShown(textRef.current)
    }, minIntervalMs - elapsed)
    return () => clearTimeout(timer)
  }, [text, minIntervalMs])
  return shown
}

function CollapseBody({ open, children }: { open: boolean; children: React.ReactNode }): React.JSX.Element | null {
  if (!open) return null
  return (
    <div className="pm-collapse">
      <div>{children}</div>
    </div>
  )
}

/** The panel's ApprovalArea (`identity` variant only — the segment's collapsed
 *  header names no call, so each held row names its tool and one-line detail).
 *  Buttons carry the panel's mock of antd Button size="small": the 跳过 / 运行
 *  pair with the desktop's 8px icon gap. No always-allow button: the extension
 *  mirror ships neither the `_allowKey` stamp nor that affordance. */
export function SegmentApprovalArea({ blocks, onApprovalResponse }: {
  blocks: ToolUseBlock[]
  onApprovalResponse: (toolUseId: string, approved: boolean) => void
}): React.JSX.Element | null {
  if (blocks.length === 0) return null
  return (
    <div className="pm-approve-area pm-approve-area-identity" data-approval-area="">
      {blocks.map((block, i) => (
        <div key={block.id} className="pm-approve-item" style={{ marginTop: i === 0 ? 0 : 6 }}>
          <div className="pm-approve-row pm-approve-row-identity">
            <span className="pm-approve-name">{toolDisplayName(block.name)}</span>
            <span className="pm-approve-summary" title={String(block.input?.description ?? '')}>
              {toolDetailSummary(block)}
            </span>
            <span className="pm-approve-buttons">
              <button className="pm-approve-btn" onClick={(e) => { if (trustedOnly(e)) onApprovalResponse(block.id, false) }}>
                <Icon name="closeCircle" />
                跳过
              </button>
              <button className="pm-approve-btn pm-approve-btn-primary" onClick={(e) => { if (trustedOnly(e)) onApprovalResponse(block.id, true) }}>
                <Icon name="playCircle" />
                运行
              </button>
            </span>
          </div>
        </div>
      ))}
    </div>
  )
}

interface ExecutionSegmentProps {
  messages: Message[]
  isLastSegment: boolean
  isRequesting: boolean
  isReceiving?: boolean
  awaitingApproval?: boolean
  onApprovalResponse: (toolUseId: string, approved: boolean) => void
  renderMessage: (message: Message) => React.ReactNode
}

/** The open live segment: streaming thinking / tool deltas mark it receiving. */
const isLiveSlice = (m: { id: string }): boolean => m.id === 'streaming-exec' || m.id === 'streaming-think'

export function ExecutionSegment(props: ExecutionSegmentProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)

  const {
    texts, initial, done, toolCount, activityText, receivingText, liveOutput,
    heldCalls, pureThinking, thinkingCount, receivingThinking,
  } = useMemo(() => {
    let hasTools = false
    let hasThinking = false
    let thinkingCount = 0
    let anyNonPending = false
    let anyInFlight = false
    let hasToolResults = false
    const heldCalls: ToolUseBlock[] = []
    const texts: string[] = []
    let toolCount = 0
    const toolNames = new Set<string>()
    let reads = 0
    let writes = 0
    let execs = 0
    let rejections = 0
    let diffAdded = 0
    let diffRemoved = 0
    let liveOutput: string | null = null
    const failedToolIds = new Set<string>()

    for (const msg of props.messages) {
      for (const block of msg.contentBlocks) {
        if (block.type === 'tool_result' && block.is_error) failedToolIds.add(block.tool_use_id)
      }
    }

    for (const msg of props.messages) {
      if (msg.role !== 'user') {
        texts.push(...contentBlocksToTexts(msg.contentBlocks))
      }
      for (const block of msg.contentBlocks) {
        if (block.type === 'thinking' || block.type === 'redacted_thinking') { hasThinking = true; thinkingCount++ }
        if (block.type === 'tool_use') {
          toolCount++
          hasTools = true
          if (block.name) toolNames.add(block.name)
          if (block.status === 'running' || block.status === 'queued') {
            anyInFlight = true
            const out = block.output
            if (out) {
              const line = out.split('\n').filter(Boolean).pop() ?? ''
              liveOutput = line.length > 80 ? line.slice(0, 77) + '...' : line
            }
          }
          if (block.status === 'pending' && props.awaitingApproval) heldCalls.push(block)
          if (block.status === undefined) continue
          if (block.status !== 'pending') anyNonPending = true
          if (block.status === 'rejected') rejections++
          else if (block.status === 'completed') {
            const failed = failedToolIds.has(block.id)
            if (block.name === 'read') { if (!failed) reads++ }
            else if (block.name === 'write' || block.name === 'edit') { if (!failed) writes++ }
            else if (block.name === 'exec') execs++
            if (block.name === 'edit') {
              const changes = editChangesOf(block, failed)
              if (changes) {
                diffAdded += changes.added
                diffRemoved += changes.removed
              }
            }
          }
        }
        if (block.type === 'tool_result') hasToolResults = true
      }
    }

    const activityParts: string[] = []
    if (reads > 0) activityParts.push(`已读取 ${reads} 个文件`)
    const diffBadge = diffAdded > 0 || diffRemoved > 0 ? `（+${diffAdded}/−${diffRemoved}）` : ''
    if (writes > 0) activityParts.push(`修改 ${writes} 个文件` + diffBadge)
    if (execs > 0) activityParts.push(`运行 ${execs} 条命令`)
    if (rejections > 0) activityParts.push(`拒绝 ${rejections} 次`)

    let liveThinkingTail = ''
    for (const msg of props.messages) {
      if (msg.id !== 'streaming-think') continue
      const thinkBlocks = msg.contentBlocks.filter((b) => b.type === 'thinking') as { thinking: string }[]
      const all = thinkBlocks.map((b) => b.thinking).join('')
      if (all) {
        const tail = all.slice(-40).replace(/\s+/g, ' ').trim()
        liveThinkingTail = `…${tail} (${all.length} chars)`
      }
    }

    return {
      texts,
      initial: !anyNonPending && !hasToolResults,
      done: hasTools && !anyInFlight && (anyNonPending || hasToolResults),
      toolCount,
      activityText: activityParts.join(' · '),
      liveOutput,
      heldCalls,
      pureThinking: !hasTools && hasThinking,
      thinkingCount,
      receivingThinking: props.isReceiving && toolNames.size === 0 && !!liveThinkingTail,
      receivingText: props.isReceiving && toolNames.size > 0
        ? Array.from(toolNames).map((name) => toolDisplayName(name)).join('、') + ' 指令生成中...'
        : props.isReceiving && liveThinkingTail
          ? liveThinkingTail
          : '',
    }
  }, [props.messages, props.isReceiving, props.awaitingApproval])

  const anyHeld = heldCalls.length > 0
  const isPending = props.isLastSegment && props.isRequesting
  const showDone = done && !isPending
  const showInitialActive = initial && props.isRequesting
  const isReceiving = !!props.isReceiving && isPending
  const showSpinner = !showDone && props.isRequesting && (!pureThinking || isReceiving)
  const pureThinkingComplete = pureThinking && !isReceiving
  const showSettledCheck = showDone || pureThinkingComplete
  const doneText = activityText || `工具调用${toolCount}次`
  const pureThinkingText = `已完成 · 深度思考${thinkingCount}次`
  const displayText = isReceiving
    ? receivingText
    : anyHeld
      ? '待批准'
      : pureThinking
        ? pureThinkingText
        : showDone
          ? `已完成 · ${doneText}`
          : showInitialActive
            ? '开始执行'
            : (liveOutput || (texts.length > 0 ? texts[texts.length - 1] : '执行中，暂无输出'))
  const rotatingTail = useRotatingTail(isReceiving && receivingThinking ? receivingText : '', LIVE_TAIL_ROTATE_MS)

  const toggle = (): void => setExpanded((v) => !v)

  return (
    <div className="pm-segment" data-segment-type="execution">
      <div
        data-segment-head=""
        className={`pm-segment-head${anyHeld ? ' pm-segment-head-held' : ''}`}
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            toggle()
          }
        }}
      >
        {showSpinner && <span className="pm-segment-spinner" data-segment-spinner="" aria-hidden="true" />}
        {!showSpinner && showSettledCheck && (
          <span className="pm-segment-check" data-segment-check="" aria-hidden="true">
            <Icon name="check" />
          </span>
        )}
        <div className="pm-segment-head-inner">
          {isReceiving && receivingThinking ? (
            <>
              <span className="pm-segment-thinking-label">深度思考</span>
              <span key={rotatingTail} className="pm-segment-tail" data-segment-tail="">{rotatingTail}</span>
            </>
          ) : (
            <div
              key={displayText}
              className={`pm-segment-display${anyHeld ? ' pm-segment-display-held' : ''}`}
              data-segment-display=""
            >
              {displayText}
            </div>
          )}
          <span className={`pm-segment-caret${expanded ? ' pm-segment-caret-open' : ''}`} aria-hidden="true">
            <Icon name="caretRight" />
          </span>
        </div>
      </div>

      {!expanded && anyHeld && (
        <div className="pm-segment-approval">
          <SegmentApprovalArea blocks={heldCalls} onApprovalResponse={props.onApprovalResponse} />
        </div>
      )}

      <CollapseBody open={expanded}>
        <div className="pm-segment-body">
          {props.messages.map((msg) => (
            <React.Fragment key={msg.id}>{props.renderMessage(msg)}</React.Fragment>
          ))}
        </div>
      </CollapseBody>
    </div>
  )
}

export { isLiveSlice }
