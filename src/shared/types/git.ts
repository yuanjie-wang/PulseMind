export type GitAction =
  | { action: 'is_repo'; cwd: string }
  | { action: 'repo_root'; cwd: string }
  | { action: 'status'; cwd: string }
  | { action: 'diff'; cwd: string; files?: string[]; staged?: boolean; statOnly?: boolean; fromRef?: string; toRef?: string }
  | { action: 'log'; cwd: string; n?: number }
  | { action: 'commit'; cwd: string; message: string; files?: string[] }
  | { action: 'restore'; cwd: string; files: string[]; confirm?: boolean }
  | { action: 'branch_list'; cwd: string }
  | { action: 'switch'; cwd: string; name: string }
  | { action: 'branch_create'; cwd: string; name: string; from?: string }
  | { action: 'branch_delete'; cwd: string; name: string; force?: boolean }
  | { action: 'merge'; cwd: string; branch: string }
  | { action: 'worktree_list'; cwd: string; compareRef?: string }
  /** Always creates the branch (`-b`): the review lifecycle is a new branch per
   *  tree — attaching a branch that another tree already has checked out is
   *  something git refuses anyway. */
  | { action: 'worktree_add'; cwd: string; path?: string; branch: string; baseRef?: string }
  | { action: 'worktree_remove'; cwd: string; path: string; force?: boolean }
  /** Recovery face (worktree parity, 2026-12-16): checkout an EXISTING branch
   *  into a tree whose directory was deleted outside the app. The branch never
   *  died — only the working dir did — so no `-b` here. User action only: the
   *  agent gate refuses it like merge/remove. */
  | { action: 'worktree_recreate'; cwd: string; path: string; branch: string }

export interface GitStatusInfo {
  isRepo: boolean
  branch: string | null
  ahead: number
  behind: number
  staged: string[]
  unstaged: string[]
  untracked: string[]
  conflict: string[]
}

/** One local or remote branch for the composer's branch picker. A repo with
 *  no commits yet has no refs at all: both lists are empty and `head` is null. */
export interface GitBranchEntry {
  name: string
  head: string | null
  summary: string
  ahead: number
  behind: number
  current: boolean
}

/** `current === null` means a detached HEAD; `head` then names the commit.
 *  `isRepo: false` outside a work tree, so the picker can simply not render. */
export interface GitBranchList {
  isRepo: boolean
  current: string | null
  detached: boolean
  head: string | null
  local: GitBranchEntry[]
  remote: GitBranchEntry[]
}

/** Common result of switch / branch_create — enough to name the transition in
 *  a toast without another round trip. */
export interface GitBranchMutation {
  name: string
  previous: string | null
}

/** One `git worktree list --porcelain` entry, enriched per tree. `dirty` counts
 *  porcelain status lines (-1 = the tree could not be probed, e.g. a pruned
 *  stale entry). `ahead`/`behind` are rev-list counts against the caller's
 *  `compareRef` (the main checkout's current branch) — null when the comparison
 *  is unavailable, so the UI can neither claim "merged" nor show a badge. */
export interface GitWorktreeEntry {
  path: string
  head: string | null
  branch: string | null
  detached: boolean
  bare: boolean
  locked: boolean
  dirty: number
  ahead: number | null
  behind: number | null
}

export interface GitWorktreeList {
  isRepo: boolean
  /** First listed tree — the merge target / review baseline. Null on a bare
   *  only listing (bare path still lands in worktrees[]). */
  main: string | null
  worktrees: GitWorktreeEntry[]
}

/** Result of worktree_add / worktree_remove — enough to name the tree in a
 *  toast or a tool-result card. `reboundConversations` rides worktree_remove
 *  (git.handler): live non-project conversations whose workspace_dir pointed
 *  at the removed tree were rebound to the repo root so they don't dangle. */
export interface GitWorktreeMutation {
  path: string
  branch: string | null
  reboundConversations?: number
}

export interface GitMergeResult {
  branch: string
  fastForward: boolean
}

export interface GitCommitResult {
  hash: string
  shortHash: string
  summary: string
  filesChanged: number
}

export interface GitLogEntry {
  hash: string
  shortHash: string
  summary: string
}

export interface GitDiffResult {
  isRepo: boolean
  stat?: string
  diff?: string
}

export interface GitRestorePreview {
  isRepo: boolean
  stat: string
  status: string
  message: string
}

export interface GitResult<T = unknown> {
  ok: boolean
  data?: T
  error?: { code: number; message: string }
}
