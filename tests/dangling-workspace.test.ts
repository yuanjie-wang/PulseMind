import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyWorkspaceDirStatus } from '../src/main/storage/workspace-status'

/**
 * 悬空工作区检测与恢复（worktree parity，2026-12-16）：
 * - classifyWorkspaceDirStatus 真 fs 单测（独立叶子模块，不碰 better-sqlite3 链）
 * - wiring 扫描：dangling 回报链、恢复横幅、退出绑树、删除改绑、
 *   register/rebind IPC 五点式、spawn 软隔离全链
 * DB 层行为（rebind UPDATE、stub-insert）由 scripts/probe-conversation-fork.mjs
 * 的 recover phase 驱动真库验证——vitest 打不开 Electron ABI 的原生模块。
 */

function read(rel: string): string {
  return readFileSync(join(__dirname, '..', rel), 'utf-8')
}

describe('classifyWorkspaceDirStatus — 真 fs 判定', () => {
  it('存在目录 → ok', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-ws-ok-'))
    try {
      expect(await classifyWorkspaceDirStatus(dir)).toEqual({ state: 'ok' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('缺失且父目录不带 .worktrees → missing（普通目录，无恢复语义）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'pm-ws-miss-'))
    try {
      expect(await classifyWorkspaceDirStatus(join(base, '20261216000000'))).toEqual({ state: 'missing' })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('缺失 + <repo>.worktrees/ 形态 + 仓库根在 → missing-worktree 且反推 repoRoot（剥后缀，非父目录）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'pm-ws-wt-'))
    const repo = join(base, 'repo')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(repo, { recursive: true })
    try {
      const tree = join(base, 'repo.worktrees', 'feat-x')
      const st = await classifyWorkspaceDirStatus(tree)
      expect(st.state).toBe('missing-worktree')
      expect(st.state === 'missing-worktree' && st.repoRoot).toBe(repo)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('仓库根也不在 → missing-worktree 且 repoRoot=null（横幅降级）', async () => {
    const base = mkdtempSync(join(tmpdir(), 'pm-ws-gone-'))
    const tree = join(base, 'ghost.worktrees', 'feat-x')
    // 仓库根本身也被外部删掉：先建后删，模拟整棵搬走
    rmSync(base, { recursive: true, force: true })
    try {
      const st = await classifyWorkspaceDirStatus(tree)
      expect(st).toEqual({ state: 'missing-worktree', repoRoot: null })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('盘根病态形态不返回盘根（改绑目标绝不可能是 /）', async () => {
    const st = await classifyWorkspaceDirStatus('/.worktrees/gone')
    expect(st).toEqual({ state: 'missing-worktree', repoRoot: null })
  })
})

// ── wiring 扫描（conversation-fork.test.ts / git-worktree-tools.test.ts 同款）──

describe('wiring — dangling 回报与恢复链', () => {
  const sm = read('src/main/agent/session-manager.ts')
  const bridge = read('src/shared/types/electron-bridge.ts')
  const preload = read('src/preload/index.ts')
  const mirror = read('src/shared/agent-session/mirror.ts')
  const engine = read('src/renderer/src/hooks/useConversationEngine.ts')
  const controller = read('src/renderer/src/hooks/useChatController.ts')
  const app = read('src/renderer/src/App.tsx')
  const popout = read('src/renderer/src/popout/PopoutApp.tsx')
  const chatBody = read('src/renderer/src/components/chat/ChatBody.tsx')
  const chatView = read('src/renderer/src/components/layout/ChatView.tsx')
  const banner = read('src/renderer/src/components/chat/WorktreeDanglingBanner.tsx')
  const zh = read('src/renderer/src/i18n/locales/zh.ts')
  const en = read('src/renderer/src/i18n/locales/en.ts')

  it('createSession 回报 workspaceDangling（main 三层：manager → bridge → preload）', () => {
    expect(sm).toContain('classifyWorkspaceDirStatus')
    expect(sm).toMatch(/createSessionReport[\s\S]{0,600}workspaceDangling: \{ repoRoot: st\.repoRoot \}/)
    expect(bridge).toContain('workspaceDangling?: { repoRoot: string | null }')
    expect(preload).toContain('workspaceDangling?: { repoRoot: string | null }')
  })

  it('镜像字段与引擎 hook（同写同清）', () => {
    expect(mirror).toMatch(/workspaceDangling\?: \{ repoRoot: string \| null \}/)
    expect(engine).toContain('fresh.workspaceDangling = r?.workspaceDangling')
    expect(engine).toMatch(/applyWorkspaceChange = useCallback\(\(convId: string, dir: string\): void =>/)
    expect(controller).toContain('getWorkspaceDangling: engine.getWorkspaceDangling')
    expect(controller).toContain('applyWorkspaceChange: engine.applyWorkspaceChange')
  })

  it('App / PopoutApp 双窗接线', () => {
    for (const win of [app, popout]) {
      expect(win).toContain('getWorkspaceDangling')
      expect(win).toContain('applyWorkspaceChange')
      expect(win).toMatch(/workspaceDangling=\{/)
      expect(win).toMatch(/onWorkspaceResolved=\{/)
    }
  })

  it('恢复横幅：ChatBody 挂载 + ChatView 穿线 + 两个恢复动作', () => {
    expect(chatBody).toContain('<WorktreeDanglingBanner')
    expect(chatBody).toContain('workspaceDangling?: { repoRoot: string | null }')
    expect(chatView).toMatch(/workspaceDangling\?:/)
    expect(banner).toContain("'worktree_recreate'")
    expect(banner).toContain('setConversationWorkspaceDir(convId, repoRoot)')
    expect(banner).toMatch(/lastSegment/)
    // 渲染端纯字符串路径纪律（worktree-base 同款）：横幅不得 import node:path
    expect(banner).not.toMatch(/from ['"](?:node:)?path['"]/)
  })

  it('i18n 双 locale 同键（dangling + exitTree + rebound toast）', () => {
    for (const key of ['dangling: {', 'recreateNoBranch', 'exitTree:', 'removedOkRebound', 'rebindOk']) {
      expect(zh).toContain(key)
      expect(en).toContain(key)
    }
  })
})

describe('wiring — 退出绑树（Enter/Exit 对称）与改绑', () => {
  const sm = read('src/main/agent/session-manager.ts')
  const handler = read('src/main/ipc/conversation.handler.ts')
  const db = read('src/main/storage/conversation.db.ts')
  const gitHandler = read('src/main/ipc/git.handler.ts')
  const button = read('src/renderer/src/components/chat/GitBranchButton.tsx')
  const inputArea = read('src/renderer/src/components/chat/InputArea.tsx')

  it('handler 升级为 rebindSessionWorkspace（列写 + 活 ctx 就地补丁 + engine opts）', () => {
    expect(handler).toContain('agentSessionManager.rebindSessionWorkspace(id, workspaceDir)')
    expect(sm).toMatch(/rebindSessionWorkspace\(sessionId: string, workspaceDir: string\): void/)
    expect(sm).toMatch(/rebindSessionWorkspace[\s\S]{0,400}if \(ctx && ctx\.workspaceDir !== workspaceDir\) ctx\.workspaceDir = workspaceDir/)
    // 2026-12-17：engine.opts.workspaceDir 同拍补丁（相对路径 / git 默认 cwd /
    // verify 探测都读它——只补 ctx 等于改绑只生效一半）
    expect(sm).toMatch(/rebindSessionWorkspace[\s\S]{0,600}entry\.engine\.opts\.workspaceDir !== workspaceDir/)
  })

  it('删除改绑：DB helper 拒绝项目绑定行，git.handler 经 session-manager 同步活会话', () => {
    expect(db).toContain('rebindConversationsFromWorkspaceDir')
    expect(db).toContain('project_id IS NULL')
    expect(gitHandler).toContain('rebindConversationsFromWorkspaceDir(mut.path, action.cwd)')
    // 2026-12-17：改绑挂到 session-manager —— 同步活会话 ctx/engine opts、
    // 清 worktreeDirs 与持久 grant（只改 DB 行会留下旧 ctx 复活已删树）
    expect(gitHandler).toContain('agentSessionManager.rebindConversationsFromWorkspaceDir')
    expect(sm).toMatch(/rebindConversationsFromWorkspaceDir\(fromDir: string, toDir: string\): Promise<number>/)
    expect(sm).toMatch(/rebindConversationsFromWorkspaceDir[\s\S]{0,900}ctx\.worktreeDirs = ctx\.worktreeDirs\.filter/)
  })

  it('worktree grant 持久化：git.service 报告 → session-manager 落库 → 重建时回灌', () => {
    const dbSrc = read('src/main/storage/database.ts')
    expect(dbSrc).toContain('CREATE TABLE IF NOT EXISTS session_worktrees')
    expect(db).toContain('addSessionWorktree')
    expect(db).toContain('listSessionWorktrees')
    expect(db).toContain('removeSessionWorktreePath')
    const ctx = read('src/main/sandbox/session-context.ts')
    expect(ctx).toContain('notifySessionWorktreeGrant')
    expect(ctx).toContain('setSessionWorktreeGrantListener')
    const svc = read('src/main/git/git.service.ts')
    expect(svc).toContain('notifySessionWorktreeGrant(sandbox.sessionId, treePath)')
    expect(sm).toContain('addSessionWorktree(sessionId, treePath)')
    expect(sm).toContain('listSessionWorktrees(sessionId)')
    expect(sm).toMatch(/persistedWorktreeDirs = await this\.loadPersistedWorktreeDirs\(sessionId\)/)
  })

  it('GitBranchButton：绑定行出退出动作，目标 = worktree_list 的 main', () => {
    expect(button).toMatch(/const exitTree = useCallback/)
    expect(button).toContain('setConversationWorkspaceDir(conversationId, main)')
    expect(button).toContain('worktrees?.main')
    expect(button).toContain('ExportOutlined')
    expect(inputArea).toContain('onWorkspaceResolved={onWorkspaceResolved}')
    // conversationId 穿线到 GitBranchButton
    expect(inputArea).toMatch(/<GitBranchButton[\s\S]{0,200}conversationId=\{conversationId\}/)
  })
})

describe('wiring — register/rebind IPC 五点式（spawn 软隔离的地基）', () => {
  const channels = read('src/shared/ipc-channels.ts')
  const bridge = read('src/shared/types/electron-bridge.ts')
  const preload = read('src/preload/index.ts')
  const sessionHandler = read('src/main/ipc/agent-session.handler.ts')
  const sm = read('src/main/agent/session-manager.ts')
  const hostTypes = read('src/renderer/src/agent/host/types.ts')
  const mainHost = read('src/main/agent/main-host.ts')

  it('AGENT_SESSION_REGISTER_WORKTREE：channel → bridge → preload → handler → manager', () => {
    expect(channels).toContain("AGENT_SESSION_REGISTER_WORKTREE: 'agent-session:register-worktree'")
    expect(bridge).toContain('registerSessionWorktree: (sessionId: string, treePath: string) => Promise<void>')
    expect(preload).toContain('AGENT_SESSION_REGISTER_WORKTREE, sessionId, treePath')
    expect(sessionHandler).toContain('agentSessionManager.registerSessionWorktree(sessionId, treePath)')
    expect(sm).toMatch(/async registerSessionWorktree\(sessionId: string, treePath: string\): Promise<void>/)
    // 双拼写注册纪律（git.service 同款）
    expect(sm).toMatch(/registerSessionWorktree[\s\S]{0,600}for \(const spelling of real \? \[treePath, real\] : \[treePath\]\)/)
  })

  it('host 双侧：HOST_METHOD_KEYS 登记 + main-host 直连实现', () => {
    expect(hostTypes).toContain("'registerSessionWorktree'")
    expect(hostTypes).toContain("'setConversationWorkspaceDir'")
    expect(mainHost).toContain('registerSessionWorktree: (sessionId, treePath) => agentSessionManager.registerSessionWorktree(sessionId, treePath)')
    // 2026-12-17：host 侧列写也走 rebind 单源（活 ctx / engine opts 缺席即 no-op）
    expect(mainHost).toContain('agentSessionManager.rebindSessionWorkspace(id, workspaceDir)')
  })
})

describe('wiring — spawn_agent worktree 软隔离全链', () => {
  const tools = read('src/renderer/src/tools/built-in-tools.ts')
  const spawnTool = read('src/renderer/src/agent/executors/spawn-tool.ts')
  const manager = read('src/renderer/src/agent/engine/spawn-manager.ts')
  const agentUtils = read('src/renderer/src/agent/agent-utils.ts')
  const engine = read('src/renderer/src/agent/AgentEngine.ts')
  const executors = read('src/renderer/src/agent/tool-executors.ts')

  it('schema：worktree 参数 + 描述（恒新分支语义进模型面）', () => {
    expect(tools).toMatch(/name: 'spawn_agent'[\s\S]{0,2400}worktree: \{\s*type: 'boolean'/)
  })

  it('spawn-manager：async 铸树 + 三步（建树/DB 绑定/父 ctx 注册）+ opts 覆写 + 提示词语境', () => {
    expect(manager).toMatch(/async spawnSubAgent\(config: SpawnSubAgentConfig\): Promise<SubAgentHandle>/)
    expect(manager).toContain('prepareSpawnWorktree')
    // No explicit `path`: gitWorktreeAdd treats an omitted/empty path as the
    // default worktree base (the sandbox gate requires that landing spot).
    expect(manager).toContain("action: 'worktree_add', cwd: repoDir, branch")
    expect(manager).toMatch(/branch = `sub\/\$\{slug\.slice\(0, 40\)\}-\$\{hhmmss\}-\$\{suffix\}`/)
    // 同秒同名并发专家靠随机后缀避免撞分支（2026-12-17）
    expect(manager).toContain("Math.random().toString(36).slice(2, 6)")
    expect(manager).toContain('...(worktree ? { workspaceDir: worktree.path } : {})')
    expect(manager).toContain('你在自己的 git worktree 中工作')
    // 红线措辞与 git-tools 格式化器同源（不得宣称已合并/已删除）
    expect(manager).toContain('绝不宣称已合并/已删除')
  })

  it('config/handle 类型 + async 链', () => {
    expect(agentUtils).toMatch(/worktree\?: boolean/)
    expect(agentUtils).toMatch(/worktreeNote\?: string/)
    expect(engine).toMatch(/spawnSubAgent = \(config: SpawnSubAgentConfig\): Promise<SubAgentHandle>/)
    expect(executors).toContain('SpawnSubAgentFn = (config: SpawnSubAgentConfig) => Promise<SubAgentHandle>')
    expect(spawnTool).toContain('runner.dispatch({')
    expect(spawnTool).toContain("...(t.input?.worktree === true ? { worktree: true } : {})")
    const runner = read('src/renderer/src/agent/engine/subagent-runner.ts')
    expect(runner).toContain('...(spec.worktree ? { worktree: true } : {})')
    // 降级注记必须落到工具卡（模型+用户可见），不得静默
    expect(spawnTool).toContain('handle.worktreeNote')
  })
})
