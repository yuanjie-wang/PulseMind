import type { ContentBlock } from './agent'
import type { SandboxApprovalMode } from '../sandbox/policy'
import type { CompactionEvent } from '../agent-protocol/payloads'

export interface ConversationIndexEntry {
  id: string
  title: string
  lastMessage: string | null
  messageCount: number
  createdAt: string
  updatedAt: string
  summary?: string
  keywords?: string
  pinned?: boolean
  /** Owning project (welcome page picker); 'default' = none. */
  projectId?: string
  /** Resolved working directory (PLAN-0.4.0 M8); absent until first session. */
  workspaceDir?: string
  /** Summoned expert bound to this conversation (@-mention); absent when unbound. */
  expertId?: string
  /** How this conversation gates tool calls; absent = never chosen ('auto').
   *  Approval is per conversation — a project policy has no say in it. */
  approvalMode?: SandboxApprovalMode
  /** The LLM profile this conversation pinned itself to (composer's 模型下拉);
   *  absent = never chosen — the conversation follows the global default
   *  (`settings.activeProfileId`) and moves when the default moves. */
  profileId?: string
}

/** Fork result (2026-12-13): the list entry of the brand-new conversation the
 *  prefix was copied into. Shaped like what the sidebar's optimistic add needs
 *  (key/label/updatedAt/projectId) plus the storage facts a caller may log. */
export interface ConversationForkResult {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  messageCount: number
  projectId?: string
  workspaceDir?: string
}

export interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
  contentBlocks?: ContentBlock[]
  createdAt: string
  liked?: boolean
  favorited?: boolean
  processingMs?: number
  inputTokens?: number
  outputTokens?: number
  /** Provider-reported prefix cache hits inside inputTokens (OpenAI
   *  `prompt_cache_hit_tokens` / `prompt_tokens_details.cached_tokens`,
   *  Anthropic `cache_read_input_tokens`). Persisted as messages.cached_tokens
   *  so a finished task's true billable split stays auditable after the
   *  request dumps have been pruned. */
  promptCacheHitTokens?: number
  autoSummary?: boolean
  compressedIds?: string[]
}

export interface Conversation {
  id: string
  title: string
  messages: Message[]
  createdAt: string
  updatedAt: string
  summary?: string
  /** LLM-generated summary of the leading history dropped by hardTruncate (API-copy only, never shown). */
  historySummary?: string
  /** id of the first kept message at the time the summary was generated. */
  historySummaryFrontier?: string
  /** How this conversation gates tool calls; absent = never chosen (the
   *  shared default 全部确认). Read-only here — writes go through
   *  setConversationApprovalMode, and upserts never touch the column. */
  approvalMode?: SandboxApprovalMode
  /** The LLM profile this conversation pinned itself to; absent = follows the
   *  global default. Read-only here — writes go through
   *  setConversationProfile, and upserts never touch the column. */
  profileId?: string
  /** 压缩事实（最近一次 pass + 会话级累计次数/释放量）。hydrateConversation
   *  带回，冷打开的环形浮窗据此恢复「压缩策略」行；写入只走
   *  setLastCompaction，保存路径不碰这一列。 */
  lastCompaction?: CompactionEvent
}

export interface ToolResultBatchEntry {
  ref_id: string
  message_id: string
  block_index: number
  tool_use_id: string
  content: string
  is_error: number
}

export interface TokenStats {
  hourly: Array<{ time: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>
  daily: Array<{ date: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>
  monthly: Array<{ month: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>
}
