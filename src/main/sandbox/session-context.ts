// ── Session sandbox context (PLAN-0.4.0 M3.5) ──
// The engine runs in the main process against a SINGLETON host (mainHost), so
// host calls carry no session identity. The session manager wraps every engine
// entry point that can execute tools (ask, engineCall) in this AsyncLocalStorage
// context; the file-ops and terminal services read it to adjudicate (write
// jail + cwd confinement against the session's workspace).

import { AsyncLocalStorage } from 'node:async_hooks'
import type { SandboxApprovalMode } from '../../shared/sandbox/policy'

export interface SessionSandboxContext {
  sessionId: string
  workspaceDir: string
  /** All workspaces of the session's bound project (primary + extras). The
   *  write jail widens to every dir here; relative paths still resolve against
   *  the active `workspaceDir`. Absent/empty = single-workspace session. */
  workspaceDirs?: string[]
  /** The session's effective approval level, mirrored from the engine here
   *  because the guard runs in the services layer (no access to engine opts).
   *  Only 'no-sandbox' changes a judgment: guardFsTarget lifts the workspace
   *  write jail for it. Kept in step by session-manager's
   *  syncSandboxApprovalMode at creation, on every option refresh and on a
   *  live 授权 switch — a stale value here would either strand the widening or
   *  apply it after the user narrowed back. Absent = the ordinary jail. */
  approvalMode?: SandboxApprovalMode
  /** Exec prefixes the user approved with 「本会话总是允许」 (PLAN-coding-contract
   *  #5/#6). Deliberately not in the DB: the exception is a promise about THIS
   *  conversation, and a new session starting clean IS the feature. Keys are
   *  produced/matched by shared/sandbox/command-allowlist.ts. */
  execAllowlist: Set<string>
  /** OS pids this session spawned with `background: true` (P0-3 #14/#15):
   *  exec_logs / exec_kill answer ONLY for these, and session teardown reaps
   *  the live ones (terminal.svcReapBackgroundPids). A pid stays here after the
   *  process exits on its own — exec_logs must still read its log tail to
   *  discover the `[exited code=N]` line. */
  backgroundPids: Set<number>
  /** Absolute paths of git worktrees THIS session created via the agent tool
   *  face (`git_worktree_add`, worktree capability 2026-12-15), registered by
   *  git.service at creation time. They join the write jail (guard's
   *  extraWritableRoots) and the git write gate as extra roots — the model
   *  works inside the tree while its workspace (the user's checkout) stays
   *  untouched. Runtime list, but NOT runtime-only since worktree parity
   *  follow-up (2026-12-17): grants are persisted per session in
   *  `session_worktrees` (via the grant listener below) and re-hydrated when
   *  the session is rebuilt, so a conversation that created a tree keeps
   *  write access to it across restarts; missing directories are dropped on
   *  load. Conversations bound to a tree through the session/project face need
   *  no registration — the tree IS their workspaceDir. */
  worktreeDirs: string[]
}

export const sessionSandbox = new AsyncLocalStorage<SessionSandboxContext>()

/** Current session context, or null outside any session (renderer-initiated
 *  utilities — knowledge import, attachments). */
export function currentSessionSandbox(): SessionSandboxContext | null {
  return sessionSandbox.getStore() ?? null
}

// ── Background-exit push (2026-10-28 后台任务唤醒) ──
// terminal.ts discovers a background process's death inside its child 'exit'
// handler — the one moment main knows (pid, code) and can name the owning
// session (the spawn-time sandbox context). Session-manager registers a
// listener here to enqueue a wake-up notice on the owning engine; terminal
// fires it. A listener REGISTRY rather than a direct import: session-manager
// already sits above the services layer, and a service → manager import would
// invert the dependency arrow for one call (setHookWindowOpenListener /
// gate-escape are the same shape). The exit path must never break, so the
// notify swallows everything.
type BackgroundExitListener = (sessionId: string, pid: number, code: number | null) => void

let backgroundExitListener: BackgroundExitListener | null = null

export function setSessionBackgroundExitListener(fn: BackgroundExitListener | null): void {
  backgroundExitListener = fn
}

export function notifySessionBackgroundExit(sessionId: string, pid: number, code: number | null): void {
  try {
    backgroundExitListener?.(sessionId, pid, code)
  } catch { /* the process is dead either way; the log tail still reports it */ }
}

// ── Worktree grant persistence (worktree follow-up, 2026-12-17) ──
// git.service is below the storage layer (it must stay importable without the
// better-sqlite3 Electron-ABI chain — tests/git-worktree.test.ts runs in plain
// Node), so it cannot write the session_worktrees table itself. Same registry
// shape as the background-exit listener: session-manager subscribes and owns
// the DB write. A failed persistence must never break the tree creation — the
// in-memory grant still works for this process.
type WorktreeGrantListener = (sessionId: string, treePath: string) => void

let worktreeGrantListener: WorktreeGrantListener | null = null

export function setSessionWorktreeGrantListener(fn: WorktreeGrantListener | null): void {
  worktreeGrantListener = fn
}

export function notifySessionWorktreeGrant(sessionId: string, treePath: string): void {
  try {
    worktreeGrantListener?.(sessionId, treePath)
  } catch { /* persistence is best-effort; the live ctx grant already exists */ }
}
