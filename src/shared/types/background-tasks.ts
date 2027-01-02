/** Background task ledger records (PLAN-subagent-unification M3). */
export type BackgroundTaskKind = 'subagent' | 'plan-node' | 'plan'
export type BackgroundTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted'

export interface BackgroundTaskRecord {
  id: string
  rootConversationId: string
  kind: BackgroundTaskKind
  title: string
  status: BackgroundTaskStatus
  subConversationId?: string
  planId?: string
  createdAt: string
  finishedAt?: string
  /** Opaque result/detail payload (status text, notifications consumed marker, …). */
  result?: Record<string, unknown>
}

/** Optional host surface for ledger persistence + wakeup (main-hosted engines). */
export interface BackgroundTaskHostApi {
  backgroundTaskUpsert?: (task: BackgroundTaskRecord) => Promise<void>
  backgroundTaskList?: (rootConversationId: string) => Promise<BackgroundTaskRecord[]>
  /** Fire-and-forget: trigger session-manager's idle delivery path. */
  notifyBackgroundEvent?: (rootConversationId: string) => void
}

/** Engine background notice (process exit or background subagent/plan lifecycle). */
export interface BackgroundNotice {
  /** Absent/process for classic background exec exits. */
  kind?: 'process' | 'subagent' | 'plan'
  pid?: number
  code?: number | null
  command?: string
  id?: string
  /** Follow-up handle accepted by spawn_agent { agentId } — the sub-agent's
   *  subConversationId (for subagent notices; distinct from the ledger id). */
  agentId?: string
  title?: string
  status?: string
  detail?: string
}
