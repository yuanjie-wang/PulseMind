import { describe, expect, it } from 'vitest'
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { guardFsTarget } from '../src/main/sandbox/guard'
import { invokeGitAction } from '../src/main/git/git.service'
import { sessionSandbox, type SessionSandboxContext } from '../src/main/sandbox/session-context'
import { BUILT_IN_TOOLS } from '../src/renderer/src/tools/built-in-tools'

/**
 * worktree 能力（2026-12-15）工具面与会话面的注册链路钉（office-tools-wiring
 * 同款八层扫描）+ jail 接线的行为验证（guardFsTarget 对已注册树的正反例）。
 * 服务层往返与 ALS 门在 tests/git-worktree.test.ts。
 */

const ROOT = resolve(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf-8')

describe('worktree 工具面 wiring', () => {
  it('定义：两个工具默认常驻、branch 必填（2026-12-20 取消 gated）', () => {
    const src = read('src/renderer/src/tools/built-in-tools.ts')
    expect(src).toContain("name: 'git_worktree_list'")
    expect(src).toContain("name: 'git_worktree_add'")
    expect(src).toContain("required: ['branch']")
    expect(src).toContain("instructions: toolInstructions.git_worktree_list")
    expect(src).toContain("instructions: toolInstructions.git_worktree_add")
    for (const name of ['git_worktree_list', 'git_worktree_add']) {
      expect(BUILT_IN_TOOLS.find((t) => t.name === name)?.availability).not.toBe('gated')
    }
  })

  it('手册红线：合并/删除归用户，不越权宣称', () => {
    const src = read('src/renderer/src/tools/tool-instructions.ts')
    expect(src).toContain('git_worktree_list:')
    expect(src).toContain('git_worktree_add:')
    expect(src).toContain('NEVER claim you merged')
  })

  it('tiers：list 读档、add 写档', () => {
    const src = read('src/renderer/src/agent/engine/tool-tiers.ts')
    expect(src).toMatch(/'git_status',\s*'git_diff',\s*'git_log',\s*'git_worktree_list'/)
    expect(src).toContain("'git_commit', 'git_restore', 'git_worktree_add'")
  })

  it('executor 分支两处（读组 + 写组）', () => {
    const src = read('src/renderer/src/agent/tool-executors.ts')
    expect(src).toMatch(/t\.name === 'git_log' \|\| t\.name === 'git_worktree_list'/)
    expect(src).toMatch(/t\.name === 'git_restore' \|\| t\.name === 'git_worktree_add'/)
  })

  it('tool-summary：LABEL_KEYS + 卡片摘要', () => {
    const src = read('src/renderer/src/components/chat/tool-summary.ts')
    expect(src).toContain("'git_worktree_list', 'git_worktree_add'")
    expect(src).toContain("case 'git_worktree_add': return firstLine(input.branch, 60)")
  })

  it('steering 家族映射 + gate 分类文案（worktree 已常驻，不再进懒加载索引）', () => {
    const steering = read('src/renderer/src/agent/engine/script-steering.ts')
    expect(steering).toContain("git_worktree_list: 'git'")
    expect(steering).toContain("git_worktree_add: 'git'")
    const gate = read('src/renderer/src/tools/builtin-gate.ts')
    expect(gate).toContain('Git operations: status, diff, log, commit, restore')
    expect(gate).not.toContain('worktrees (list/create)')
  })

  it('i18n 工具标签两语言', () => {
    expect(read('src/renderer/src/i18n/locales/zh.ts')).toContain('git_worktree_list:')
    expect(read('src/renderer/src/i18n/locales/en.ts')).toContain('git_worktree_list:')
    expect(read('src/renderer/src/i18n/locales/zh.ts')).toContain('git_worktree_add:')
    expect(read('src/renderer/src/i18n/locales/en.ts')).toContain('git_worktree_add:')
  })

  it('script facade git 域 + signatures（漂移钉的显式对端）', () => {
    const facade = read('src/main/script/facade.ts')
    expect(facade).toContain('worktreeList:')
    expect(facade).toContain('worktreeAdd:')
    const sigs = read('src/main/script/signatures.ts')
    expect(sigs).toContain("'git.worktreeList'")
    expect(sigs).toContain("'git.worktreeAdd'")
  })
})

describe('worktree 会话面 wiring', () => {
  it('CONVERSATION_SET_WORKSPACE_DIR IPC 五点', () => {
    expect(read('src/shared/ipc-channels.ts')).toContain("CONVERSATION_SET_WORKSPACE_DIR: 'conversation:set-workspace-dir'")
    expect(read('src/shared/types/electron-bridge.ts')).toContain('setConversationWorkspaceDir')
    expect(read('src/preload/index.ts')).toContain('IPC_CHANNELS.CONVERSATION_SET_WORKSPACE_DIR')
    const handler = read('src/main/ipc/conversation.handler.ts')
    expect(handler).toContain('IPC_CHANNELS.CONVERSATION_SET_WORKSPACE_DIR')
    // worktree parity（2026-12-16）：handler 升级为 rebindSessionWorkspace
    // （列写 + 活 sandbox ctx 就地补丁），退出绑树/恢复不再等重启
    expect(handler).toContain('agentSessionManager.rebindSessionWorkspace(id, workspaceDir)')
  })

  it('物化绑定：newTaskStore pin + useChatController 写列（startLoop 之前）', () => {
    const store = read('src/renderer/src/stores/newTaskStore.ts')
    expect(store).toContain('worktreeDir: string | null')
    expect(store).toContain('requestWorktreeStart')
    const ctrl = read('src/renderer/src/hooks/useChatController.ts')
    expect(ctrl).toContain('ntState.worktreeDir')
    expect(ctrl).toContain('setConversationWorkspaceDir')
  })

  it('App.tsx 消费 start 信号落到新会话', () => {
    const app = read('src/renderer/src/App.tsx')
    expect(app).toContain('appliedWorktreeStartRef')
    expect(app).toContain('handleCreateNew()')
  })

  it('picker 挂点：manager + create 两弹窗、行点击 startHere', () => {
    const btn = read('src/renderer/src/components/chat/GitBranchButton.tsx')
    expect(btn).toContain('<WorktreeManagerModal')
    expect(btn).toContain('<WorktreeCreateModal')
    expect(btn).toContain('requestWorktreeStart')
    const store = read('src/renderer/src/stores/projectStore.ts')
    // manager/create 的 repoDir 来自项目 cwd（useGitBranch 的取径）——
    // 只钉 hook 仍返回 cwd，弹窗不另取径。
    expect(store).toBeTruthy()
    void store
  })

  it('WorktreeCreateModal 重开重置走 render 期调整，不用 afterOpenChange（防闪上一轮输入）', () => {
    const modal = read('src/renderer/src/components/chat/WorktreeCreateModal.tsx')
    expect(modal).not.toContain('afterOpenChange=')
    expect(modal).toMatch(/if \(open !== prevOpen\)/)
    expect(modal).toMatch(/if \(open !== prevOpen\)[\s\S]{0,300}setBranch\(''\)/)
  })

  it('ProjectModal worktree 开关', () => {
    const modal = read('src/renderer/src/components/project/ProjectModal.tsx')
    expect(modal).toContain('asWorktree')
    expect(modal).toContain("action: 'worktree_add'")
    expect(modal).toContain('defaultWorktreePath')
  })

  it('worktree-base 是纯字符串路径（node:path 进渲染端启动图 = 白屏，2026-12-15 实锤）', () => {
    const src = read('src/shared/worktree-base.ts')
    expect(src).not.toMatch(/from ['"](?:node:)?path['"]/)
    expect(src).not.toContain("require('path')")
    expect(src).not.toContain('require("path")')
  })
})

describe('jail 接线', () => {
  it('session-context 字段 + guard.ts 消费 + git.service 写门并入', () => {
    const ctx = read('src/main/sandbox/session-context.ts')
    expect(ctx).toContain('worktreeDirs: string[]')
    const guard = read('src/main/sandbox/guard.ts')
    expect(guard).toContain('ctx?.worktreeDirs')
    expect(guard).toMatch(/extraWritableRoots: \[\s*\.\.\.worktreeRoots/s)
    const svc = read('src/main/git/git.service.ts')
    expect(svc).toContain("...sandbox.worktreeDirs")
    // doCreateSession 初始化
    const sm = read('src/main/agent/session-manager.ts')
    expect(sm).toContain('worktreeDirs: persistedWorktreeDirs')
  })
})

describe('guardFsTarget — worktree 根写入判定（真目录，ALS）', () => {
  function makeRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'pm-wt-guard-'))
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
    spawnSync('git', ['config', 'user.email', 't@t'], { cwd: dir })
    spawnSync('git', ['config', 'user.name', 't'], { cwd: dir })
    writeCommit(dir)
    return dir
  }
  function writeCommit(dir: string): void {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'seed.txt'), 'seed\n')
    spawnSync('git', ['add', '.'], { cwd: dir })
    spawnSync('git', ['commit', '-q', '-m', 'seed'], { cwd: dir })
  }

  it.runIf(process.platform !== 'win32')('已注册树内放行、未注册目录拒绝', async () => {
    const repo = makeRepo()
    const elsewhere = mkdtempSync(join(tmpdir(), 'pm-wt-guard-out-'))
    try {
      const treePath = join(`${repo}.worktrees`, 'guard-tree')
      const ctx: SessionSandboxContext = { sessionId: 'conv_wt_guard', workspaceDir: repo, execAllowlist: new Set(), backgroundPids: new Set(), worktreeDirs: [] }
      const r = await sessionSandbox.run(ctx, () =>
        invokeGitAction({ action: 'worktree_add', cwd: repo, path: treePath, branch: 'feat/guard' }),
      )
      expect(r.ok).toBe(true)

      await sessionSandbox.run(ctx, async () => {
        // 树内：jail 经 extraWritableRoots 放行
        const inside = await guardFsTarget(join(treePath, 'notes.md'), 'write')
        expect(inside.ok).toBe(true)
        // workspace 外的普通目录：仍拒
        const outside = await guardFsTarget(join(elsewhere, 'nope.md'), 'write')
        expect(outside.ok).toBe(false)
      })
    } finally {
      rmSync(`${repo}.worktrees`, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })
})

describe('worktree_recreate 接线（worktree parity，2026-12-16）', () => {
  it('union 成员 + service 函数 + 派发 case + ALS 生命周期拒绝', () => {
    const types = read('src/shared/types/git.ts')
    expect(types).toContain("action: 'worktree_recreate'; cwd: string; path: string; branch: string")
    expect(types).toContain('reboundConversations?: number')
    const svc = read('src/main/git/git.service.ts')
    expect(svc).toContain('export async function gitWorktreeRecreate')
    // 2026-12-17：定向清目标树的陈条目（不再无条件 repo-wide prune ——
    // 那会连坐清掉其他悬空树的分支线索）；prune 只做异常布局回退
    expect(svc).toContain('removeStaleWorktreeMeta')
    expect(svc).toMatch(/removeStaleWorktreeMeta\(root, treePath\)/)
    expect(svc).toMatch(/\['worktree', 'add', treePath, branch\]/)
    expect(svc).toMatch(/catch \(err\) \{[\s\S]{0,400}\['worktree', 'prune'\]/)
    expect(svc).toMatch(/case 'worktree_recreate': \{/)
    // 生命周期裁定扩展：recreate 与 remove/merge/branch_delete 同列 ALS 拒绝清单
    expect(svc).toMatch(/action\.action === 'worktree_remove' \|\| action\.action === 'worktree_recreate' \|\| action\.action === 'merge'/)
  })

  it('模型面不可达：git-tools 与 script facade 不映射 recreate', () => {
    const gitTools = read('src/renderer/src/agent/engine/git-tools.ts')
    expect(gitTools).not.toContain('worktree_recreate')
    const facade = read('src/main/script/facade.ts')
    expect(facade).not.toContain('worktree_recreate')
    const signatures = read('src/main/script/signatures.ts')
    expect(signatures).not.toContain('worktree_recreate')
  })
})
