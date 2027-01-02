import type { Conversation, Message } from '../../../shared/types/conversation'
import type { AgentMessage, ContentBlock, ToolUseBlock } from '../types/agent'

/** Strip runtime-only fields from content blocks before persistence. */
function sanitizeContentBlocks(blocks: ContentBlock[]): ContentBlock[] {
  return blocks.map((b) => {
    if (b.type === 'tool_use') {
      // status is a runtime UI-only concern — never persist it,
      // otherwise partially-executed tools can show stale 'running' status on reload.
      // THE exception is 'rejected' (2026-10-10): a rejection also writes a
      // tool_result (the loop needs one to continue), so the reload rule
      // "tool_result exists → completed" used to flip every rejected call to
      // completed — the rejection glyph (MessageGroup) and the execution
      // segment's rejection count (ExecutionSegment) vanished after a reload.
      // 'rejected' is terminal, cannot go stale, and nothing else restores it.
      if (b.status === 'rejected') return b
      const rest = { ...b } as ToolUseBlock & { status?: string }
      delete rest.status
      return rest as ContentBlock
    }
    return b
  })
}

/** Convert AgentMessage[] to Conversation for storage. `turnElapsedMs` 是运行中
 *  回合的 TurnClock 累计（useConversationPersistence 快照传入）：落成最后一条
 *  assistant 消息上的**近似总章**——关应用/崩溃终结的回合没有终局盖章机会，
 *  重启后至少显示「到最后一次存档为止」的真实工作时长；正常收口的回合由
 *  stampTurnDuration 的精确总章覆盖（Math.max 兜 parked-banked 与末轮单值
 *  的极端倒挂）。不传 = 行为逐字节不变（子代理存档、hosted 等其余调用方）。 */
export function agentMessagesToConversation(
  msgs: AgentMessage[],
  convId: string,
  title: string,
  turnElapsedMs?: number
): Conversation {
  const now = new Date().toISOString()
  const conversation: Conversation = {
    id: convId,
    title,
    messages: msgs.map((m, i) => {
      // `content` is the human-facing preview/search column (sidebar last
      // message, welcome echo, keyword search). A slash-command turn stores
      // the user's invocation there, not the expanded prompt template — the
      // template itself still rides contentBlocks JSON for the model/history.
      const textBlocks = m.contentBlocks.filter((b) => b.type === 'text')
      const textContent =
        textBlocks
          .map((b) => (b as { type: 'text'; text: string; commandInvocation?: string }).commandInvocation)
          .find((v) => !!v) ||
        textBlocks
          .map((b) => (b as { type: 'text'; text: string }).text)
          .join('\n') || ''

      return {
        id: m.id || `msg_${convId}_${i}_${Date.now()}`,
        role: m.role,
        content: textContent,
        contentBlocks: sanitizeContentBlocks(m.contentBlocks),
        createdAt: m.createdAt || now,
        liked: m.liked,
        favorited: m.favorited,
        processingMs: m.processingMs,
        ttftMs: m.ttftMs,
        requestMs: m.requestMs,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        promptCacheHitTokens: m.promptCacheHitTokens
      }
    }),
    createdAt: now,
    updatedAt: now
  }
  if (turnElapsedMs != null) {
    for (let i = conversation.messages.length - 1; i >= 0; i--) {
      if (conversation.messages[i].role !== 'assistant') continue
      conversation.messages[i].processingMs = Math.max(conversation.messages[i].processingMs ?? 0, turnElapsedMs)
      break
    }
  }
  return conversation
}

/** Convert stored Message[] to AgentMessage[]. */
export function storedMessagesToAgentMessages(msgs: Message[]): AgentMessage[] {
  const toolResultIds = new Set<string>()

  const agentMsgs: AgentMessage[] = msgs.map((m) => {
    const blocks: ContentBlock[] =
      m.contentBlocks && m.contentBlocks.length > 0
        ? m.contentBlocks
        : [{ type: 'text' as const, text: m.content || '' }]

    // Collect tool_result IDs during first pass to avoid a second iteration
    for (const b of blocks) {
      if (b.type === 'tool_result') toolResultIds.add(b.tool_use_id)
    }

    return {
      id: m.id,
      role: m.role,
      contentBlocks: blocks,
      createdAt: m.createdAt,
      liked: m.liked,
      favorited: m.favorited,
      processingMs: m.processingMs,
      ttftMs: m.ttftMs,
      requestMs: m.requestMs,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      promptCacheHitTokens: m.promptCacheHitTokens,
      autoSummary: m.autoSummary,
      compressedIds: m.compressedIds
    } as AgentMessage
  })

  // Derive tool_use status from tool_result presence (status is stripped on save
  // since it's a runtime-only concern — restore it here so the UI shows completion).
  // A block that PERSISTED a status keeps it: 'rejected' survives sanitization
  // precisely so this derivation does not overwrite it with completed.
  if (toolResultIds.size > 0) {
    for (const msg of agentMsgs) {
      for (const b of msg.contentBlocks) {
        if (b.type === 'tool_use' && toolResultIds.has(b.id)) {
          const tool = b as ToolUseBlock
          if (tool.status === undefined) tool.status = 'completed'
        }
      }
    }
  }

  return agentMsgs
}

