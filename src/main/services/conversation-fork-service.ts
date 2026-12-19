// ── Fork into a fresh worktree (worktree parity, 2026-12-16) ──
// 分叉的「落新树」选项：forkConversation 本身把 workspace_dir 原样复制
// （文件语境跟随就是分叉的意义，2026-12-13 裁定），但「回到当时重试」想
// 要的是文件隔离——共享树上的两个会话会互相踩。这里在分叉落库之后、返回
// 之前，把新会话改绑到一棵刚建的 worktree 上：
//   - 仓库判定用源会话的 workspace_dir（worktree 路径、项目目录、主检出都
//     是 git 视角内的合法 cwd）；
//   - 树落盘走 gitWorktreeAdd(path: '')——渲染面板同款用户信任级（无 ALS），
//     path:'' 结构性强制默认基目录 <repo父>/<repo>.worktrees/；
//   - 分支 fork/<标题slug>-<HHmmss>：恒新分支（-b），同秒多叉靠秒级后缀，
//     路径碰撞由 service 的 -2/-3 兜底；
//   - git 失败 ≠ 分叉失败：行已落库，worktreeNote 带错误原文，UI 如实降级
//     为「共享工作区」——静默降级是 Nielsen 审查的红线。
import { forkConversation, setConversationWorkspaceDir } from '../storage/conversation.db'
import { checkIsRepo, gitWorktreeAdd } from '../git/git.service'
import { worktreeSlug } from '../../shared/worktree-base'
import type { ConversationForkResult } from '../../shared/types/conversation'

export async function forkConversationIntoNewWorktree(
  sourceId: string,
  upToMessageId: string,
  title?: string,
): Promise<ConversationForkResult | null> {
  const result = forkConversation(sourceId, upToMessageId, title)
  if (!result) return null
  const repoDir = result.workspaceDir
  if (!repoDir) return result
  try {
    if (!(await checkIsRepo(repoDir))) return result
    const now = new Date()
    const hhmmss = [now.getHours(), now.getMinutes(), now.getSeconds()].map((n) => String(n).padStart(2, '0')).join('')
    // 同秒同标题连叉两次曾撞分支 → 后到者退回共享工作区；随机后缀消除碰撞
    // （2026-12-17）。空/空白标题用 'fork' 兜底（worktreeSlug 自身永不返回空串，
    // 旧写法的 `||` 分支是死代码）。
    const suffix = Math.random().toString(36).slice(2, 6).padEnd(4, '0')
    const branch = `fork/${worktreeSlug(title?.trim() || 'fork')}-${hhmmss}-${suffix}`
    const tree = await gitWorktreeAdd(repoDir, '', branch)
    setConversationWorkspaceDir(result.id, tree.path)
    return { ...result, workspaceDir: tree.path, worktree: { path: tree.path, branch: tree.branch ?? branch } }
  } catch (err) {
    return { ...result, worktreeNote: err instanceof Error ? err.message : String(err) }
  }
}
