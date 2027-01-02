export type {
  Conversation,
  ConversationIndexEntry,
  Message,
  TokenStats,
  ToolResultBatchEntry,
  UsageAnalytics
} from '../../../shared/types/conversation'

import type { SandboxApprovalMode } from '../../../shared/sandbox/policy'

/**
 * A conversation as the sidebar renders it — the persisted index fields the list actually
 * needs. `updatedAt` is the last message time, shown as a relative duration under the title.
 */
export type ConversationListItem = {
  key: string
  label: string
  pinned?: boolean
  updatedAt?: string
  /** 会话建立时间（首次活动），悬停面板的「首次活动」行读它。 */
  createdAt?: string
  /** Owning project (welcome page picker); absent = default project. */
  projectId?: string
  /** Persisted message count as of the last list load (`ConversationIndexEntry`
   *  already carries it; the sidebar used to drop it). The hover info panel's
   *  「消息 N 条」 reads this. */
  messageCount?: number
  /** Tool-approval level for this conversation; absent = never chosen, i.e. the
   *  shared DEFAULT_APPROVAL_MODE (全部确认). */
  approvalMode?: SandboxApprovalMode
  /** 计划模式：true = 本会话处于只读规划模式（写/执行类工具被拦截，产出计划
   *  等待用户批准）。缺席/false = 执行模式。 */
  planMode?: boolean
}
