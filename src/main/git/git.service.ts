import { execFile } from 'node:child_process'
import { access, mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { currentSessionSandbox, notifySessionWorktreeGrant } from '../sandbox/session-context'
import { resolveRealTarget } from '../sandbox/real-path'
import { isSubpath } from '../../shared/sandbox/path-jail'
import { defaultWorktreeBase, worktreeSlug } from '../../shared/worktree-base'
import type {
  GitAction,
  GitBranchEntry,
  GitBranchList,
  GitBranchMutation,
  GitCommitResult,
  GitDiffResult,
  GitLogEntry,
  GitMergeResult,
  GitResult,
  GitRestorePreview,
  GitStatusInfo,
  GitWorktreeEntry,
  GitWorktreeList,
  GitWorktreeMutation,
} from '../../shared/types/git'

const GIT_MAX_BUFFER = 32 * 1024 * 1024 // 32MB
const GIT_TIMEOUT = 15_000 // 15s

/** PATH candidates, probing absolute install locations as a fallback for GUI-launched apps with a minimal PATH. */
const GIT_CANDIDATES: string[] = (() => {
  const list = ['git']
  if (process.platform === 'win32') {
    for (const pf of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (pf) list.push(resolve(pf, 'Git', 'cmd', 'git.exe'))
    }
  } else {
    list.push('/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git')
  }
  return list
})()

let cachedGitBin: string | null = null

class GitExecError extends Error {
  constructor(
    readonly code: number,
    readonly stderr: string,
    readonly stdout: string = '',
  ) {
    super(stderr.trim() || `git exited with code ${code}`)
  }

  isNotRepo(): boolean {
    return this.code === 128 && /not a git repository/i.test(this.stderr)
  }
}

interface ExecResult {
  stdout: string
  stderr: string
}

/** Run git with an args array (never a shell string). Falls back across GIT_CANDIDATES on ENOENT. */
async function execGit(args: string[], cwd: string, input?: string): Promise<ExecResult> {
  if (!cwd) throw new GitExecError(1, 'cwd is required', '')
  const absCwd = resolve(cwd)
  // Print non-ASCII file names verbatim (UTF-8) instead of octal escapes like "\346\265\213\350\257\225".
  // Applies to every git invocation — cross-platform (Windows + macOS).
  args = ['-c', 'core.quotepath=false', ...args]
  const st = await stat(absCwd).catch(() => null)
  if (!st || !st.isDirectory()) {
    throw new GitExecError(1, `cwd is not a directory: ${absCwd}`, '')
  }

  const order = cachedGitBin ? [cachedGitBin, ...GIT_CANDIDATES.filter((c) => c !== cachedGitBin)] : GIT_CANDIDATES
  for (const bin of order) {
    if (bin !== 'git') {
      const exists = await access(bin).then(
        () => true,
        () => false,
      )
      if (!exists) continue
    }
    cachedGitBin = bin
    try {
      return await runGit(bin, args, absCwd, input)
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') continue // binary not on PATH — try next
      throw err
    }
  }
  throw new GitExecError(127, 'git binary not found on PATH')
}

function runGit(bin: string, args: string[], cwd: string, input?: string): Promise<ExecResult> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(
      bin,
      args,
      { cwd, maxBuffer: GIT_MAX_BUFFER, timeout: GIT_TIMEOUT, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout: String(stdout), stderr: String(stderr) })
          return
        }
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const e = new Error(`git not found: ${bin}`) as NodeJS.ErrnoException
          e.code = 'ENOENT'
          reject(e)
          return
        }
        const code = typeof error.code === 'number' ? error.code : 1
        reject(new GitExecError(code, String(stderr), String(stdout)))
      },
    )
    // git commit -F - reads the message from stdin
    child.stdin?.end(input)
  })
}

// ── porcelain v1 parser ──────────────────────────────────────────────
const CONFLICT_CODES = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD'])

function parsePorcelainStatus(raw: string): GitStatusInfo {
  const result: GitStatusInfo = {
    isRepo: true,
    branch: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflict: [],
  }
  for (const line of raw.split('\n')) {
    if (!line) continue
    if (line.startsWith('## ')) {
      const rest = line.slice(3)
      // A repo with no commits yet prints "## No commits yet on main" — not a
      // branch head with tracking metadata. Without this arm the whole English
      // sentence became `branch` and the composer chip displayed it verbatim.
      // The branch name still matters: symbolic-ref resolves it even with no
      // HEAD, so keep it and let the picker's empty `head` mark the repo empty.
      const noCommits = /^No commits yet on (.+)$/.exec(rest)
      const branchPart = noCommits ? noCommits[1].trim() : rest.split('...')[0].split(' [')[0].trim()
      result.branch = branchPart === 'HEAD (no branch)' || branchPart === 'HEAD' ? null : branchPart
      const meta = rest.match(/\[(.*)\]/)?.[1] ?? ''
      const ahead = meta.match(/ahead (\d+)/)?.[1]
      const behind = meta.match(/behind (\d+)/)?.[1]
      result.ahead = ahead ? Number(ahead) : 0
      result.behind = behind ? Number(behind) : 0
      continue
    }
    const code = line.slice(0, 2)
    const path = line.slice(3)
    if (code === '??') {
      result.untracked.push(path)
      continue
    }
    if (CONFLICT_CODES.has(code)) {
      result.conflict.push(path)
      continue
    }
    const x = code[0]
    const y = code[1]
    if (x !== ' ' && x !== '?') result.staged.push(path)
    if (y !== ' ' && y !== '?') result.unstaged.push(path)
  }
  return result
}

async function repoRoot(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execGit(['rev-parse', '--show-toplevel'], cwd)
    return stdout.trim() || null
  } catch {
    return null
  }
}

// ── operations ───────────────────────────────────────────────────────

export async function checkIsRepo(cwd: string): Promise<boolean> {
  try {
    await execGit(['rev-parse', '--is-inside-work-tree'], cwd)
    return true
  } catch {
    return false
  }
}

export async function gitStatus(cwd: string): Promise<GitStatusInfo> {
  try {
    const { stdout } = await execGit(['status', '--porcelain=v1', '-b', '--untracked-files=all'], cwd)
    return parsePorcelainStatus(stdout)
  } catch (err) {
    if (err instanceof GitExecError && err.isNotRepo()) {
      return { isRepo: false, branch: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflict: [] }
    }
    throw err
  }
}

export async function gitDiff(
  cwd: string,
  files?: string[],
  staged?: boolean,
  statOnly?: boolean,
  fromRef?: string,
  toRef?: string,
): Promise<GitDiffResult> {
  // Review ranges (worktree manager): `A...B` = merge-base(A,B) → B. The refs
  // are validated individually — the range dots are composed HERE, never
  // accepted from a caller, so `..` can't smuggle a range through one ref.
  let range: string | null = null
  if (fromRef) {
    assertRevRef(fromRef)
    range = toRef ? `${fromRef}...${assertRevRef(toRef)}` : fromRef
  }
  const args = [
    'diff',
    ...(staged ? ['--cached'] : []),
    ...(statOnly ? ['--stat'] : ['-U80']),
    ...(range ? [range] : []),
  ]
  if (files?.length) args.push('--', ...files)
  try {
    const { stdout } = await execGit(args, cwd)
    return { isRepo: true, stat: statOnly ? stdout : undefined, diff: statOnly ? undefined : stdout }
  } catch (err) {
    if (err instanceof GitExecError && err.isNotRepo()) return { isRepo: false }
    throw err
  }
}

export async function gitLog(cwd: string, n?: number): Promise<GitLogEntry[]> {
  const count = n && n > 0 ? n : 20
  const { stdout } = await execGit(['log', '--oneline', '-n', String(count)], cwd)
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const sp = line.indexOf(' ')
      const hash = sp === -1 ? line : line.slice(0, sp)
      const summary = sp === -1 ? '' : line.slice(sp + 1)
      return { hash, shortHash: hash.slice(0, 7), summary }
    })
}

export async function gitCommit(cwd: string, message: string, files?: string[]): Promise<GitCommitResult> {
  if (files?.length) await execGit(['add', '--', ...files], cwd)
  await execGit(['commit', '-F', '-'], cwd, message)
  const { stdout: fullHash } = await execGit(['rev-parse', 'HEAD'], cwd)
  const { stdout: shortHash } = await execGit(['rev-parse', '--short', 'HEAD'], cwd)
  let filesChanged = 0
  try {
    const { stdout } = await execGit(['show', '--stat', '--oneline', 'HEAD'], cwd)
    const m = stdout.match(/(\d+) files? changed/)
    if (m) filesChanged = Number(m[1])
  } catch {
    // commit just created HEAD — show --stat should not fail
  }
  return { hash: fullHash.trim(), shortHash: shortHash.trim(), summary: message, filesChanged }
}

export async function gitRestore(
  cwd: string,
  files: string[],
  confirm?: boolean,
): Promise<GitRestorePreview | { restored: string[] }> {
  if (!confirm) {
    const statOut = await execGit(['diff', '--stat', '--', ...files], cwd)
    const statusOut = await execGit(['status', '--porcelain=v1', '--', ...files], cwd)
    return {
      isRepo: true,
      stat: statOut.stdout,
      status: statusOut.stdout,
      message: 'Preview only — pass confirm:true to execute `git restore -- {files}`.',
    }
  }

  const root = await repoRoot(cwd)
  if (!root) throw new GitExecError(128, 'not a git repository', '')
  const cwdAbs = await realpath(resolve(cwd))
  for (const f of files) {
    const resolved = await realpath(resolve(cwdAbs, f)).catch(() => resolve(cwdAbs, f))
    const rel = relative(root, resolved)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new GitExecError(1, `file outside repository: ${f}`, '')
    }
  }
  await execGit(['restore', '--', ...files], cwd)
  return { restored: files }
}

// ── branch picker (composer) ─────────────────────────────────────────
// One for-each-ref call carries everything the panel needs. A literal tab
// separates the atoms: commit subjects can contain tabs, so the middle is
// rejoined rather than indexed. `%(HEAD)` emits '*' or a single space.
const BRANCH_REF_FORMAT = '%(refname)\t%(refname:short)\t%(objectname:short)\t%(contents:subject)\t%(upstream:track)\t%(HEAD)'

const EMPTY_BRANCH_LIST: GitBranchList = {
  isRepo: false,
  current: null,
  detached: false,
  head: null,
  local: [],
  remote: [],
}

/** execFile has no shell, but a leading dash would still be parsed by git as
 *  an option and '..' has ref-revision meaning. Pin the accepted shape. */
function assertRefName(name: string): void {
  if (!name || name.startsWith('-') || name.includes('..') || !/^[A-Za-z0-9._/@-]+$/.test(name)) {
    throw new GitExecError(1, `invalid branch name: ${name}`, '')
  }
}

async function currentBranchName(cwd: string): Promise<string | null> {
  const r = await execGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd).catch(() => null)
  return r?.stdout.trim() || null
}

export async function gitBranchList(cwd: string): Promise<GitBranchList> {
  if (!(await checkIsRepo(cwd))) return EMPTY_BRANCH_LIST
  const [current, head, refs] = await Promise.all([
    currentBranchName(cwd),
    execGit(['rev-parse', '--short', 'HEAD'], cwd)
      .then((r) => r.stdout.trim() || null)
      .catch(() => null),
    execGit(['for-each-ref', `--format=${BRANCH_REF_FORMAT}`, 'refs/heads/', 'refs/remotes/'], cwd),
  ])
  const local: GitBranchEntry[] = []
  const remote: GitBranchEntry[] = []
  for (const line of refs.stdout.split('\n')) {
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 6) continue
    const fullRef = parts[0]
    const name = parts[1]
    const isRemote = fullRef.startsWith('refs/remotes/')
    // refs/remotes/<remote>/HEAD is a symbolic pointer, not a branch.
    if (isRemote && name.endsWith('/HEAD')) continue
    const track = parts[parts.length - 2]
    const entry: GitBranchEntry = {
      name,
      head: parts[2] || null,
      summary: parts.slice(3, -2).join('\t'),
      ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
      behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
      current: !isRemote && name === current,
    }
    ;(isRemote ? remote : local).push(entry)
  }
  return { isRepo: true, current, detached: current === null, head, local, remote }
}

/** Plain `git switch` carries uncommitted changes along (git's own default).
 *  A conflicting target branch makes git refuse the switch; the error reaches
 *  the UI verbatim, nothing is discarded. */
export async function gitSwitch(cwd: string, name: string): Promise<GitBranchMutation> {
  assertRefName(name)
  const previous = await currentBranchName(cwd)
  await execGit(['switch', name], cwd)
  return { name, previous }
}

/** Create-and-checkout in one step — a branch the user cannot see is a branch
 *  they will not use. Empty repos have no HEAD to base it on, so the caller
 *  disables this entry instead of surfacing a raw git error. */
export async function gitBranchCreate(cwd: string, name: string, from?: string): Promise<GitBranchMutation> {
  assertRefName(name)
  if (from) assertRefName(from)
  const previous = await currentBranchName(cwd)
  await execGit(['switch', '-c', name, ...(from ? [from] : [])], cwd)
  return { name, previous }
}

/** User-side branch removal (worktree manager). `-d` refuses unmerged branches
 *  — that refusal IS the safety; `-D` is the explicit override behind a UI
 *  confirm. A branch checked out in any worktree is refused by git itself. */
export async function branchDelete(cwd: string, name: string, force?: boolean): Promise<GitBranchMutation> {
  assertRefName(name)
  const previous = await currentBranchName(cwd)
  await execGit(['branch', force ? '-D' : '-d', name], cwd)
  return { name, previous }
}

// ── worktrees (worktree capability, 2026-12-15) ──────────────────────

/** Diff-range refs are wider than branch names (HEAD~1, origin/main@{yesterday}
 *  would fail assertRefName's charset) but the red lines hold: no leading dash
 *  (execFile has no shell, yet git would still parse it as an option), no `..`
 *  (range syntax is composed by the caller of this guard, never passed through). */
function assertRevRef(name: string): string {
  if (!name || name.startsWith('-') || name.includes('..') || !/^[A-Za-z0-9._/@~^-]+$/.test(name)) {
    throw new GitExecError(1, `invalid ref: ${name}`, '')
  }
  return name
}

/** `git worktree list --porcelain` + per-tree enrichment: a status probe for
 *  `dirty` and, when the caller names a compareRef (the main checkout's
 *  current branch), left-right rev-list counts for `ahead`/`behind`. The main
 *  worktree is always listed first; that path is the review baseline. */
export async function gitWorktreeList(cwd: string, compareRef?: string): Promise<GitWorktreeList> {
  if (!(await checkIsRepo(cwd))) return { isRepo: false, main: null, worktrees: [] }
  if (compareRef) assertRevRef(compareRef)
  const { stdout } = await execGit(['worktree', 'list', '--porcelain'], cwd)
  const worktrees: GitWorktreeEntry[] = []
  let current: Partial<GitWorktreeEntry> & { path?: string } = {}
  const flush = (): void => {
    if (!current.path) return
    worktrees.push({
      path: current.path,
      head: current.head ?? null,
      branch: current.branch ?? null,
      detached: current.detached ?? false,
      bare: current.bare ?? false,
      locked: current.locked ?? false,
      dirty: 0,
      ahead: null,
      behind: null,
    })
    current = {}
  }
  for (const line of stdout.split('\n')) {
    if (!line) {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      flush()
      current.path = line.slice('worktree '.length)
    } else if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length)
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '')
    } else if (line === 'detached') {
      current.detached = true
    } else if (line === 'bare') {
      current.bare = true
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true
    }
    // `prunable <reason>` (stale admin entry) needs no field — its status
    // probe below fails and honest -1 flows to the UI.
  }
  flush()
  const [main] = worktrees
  await Promise.all(
    worktrees.map(async (entry) => {
      // Normalize to the real spelling: git prints the realpath form
      // (/var → /private/var on macOS) while callers may hold the lexical
      // one — matching UI rows by path must not fork on that seam. A stale
      // (prunable) tree keeps its printed path.
      const real = await resolveRealTarget(entry.path).then((r) => (r.status === 'resolved' ? r.path : null)).catch(() => null)
      if (real) entry.path = real
      if (entry.bare) return
      const dirty = await gitStatus(entry.path)
        .then((s) => s.staged.length + s.unstaged.length + s.untracked.length + s.conflict.length)
        .catch(() => -1)
      entry.dirty = dirty
      if (compareRef && entry.branch && !entry.detached) {
        const counts = await execGit(['rev-list', '--left-right', '--count', `${compareRef}...${entry.branch}`], entry.path)
          .then((r) => r.stdout.trim().split('\t').map(Number))
          .catch(() => null)
        entry.behind = counts && Number.isFinite(counts[0]) ? counts[0] : null
        entry.ahead = counts && Number.isFinite(counts[1]) ? counts[1] : null
      }
    }),
  )
  return { isRepo: true, main: main?.path ?? null, worktrees }
}

/** Remove the admin metadata of ONE stale worktree (directory already gone)
 *  without touching sibling entries. `git worktree prune` is repo-wide and
 *  would drop the branch hints of every OTHER missing tree in the same repo —
 *  deleting the whole `<repo>.worktrees/` folder then recovering one tree used
 *  to strand the rest (their banners could no longer read the branch name).
 *  The admin entry lives at `<git-common-dir>/worktrees/<name>/gitdir` and
 *  contains the path to `<tree>/.git`; we match that path against the target
 *  (both spellings) and only delete entries whose directory is really gone.
 *  Returns whether a stale entry was removed. */
async function removeStaleWorktreeMeta(repoDir: string, treePath: string): Promise<boolean> {
  const { stdout } = await execGit(['rev-parse', '--git-common-dir'], repoDir)
  const commonDir = resolve(repoDir, stdout.trim())
  const metaRoot = join(commonDir, 'worktrees')
  const entries = await readdir(metaRoot, { withFileTypes: true }).catch(() => [])
  if (!entries.length) return false
  const target = resolve(treePath)
  const targetReal = await resolveRealTarget(target).then((r) => (r.status === 'resolved' ? r.path : null)).catch(() => null)
  const targets = new Set(targetReal ? [target, targetReal] : [target])
  let removed = false
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const entryDir = join(metaRoot, ent.name)
    const raw = await readFile(join(entryDir, 'gitdir'), 'utf-8').catch(() => '')
    const pointedGit = raw.trim()
    if (!pointedGit) continue
    const pointedTree = dirname(resolve(commonDir, pointedGit))
    const pointedReal = await resolveRealTarget(pointedTree).then((r) => (r.status === 'resolved' ? r.path : null)).catch(() => null)
    if (!targets.has(pointedTree) && !(pointedReal && targets.has(pointedReal))) continue
    // A live tree is never stale — leave its admin entry alone.
    const alive = await access(pointedTree).then(() => true, () => false)
    if (alive) continue
    await rm(entryDir, { recursive: true, force: true })
    removed = true
  }
  return removed
}

/** Create a tree on a NEW branch (always `-b` — see GitAction). Agent sessions
 *  (ALS in place) may only land trees under the repo's default base dir
 *  (<parent>/<repo>.worktrees/, shared/worktree-base.ts); the renderer's
 *  manager UI has no session context and may pick any directory (an explicit
 *  user action, same trust level as choosing a project workspace). On success
 *  the tree is registered into the session's worktreeDirs so the write jail
 *  and the git gate admit it from the next judgment on; the grant is also
 *  persisted per session (notifySessionWorktreeGrant) so a restart re-hydrates
 *  access to the trees the conversation created. */
export async function gitWorktreeAdd(cwd: string, path: string | undefined, branch: string, baseRef?: string): Promise<GitWorktreeMutation> {
  assertRefName(branch)
  if (baseRef) assertRevRef(baseRef)
  const root = await repoRoot(cwd)
  if (!root) throw new GitExecError(128, `not a git repository: ${cwd}`, '')
  // Default siting (agent flow passes `path: ''`): the shared base-dir rule,
  // with the same -2/-3 collision suffixing as createTimestampedWorkspaceDir.
  // An explicit path (UI flow) colliding is the caller's own intent — git
  // refuses a non-empty target and the error surfaces verbatim.
  const slug = worktreeSlug(branch)
  const explicitPath = typeof path === 'string' && path.trim().length > 0
  let treePath = explicitPath ? resolve(path) : join(defaultWorktreeBase(root), slug)
  if (!explicitPath) {
    for (let n = 2; n < 100; n++) {
      const taken = await access(treePath).then(
        () => true,
        () => false,
      )
      if (!taken) break
      treePath = join(defaultWorktreeBase(root), `${slug}-${n}`)
    }
  }
  const sandbox = currentSessionSandbox()
  if (sandbox) {
    // 双拼写判定（jail 同款纪律）：git 报告的 root 是 realpath 拼写
    // （macOS /var → /private/var），调用方给的 treePath 可能是词法拼写、
    // 且树尚不存在——realpath 锚到最近存在祖先（resolveRealTarget）。
    // 两个拼写任一落在基目录内即放行。
    const [rootReal, landing] = await Promise.all([
      resolveRealTarget(root).then((r) => (r.status === 'resolved' ? r.path : root)),
      resolveRealTarget(treePath).then((r) => (r.status === 'resolved' ? r.path : treePath)),
    ])
    const base = defaultWorktreeBase(rootReal)
    if (!isSubpath(base, landing) && !isSubpath(base, treePath)) {
      throw new GitExecError(
        1,
        `worktree path blocked by sandbox: ${treePath} is outside the default worktree base (${base}) — omit \`path\` to use the default location`,
        '',
      )
    }
  }
  // git creates the leaf dir; the parent chain must exist (a fresh
  // <repo>.worktrees/ base does not, on first use). Remember whether the
  // target already existed: a failed `git worktree add` must not leave the
  // empty dir we created behind — it would occupy the deterministic slug path
  // and push every later attempt to `-2`, `-3`… for nothing.
  const existed = await access(treePath).then(() => true, () => false)
  await mkdir(treePath, { recursive: true })
  try {
    await execGit(['worktree', 'add', '-b', branch, treePath, ...(baseRef ? [baseRef] : [])], cwd)
  } catch (err) {
    if (!existed) await rm(treePath, { recursive: true, force: true }).catch(() => {})
    throw err
  }
  if (sandbox) {
    const real = await realpath(treePath).catch(() => null)
    for (const spelling of real ? [treePath, real] : [treePath]) {
      if (!sandbox.worktreeDirs.includes(spelling)) sandbox.worktreeDirs.push(spelling)
    }
    notifySessionWorktreeGrant(sandbox.sessionId, treePath)
  }
  return { path: treePath, branch }
}

/** User-side tree removal (worktree manager; agent sessions are refused at the
 *  gate below). Without `force` a dirty tree is refused with the real counts —
 *  discarding uncommitted work must be a typed, deliberate act. A tree whose
 *  directory was already deleted externally (manager shows dirty === -1) is
 *  cleaned by removing its stale admin metadata — otherwise git refuses the
 *  removal and the stale entry has no exit in the UI. */
export async function gitWorktreeRemove(cwd: string, path: string, force?: boolean): Promise<GitWorktreeMutation> {
  if (!path) throw new GitExecError(1, 'worktree path is required', '')
  const treePath = resolve(path)
  const exists = await access(treePath).then(() => true, () => false)
  if (!exists) {
    const removedStale = await removeStaleWorktreeMeta(cwd, treePath)
    if (removedStale) return { path: treePath, branch: null }
    // Not a stale entry we can identify — fall through so git reports honestly.
  } else if (!force) {
    const st = await gitStatus(treePath).catch(() => null)
    const dirty = st ? st.staged.length + st.unstaged.length + st.untracked.length + st.conflict.length : 0
    if (dirty > 0) {
      throw new GitExecError(1, `worktree has ${dirty} uncommitted change(s) — discard them explicitly with force`, '')
    }
  }
  await execGit(['worktree', 'remove', ...(force ? ['--force'] : []), treePath], cwd)
  const sandbox = currentSessionSandbox()
  if (sandbox) {
    const real = await realpath(treePath).catch(() => treePath)
    sandbox.worktreeDirs = sandbox.worktreeDirs.filter((d) => d !== treePath && d !== real)
  }
  return { path: treePath, branch: null }
}

/** Merge a worktree branch back (worktree manager; user-side only). A true
 *  merge must not open an editor inside execFile — `--no-edit` keeps git on
 *  the default message. Conflicts surface from stdout, not stderr. */
export async function gitMerge(cwd: string, branch: string): Promise<GitMergeResult> {
  assertRefName(branch)
  try {
    const { stdout } = await execGit(['merge', '--no-edit', branch], cwd)
    return { branch, fastForward: /fast-forward/i.test(stdout) }
  } catch (err) {
    if (err instanceof GitExecError && /conflict/i.test(err.stdout)) {
      throw new GitExecError(err.code, `merge conflict — resolve it in the terminal, then commit: ${err.stdout.split('\n').filter((l) => l.startsWith('CONFLICT')).join('; ') || 'see git status'}`, err.stdout)
    }
    throw err
  }
}

/** Recreate a tree whose directory was deleted outside the app (worktree
 *  recovery, 2026-12-16; targeted stale cleanup 2026-12-17). The branch never
 *  died — only the working dir did — so this checks the EXISTING branch out
 *  (`git worktree add` without `-b`) at the same path after removing ONLY the
 *  stale admin entry for this tree (removeStaleWorktreeMeta). The old
 *  repo-wide `git worktree prune` wiped every other missing tree's metadata in
 *  the same repo, stranding their recovery banners (the branch name became
 *  undiscoverable) — a fallback prune+retry survives only for an unusual
 *  layout where the targeted match missed. A live tree on the same branch is
 *  still refused honestly by git. User-action face like worktree_remove —
 *  invokeGitAction refuses it under ALS, so no sandbox registration branch
 *  here. */
export async function gitWorktreeRecreate(cwd: string, path: string, branch: string): Promise<GitWorktreeMutation> {
  assertRefName(branch)
  if (!path) throw new GitExecError(1, 'worktree path is required', '')
  const treePath = resolve(path)
  const root = await repoRoot(cwd)
  if (!root) throw new GitExecError(128, `not a git repository: ${cwd}`, '')
  await removeStaleWorktreeMeta(root, treePath)
  try {
    await execGit(['worktree', 'add', treePath, branch], root)
  } catch (err) {
    if (err instanceof GitExecError && /already (?:registered|checked out|exists)|missing but already/i.test(err.message)) {
      // Targeted cleanup missed (unusual metadata layout): fall back to git's
      // own prune once, then retry. Only reached on collision/registration errors.
      await execGit(['worktree', 'prune'], root)
      await execGit(['worktree', 'add', treePath, branch], root)
    } else {
      throw err
    }
  }
  return { path: treePath, branch }
}

export async function invokeGitAction(action: GitAction): Promise<GitResult> {
  try {
    // Lifecycle ruling (worktree capability, 2026-12-15): the review flow keeps
    // the tree for the USER — removal, merge-back and branch deletion are
    // management-UI actions. Agent tool surface only offers list/add; this
    // gate is the defense in depth that makes the ruling a jail property
    // rather than a teaching choice. Renderer panels have no session context
    // and stay usable.
    if (action.action === 'worktree_remove' || action.action === 'worktree_recreate' || action.action === 'merge' || action.action === 'branch_delete') {
      if (currentSessionSandbox()) {
        return {
          ok: false,
          error: {
            code: 1,
            message: `git ${action.action} is a user action — handle it in the worktree manager UI (agent sessions may only add/list worktrees)`,
          },
        }
      }
    }
    // git 写动作与文件写同一坐标系（audit 2026-10-10 #3）：文件写被 path-jail
    // 锁在会话 workspace（+ 额外可写根）内，git_commit/git_restore 却曾对磁盘
    // 上任意 cwd 生效——同一回合里一条被放行的 restore 能在任何仓库丢弃未提交
    // 修改。只在 agent 会话上下文在场时拦（ALS；渲染进程的 git 面板没有会话，
    // 照旧可用）。读动作（status/diff/log）保持免地理——读在沙盒语义里本就
    // 到处可读。判定用词法与 realpath 两个拼写（/tmp → /private/tmp 的祖先
    // 符号链接会让单一坐标判死整个 workspace）。
    // Branch mutations are writes too: `git switch` rewrites HEAD and the work
    // tree, so they ride the same cwd gate as commit/restore (P2 of the same
    // audit). They carry no pathspec, so the file loop below is a no-op.
    // worktree_add joins the gate (worktree capability): the tree operation
    // itself runs against the repo (cwd), while its `path` has its own
    // base-dir gate inside gitWorktreeAdd — agent sessions may only land
    // trees under the repo's default base dir.
    if (
      action.action === 'commit' ||
      action.action === 'restore' ||
      action.action === 'switch' ||
      action.action === 'branch_create' ||
      action.action === 'worktree_add'
    ) {
      const sandbox = currentSessionSandbox()
      if (sandbox) {
        // Every workspace of the bound project joins the git write gate the
        // same way worktree grants do (multi-workspace project, 2026-12-31).
        const lexicalRoots = [...new Set([
          sandbox.workspaceDir,
          ...(sandbox.workspaceDirs ?? []),
          ...sandbox.worktreeDirs,
        ].filter((r): r is string => typeof r === 'string' && r.length > 0))]
        const [cwdReal, ...rootReals] = await Promise.all([
          realpath(action.cwd).catch(() => null),
          ...lexicalRoots.map((d) => realpath(d).catch(() => null)),
        ])
        const roots = [...lexicalRoots, ...(rootReals.filter((r): r is string => !!r))].filter((r): r is string => !!r)
        const targets = [resolve(action.cwd), cwdReal].filter((t): t is string => !!t)
        const inside = targets.some((t) => roots.some((r) => isSubpath(r, t)))
        if (!inside) {
          return {
            ok: false,
            error: {
              code: 1,
              message: `git ${action.action} blocked by sandbox: ${action.cwd} is outside the conversation workspace (${sandbox.workspaceDir})`,
            },
          }
        }
        // pathspec 与 cwd 是同一坐标系的两维（full_20261011 M8-F1）：cwd 门只
        // 证明「仓库入口在 workspace 内」，`git restore -- ../../x` 的 pathspec
        // 却能指到 workspace 之外、仓库之内的文件——那正是本门要保护的未提交
        // 修改。commit 的 files（git add 的对象）同判。与 cwd 一样用词法 +
        // realpath 两个拼写，pathspec 指向尚不存在的文件时按词法坐标判定。
        // pathspec magic 是 git 自己的解释维、Node resolve 不翻它
        // （review_20261011 高3）：`:(top)x`/`:/x` 在词法坐标里是 cwd 内的普通
        // 文件名、过门，git 却把它锚到仓库根——workspace 外的未提交修改被
        // 实际丢弃。全部魔法拼写共享 ':' 前缀，先拒前缀（拒掉后 git 的 pathspec
        // 语义只剩字面与通配，与上面的词法/realpath 坐标重新对齐）。
        const writeFiles = action.action === 'commit' || action.action === 'restore' ? (action.files ?? []) : []
        for (const f of writeFiles) {
          if (f.startsWith(':')) {
            return {
              ok: false,
              error: {
                code: 1,
                message: `git ${action.action} blocked by sandbox: pathspec magic ("${f}") is not allowed — pass plain paths relative to the workspace`,
              },
            }
          }
          const lexical = resolve(action.cwd, f)
          const real = await realpath(lexical).catch(() => lexical)
          if (!roots.some((r) => isSubpath(r, lexical)) && !roots.some((r) => isSubpath(r, real))) {
            return {
              ok: false,
              error: {
                code: 1,
                message: `git ${action.action} blocked by sandbox: ${f} is outside the conversation workspace (${sandbox.workspaceDir})`,
              },
            }
          }
        }
        // 残余（有意放过）：commit 不带 files 会提交整个暂存区。会话内暂存只
        // 能通过上面已被 jail 的 files 路径产生；暂存区里的 workspace 外条目
        // 只能来自用户自己的终端操作，提交它属用户本人动作的转发。
      }
    }
    // Locale-proof repo gate for the three reads (PLAN-tool-issues #8,
    // 2026-10-28): isNotRepo() matched ENGLISH stderr, but git speaks the
    // user's locale — 「致命错误：不是 Git 仓库」 never matched, so the
    // structured isRepo shapes in gitStatus/gitDiff were dead for localized
    // installs, git_log had no catch at all, and `git diff` outside a repo
    // let git itself dump the full --no-index usage screen. rev-parse is
    // structural, not textual: one pre-check arms all three. The cwd
    // existence check comes first so a missing directory is not mislabeled a
    // repo question.
    if (action.action === 'status' || action.action === 'diff' || action.action === 'log' || action.action === 'branch_list' || action.action === 'worktree_list') {
      const st = await stat(resolve(action.cwd)).catch(() => null)
      if (!st || !st.isDirectory()) {
        return { ok: false, error: { code: 1, message: `cwd 不存在或不是目录：${resolve(action.cwd)} — 先确认路径，或用 exec ls 查看` } }
      }
      if (!(await checkIsRepo(action.cwd))) {
        if (action.action === 'status') {
          return { ok: true, data: { isRepo: false, branch: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflict: [] } }
        }
        if (action.action === 'diff') return { ok: true, data: { isRepo: false } }
        if (action.action === 'branch_list') return { ok: true, data: EMPTY_BRANCH_LIST }
        if (action.action === 'worktree_list') return { ok: true, data: { isRepo: false, main: null, worktrees: [] } }
        return { ok: false, error: { code: 128, message: `not a git repository: ${action.cwd} — run git init first, or compare files without git` } }
      }
    }
    switch (action.action) {
      case 'is_repo': {
        const data = { isRepo: await checkIsRepo(action.cwd) }
        return { ok: true, data }
      }
      case 'repo_root': {
        const data = { root: await repoRoot(action.cwd) }
        return { ok: true, data }
      }
      case 'status': {
        const data = await gitStatus(action.cwd)
        return { ok: true, data }
      }
      case 'diff': {
        const data = await gitDiff(action.cwd, action.files, action.staged, action.statOnly, action.fromRef, action.toRef)
        return { ok: true, data }
      }
      case 'log': {
        const data = await gitLog(action.cwd, action.n)
        return { ok: true, data }
      }
      case 'commit': {
        if (!action.message?.trim()) return { ok: false, error: { code: 1, message: 'commit message is required' } }
        const data = await gitCommit(action.cwd, action.message, action.files)
        return { ok: true, data }
      }
      case 'restore': {
        if (!action.files?.length) return { ok: false, error: { code: 1, message: 'restore requires files' } }
        const data = await gitRestore(action.cwd, action.files, action.confirm)
        return { ok: true, data }
      }
      case 'branch_list': {
        const data = await gitBranchList(action.cwd)
        return { ok: true, data }
      }
      case 'switch': {
        const data = await gitSwitch(action.cwd, action.name)
        return { ok: true, data }
      }
      case 'branch_create': {
        const data = await gitBranchCreate(action.cwd, action.name, action.from)
        return { ok: true, data }
      }
      case 'branch_delete': {
        const data = await branchDelete(action.cwd, action.name, action.force)
        return { ok: true, data }
      }
      case 'merge': {
        const data = await gitMerge(action.cwd, action.branch)
        return { ok: true, data }
      }
      case 'worktree_list': {
        const data = await gitWorktreeList(action.cwd, action.compareRef)
        return { ok: true, data }
      }
      case 'worktree_add': {
        const data = await gitWorktreeAdd(action.cwd, action.path, action.branch, action.baseRef)
        return { ok: true, data }
      }
      case 'worktree_remove': {
        const data = await gitWorktreeRemove(action.cwd, action.path, action.force)
        return { ok: true, data }
      }
      case 'worktree_recreate': {
        const data = await gitWorktreeRecreate(action.cwd, action.path, action.branch)
        return { ok: true, data }
      }
      default: {
        const _exhaustive: never = action
        return { ok: false, error: { code: 1, message: `unknown git action: ${JSON.stringify(_exhaustive)}` } }
      }
    }
  } catch (err) {
    if (err instanceof GitExecError) return { ok: false, error: { code: err.code, message: err.message } }
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, error: { code: 1, message: msg } }
  }
}
