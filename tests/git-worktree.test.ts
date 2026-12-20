import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { invokeGitAction } from '../src/main/git/git.service'
import { sessionSandbox, type SessionSandboxContext } from '../src/main/sandbox/session-context'
import { defaultWorktreeBase, defaultWorktreePath, worktreeSlug } from '../src/shared/worktree-base'
import type { GitWorktreeList } from '../src/shared/types/git'

/**
 * worktree 能力（2026-12-15）的服务层往返与门：
 * - list/add/remove/branch_delete/merge 真仓库往返（渲染面板路径，无会话上下文）
 * - ALS（agent 会话）：add 只许落在默认基目录内，成功后注册进 worktreeDirs，
 *   之后以树为 cwd 的 commit 过写门；remove/merge/branch_delete 一律拒绝
 *   （生命周期裁定：树保留给用户审查，收尾是管理 UI 的用户动作）
 * - diff 的 fromRef/toRef 审查区间与 ref 校验
 */

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pm-git-wt-'))
  const r = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  if (r.status !== 0) throw new Error(`git init failed: ${r.stderr}`)
  spawnSync('git', ['config', 'user.email', 't@t'], { cwd: dir })
  spawnSync('git', ['config', 'user.name', 't'], { cwd: dir })
  return dir
}

function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf-8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout
}

function commitAll(dir: string, file: string, message: string): void {
  writeFileSync(join(dir, file), `${message}\n`)
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', message)
}

function sandboxFor(workspaceDir: string): SessionSandboxContext {
  return { sessionId: 'conv_wt', workspaceDir, execAllowlist: new Set(), backgroundPids: new Set(), worktreeDirs: [] }
}

async function worktreeList(cwd: string, compareRef?: string): Promise<GitWorktreeList> {
  const result = await invokeGitAction({ action: 'worktree_list', cwd, compareRef })
  if (!result.ok) throw new Error(`worktree_list failed: ${result.error?.message}`)
  return result.data as GitWorktreeList
}

describe('worktree 基目录约定（shared/worktree-base）', () => {
  it('默认基目录是 repo 的兄弟目录，slug 确定性（预览 == 落点）', () => {
    expect(defaultWorktreeBase('/home/u/code/myrepo')).toBe('/home/u/code/myrepo.worktrees')
    expect(defaultWorktreePath('/home/u/code/myrepo', 'fix/login')).toBe('/home/u/code/myrepo.worktrees/fix-login')
    expect(defaultWorktreePath('/r/proj', 'Fix_0.5.4 x')).toBe('/r/proj.worktrees/fix-0.5.4-x')
    expect(worktreeSlug('feat/a-b_c')).toBe('feat-a-b-c')
    expect(worktreeSlug('...')).toBe('worktree')
    expect(worktreeSlug('')).toBe('worktree')
  })
})

describe('invokeGitAction — worktree 往返（渲染面板路径，无 ALS）', () => {
  it.runIf(process.platform !== 'win32')('add → list 展示新树与新分支 → 脏树拒删 → force 删净', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const result = await invokeGitAction({ action: 'worktree_add', cwd: repo, path: join(`${repo}.worktrees`, 'feat-x'), branch: 'feat/x' })
      expect(result.ok).toBe(true)
      expect(result.ok && (result.data as { branch: string }).branch).toBe('feat/x')

      const list = await worktreeList(repo)
      expect(list.isRepo).toBe(true)
      // git 输出 realpath 拼写（macOS /var → /private/var），服务端已归一
      expect(list.main).toBe(await realpath(repo))
      const tree = list.worktrees.find((w) => w.branch === 'feat/x')
      expect(tree).toBeDefined()
      expect(tree!.detached).toBe(false)
      expect(tree!.dirty).toBe(0)

      // 脏树：未 force 拒绝并报真实计数
      writeFileSync(join(`${repo}.worktrees`, 'feat-x', 'dirty.txt'), 'wip')
      const refused = await invokeGitAction({ action: 'worktree_remove', cwd: repo, path: join(`${repo}.worktrees`, 'feat-x') })
      expect(refused.ok).toBe(false)
      expect(refused.ok === false && refused.error.message).toContain('uncommitted change(s)')
      const listStill = await worktreeList(repo)
      expect(listStill.worktrees.some((w) => w.branch === 'feat/x')).toBe(true)

      // force 删除后列表干净
      const forced = await invokeGitAction({ action: 'worktree_remove', cwd: repo, path: join(`${repo}.worktrees`, 'feat-x'), force: true })
      expect(forced.ok).toBe(true)
      const listAfter = await worktreeList(repo)
      expect(listAfter.worktrees.some((w) => w.branch === 'feat/x')).toBe(false)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('list：compareRef 算 ahead/behind，detached 树正确解析，dirty 计数', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: join(`${repo}.worktrees`, 'feat-y'), branch: 'feat/y' })
      const treePath = join(`${repo}.worktrees`, 'feat-y')
      commitAll(treePath, 'b.txt', 'feat work')
      writeFileSync(join(treePath, 'wip.txt'), 'untracked')

      // detached 树（git 原生命令，测 porcelain 解析臂）
      const detachedPath = join(`${repo}.worktrees`, 'detached')
      git(repo, 'worktree', 'add', '--detach', detachedPath)

      const list = await worktreeList(repo, 'main')
      const tree = list.worktrees.find((w) => w.branch === 'feat/y')
      expect(tree!.dirty).toBe(1) // wip.txt untracked
      expect(tree!.ahead).toBe(1)
      expect(tree!.behind).toBe(0)
      const detached = list.worktrees.find((w) => w.detached)
      expect(detached).toBeDefined()
      expect(detached!.branch).toBeNull()
      const mainEntry = list.worktrees.find((w) => w.branch === 'main')
      expect(mainEntry!.ahead).toBe(0)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('recreate：外部删树后同分支原路径重建（prune 只清陈条目）', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const treePath = join(`${repo}.worktrees`, 'feat-rc')
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: treePath, branch: 'feat/rc' })
      commitAll(treePath, 'rc.txt', 'feat: rc work')

      // 外部删除：目录整个没了，主仓的 worktree 管理条目残留（list 里带 branch）
      rmSync(treePath, { recursive: true, force: true })
      const stale = await worktreeList(repo)
      const staleEntry = stale.worktrees.find((w) => w.branch === 'feat/rc')
      expect(staleEntry).toBeDefined()
      expect(staleEntry!.dirty).toBe(-1)

      // 重建：无 -b，复用残留分支在原路径检出
      const r = await invokeGitAction({ action: 'worktree_recreate', cwd: repo, path: treePath, branch: 'feat/rc' })
      expect(r.ok).toBe(true)
      expect(existsSync(join(treePath, 'rc.txt'))).toBe(true)
      const list = await worktreeList(repo)
      const tree = list.worktrees.find((w) => w.branch === 'feat/rc')
      expect(tree).toBeDefined()
      expect(tree!.dirty).toBe(0)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('recreate 只清目标陈条目：其他悬空树的元数据/分支仍可发现（2026-12-17）', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const treeA = join(`${repo}.worktrees`, 'feat-a')
      const treeB = join(`${repo}.worktrees`, 'feat-b')
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: treeA, branch: 'feat/a' })
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: treeB, branch: 'feat/b' })
      // 外部删掉整棵 .worktrees 子树（两棵树同时悬空）
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })

      const r = await invokeGitAction({ action: 'worktree_recreate', cwd: repo, path: treeA, branch: 'feat/a' })
      expect(r.ok).toBe(true)
      // 第二棵树的陈旧条目仍在（旧实现 repo-wide prune 会把它一起清掉）
      const mid = await worktreeList(repo)
      const staleB = mid.worktrees.find((w) => w.branch === 'feat/b')
      expect(staleB).toBeDefined()
      expect(staleB!.dirty).toBe(-1)

      // 第二棵仍能按残留分支名重建
      const r2 = await invokeGitAction({ action: 'worktree_recreate', cwd: repo, path: treeB, branch: 'feat/b' })
      expect(r2.ok).toBe(true)
      expect(existsSync(treeB)).toBe(true)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('worktree_remove 可清理目录已丢失的陈条目（2026-12-17）', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const treePath = join(`${repo}.worktrees`, 'feat-gone')
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: treePath, branch: 'feat/gone' })
      rmSync(treePath, { recursive: true, force: true })
      const r = await invokeGitAction({ action: 'worktree_remove', cwd: repo, path: treePath })
      expect(r.ok).toBe(true)
      const list = await worktreeList(repo)
      expect(list.worktrees.some((w) => w.branch === 'feat/gone')).toBe(false)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('add 失败不留下空目录占位（分支已存在 → 目标目录被清掉）', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      git(repo, 'branch', 'feat/dup')
      const treePath = join(`${repo}.worktrees`, 'feat-dup')
      const r = await invokeGitAction({ action: 'worktree_add', cwd: repo, path: treePath, branch: 'feat/dup' })
      expect(r.ok).toBe(false)
      expect(existsSync(treePath)).toBe(false)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('recreate：分支被另一棵树检着时 git 拒绝（诚实报错）', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: join(`${repo}.worktrees`, 'feat-live'), branch: 'feat/live' })
      // 活树在，prune 无对象；同分支再检出 → git 自己拒绝
      const r = await invokeGitAction({ action: 'worktree_recreate', cwd: repo, path: join(`${repo}.worktrees`, 'feat-live-2'), branch: 'feat/live' })
      expect(r.ok).toBe(false)
      const list = await worktreeList(repo)
      expect(list.worktrees.some((w) => w.branch === 'feat/live')).toBe(true)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('merge：fast-forward 合回主 checkout；冲突时报错诚实带 CONFLICT', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'shared.txt', 'first')
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: join(`${repo}.worktrees`, 'feat-ff'), branch: 'feat/ff' })
      const treePath = join(`${repo}.worktrees`, 'feat-ff')
      commitAll(treePath, 'feature.txt', 'feat: new file')

      const ff = await invokeGitAction({ action: 'merge', cwd: repo, branch: 'feat/ff' })
      expect(ff.ok).toBe(true)
      expect(ff.ok && (ff.data as { fastForward: boolean }).fastForward).toBe(true)
      expect(git(repo, 'rev-list', '--count', 'HEAD').trim()).toBe('2')

      // 冲突：main 与树各自改同一文件
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: join(`${repo}.worktrees`, 'feat-cx'), branch: 'feat/cx' })
      const cxPath = join(`${repo}.worktrees`, 'feat-cx')
      commitAll(cxPath, 'shared.txt', 'tree side')
      commitAll(repo, 'shared.txt', 'main side')
      const conflict = await invokeGitAction({ action: 'merge', cwd: repo, branch: 'feat/cx' })
      expect(conflict.ok).toBe(false)
      expect(conflict.ok === false && conflict.error.message.toLowerCase()).toContain('conflict')
      git(repo, 'merge', '--abort')
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('branch_delete：-d 拒未合并分支，-D 放行；已合并 -d 删净', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      // wip 要「真」未合并：多出一条 main 没有的提交，-d 的安全拒绝才有对象
      git(repo, 'checkout', '-q', '-b', 'wip')
      commitAll(repo, 'wip-only.txt', 'wip: unmerged work')
      git(repo, 'checkout', '-q', 'main')
      const refused = await invokeGitAction({ action: 'branch_delete', cwd: repo, name: 'wip' })
      expect(refused.ok).toBe(false)

      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: join(`${repo}.worktrees`, 'feat-z'), branch: 'feat/z' })
      commitAll(join(`${repo}.worktrees`, 'feat-z'), 'z.txt', 'feat: z')
      const merged = await invokeGitAction({ action: 'merge', cwd: repo, branch: 'feat/z' })
      expect(merged.ok).toBe(true)
      // 分支被树检着时 git 拒删（诚实报错即门），先删树
      const treeGone = await invokeGitAction({ action: 'worktree_remove', cwd: repo, path: join(`${repo}.worktrees`, 'feat-z') })
      expect(treeGone.ok).toBe(true)
      const del = await invokeGitAction({ action: 'branch_delete', cwd: repo, name: 'feat/z' })
      expect(del.ok).toBe(true)
      expect(git(repo, 'branch', '--list', 'feat/z').trim()).toBe('')

      const forceDel = await invokeGitAction({ action: 'branch_delete', cwd: repo, name: 'wip', force: true })
      expect(forceDel.ok).toBe(true)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('diff fromRef/toRef：审查区间只含树的改动；坏 ref 拒绝', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: join(`${repo}.worktrees`, 'feat-d'), branch: 'feat/d' })
      commitAll(join(`${repo}.worktrees`, 'feat-d'), 'd.txt', 'feat: d')

      const review = await invokeGitAction({ action: 'diff', cwd: repo, statOnly: true, fromRef: 'main', toRef: 'feat/d' })
      expect(review.ok).toBe(true)
      expect(review.ok && (review.data as { stat?: string }).stat).toContain('d.txt')

      const bad = await invokeGitAction({ action: 'diff', cwd: repo, statOnly: true, fromRef: '-evil' })
      expect(bad.ok).toBe(false)
      expect(bad.ok === false && bad.error.message).toContain('invalid ref')
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('invokeGitAction — ALS 门（agent 会话）', () => {
  it.runIf(process.platform !== 'win32')('add 落在默认基目录内 → 放行并注册进 worktreeDirs', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const ctx = sandboxFor(repo)
      const treePath = defaultWorktreePath(repo, 'feat/reg')
      const result = await sessionSandbox.run(ctx, () =>
        invokeGitAction({ action: 'worktree_add', cwd: repo, path: treePath, branch: 'feat/reg' }),
      )
      expect(result.ok).toBe(true)
      expect(ctx.worktreeDirs.length).toBeGreaterThan(0)
      // 词法与 realpath 两个拼写至少其一命中树路径
      expect(ctx.worktreeDirs.some((d) => d === treePath)).toBe(true)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('add 落在基目录外（ALS 在场）→ 拒绝，git 未被调用', async () => {
    const repo = makeRepo()
    const elsewhere = mkdtempSync(join(tmpdir(), 'pm-git-wt-elsewhere-'))
    try {
      commitAll(repo, 'a.txt', 'first')
      const ctx = sandboxFor(repo)
      const result = await sessionSandbox.run(ctx, () =>
        invokeGitAction({ action: 'worktree_add', cwd: repo, path: join(elsewhere, 'tree'), branch: 'feat/esc' }),
      )
      expect(result.ok).toBe(false)
      expect(result.ok === false && result.error.message).toContain('default worktree base')
      expect(ctx.worktreeDirs).toHaveLength(0)
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('注册后：以树为 cwd 的 commit 过写门；未注册的树仍被拒', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const ctx = sandboxFor(repo)
      const registered = defaultWorktreePath(repo, 'feat/in')
      await sessionSandbox.run(ctx, () => invokeGitAction({ action: 'worktree_add', cwd: repo, path: registered, branch: 'feat/in' }))

      // 已注册：树内写 + 提交放行
      writeFileSync(join(registered, 'in.txt'), 'work')
      const commitInTree = await sessionSandbox.run(ctx, () =>
        invokeGitAction({ action: 'commit', cwd: registered, message: 'feat: in tree', files: ['in.txt'] }),
      )
      expect(commitInTree.ok).toBe(true)

      // 未注册：另一棵树（UI 建的，会话没建过）→ 写门仍拒
      const unregistered = join(`${repo}.worktrees`, 'feat/out')
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: unregistered, branch: 'feat/out' })
      writeFileSync(join(unregistered, 'out.txt'), 'work')
      const commitUnregistered = await sessionSandbox.run(ctx, () =>
        invokeGitAction({ action: 'commit', cwd: unregistered, message: 'feat: outside', files: ['out.txt'] }),
      )
      expect(commitUnregistered.ok).toBe(false)
      expect(commitUnregistered.ok === false && commitUnregistered.error.message).toContain('blocked by sandbox')
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('remove/recreate/merge/branch_delete 在 ALS 一律拒绝（生命周期裁定：用户动作）', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const ctx = sandboxFor(repo)
      const treePath = defaultWorktreePath(repo, 'feat/kill')
      await invokeGitAction({ action: 'worktree_add', cwd: repo, path: treePath, branch: 'feat/kill' })

      const rm = await sessionSandbox.run(ctx, () => invokeGitAction({ action: 'worktree_remove', cwd: repo, path: treePath }))
      expect(rm.ok).toBe(false)
      expect(rm.ok === false && rm.error.message).toContain('user action')

      // recreate 同属恢复面（worktree parity，2026-12-16）：模型不可达
      const rc = await sessionSandbox.run(ctx, () => invokeGitAction({ action: 'worktree_recreate', cwd: repo, path: treePath, branch: 'feat/kill' }))
      expect(rc.ok).toBe(false)
      expect(rc.ok === false && rc.error.message).toContain('user action')

      const mg = await sessionSandbox.run(ctx, () => invokeGitAction({ action: 'merge', cwd: repo, branch: 'main' }))
      expect(mg.ok).toBe(false)
      expect(mg.ok === false && mg.error.message).toContain('user action')

      const bd = await sessionSandbox.run(ctx, () => invokeGitAction({ action: 'branch_delete', cwd: repo, name: 'feat/kill' }))
      expect(bd.ok).toBe(false)
      expect(bd.ok === false && bd.error.message).toContain('user action')

      // 树仍然在：拒绝发生在 execGit 之前
      const list = await worktreeList(repo)
      expect(list.worktrees.some((w) => w.branch === 'feat/kill')).toBe(true)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('list 是读动作：ALS 在场、workspace 外照常返回', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const result = await sessionSandbox.run(sandboxFor('/definitely/not/a/ws'), () => invokeGitAction({ action: 'worktree_list', cwd: repo }))
      expect(result.ok).toBe(true)
      expect(result.ok && (result.data as GitWorktreeList).worktrees.length).toBeGreaterThan(0)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('worktree_add 的路径守卫边界', () => {
  it.runIf(process.platform !== 'win32')('目录名带空格/中文的 repo：基目录推导与建树往返', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pm-git-wt-cn-'))
    const repo = join(parent, 'my repo 中文')
    try {
      mkdirSync(repo, { recursive: true })
      const r = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
      if (r.status !== 0) throw new Error(`git init failed: ${r.stderr}`)
      spawnSync('git', ['config', 'user.email', 't@t'], { cwd: repo })
      spawnSync('git', ['config', 'user.name', 't'], { cwd: repo })
      commitAll(repo, 'a.txt', 'first')
      const result = await invokeGitAction({
        action: 'worktree_add',
        cwd: repo,
        path: defaultWorktreePath(repo, 'feat/space'),
        branch: 'feat/space',
      })
      expect(result.ok).toBe(true)
      const list = await worktreeList(repo)
      expect(list.worktrees.some((w) => w.branch === 'feat/space')).toBe(true)
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('省略 path：落默认基目录，slug 碰撞自动 -2 后缀', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const r1 = await invokeGitAction({ action: 'worktree_add', cwd: repo, branch: 'feat-auto' })
      expect(r1.ok).toBe(true)
      const p1 = r1.ok ? (r1.data as GitWorktreeMutation).path : ''
      expect(p1).toBe(await realpath(join(defaultWorktreeBase(repo), 'feat-auto')))
      // Different branch, same slug (underscore vs dash) → collision suffix.
      const r2 = await invokeGitAction({ action: 'worktree_add', cwd: repo, branch: 'feat_auto' })
      expect(r2.ok).toBe(true)
      const p2 = r2.ok ? (r2.data as GitWorktreeMutation).path : ''
      expect(p2).toBe(await realpath(join(defaultWorktreeBase(repo), 'feat-auto-2')))
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('首建：基目录不存在时递归预创建成功', async () => {
    const repo = makeRepo()
    try {
      commitAll(repo, 'a.txt', 'first')
      const base = defaultWorktreeBase(repo)
      const treePath = join(base, 'first-tree')
      expect(dirname(treePath)).toBe(base)
      const result = await invokeGitAction({ action: 'worktree_add', cwd: repo, path: treePath, branch: 'feat/first' })
      expect(result.ok).toBe(true)
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
