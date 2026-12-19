// ── Worktree base-dir conventions (worktree capability, 2026-12-15) ──
// Trees live in a SIBLING of the repo root — `<parent>/<repo>.worktrees/<slug>`
// — never inside the checkout (untracked noise, nested-repo discovery
// confusion) and never under ~/.pulsemind (a sandbox deny root). The same
// functions run on both sides of the IPC: the create-modal previews with them
// (RENDERER) and git.service enforces the agent-side gate with them (MAIN), so
// the preview can never disagree with where the tree actually lands.
//
// PATH HANDLING IS PURE STRING MATH — NO node:path. This module sits in the
// renderer's boot graph (GitBranchButton → WorktreeCreateModal), and Vite
// externalizes node builtins for the browser: the dev stub throws on the
// first property access at module-evaluation time, killing the whole startup
// chain (the 2026-12-15 white screen). Same discipline as
// shared/workspace-path.ts. Inputs are absolute repo paths from git rev-parse
// / the project store — no cwd-relative resolution happens here.

/** Last path segment of an absolute path (both separators honored). */
function baseName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '')
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'))
  return i === -1 ? norm : norm.slice(i + 1)
}

/** Everything before the last segment. `/repo` → `/`, `C:\repo` → `C:`. */
function dirName(p: string): string {
  const norm = p.replace(/[\\/]+$/, '')
  const i = Math.max(norm.lastIndexOf('/'), norm.lastIndexOf('\\'))
  if (i === -1) return '.'
  if (i === 0) return norm[0]
  return norm.slice(0, i)
}

function joinPath(base: string, name: string): string {
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  return base.endsWith(sep) ? base + name : base + sep + name
}

/** Branch → directory slug. Deterministic (preview == landing spot): lowercase,
 *  runs of non-name chars (spaces, `_`, dots beyond the name shape) → '-',
 *  `/` collapsed so `fix/login` becomes `fix-login`, leading dots stripped
 *  (hidden dirs), empty input falls back to 'worktree'. */
export function worktreeSlug(branch: string): string {
  const slug = branch
    .toLowerCase()
    .replace(/[^a-z0-9./@-]+/g, '-')
    .replace(/[/]+/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/-+$/, '')
  return slug || 'worktree'
}

/** `<parent-of-repo>/<repo>.worktrees` — the default (and agent-enforced)
 *  parent directory for worktrees of one repo. */
export function defaultWorktreeBase(repoRoot: string): string {
  return joinPath(dirName(repoRoot), `${baseName(repoRoot)}.worktrees`)
}

/** Default full path for one tree. The service appends `-2`-style suffixes on
 *  collision (same discipline as createTimestampedWorkspaceDir); the preview
 *  shows the unsuffixed form. */
export function defaultWorktreePath(repoRoot: string, branch: string): string {
  return joinPath(defaultWorktreeBase(repoRoot), worktreeSlug(branch))
}
