/** Transcript: the panel's message stream, mirrored from the desktop chat.
 *
 * The desktop renders `TranscriptView` → `SegmentBlock` → `MessageGroup`
 * (components/chat/*). The panel cannot import those (they depend on antd, the
 * renderer stores and `window.electronAPI`); what it can do is reproduce their
 * markup and classes, which is what this file and `MessageBlocks.tsx` do — the
 * values live in ui/styles.css, one annotated entry per renderer rule.
 *
 * Two deliberate differences from the desktop:
 *  - no execution-segment grouping: the chat folds a tool_use→tool_result cycle
 *    of an execution into one collapsible band (ExecutionSegment); the panel
 *    lists each tool card in message order, which is the same content without
 *    the extra collapse.
 *  - the action row is always the chat's `viewOnly` variant (copy / download /
 *    耗时 / Token) — like & favorite write message metadata, and a panel session
 *    has no conversation row to write to.
 *
 * One rule is mirrored, not differed: the row belongs to a turn's FINAL output
 * only. The chat decides that per segment (SegmentBlock's `actionsVisible`: a
 * text followed by an execution segment hides its row); the flat list here
 * decides it per message — `actionRowIds` below.
 *
 * The panel also shows the two things the desktop shows inline because they are
 * *held* on the client: a tool call waiting for approval, and an ask_user
 * question. Both are answered from here over the extension's reverse RPC. */

import { useRef } from 'react'
import { useTailFollow } from '../../shared/ui/useTailFollow'
import type { ContentBlock, ImageBlock, ToolResultBlock, ToolUseBlock } from '../../shared/types/agent'
import type { SessionState } from '../../shared/agent-session/mirror'
import { collectTurnMessageStats, type TurnMessageStats } from '../../shared/agent-session/message-stats'
import { stripImageFileRefs } from '../../shared/image-refs'
// 等用户拍板的状态集（审批/ask_user/续跑/暂停）与桌面同一张表——turn-clock
// 是纯模块（仅类型 import），面板引运行时导出不再抄一份会漂移的集合。
import { isWaitingOnUserStatus } from '../../renderer/src/agent/engine/turn-clock'
import { ActionRow, AskUserBatchBlock, ErrorCard, MarkdownBlock, ThinkingBlock, ToolBlock, TurnElapsedLine } from './MessageBlocks'

type Message = SessionState['messages'][number]

/** Tool calls whose tool_result is already in the transcript. Hydrated history
 *  has tool_use statuses stripped on save, so a matching result is the only
 *  proof a call finished (the desktop's rule, same reason). */
function completedToolIds(message: Message): Set<string> {
  const ids = new Set<string>()
  for (const block of message.contentBlocks ?? []) {
    if (block.type === 'tool_result') ids.add((block as ToolResultBlock).tool_use_id)
  }
  return ids
}

function hasDisplayable(msg: Message): boolean {
  return (msg.contentBlocks ?? []).some(
    (b) =>
      b.type === 'text' ||
      // 用户图片附件（PLAN-0.5.3 二）：纯图片消息没有 text 块，缺这条臂整条
      // 消息被丢——桌面 MessageGroup.hasDisplayableContent 已含 image。
      b.type === 'image' ||
      b.type === 'tool_use' ||
      b.type === 'thinking' ||
      b.type === 'redacted_thinking' ||
      // 用户消息里的截图结果（page 工具的回传）以前被这里连同整条消息一起丢掉
      // ——桌面上贴的图在面板里看不见（2026-10-31 交付物6）。只认 imageData，
      // 与桌面 MessageGroup.hasDisplayableContent 逐字同形：引擎每轮把工具结果
      // 作为一条 user 消息追加（result-ingestion.ts），contentBlocks 全是带文字
      // 的 tool_result——那是工具卡【输出】的载体，不是用户说的话。曾把 content
      // 也算进来（2026-11-01），于是每轮工具调用后都多出一个右侧用户气泡，里面
      // 是原始工具输出（user report 2026-11-02：tool use 的结果那块展示有问题）。
      // assistant 的 tool_result 同样不在此列：它住在自己的 tool_use 卡里。
      (b.type === 'tool_result' && msg.role === 'user' && !!(b as ToolResultBlock).imageData),
  )
}

/** The messages allowed to render the action row — the ids of every turn's
 *  FINAL assistant text, never the mid-turn narration.
 *
 *  The chat's rule is SegmentBlock's `actionsVisible`: a text whose next segment
 *  is an execution segment hides its row, so only each turn's last answer keeps
 *  one (a replayed history shows a row per turn, not one per transcript). The
 *  panel has no segments, so the same decision per flat message: an assistant
 *  message shows its row unless tool work follows it in the same turn — either
 *  in the message itself (the pre-tool narration of a mixed message, which the
 *  chat splits into text + execution) or in a later assistant message before
 *  the next plain user message starts a new turn. The tail message also stays
 *  bare while the session is running: its turn has not ended, and the row must
 *  not flicker onto an intermediate answer before the next step lands (the
 *  chat never shows one there because in-flight text lives in its own
 *  streaming segment). */
function actionRowIds(messages: Message[], busy: boolean): Set<string> {
  const ids = new Set<string>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role !== 'assistant') continue
    const blocks = msg.contentBlocks ?? []
    let workFollows = blocks.some((b) => b.type === 'tool_use' && (b as ToolUseBlock).name !== 'ask_user')
    if (!workFollows) {
      for (let j = i + 1; j < messages.length; j++) {
        const next = messages[j]
        if (next.role === 'assistant') {
          workFollows = true
          break
        }
        // A plain user message is the next turn's opening — everything before it
        // settled. Tool results ride with the current turn (the chat folds them
        // into its execution segment), so keep scanning past them.
        if ((next.contentBlocks ?? []).some((b) => b.type !== 'tool_result')) break
      }
    }
    if (!workFollows) ids.add(msg.id)
  }
  if (busy) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') {
        ids.delete(messages[i].id)
        break
      }
    }
  }
  return ids
}

/** Handlers threaded down to each tool block.
 *
 *  `awaitingApproval` is the session's own status, not a per-block flag: a tool
 *  call the engine is holding for approval and one still being generated both
 *  carry `status === 'pending'` on the block, and the session status is the only
 *  thing that tells them apart. */
interface BlockHandlers {
  awaitingApproval: boolean
  onApprovalResponse: (toolUseId: string, approved: boolean) => void
  onAnswer: (toolUseId: string, response: string) => void
}

/** Several asks dispatched in ONE turn render as ONE batch card at the first
 *  ask's position (the desktop MessageGroup's 2026-10-06 merge — the panel
 *  listed them individually until 几个问题同时出现 felt broken: N live cards
 *  bury the guidance and let answers land out of order). A single ask keeps
 *  the plain card; non-ask blocks pass through untouched. */
function groupAsks(blocks: ContentBlock[]): { block: ContentBlock; askGroup?: ToolUseBlock[]; skip?: boolean }[] {
  const asks = blocks.filter((b) => b.type === 'tool_use' && (b as ToolUseBlock).name === 'ask_user') as ToolUseBlock[]
  if (asks.length < 2) return blocks.map((block) => ({ block }))
  const firstAskIdx = blocks.findIndex((b) => b.type === 'tool_use' && (b as ToolUseBlock).name === 'ask_user')
  return blocks.map((block, i) => {
    if (block.type !== 'tool_use' || (block as ToolUseBlock).name !== 'ask_user') return { block }
    return i === firstAskIdx ? { block, askGroup: asks } : { block, skip: true }
  })
}

function AssistantBlock({ block, completed, streaming, handlers }: {
  block: ContentBlock
  completed: Set<string>
  /** The live stream's tail: an unterminated ```html fence previews instead of
   *  showing raw source (the settled history render is always complete). */
  streaming: boolean
  handlers: BlockHandlers
}): React.JSX.Element | null {
  switch (block.type) {
    case 'text':
      return <MarkdownBlock text={block.text} streaming={streaming} />
    case 'thinking':
      return <ThinkingBlock block={block} />
    case 'redacted_thinking':
      // The chat's redacted row (ThinkingBlockView's ThinkingRedactedRow):
      // same tool-row construction, lock glyph, nothing to expand.
      return (
        <div className="pm-thinking">
          <div className="pm-thinking-head" style={{ cursor: 'default' }}>
            <span className="pm-thinking-caret" style={{ color: 'var(--pm-muted)' }}>🔒</span>
            <span className="pm-thinking-title">深度思考</span>
            <span className="pm-thinking-preview">（已隐藏）</span>
          </div>
        </div>
      )
    case 'tool_use': {
      const tool = block as ToolUseBlock
      return (
        <ToolBlock
          block={tool}
          completedFromResult={completed.has(tool.id)}
          // 'pending' + the session holding for approval = the user's turn.
          awaiting={handlers.awaitingApproval && tool.status === 'pending'}
          onApprovalResponse={handlers.onApprovalResponse}
          onAnswer={handlers.onAnswer}
        />
      )
    }
    default:
      // tool_result lives inside its own card (the chat's rendering too).
      return null
  }
}

function Message({ message, handlers, showRow, turnStats }: {
  message: Message
  handlers: BlockHandlers
  /** Whether this message may carry the action row — `actionRowIds` decides. */
  showRow: boolean
  /** 回合级聚合（2026-11-21 user ruling，桌面 MessageGroup 同语义）：只在
   *  showRow 的那条（回合最后输出）上有值——actionRowIds 与聚合的键恰好是
   *  同一条消息，行与聚合天然同落点。 */
  turnStats?: TurnMessageStats
}): React.JSX.Element | null {
  if (!hasDisplayable(message)) return null
  const isUser = message.role === 'user'

  if (isUser) {
    const blocks = message.contentBlocks ?? []
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n')
    // 截图与工具输出回传（桌面 MessageGroup 的用户 tool_result 分支，同形）：
    // 之前只 join text blocks，图片在这里静默消失。图片块不带文字也照渲染。
    // 文字结果（clips）只在这条消息本就可显示时才跟着出现——hasDisplayable 已
    // 把纯工具结果的载体消息整条挡住，这里的 clips 只会伴随截图或用户正文。
    const images = blocks.filter((b) => b.type === 'tool_result' && (b as ToolResultBlock).imageData) as ToolResultBlock[]
    // 用户图片附件（PLAN-0.5.3 二）：镜像里的 ImageBlock 只有 path+mediaType
    // ——data 是桌面的运行期 base64，永不落库也不进事件流；面板读不了桌面
    // 文件系统，所以渲染成文件名占位（图片本体在桌面窗口里）。纯图片消息
    // 必须活过下面的空判定，否则桌面能看到的图在面板里整条消失。
    const attachments = blocks.filter((b) => b.type === 'image') as ImageBlock[]
    const clips = blocks.filter(
      (b) => b.type === 'tool_result' && !(b as ToolResultBlock).imageData && !!(b as ToolResultBlock).content,
    ) as ToolResultBlock[]
    // 同一张图已经渲染成附件 chip：文本里同路径的 [file:] 标记是第二张脸，
    // 显示侧剥掉（存储与 wire 保留——非 vision 模型靠它回落 ocr）。
    const shownText = stripImageFileRefs(text, attachments.map((b) => b.path))
    if (!text && images.length === 0 && attachments.length === 0 && clips.length === 0) return null
    return (
      <div className="pm-row-user">
        <div className="pm-bubble">
          {shownText ? <MarkdownBlock text={shownText} className="" /> : null}
          {attachments.map((img, i) => (
            <span key={`att-${i}`} className="pm-user-image-ref" title={img.path}>
              {`[图片] ${img.path.split(/[/\\]/).pop() || img.path}`}
            </span>
          ))}
          {images.map((img, i) => (
            <img
              key={`img-${i}`}
              className="pm-user-image"
              src={`data:image/png;base64,${img.imageData}`}
              alt="截图"
            />
          ))}
          {clips.map((clip, i) => (
            <pre key={`clip-${i}`} className="pm-user-clip">
              {clip.content}
            </pre>
          ))}
        </div>
      </div>
    )
  }

  const completed = completedToolIds(message)
  const text = (message.contentBlocks ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('\n')

  return (
    <div className="pm-row-assistant">
      <div className="pm-bubble-assistant">
        {groupAsks(message.contentBlocks ?? []).map((entry, i) =>
          entry.skip ? null : entry.askGroup ? (
            <AskUserBatchBlock key={i} blocks={entry.askGroup} onAnswer={handlers.onAnswer} />
          ) : (
            <AssistantBlock key={i} block={entry.block} completed={completed} streaming={false} handlers={handlers} />
          ),
        )}
      </div>
      {/* The chat's row: 复制 / 下载 / 完成时间 / 回合 Token (its `viewOnly`
          variant — like & favorite write message metadata a panel session has
          no row for). Only a turn's final output gets one (`actionRowIds`),
          and that same message is the aggregate's key. */}
      {text && showRow ? <ActionRow text={text} msg={message} turnStats={turnStats} /> : null}
    </div>
  )
}

function StreamingBlocks({ blocks, handlers }: { blocks: ContentBlock[]; handlers: BlockHandlers }): React.JSX.Element | null {
  const visible = blocks.filter((b) => b.type === 'text' || b.type === 'thinking' || b.type === 'tool_use')
  if (visible.length === 0) return null
  return (
    <div className="pm-row-assistant">
      <div className="pm-bubble-assistant">
        {groupAsks(visible).map((entry, i) =>
          entry.skip ? null : entry.askGroup ? (
            <AskUserBatchBlock key={`stream-${i}`} blocks={entry.askGroup} onAnswer={handlers.onAnswer} />
          ) : (
            <AssistantBlock key={`stream-${i}`} block={entry.block} completed={new Set()} streaming={true} handlers={handlers} />
          ),
        )}
      </div>
    </div>
  )
}

export function Transcript({ session, busy, onApprovalResponse, onAnswer, onClearError }: {
  session: SessionState
  busy: boolean
  onApprovalResponse: (toolUseId: string, approved: boolean) => void
  onAnswer: (toolUseId: string, response: string) => void
  onClearError: () => void
}): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null)
  // Tail following is the shared engine (shared/tail-follow.ts): intent decides,
  // never a gap measured after the content grew. This panel used to keep its own
  // 80px read plus a per-commit snap and a ResizeObserver workaround for the size
  // transition — all three are the engine's job now, which is what makes the hand
  // feel identical to the desktop transcript instead of merely similar. Called
  // bare: the engine attaches its own listeners and starts out following, which
  // is all this panel needed from the old followRef/snap/RO trio.
  useTailFollow(() => scrollRef.current)
  const status = session.agentStatus
  const handlers: BlockHandlers = {
    awaitingApproval: status.status === 'awaiting_approval',
    onApprovalResponse,
    onAnswer,
  }

  const hasContent = session.messages.length > 0 || session.streamingBlocks.length > 0

  const rowIds = actionRowIds(session.messages, busy)
  // 回合级聚合（2026-11-21 user ruling）：键 = 每回合最后一条 assistant 消息 id
  // ——与 rowIds 的落点是同一条消息，行存在则聚合必有值（无用量报告的回合也
  // 有完成时间条目）。
  const statsById = collectTurnMessageStats(session.messages)

  return (
    <div className="pm-transcript" ref={scrollRef}>
      {!hasContent && !busy ? (
        <div className="pm-empty">
          在当前页面里直接对话。{'\n'}试试「总结这个页面」「把这个表单填了」。
        </div>
      ) : null}
      <div className="pm-column">
        {session.messages.map((message) => (
          <Message key={message.id} message={message} handlers={handlers} showRow={rowIds.has(message.id)} turnStats={statsById.get(message.id)} />
        ))}
        <StreamingBlocks blocks={session.streamingBlocks} handlers={handlers} />
        {/* 运行指示行（2026-12-09 桌面同刀）：尾随光标退役，秒表行接班。
            等用户拍板的状态秒表停摆、文案换「已暂停」——桌面徽章同一语义。 */}
        {busy ? <TurnElapsedLine turnMs={session.turnMs} turnMsAt={session.turnMsAt} waiting={isWaitingOnUserStatus(status.status)} /> : null}
      </div>
      {status.status === 'error' && (
        <div className="pm-column">
          <ErrorCard message={'error' in status ? status.error : '未知错误'} onDismiss={onClearError} />
        </div>
      )}
    </div>
  )
}
