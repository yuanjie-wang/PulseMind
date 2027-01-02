// ── Background-tasks store (PLAN-background-tasks D) ──
// The renderer-side registry of each live session's RUNNING background
// processes, keyed by conversation id, so the floating strip (ChatView's
// navTopSlot) can list task names without threading the session mirror through
// component layers. One writer: useConversationEngine's event fold — a
// tool_status diff that carries backgroundPid upserts a row (the label comes
// off the tool block in the mirror at that same beat), the background_task
// exit event removes it. Nothing here persists: a restart gives every
// conversation a fresh engine, and background processes never survive it
// anyway. Deliberately separate from bgRunningCounts — that map feeds the
// sidebar light (a number per session); this one feeds the panel (rows).

import { create } from 'zustand'

export interface BackgroundTaskRow {
  pid: number
  /** The command's first line, truncated — what the strip and the hover card
   *  show as the task name. Falls back to the tool name when the block carried
   *  no command-shaped input. */
  label: string
  startedAt: number
}

/** Live background sub-agent / plan ledger row (PLAN-subagent-unification M3).
 *  Mirrors BackgroundTaskRecord but only the fields the floating strip needs:
 *  queued/running rows only, removed by the next ledger snapshot on settle. */
export interface BackgroundAgentTaskRow {
  id: string
  kind: 'subagent' | 'plan-node' | 'plan'
  title: string
  status: string
  result?: Record<string, unknown>
  subConversationId?: string
  planId?: string
  createdAt?: string
}

/** Workspace code-index build row (2027-01-02：索引构建从工作区页签条搬进
 *  后台任务条，与 exec/子代理同一悬浮面). Index builds are project-scoped,
 *  not conversation-scoped, so these rows live in a single global slice —
 *  every conversation's strip sees the same workspace index task. Only live
 *  builds and failures are tasks; coverage caveats (unsupported/oversize/cap)
 *  are reported by code_index query notes, not as a permanent background pill. */
export interface CodeIndexTaskRow {
  root: string
  label: string
  state: 'scanning' | 'error'
  scanPhase?: 'walking' | 'scanning' | 'resolving'
  filesDone?: number
  filesTotal?: number
  currentFile?: string | null
  error?: string
}

interface BackgroundTasksState {
  byConversation: Record<string, BackgroundTaskRow[]>
  /** Live background sub-agent/plan rows keyed by root conversation. The same
   *  event-driven ledger that feeds the strip; kept alongside exec rows so
   *  ChatView/sidebar presence and the transcript card marker share one
   *  renderer source of truth. */
  agentsByConversation: Record<string, BackgroundAgentTaskRow[]>
  /** Global workspace index-build rows (see CodeIndexTaskRow). */
  indexTasks: CodeIndexTaskRow[]
  /** Upsert one row per session (dedupe by pid — the same pid's duplicate
   *  diff / replay must not stack rows). */
  upsert: (conversationId: string, row: BackgroundTaskRow) => void
  /** The process exited (background_task exit event): forget the row. */
  remove: (conversationId: string, pid: number) => void
  /** Replace the live background sub-agent/plan snapshot for one conversation. */
  setAgentTasks: (conversationId: string, tasks: BackgroundAgentTaskRow[]) => void
  /** Replace the workspace index-build rows (polled from code-index:status). */
  setIndexTasks: (tasks: CodeIndexTaskRow[]) => void
  /** The conversation's mirror was evicted: forget its rows. */
  drop: (conversationId: string) => void
}

const truncate = (text: string, cap: number): string => {
  const first = text.trim().split('\n', 1)[0]
  return first.length > cap ? `${first.slice(0, cap - 1)}…` : first
}

/** The display label for a background task, from the tool block the engine
 *  settled with a backgroundPid. The model-supplied short `name` wins (the
 *  exec manual makes it a requirement for background:true); the raw command
 *  is the fallback, then query, then the tool name. */
export function backgroundTaskLabel(blockInput: unknown, toolName: string): string {
  const input = (blockInput ?? {}) as Record<string, unknown>
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (name) return truncate(name, 40)
  const command = typeof input.command === 'string' ? input.command.trim() : ''
  if (command) return truncate(command, 64)
  const query = typeof input.query === 'string' ? input.query.trim() : ''
  if (query) return truncate(query, 64)
  return toolName
}

/** The strip row label when seeding from the main-side ownership table
 *  (conversation re-open, 2026-12-29): the table stores `name || command` as
 *  one string, so the live rows' name/command split is not available — one
 *  command-shaped truncation covers both. */
export function backgroundTaskLabelFromList(text: string): string {
  return truncate(text, 64)
}

const normalizeAgentTask = (task: BackgroundAgentTaskRow): BackgroundAgentTaskRow => ({
  id: String(task.id ?? ''),
  kind: task.kind === 'plan' || task.kind === 'plan-node' ? task.kind : 'subagent',
  title: String(task.title ?? ''),
  status: String(task.status ?? 'running'),
  ...(task.result ? { result: task.result } : {}),
  ...(task.subConversationId ? { subConversationId: task.subConversationId } : {}),
  ...(task.planId ? { planId: task.planId } : {}),
  ...(task.createdAt ? { createdAt: task.createdAt } : {}),
})

export const useBackgroundTasksStore = create<BackgroundTasksState>()((set) => ({
  byConversation: {},
  agentsByConversation: {},
  indexTasks: [],

  upsert: (conversationId, row) =>
    set((s) => {
      const rows = s.byConversation[conversationId] ?? []
      const existing = rows.findIndex((r) => r.pid === row.pid)
      if (existing >= 0) {
        if (rows[existing].label === row.label) return s
        const next = rows.slice()
        next[existing] = row
        return { byConversation: { ...s.byConversation, [conversationId]: next } }
      }
      return { byConversation: { ...s.byConversation, [conversationId]: [...rows, row] } }
    }),

  remove: (conversationId, pid) =>
    set((s) => {
      const rows = s.byConversation[conversationId]
      if (!rows) return s
      const next = rows.filter((r) => r.pid !== pid)
      if (next.length === rows.length) return s
      const byConversation = { ...s.byConversation }
      if (next.length === 0) delete byConversation[conversationId]
      else byConversation[conversationId] = next
      return { byConversation }
    }),

  setAgentTasks: (conversationId, tasks) =>
    set((s) => {
      const next = tasks.map(normalizeAgentTask)
      const prev = s.agentsByConversation[conversationId]
      if (JSON.stringify(prev ?? []) === JSON.stringify(next)) return s
      const agentsByConversation = { ...s.agentsByConversation }
      if (next.length === 0) delete agentsByConversation[conversationId]
      else agentsByConversation[conversationId] = next
      return { agentsByConversation }
    }),

  setIndexTasks: (tasks) =>
    set((s) => {
      if (JSON.stringify(s.indexTasks) === JSON.stringify(tasks)) return s
      return { indexTasks: tasks }
    }),

  drop: (conversationId) =>
    set((s) => {
      const hasExec = conversationId in s.byConversation
      const hasAgents = conversationId in s.agentsByConversation
      if (!hasExec && !hasAgents) return s
      const byConversation = { ...s.byConversation }
      delete byConversation[conversationId]
      const agentsByConversation = { ...s.agentsByConversation }
      delete agentsByConversation[conversationId]
      return { byConversation, agentsByConversation }
    }),
}))
