import type { ContentBlock, TextBlock, ToolUseBlock, ToolResultBlock, ThinkingBlock, RedactedThinkingBlock, ImageBlock } from '../../../shared/types/agent'

export type { ContentBlock, TextBlock, ToolUseBlock, ToolResultBlock, ThinkingBlock, RedactedThinkingBlock, ImageBlock }

// --- Agent Loop Status ---

/** 回合是怎么收尾的（2026-11-12）：纯观测字段，不参与任何分支判定。
 *  adapter 的原始 stop_reason 经 classifyStopReason 收敛到这几个词；未识别的
 *  （pause_turn / refusal / null）落 'unknown' —— 归一化本身是另一件事，这里
 *  只做分类，不做纠偏：把 pause_turn 当完成还是当续跑，得单独裁。 */
export type TurnStopReason = 'end_turn' | 'max_tokens' | 'tool_use' | 'stop_sequence' | 'unknown'

export type AgentStatus =
  | { status: 'idle' }
  /** 已受理、等全局并发槽位（main 的 MAX_CONCURRENT_LOOPS）：回合还没开跑，
   *  用户消息也还没进转录。它是「在跑」，不是「空闲」——welcome 门与侧栏灯
   *  都必须照活处理（2026-12-04 用户报「首条消息发出去了，界面还停在
   *  welcome」）。扩展面板的 STATUS_LABELS 早就带着 '排队中'，这里补上同一词。 */
  | { status: 'queued'; queuePosition?: number; queueLength?: number; queueLimit?: number }
  | { status: 'streaming' }
  | { status: 'retrying'; message: string; attempt: number; maxRetries: number; delay: number
      /** The session's effective context window when this retry armed an
       *  overflow re-aim (parsed off the provider's own rejection) — the ring
       *  denominator's live hint. Optional; only the overflow-retry shape sets
       *  it, every other retrying status leaves it out. */
      contextWindow?: number }
  | { status: 'awaiting_approval'; tools: ToolUseBlock[] }
  | { status: 'awaiting_user_input'; tools: ToolUseBlock[] }
  | { status: 'executing'; toolUseId: string }
  | { status: 'completed'; stopReason?: TurnStopReason }
  | { status: 'error'; error: string }
  | { status: 'awaiting_extension'; currentCount: number; limit: number }
  | { status: 'awaiting_continue'; subAgentCount?: number }

/** Mid-stream steering outcome (PLAN-mid-stream-steer M1): the engine's answer
 *  to a steer attempt. Rejections are structured so the UI can fall back to
 *  the staging path instead of losing the text.
 *
 *  `buffered` (PLAN-mid-stream-steer M2, 2026-12-13): accepted while tools are
 *  executing — the message is queued and lands at the next loop boundary, so
 *  the turn keeps running (no abort). The UI may hint 「工具完成后生效」. */
export type SteerOutcome =
  | { ok: true; buffered?: boolean }
  | { ok: false; reason: 'not_streaming' | 'no_active_stream' | 'empty'; status?: AgentStatus['status'] }

// --- Agent Message ---

export interface AgentMessage {
  id: string
  role: 'user' | 'assistant'
  contentBlocks: ContentBlock[]
  createdAt: string
  processingMs?: number
  /** 首字延迟（ms，2027-01-02 性能统计）：请求发出 → 首个内容/思考/工具块
   *  到达。与 processingMs 的回合墙钟语义正交，专供性能面板。 */
  ttftMs?: number
  /** 单次请求耗时（ms，2027-01-02）：请求发出 → 流结束。不是 processingMs
   *  （后者是回合语义，会被 stampTurnDuration 覆盖为整轮时长）。 */
  requestMs?: number
  inputTokens?: number
  outputTokens?: number
  promptCacheHitTokens?: number
  /** 本回合的收尾方式（2026-11-12，runtime mark——只在
   *  内存里活）：max_tokens = 输出被长度上限切断、可能半截话，与 end_turn
   *  （模型自己停的）必须能分开。messages 表还没有这一列，落库要连带 DDL、
   *  老库 ALTER 与 conversation.db 四处读写，另案处理。 */
  stopReason?: TurnStopReason
  liked?: boolean
  favorited?: boolean
  autoSummary?: boolean
  compressedIds?: string[]
}

// --- Plan (v2 DAG — the model lives in shared so the main process and the
// extension reducer see the same shape; PLAN-plan-dag D10) ---

export type { Plan, PlanNode, PlanNodeStatus } from '../../../shared/types/plan'

// --- Helper: convert content blocks to Anthropic API format ---

export function contentBlocksToApi(
  blocks: ContentBlock[]
): string | Array<Record<string, unknown>> {
  if (blocks.length === 1 && blocks[0].type === 'text') {
    return blocks[0].text
  }

  return blocks.map((block) => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text }
      case 'thinking':
        return {
          type: 'thinking',
          thinking: block.thinking,
          ...(block.signature ? { signature: block.signature } : {})
        }
      case 'redacted_thinking':
        return { type: 'redacted_thinking', data: block.data }
      case 'tool_use':
        return {
          type: 'tool_use',
          id: block.id,
          name: block.name,
          input: block.input
        }
      case 'tool_result':
        return {
          type: 'tool_result',
          tool_use_id: block.tool_use_id,
          content: block.content,
          ...(block.is_error ? { is_error: true } : {})
        }
      default:
        return { type: 'text', text: '' }
    }
  })
}
