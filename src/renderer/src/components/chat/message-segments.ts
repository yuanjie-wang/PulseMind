/**
 * Message → segment grouping, shared by every transcript view (main chat and
 * the tool studio) so both render the same transcript the same way.
 *
 * Text and ask_user are breakpoints; everything between consecutive breakpoints
 * (a tool_use ↔ tool_result cycle) is grouped into one execution segment. This
 * gives a flat layout with tools collapsible and text/ask_user always visible.
 */
import type { AgentMessage, ContentBlock, ToolUseBlock } from '../../types/agent'
import { messageStatsSignature } from '../../../../shared/agent-session/message-stats'

export type Segment =
  | {
      type: 'single'
      msg: AgentMessage
      /** Stable key override — see LiveKeys. */
      key?: string
      /** 流式尾段 (2026-11-13, step 2): the round is still streaming this text.
       *  The tail is a `single` segment now, NOT its own `type: 'streaming'`
       *  union member. That member was what made the two sides different
       *  component types, so the commit that landed the paragraph unmounted
       *  the whole markdown subtree and re-laid it out (user report
       *  2026-11-13: one visible refresh per finished paragraph). One union
       *  member means the renderer cannot branch on the type — only this flag
       *  flips, and AssistantMarkdown keeps the subtree alive across it.
       *  `toolsStarted`: the round's tool call has begun streaming, so the
       *  parse throttle must flush the sentence complete in the same render
       *  the tool card mounts (2026-10-28 report — the 150ms interval
       *  otherwise let the card outrun the frozen tail by up to one tick). */
      live?: { toolsStarted: boolean }
    }
  | {
      type: 'execution'
      msgs: AgentMessage[]
      /** Stable key override — see LiveKeys. A streaming execution slice and the
       *  committed `__think` / `__exec` segment it becomes must share one key,
       *  or the commit unmounts the whole group (CollapseBody state included)
       *  and replays the entrance animation (user report 2026-12-01: the row
       *  above the text blinks when the row below it lands). */
      key?: string
    }

/** Split segments rename their message copy (`__text` / `__exec` / `__ask`, the
 *  `groupMessages` breakpoint ids below); the mirror still holds the UNSUFFIXED
 *  id and that is what every backend write must address — the DB has no
 *  `msg_…__text` row, so a suffixed id misses the message-existence check
 *  (「消息尚未保存或不属于此会话」) and a metadata UPDATE silently hits 0 rows. */
export function stripMessageIdSuffix(id: string): string {
  return id.replace(/__\w+$/, '')
}

/** Per-view bookkeeping for the live tail's React key (see adoptLiveKeys).
 *  The keys only ever feed THIS view's own rendering (React keys, the entrance
 *  set), never another view or the backend — so each view mints its own here
 *  instead of having the engine hand over the id it is about to commit, which
 *  would have to cross the session IPC (session-manager's streaming_blocks
 *  event + its snapshot) to reach the renderer. */
export interface LiveKeys {
  /** The key the round in flight is showing. The settled segment adopts it. */
  pending: string | null
  /** Settled message id (suffix stripped) → the key it adopted. */
  bound: Map<string, string>
  /** Same hand-over for the execution slices (2026-12-01): one round can show a
   *  thinking group before the text and a tool group after it, and BOTH land as
   *  `__think` / `__exec` slices of the same committed message. Their live keys
   *  are minted here and adopted at commit, so a landed group does not blink. */
  pendingThink: string | null
  pendingExec: string | null
  /** `<base>#think` / `<base>#exec` → adopted key (one message can own both). */
  boundExec: Map<string, string>
  seq: number
}

export function createLiveKeys(): LiveKeys {
  return { pending: null, bound: new Map(), pendingThink: null, pendingExec: null, boundExec: new Map(), seq: 0 }
}

export function getSegmentKey(seg: Segment): string {
  if (seg.type === 'single') return seg.key ?? 's-' + seg.msg.id
  if (seg.key !== undefined) return seg.key
  // Raw first-msg id, NOT stripped: one message can contribute TWO exec slices
  // (__think before its text, __exec after) landing in different segments —
  // stripping would key both 'e-<id>' and React would see duplicate keys.
  return 'e-' + (seg.msgs[0]?.id ?? 'empty')
}

export function getSegmentAnchorId(seg: Segment | undefined): string | undefined {
  if (!seg) return undefined
  // A live tail has no anchor: 'streaming-text' is synthetic — no plan step or
  // search hit can name it — and handing it out would put
  // id="chat-msg-streaming-text" into the DOM on every streamed tick.
  if (seg.type === 'single') return seg.live ? undefined : stripMessageIdSuffix(seg.msg.id)
  return seg.msgs[0]?.id ? stripMessageIdSuffix(seg.msgs[0].id) : undefined
}

/** A trailing ask_user card whose every block is settled (answered or skipped)
 *  re-opens the send→first-token gap (2026-12-22 user report: 答完 ask_user
 *  后和新输入一条消息一样要看到「正在思考中，请稍候...」). Answering calls
 *  respondToTool → addToolResult → continueLoop; the tool_result user message
 *  is dropped by groupMessages (no pending execution), so the transcript ends
 *  on the ask card while the engine is already working on the next round.
 *
 *  Mixed-batch guard: groupMessages flushes the non-ask tools of the SAME
 *  assistant message as an execution slice right before the `__ask` single
 *  (same base id, `__exec` suffix). If any of those siblings is still
 *  unsettled (held approval / still running), the turn is parked on IT, not
 *  thinking — the gap stays closed. */
function isSettledAskUserTail(seg: Segment, segs: readonly Segment[]): boolean {
  if (seg.type !== 'single') return false
  if (seg.msg.role !== 'assistant') return false
  const blocks = seg.msg.contentBlocks
  if (blocks.length === 0) return false
  if (!blocks.every((b) => b.type === 'tool_use' && b.name === 'ask_user')) return false
  if (!blocks.every((b) => (b as ToolUseBlock).status === 'completed' || (b as ToolUseBlock).status === 'rejected')) return false
  const baseId = stripMessageIdSuffix(seg.msg.id)
  for (const other of segs) {
    if (other.type !== 'execution') continue
    for (const m of other.msgs) {
      if (m.role !== 'assistant' || stripMessageIdSuffix(m.id) !== baseId) continue
      for (const b of m.contentBlocks) {
        if (b.type !== 'tool_use' || b.name === 'ask_user') continue
        if (b.status !== 'completed' && b.status !== 'rejected') return false
      }
    }
  }
  return true
}

/** The live turn has produced nothing yet — its only segment is the user's own
 *  send (2026-11-28 user report: 刚发送消息、模型还未开始响应时，转录里只剩
 *  「执行中，已运行 X」徽章，没有任何「在干活」的占位，像卡住了).
 *
 *  Same turn-start rule as `isTurnStart` in deliverables.ts (a user message
 *  with no tool_result) so "last turn" means the same thing everywhere. Scan
 *  backwards; the first thing we meet decides:
 *   - execution / assistant segment → the turn has output, not the gap, EXCEPT
 *     a settled ask_user card at the tail: answering it drives the next round
 *     with no new user bubble, exactly the same wait as a fresh send;
 *   - a turn-start user message → the gap only if it is the LAST segment
 *     (anything after it was already ruled out above).
 *  A turn longer than the render window (PAGE_SIZE) never reaches its own
 *  turn-start within the slice, so it answers false — it has output by
 *  construction. */
export function liveTurnAwaitingFirstOutput(segs: readonly Segment[]): boolean {
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i]
    if (i === segs.length - 1 && isSettledAskUserTail(seg, segs)) return true
    if (seg.type === 'execution') return false
    const isTurnStart = seg.msg.role === 'user' && !seg.msg.contentBlocks.some((b) => b.type === 'tool_result')
    if (isTurnStart) return i === segs.length - 1
    return false
  }
  return false
}

/** Same segment, and unchanged content: reused by the structural-sharing cache
 *  (cached segment objects keep their identity so React.memo can skip them). */
export function matchSegment(a: Segment, b: Segment): boolean {
  if (a.type !== b.type) return false
  if (a.type === 'single') {
    // 流式尾段（2026-11-13）: the live single's msg is rebuilt every tick and the
    // tail must follow it — reusing a cached object would freeze the text one
    // tick behind, the same in-place-mutation lesson as the exec slices below.
    if (a.live !== undefined || (b as typeof a).live !== undefined) return false
    if (a.msg.id !== (b as typeof a).msg.id) return false
    // The terminal stamp (shared/agent-session/message-stats.ts) patches the
    // answer message's stats IN PLACE after it was appended — the turn total
    // replacing that round's own stream time is exactly the change this cache
    // must not swallow, or the 耗时 row freezes on the per-round value until
    // remount (conv_20261116210413: an 17.8min turn read as its last round's
    // 16.4s on screen while the DB already held the total). Same signature the
    // transport diffs by, so both layers call a stats change a change.
    if (messageStatsSignature(a.msg) !== messageStatsSignature((b as typeof a).msg)) return false
    // If tool_use block statuses differ, content has changed (e.g. ask_user
    // responded) — don't match, so the new segment isn't replaced with cached.
    // Index b's tool_use statuses once so tool-heavy messages stay O(k) instead of O(k²).
    const bSeg = b as typeof a
    let bStatusById: Map<string, string | undefined> | null = null
    for (const block of a.msg.contentBlocks) {
      if (block.type !== 'tool_use') continue
      if (!bStatusById) {
        bStatusById = new Map()
        for (const c of bSeg.msg.contentBlocks) {
          if (c.type === 'tool_use') bStatusById.set(c.id, (c as { status?: string }).status)
        }
      }
      if (bStatusById.has(block.id) && (block as { status?: string }).status !== bStatusById.get(block.id)) return false
    }
    return true
  }
  if (a.type === 'execution') {
    const ab = b as typeof a
    // Live synthetic slices mutate in place every streamed tick — a matching id
    // set must never reuse the cached segment, or the group header freezes one
    // tick behind (the in-place-mutation lesson from the mirror fold).
    const live = (m: AgentMessage) => m.id === 'streaming-think' || m.id === 'streaming-exec'
    if (a.msgs.some(live) || ab.msgs.some(live)) return false
    if (a.msgs.length !== ab.msgs.length) return false
    return a.msgs.every((m, i) => m.id === ab.msgs[i].id)
  }
  return false
}

export function groupMessages(messages: AgentMessage[]): Segment[] {
  const segments: Segment[] = []
  let i = 0
  let pendingExec: AgentMessage[] | null = null

  const flushExec = () => {
    if (pendingExec && pendingExec.length > 0) {
      segments.push({ type: 'execution', msgs: pendingExec })
      pendingExec = null
    }
  }

  // Forward-stable grouping (user ruling 2026-10-25, ninth of the day —
  // replacing the round-8 retro-folding): the user diagnosed the old design
  // exactly — thinking was held in the pending buffer and its fate (fold into
  // the text bubble / fuse with tools / stand alone) was decided by what
  // arrived AFTER it, so committed structure kept rewriting itself (a visible
  // 深度思考 group dissolved the moment its text landed). NO MORE LOOK-AHEAD:
  // thinking commits into the exec group the moment it exists; text flushes
  // that group as-is (its own 已完成 · 深度思考N次 segment — a completed step,
  // not an orphan); later text/tools are their own stable segments. Groups
  // still GROW in place while pending (consecutive thinking rounds count up
  // 1次→2次 before any flush) but never dissolve after formation.

  while (i < messages.length) {
    const msg = messages[i]

    // User message without tool_result → standalone (flushes any pending execution)
    if (msg.role === 'user' && !msg.contentBlocks.some((b) => b.type === 'tool_result')) {
      flushExec()
      segments.push({ type: 'single', msg })
      i++
      continue
    }

    // Tool_result user message → belongs to current execution segment (but skip if no pending execution — e.g. ask_user result)
    if (msg.role === 'user' && msg.contentBlocks.some((b) => b.type === 'tool_result')) {
      if (!pendingExec) {
        i++
        continue
      }
      pendingExec.push(msg)
      i++
      continue
    }

    // Assistant message — inspect content blocks
    if (msg.role === 'assistant') {
      const textBlocks = msg.contentBlocks.filter((b) => b.type === 'text')
      const thinkingBlocks = msg.contentBlocks.filter((b) => b.type === 'thinking' || b.type === 'redacted_thinking')
      const toolBlocks = msg.contentBlocks.filter((b) => b.type === 'tool_use')
      const hasAskUser = toolBlocks.some((b) => b.name === 'ask_user')
      const nonAskUserTools = toolBlocks.filter((b) => b.name !== 'ask_user')

      // Thinking is execution-family (user ruling 2026-10-25: 把 thinking 当作
      // execution 合并入 segment): it lives in the collapsible exec grouping,
      // never the text bubble and never a bare standalone strip. Models emit
      // reasoning FIRST, and this persona narrates before acting — so thinking
      // is its own slice that the text breakpoint flushes, keeping the reading
      // order [▸Thinking] [narration] [▸tools] instead of burying the
      // narration under the tools it introduced. Adjacent rounds with no text
      // between them share one group.
      if (thinkingBlocks.length > 0) {
        if (!pendingExec) pendingExec = []
        pendingExec.push({ ...msg, id: msg.id + '__think', contentBlocks: thinkingBlocks })
      }

      // Text is a breakpoint: flush pending execution, emit text as standalone.
      // The flushed group stands as-is — no folding into the bubble, no
      // retroactive dissolution (see the forward-stable note above).
      if (textBlocks.length > 0) {
        flushExec()
        segments.push({
          type: 'single',
          msg: { ...msg, id: msg.id + '__text', contentBlocks: textBlocks }
        })
      }

      // Non-ask_user tools → add to current execution segment
      if (nonAskUserTools.length > 0) {
        const toolMsg = { ...msg, id: msg.id + '__exec', contentBlocks: nonAskUserTools }
        if (!pendingExec) pendingExec = []
        pendingExec.push(toolMsg)
      }

      // ask_user is a breakpoint: flush pending, ask_user stands alone
      if (hasAskUser) {
        flushExec()
        const askUserBlocks = toolBlocks.filter((b) => b.name === 'ask_user')
        segments.push({ type: 'single', msg: { ...msg, id: msg.id + '__ask', contentBlocks: askUserBlocks } })
      }

      // Truly empty (no thinking, no tools, no text) → skip
      i++
      continue
    }

    // Fallback
    segments.push({ type: 'single', msg })
    i++
  }

  flushExec()
  return segments
}

export interface BuildSegmentsInput {
  messages: AgentMessage[]
  isStreaming: boolean
  streamingBlocks: ContentBlock[]
  /** Previous segments — the unchanged prefix is reused by identity. */
  cached: readonly Segment[]
  /** Accumulator for streaming tool_use blocks (see below). */
  streamingToolAccum: Map<string, ToolUseBlock>
  /** Per-view live-tail key registry. Omit and the tail falls back to the key
   *  its synthetic id implies ('s-streaming-text') — hosts that predate
   *  adoptLiveKeys keep the old remounting behaviour. */
  liveKeys?: LiveKeys
}

/** Keep ONE React key alive across the streaming→settled boundary.
 *
 *  The live tail is a `single` segment carrying `live` (step 2, same day); the
 *  message it becomes is the `single` segment keyed 's-<msgId>__text'. Same
 *  component type now, so only the KEY still differs — and a changed key alone
 *  is enough to unmount the row and replay SegmentBlock's entrance animation,
 *  one visible refresh per finished paragraph (user report 2026-11-13). Handing
 *  the settled segment the key the tail was showing turns that remount into a
 *  plain re-render.
 *
 *  Adoption targets the LAST text segment only: messages are append-only, so
 *  the one a commit appended is the last one. A round that lands no text
 *  segment (sentinel-stripped, tool-only, cancelled) leaves `pending` set — the
 *  next round's tail reuses that same key and adopts it on ITS commit, so an
 *  aborted round cannot strand a key or steal someone else's. */
/** Hand one live key to the settled execution slice it becomes.
 *
 *  Mirrors the text adoption above, for the `__think` / `__exec` halves of a
 *  round (2026-12-01 user report: a transcript of [▸thinking] [narration]
 *  [▸tools] blinked its first row when the second row landed). The commit used
 *  to change `e-streaming-think` → `e-<msgId>__think`, a key change = a
 *  remount = the entrance animation replayed over content the user was already
 *  reading. Adoption targets the LAST matching settled segment (messages are
 *  append-only, so that is the one the commit just produced) and binds by
 *  `<base>#role` because one message owns both slices. */
function adoptExecLiveKey(segs: Segment[], role: 'think' | 'exec', live: LiveKeys, stillStreaming: boolean): void {
  const suffix = role === 'think' ? '__think' : '__exec'
  const pending = role === 'think' ? live.pendingThink : live.pendingExec
  if (pending !== null && !stillStreaming) {
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = segs[i]
      if (seg.type !== 'execution') continue
      const firstId = seg.msgs[0]?.id ?? ''
      if (!firstId.endsWith(suffix)) continue
      const bindKey = stripMessageIdSuffix(firstId) + '#' + role
      if (!live.boundExec.has(bindKey)) {
        live.boundExec.set(bindKey, pending)
        if (role === 'think') live.pendingThink = null
        else live.pendingExec = null
      }
      break
    }
  }
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    if (seg.type !== 'execution' || seg.key !== undefined) continue
    const firstId = seg.msgs[0]?.id ?? ''
    if (!firstId.endsWith(suffix)) continue
    const adopted = live.boundExec.get(stripMessageIdSuffix(firstId) + '#' + role)
    if (adopted !== undefined) segs[i] = { ...seg, key: adopted }
  }
}

function adoptLiveKeys(segs: Segment[], streaming: { text: boolean; think: boolean; tools: boolean }, live: LiveKeys): void {
  if (live.pending !== null && !streaming.text) {
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = segs[i]
      if (seg.type !== 'single' || !seg.msg.id.endsWith('__text')) continue
      const base = stripMessageIdSuffix(seg.msg.id)
      if (!live.bound.has(base)) {
        live.bound.set(base, live.pending)
        live.pending = null
      }
      break
    }
  }
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    if (seg.type !== 'single' || seg.key !== undefined || !seg.msg.id.endsWith('__text')) continue
    const adopted = live.bound.get(stripMessageIdSuffix(seg.msg.id))
    // New object, not a mutation: cached segments are shared with previous
    // renders and assigning in place would edit one another's history. Only
    // the pass that adopts a key allocates, so identity stays stable after.
    if (adopted !== undefined) segs[i] = { ...seg, key: adopted }
  }
  adoptExecLiveKey(segs, 'think', live, streaming.think)
  adoptExecLiveKey(segs, 'exec', live, streaming.tools)
}

// Committed-prefix grouping cache keyed by `messages` array identity.
// During streaming (~12.5Hz), `streamingBlocks` changes on every tick while
// `messages` keeps the same reference until a commit/tool-status update lands.
// Caching the grouped prefix avoids re-scanning and re-filtering the entire
// message history per streamed tick. Execution wrappers are shallow-cloned on
// checkout so callers never share a mutable tail or suppress ExecutionSegment
// re-renders when tests mutate tool_use blocks in place.
const groupedMessagesCache = new WeakMap<readonly AgentMessage[], Segment[]>()

function groupMessagesCached(messages: AgentMessage[]): Segment[] {
  let base = groupedMessagesCache.get(messages)
  if (!base) {
    base = groupMessages(messages)
    groupedMessagesCache.set(messages, base)
  }
  return base.map((seg) => (seg.type === 'execution' ? { ...seg, msgs: seg.msgs.slice() } : seg))
}

/** Group messages for rendering, then append the live streaming tail: text
 *  blocks as a streaming segment, tool_use blocks accumulated across renders so
 *  OpenAI's per-delta tool_call chunks don't appear as scattered segments.
 *  Returns the new segment list, which doubles as the next call's `cached`. */
export function buildSegments(input: BuildSegmentsInput): Segment[] {
  const { messages, isStreaming, streamingBlocks, cached, streamingToolAccum, liveKeys } = input
  const segs = groupMessagesCached(messages)

  // Reuse cached segment objects for the unchanged prefix (by type, msg ID, and length).
  // This lets React.memo detect that unchanged segments don't need re-render.
  // Execution segments are skipped (not cached): tool_use status is mutated in-place,
  // so the cached msgs array reference would cause React.memo to skip the re-render.
  const prefixLen = Math.min(segs.length, cached.length)
  for (let i = 0; i < prefixLen; i++) {
    if (matchSegment(cached[i], segs[i])) {
      if (segs[i].type !== 'execution') {
        segs[i] = cached[i]
      }
    } else {
      break
    }
  }

  // Before the early return: a text-only final round commits with the turn
  // already over, so isStreaming is false on the very render that must adopt.
  if (liveKeys) {
    adoptLiveKeys(
      segs,
      {
        text: isStreaming && streamingBlocks.some((b) => b.type === 'text'),
        think: isStreaming && streamingBlocks.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking'),
        tools: isStreaming && streamingBlocks.some((b) => b.type === 'tool_use'),
      },
      liveKeys,
    )
  }

  // ── 直播账本只服务当前轮（2026-12-15 用户报告：运行中突然冒出一批「待执行」
  // tool 行，下一拍又整批消失，每个工具轮重复一次）──
  // 账本按 id 跨渲染累积流式 tool_use 块（OpenAI 逐 delta 的 tool_call 切片），
  // 原本的清账时机是宿主的 `!isStreaming` effect——但自动派发路径整回合不停在
  // 'streaming'（普通工具批从不把 agentStatus 落到 'executing'，见
  // execution-flow.handleToolUseResponse），isStreaming 在整个回合内不翻 false，
  // 上一轮已提交的块就以镜像里的陈旧克隆（status 冻结在 'pending'、参数可能
  // 截到一半）留在账本里，被下一轮的直播尾重播成一批幽灵「待执行」行——该轮
  // commit 的同一拍又整批消失。streamingBlocks 是引擎按当前请求全量重建的
  // 集合（每个 delta 整组替换），不在其中的账面条目按定义是上一轮（或换会话
  // 前那条会话）的残留——清掉。同轮之内 id 恒在集合里，累积行为不变。
  if (streamingBlocks.length === 0) {
    streamingToolAccum.clear()
  } else {
    const liveIds = new Set(
      streamingBlocks.filter((b) => b.type === 'tool_use').map((b) => (b as ToolUseBlock).id),
    )
    for (const id of streamingToolAccum.keys()) {
      if (!liveIds.has(id)) streamingToolAccum.delete(id)
    }
  }

  if (!isStreaming) return segs

  if (streamingBlocks.length > 0) {
    const thinkingBlocks = streamingBlocks.filter((b) => b.type === 'thinking' || b.type === 'redacted_thinking')
    const textBlocks = streamingBlocks.filter((b) => b.type === 'text')
    const toolBlocks = streamingBlocks.filter((b) => b.type === 'tool_use')

    // Streaming thinking JOINS the open execution segment (user spec
    // 2026-10-25, tenth ruling: message → thinking/tool_use open ONE segment,
    // subsequent blocks 塞入 it; the segment closes only at the next message).
    // The old separate strip fragmented the open segment into [group][strip].
    // Anti-freeze visibility is kept by the group header (ExecutionSegment
    // renders the live reasoning tail while receiving). The live slices are
    // FOUND within the segment (think/tool deltas may interleave) — never
    // appended twice.
    if (thinkingBlocks.length > 0) {
      const last = segs[segs.length - 1]
      if (last?.type === 'execution') {
        const existing = last.msgs.find((m) => m.id === 'streaming-think')
        if (existing) {
          existing.contentBlocks = thinkingBlocks
        } else {
          // 并进已有执行段 → 还是同一行：key 必须原样带走（否则换了对象即重挂）。
          segs[segs.length - 1] = {
            ...last,
            msgs: [...last.msgs, { role: 'assistant', id: 'streaming-think', createdAt: new Date().toISOString(), contentBlocks: thinkingBlocks }],
          }
        }
      } else {
        // 新开的思考段拿一个本轮铸的 key；它落地的 `__think` 切片提交时领走同一个
        // （adoptExecLiveKey），否则 commit 那一帧整组重挂 + 入场动画重播（闪烁）。
        const liveThinkKey = liveKeys ? (liveKeys.pendingThink ??= `live-think-${++liveKeys.seq}`) : undefined
        segs.push({
          type: 'execution',
          msgs: [{ role: 'assistant', id: 'streaming-think', createdAt: new Date().toISOString(), contentBlocks: thinkingBlocks }],
          ...(liveThinkKey ? { key: liveThinkKey } : {}),
        })
      }
    }
    // Text streams as a streaming segment. toolsStarted rides the round's
    // tool_use presence — streamingBlocks derives from currentAssistantBlocks,
    // so once the block exists it is in every tick until commit (the flag
    // never flips back within a round).
    if (textBlocks.length > 0) {
      // The key is minted once per round and outlives the round: the settled
      // segment adopts this exact string (adoptLiveKeys), so React reconciles
      // the tail into the finished paragraph instead of remounting it.
      const liveKey = liveKeys ? (liveKeys.pending ??= `live-${++liveKeys.seq}`) : undefined
      // 'streaming-text' follows the existing synthetic-id convention
      // ('streaming-think' / 'streaming-exec'): no host writes it anywhere, and
      // it never ends in '__text', so adoptLiveKeys cannot mistake it for a
      // settled paragraph (the guard there says so out loud anyway).
      segs.push({
        type: 'single',
        msg: { role: 'assistant', id: 'streaming-text', createdAt: '', contentBlocks: textBlocks },
        live: { toolsStarted: toolBlocks.length > 0 },
        ...(liveKey ? { key: liveKey } : {}),
      })
    }
    // Tool_use blocks: accumulate across renders and merge into a single synthetic message.
    if (toolBlocks.length > 0) {
      for (const tb of toolBlocks) {
        streamingToolAccum.set(tb.id, tb)
      }
      const accumulated = Array.from(streamingToolAccum.values())

      const lastSeg = segs[segs.length - 1]
      if (lastSeg?.type === 'execution') {
        const existingExec = lastSeg.msgs.find((m) => m.id === 'streaming-exec')
        if (existingExec) {
          // Merge accumulated blocks into the existing live slice
          existingExec.contentBlocks = Array.from(
            new Map<string, ContentBlock>(
              [...existingExec.contentBlocks, ...accumulated].map((b) => [
                b.type === 'tool_use' ? (b as ToolUseBlock).id : b.type,
                b,
              ] as [string, ContentBlock])
            ).values()
          )
          segs[segs.length - 1] = { ...lastSeg, msgs: [...lastSeg.msgs] }
        } else {
          segs[segs.length - 1] = {
            ...lastSeg,
            msgs: [...lastSeg.msgs, {
              role: 'assistant',
              id: 'streaming-exec',
              createdAt: new Date().toISOString(),
              contentBlocks: accumulated,
            }]
          }
        }
      } else {
        // 新开的工具段同思考段：本轮铸 key，commit 时由 `__exec` 切片领走。
        const liveExecKey = liveKeys ? (liveKeys.pendingExec ??= `live-exec-${++liveKeys.seq}`) : undefined
        segs.push({
          type: 'execution',
          msgs: [{
            role: 'assistant',
            id: 'streaming-exec',
            createdAt: new Date().toISOString(),
            contentBlocks: accumulated,
          }],
          ...(liveExecKey ? { key: liveExecKey } : {}),
        })
      }
    }
  }
  return segs
}
