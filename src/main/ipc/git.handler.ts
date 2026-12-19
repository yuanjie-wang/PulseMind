import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import type { GitAction, GitResult, GitWorktreeMutation } from '../../shared/types/git'
import { invokeGitAction } from '../git/git.service'
import { agentSessionManager } from '../agent/session-manager'

/** Basic shape guard — the service does the authoritative work. */
function isGitAction(value: unknown): value is GitAction {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.action === 'string' && typeof v.cwd === 'string' && v.cwd.length > 0
}

export function registerGitHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.GIT_INVOKE, async (_event, action: GitAction): Promise<GitResult> => {
    if (!isGitAction(action)) {
      return { ok: false, error: { code: 1, message: 'invalid git action' } }
    }
    const result = await invokeGitAction(action)
    // 树删除后的主动改绑（worktree parity，2026-12-16；2026-12-17 起经
    // session-manager）：只改 DB 行会留下活会话的 sandbox ctx 与 engine opts
    // 仍指着已删树路径（下一次写入 mkdir 复活成无 git 目录），manager 侧会同步
    // 改绑活跃会话、清 worktreeDirs 并把持久 grant 一起删掉。数随结果回 UI，
    // toast 如实报「N 个会话已改绑」。
    if (result.ok && action.action === 'worktree_remove') {
      const mut = result.data as GitWorktreeMutation
      mut.reboundConversations = await agentSessionManager.rebindConversationsFromWorkspaceDir(mut.path, action.cwd)
    }
    return result
  })
}
