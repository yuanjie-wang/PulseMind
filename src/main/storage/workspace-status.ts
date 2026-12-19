// ── Dangling-worktree detection (worktree parity, 2026-12-16) ──
// resolveConversationWorkspace 的第一优先级原样返回存储路径（「row 有值即
// 返回」），目录被外部删掉时没有任何一方会发现：下一次文件写入会把树路径
// 静默重建为普通空目录（file-ops 的 mkdir -p），git 关联就此丢失——对标
// ZCode 的 removed-worktree 分类，这里给纯 fs 的检测。
// 独立叶子模块的原因：conversation-workspace 拖整条 better-sqlite3 链
// （Electron ABI，vitest 纯 Node 起不来），classify 要能进单测就必须不碰
// DB。判定 = lstat 缺失 + 我们自己的落盘约定（defaultWorktreeBase 把树放在
// <repo父>/<repo>.worktrees/ 下，dirname 以 .worktrees 结尾的缺失路径能反
// 推出源仓库根）。不改解析行为、不 mkdir、不自动改绑——恢复动作全部走 UI
// 显式触发（WorktreeDanglingBanner）。

import { existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'

export type WorkspaceDirStatus =
  | { state: 'ok' }
  | { state: 'missing' }
  | { state: 'missing-worktree'; repoRoot: string | null }

export async function classifyWorkspaceDirStatus(dir: string): Promise<WorkspaceDirStatus> {
  if (!dir || existsSync(dir)) return { state: 'ok' }
  const parent = dirname(dir)
  if (!parent.endsWith('.worktrees') || !basename(dir)) return { state: 'missing' }
  // defaultWorktreeBase 约定的逆运算：树在 `<repo父>/<repo>.worktrees/<slug>`，
  // 剥掉父目录名的 `.worktrees` 后缀即仓库根——不是 parent 的父目录（那会把
  // 树的兄弟目录当仓库）。
  const repoRoot = parent.slice(0, -'.worktrees'.length)
  // 病态形态兜底：剥完为空（树基目录直接挂盘根，`/.worktrees/x`）、盘根本身
  // ——反推不出仓库根，如实给 null（横幅只剩「重建树需要分支/手动处理」的
  // 降级路径）。绝不返回盘根：那会让「回主检出」把 jail 根改绑到 /。
  if (!repoRoot || repoRoot === dirname(repoRoot) || !existsSync(repoRoot)) {
    return { state: 'missing-worktree', repoRoot: null }
  }
  return { state: 'missing-worktree', repoRoot }
}
