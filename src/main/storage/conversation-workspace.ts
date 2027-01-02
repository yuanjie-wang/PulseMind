// ── Conversation workspace resolution (PLAN-0.4.0 M8) ──
// Single entry point for "which directory does this conversation work in".
// Resolved ONCE per conversation and persisted on `conversations.workspace_dir`:
//   1. already stored → returned as-is (idempotent across restarts);
//   2. bound to a (non-default) project → the project's fixed workspace;
//   3. otherwise → a fresh `yyyyMMddHHmmss` folder under the global workspace,
//      minted (named + persisted) here but NOT created: the directory is
//      materialized on first genuine use — a file write into it (file-ops
//      creates parent dirs) or a shell cwd inside it (terminal ensures the
//      cwd). Idle chats therefore leave no empty folders behind.
// Callers: the agent-session IPC handler (local UI conversations). Routines,
// ws extension clients and spawn sub-agents pass their own workspaceDir and
// never go through here, so their behavior is unchanged.

import { existsSync } from 'node:fs'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { getDb } from './database'
import { WORKSPACE_DIR } from './index'
import { settingsStore } from './settings-store'
import { projectStore } from './project-store'
import { setConversationWorkspaceDir, deleteConversation, getConversationWorkspaceDir, getConversationProjectId } from './conversation.db'
import { DEFAULT_PROJECT_ID, projectWorkspaceDirs } from '../../shared/types/project'
import { conversationDirNameFor, formatConversationDirName, nextConversationDirName } from '../../shared/workspace-naming'
import { mainErrorMessage } from '../i18n'

/** Rows created before this process started are OLD conversations: the one-shot
 *  backfill below must never claim them even when it runs late (a stub row from
 *  setConversationProject/saveConversation can exist before resolution). */
const PROCESS_START_ISO = new Date().toISOString()

let backfillDone = false

/** Give every pre-existing conversation the global workspace as its working
 *  directory, so resuming an old conversation keeps its historical behavior
 *  instead of minting a fresh timestamped folder (D-decision: 回填全局 workspace).
 *  Called from the startup sequence and again (cheap no-op) before the first
 *  resolution; safe to call repeatedly. */
export async function backfillConversationWorkspaces(): Promise<void> {
  if (backfillDone) return
  try {
    const settings = await settingsStore.get()
    const dir = settings.workspaceDir || WORKSPACE_DIR
    getDb()
      .prepare('UPDATE conversations SET workspace_dir = ? WHERE workspace_dir IS NULL AND created_at < ?')
      .run(dir, PROCESS_START_ISO)
    backfillDone = true
  } catch (err) {
    // Left un-backfilled, old conversations would get timestamped folders on
    // next resume — retry on the next resolution rather than caching the failure.
    console.warn('[workspace] workspace_dir backfill failed, will retry:', err)
  }
}

async function globalWorkspaceDir(): Promise<string> {
  const settings = await settingsStore.get()
  return settings.workspaceDir || WORKSPACE_DIR
}

/** Mint `<global workspace>/yyyyMMddHHmmss` (collision-safe: `-2`, `-3`…) —
 *  the NAME only: no mkdir. The path is persisted immediately so it is stable
 *  for the conversation's life, while the directory itself materializes at the
 *  first write/exec that needs it (user report 2026-09-20: idle chats were
 *  leaving an empty timestamped folder per conversation). "Taken" is therefore
 *  the DISK listing plus every persisted mint under this base — a mint that
 *  has not materialized yet is invisible to the readdir, so batch rows
 *  dispatched in the same second (routine batch, PLAN-routine-batch) would
 *  otherwise all claim one name and share a workspace. Two resolutions racing
 *  inside the same tick can still interleave read-then-persist; the batch
 *  runner serializes its mints for exactly that reason. */
async function createTimestampedWorkspaceDir(convId: string): Promise<string> {
  const base = await globalWorkspaceDir()
  const preferred = conversationDirNameFor(convId) ?? formatConversationDirName(new Date())
  const onDisk = existsSync(base) ? await readdir(base) : []
  const persisted = getDb()
    .prepare('SELECT workspace_dir FROM conversations WHERE workspace_dir IS NOT NULL')
    .all() as Array<{ workspace_dir: string }>
  const existing = new Set(onDisk)
  for (const row of persisted) {
    if (dirname(row.workspace_dir) === base) existing.add(basename(row.workspace_dir))
  }
  return join(base, nextConversationDirName([...existing], preferred))
}

/** Resolve (and persist) the conversation's working directory. */
export async function resolveConversationWorkspace(convId: string, explicitProjectId?: string): Promise<string> {
  await backfillConversationWorkspaces()

  const row = getDb()
    .prepare('SELECT workspace_dir, project_id FROM conversations WHERE id = ?')
    .get(convId) as { workspace_dir: string | null; project_id: string | null } | undefined
  if (row?.workspace_dir) return row.workspace_dir

  const boundProjectId = explicitProjectId && explicitProjectId !== DEFAULT_PROJECT_ID
    ? explicitProjectId
    : (row?.project_id && row.project_id !== DEFAULT_PROJECT_ID ? row.project_id : undefined)

  let dir: string | undefined
  if (boundProjectId) {
    const project = await projectStore.get(boundProjectId).catch(() => null)
    if (project?.workspaceDir) {
      // The project's dir is normally materialized at creation; recreate it if
      // it was deleted on disk. Failing hard (instead of falling through to a
      // timestamped dir) keeps the jail root consistent.
      try {
        await mkdir(project.workspaceDir, { recursive: true })
      } catch (err) {
        throw new Error(await mainErrorMessage('workspaceDirUnavailable', { dir: project.workspaceDir, reason: err instanceof Error ? err.message : String(err) }))
      }
      dir = project.workspaceDir
    }
  }
  if (!dir) dir = await createTimestampedWorkspaceDir(convId)

  setConversationWorkspaceDir(convId, dir)
  return dir
}

/** Every workspace directory this conversation may touch: its active
 *  `workspace_dir` first, then the bound project's other workspaces. Used by
 *  callers that need a multi-root allow-list (browser screenshot save /
 *  file upload jail) rather than the single active directory. */
export async function getConversationWorkspaceDirs(convId: string): Promise<string[]> {
  const active = getConversationWorkspaceDir(convId)
  let projectDirs: string[] = []
  const projectId = getConversationProjectId(convId)
  if (projectId && projectId !== DEFAULT_PROJECT_ID) {
    const project = await projectStore.get(projectId).catch(() => null)
    if (project) projectDirs = projectWorkspaceDirs(project)
  }
  const out: string[] = []
  const push = (dir: string | null | undefined): void => {
    const trimmed = typeof dir === 'string' ? dir.trim() : ''
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  push(active)
  for (const dir of projectDirs) push(dir)
  return out
}

/** PLAN-extension-handoff（user 2026-11-08 实机反馈「工作区不对，不是会话的
 *  独立工作区」）：hosted 会话的 sandbox 兜底是**全局 workspace 根**
 *  （session-manager 的 `workspaceDir || settings.workspaceDir || WORKSPACE_DIR`），
 *  且该值会被一路持久化进 `conversations.workspace_dir`——此后 resolve 的
 *  「row 有值即返回」会让全局根永远冒充会话独立工作区。这里把它当成
 *  「未分配」：等于全局根（或空）就清掉重铸一个会话自己的时间戳目录。
 *  幂等：真正的项目绑定/既有独立目录原样返回。 */
export async function ensureHostedConversationWorkspace(convId: string): Promise<string> {
  await backfillConversationWorkspaces()
  const settings = await settingsStore.get()
  const globalRoots = new Set([settings.workspaceDir || WORKSPACE_DIR, WORKSPACE_DIR])
  const row = getDb()
    .prepare('SELECT workspace_dir FROM conversations WHERE id = ?')
    .get(convId) as { workspace_dir: string | null } | undefined
  const current = row?.workspace_dir
  if (current && !globalRoots.has(current)) return current
  if (current) {
    // 清掉被全局根污染的持久化值，再走正常铸造
    getDb().prepare('UPDATE conversations SET workspace_dir = NULL WHERE id = ?').run(convId)
  }
  const dir = await createTimestampedWorkspaceDir(convId)
  setConversationWorkspaceDir(convId, dir)
  return dir
}

/** Whether this row's workspace_dir may be DELETED with its conversation:
 *  only a per-conversation folder minted under the global workspace. The
 *  exclusions are the two shapes that point somewhere else:
 *  - a project binding: the project's dir is the user-picked jail root shared
 *    by every conversation of the project — never ours to remove (and it COULD
 *    live inside the global workspace by the user's choice, so the project
 *    check is the load-bearing one, not the dirname one);
 *  - the startup backfill rows (backfillConversationWorkspaces), which carry
 *    the global workspace dir ITSELF — deleting one would wipe the whole tree;
 *  - anything whose parent is not the CURRENT global base (the base moved via
 *    settings since the mint — conservative: keep the folder).
 *  Pure so tests can drive the guard matrix directly. */
export function isDeletableConversationWorkspace(
  workspaceDir: string | null | undefined,
  projectId: string | null | undefined,
  globalBase: string,
): boolean {
  if (!workspaceDir) return false
  if (projectId && projectId !== DEFAULT_PROJECT_ID) return false
  if (workspaceDir === globalBase) return false
  return dirname(workspaceDir) === globalBase
}

/** Delete a conversation's minted workspace folder (session-limit / retention eviction).
 *  Best-effort by contract: false on any refusal or IO failure — a leftover
 *  folder is the status quo the feature improves on, never a reason to fail
 *  the conversation delete that follows.
 *
 *  分叉共享守卫（2026-12-13）：forkConversation 让分叉会话原样共享源会话的
 *  workspace_dir（文件语境跟随）。因此 minted 目录还可能被别的活会话引用——
 *  只要存在另一行未软删的会话指向同一目录，这里就不删（一条查询，不引入
 *  引用计数表）。分叉全部删除后，源会话的清理路径自然恢复可删。 */
export async function deleteConversationWorkspace(convId: string): Promise<boolean> {
  try {
    const row = getDb()
      .prepare('SELECT workspace_dir, project_id FROM conversations WHERE id = ?')
      .get(convId) as { workspace_dir: string | null; project_id: string | null } | undefined
    if (!row) return false
    const dir = row.workspace_dir
    if (!dir) return false
    const base = await globalWorkspaceDir()
    if (!isDeletableConversationWorkspace(dir, row.project_id, base)) return false
    const shared = getDb()
      .prepare('SELECT 1 FROM conversations WHERE workspace_dir = ? AND id <> ? AND deleted_at IS NULL LIMIT 1')
      .get(dir, convId)
    if (shared) return false
    await rm(dir, { recursive: true, force: true })
    return true
  } catch (err) {
    console.warn(`[workspace] workspace deletion for ${convId} refused/failed:`, err)
    return false
  }
}

/** The ONE entry the automatic delete paths converge on (review 2026-10-12
 *  中2): workspace folder first — guard-checked, best-effort — then the row.
 *  Workspace BEFORE the row because the guard reads the row's project binding
 *  and stored dir. Without this convergence the 12h disk bound lived only on
 *  the renderer's session-limit eviction: any retention policy (conversation or
 *  routine-run) deleted rows while their minted folders accumulated forever,
 *  orphaned — with the row gone there was nothing left to account for them.
 *  Manual deletes (chat list) deliberately do NOT ride this — the user ruling
 *  keeps a manual delete's outputs on disk; they go through the
 *  CONVERSATION_DELETE IPC handler without the deleteWorkspace flag. */
export async function deleteConversationWithWorkspace(convId: string): Promise<void> {
  await deleteConversationWorkspace(convId)
  deleteConversation(convId)
}

// ── 悬空工作区检测（worktree parity，2026-12-16）──
// 检测本体在 ./workspace-status（独立叶子模块：conversation-workspace 拖
// better-sqlite3 链，classify 要进 vitest 单测就必须不碰 DB）。这里只保留
// 再导出，既有 import 面（session-manager 等）不改也能用。

export { classifyWorkspaceDirStatus, type WorkspaceDirStatus } from './workspace-status'

// ── 软删除保留期（2026-12-12 Nielsen 审查 P0-2）──
// CONVERSATION_DELETE 现在只打 deleted_at 标记（conversation.db.ts）；真删收敛
// 到这里：过了保留期的软删行先删 minted 工作区目录（守卫照旧：项目绑定行、
// 全局根本身、基址漂移过的目录永不触碰），再删行。这把会话上限逐出（maxConversations）的
// 「逐出即删目录」退后了一个 30 天宽限期——撤销窗与磁盘回收各得其所。
// 启动（runDeferredDbMaintenance 的同一段 setTimeout）与系统唤醒各跑一次。
export const SOFT_DELETE_RETENTION_DAYS = 30

/** Purge soft-deleted conversations past the retention window. Returns the
 *  number of rows really deleted (a per-row best-effort failure skips that
 *  row — it retries on the next sweep). */
export async function purgeExpiredDeletedConversations(retentionDays: number = SOFT_DELETE_RETENTION_DAYS): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString()
  let rows: Array<{ id: string }>
  try {
    rows = getDb()
      .prepare('SELECT id FROM conversations WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT 200')
      .all(cutoff) as Array<{ id: string }>
  } catch (err) {
    console.warn('[workspace] purge query failed (deleted_at column missing on old db?):', err)
    return 0
  }
  let purged = 0
  for (const row of rows) {
    try {
      await deleteConversationWorkspace(row.id)
      deleteConversation(row.id)
      purged++
    } catch (err) {
      console.warn(`[workspace] purge of ${row.id} failed, will retry next sweep:`, err)
    }
  }
  return purged
}
