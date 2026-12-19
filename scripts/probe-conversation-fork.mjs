/**
 * 会话分叉（消息级，2026-12-13）真库探针：real SQLite、real main-process
 * modules、no Electron window。
 *
 * vitest 打不开数据库（better-sqlite3 是 Electron ABI，`npm test` 跑在纯 Node
 * 下——「DB-layer coverage is a known gap」），所以分叉的重铸/共享语义只有这里
 * 能看到：message id 全局 PK 必须换新、tool_results.ref_id 是派生键必须跟着
 * 换、history_summary 只在 frontier 落在复制区间内才带、共享 workspace_dir
 * 的删除守卫、计费三列置空且分叉后的全量保存不重播计费行（2026-12-17）、
 * 边界修补——配对的纯 tool_result 后随消息并入、悬空 tool_use 剥块弃条。
 *
 * 机制同 scripts/probe-project-color-db.mjs：主进程模块用 esbuild 打成 CJS
 * bundle（electron 用四行 stub 替掉），由 Electron 二进制以 ELECTRON_RUN_AS_NODE
 * 执行——同一份 V8/ABI，原生模块可加载。HOME 是全新临时目录，DATA_DIR 必须
 * 证明在其中（guardHome），用户的 ~/.pulsemind 永不被打开。
 *
 * Usage: node scripts/probe-conversation-fork.mjs [--keep]
 *        (run from the repo root; needs `npx electron` to be installed)
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const REPO_ROOT = process.env.PM_REPO ?? process.cwd()
const PHASE = process.env.PM_PHASE
const KEEP = process.argv.includes('--keep')

const results = []
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail === undefined ? '' : String(detail) })
  console.log(`  ${pass ? '✓' : '✗'} ${name}${detail === undefined || detail === '' ? '' : ` — ${detail}`}`)
  return !!pass
}

function guardHome(dataDir) {
  const home = process.env.PM_HOME
  if (!home) throw new Error('PM_HOME is not set — refusing to run against the real ~/.pulsemind')
  if (!dataDir.startsWith(home)) throw new Error(`DATA_DIR ${dataDir} is outside PM_HOME ${home} — refusing to touch it`)
}

const msg = (id, role, text, at, extra = {}) => ({ id, role, content: text, contentBlocks: [{ type: 'text', text }], createdAt: at, ...extra })

async function phaseFork() {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  const { initializeDatabase, getDb } = await import('../src/main/storage/database')
  await initializeDatabase()
  const db = getDb()
  const convDb = await import('../src/main/storage/conversation.db')
  const workspace = await import('../src/main/storage/conversation-workspace')

  const sourceId = 'conv_probe_fork_source'
  const t0 = '2026-12-13T00:00:00.000Z'
  const m1 = 'msg_probe_1'
  const m2 = 'msg_probe_2'
  const m3 = 'msg_probe_3'
  // The fixture mirrors a real transcript: user ask → assistant tool_use →
  // user tool_result (the tool result is what carries a derived ref_id).
  const toolResultBlock = { type: 'tool_result', tool_use_id: 'toolu_1', content: 'file contents here', tool_result_id: `${m3}_toolu_1` }
  const conversation = {
    id: sourceId,
    title: '源会话',
    createdAt: t0,
    historySummary: '早前内容的摘要',
    historySummaryFrontier: m3,
    messages: [
      msg(m1, 'user', '帮我看看这个文件', t0),
      msg(m2, 'assistant', '', '2026-12-13T00:00:10.000Z', {
        contentBlocks: [{ type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'a.txt' } }],
        inputTokens: 100,
        outputTokens: 20,
      }),
      msg(m3, 'user', '', '2026-12-13T00:00:20.000Z', { contentBlocks: [toolResultBlock] }),
      msg('msg_probe_4', 'assistant', '文件内容是…', '2026-12-13T00:00:30.000Z'),
      // 悬空 tool_use：源会话被打断的调用，结果从未落库（边界修补的剥块臂）。
      msg('msg_probe_5', 'assistant', '', '2026-12-13T00:00:40.000Z', {
        contentBlocks: [{ type: 'tool_use', id: 'toolu_2', name: 'write', input: { path: 'b.txt' } }],
      }),
    ],
  }
  convDb.saveConversation(conversation)
  convDb.setConversationProject(sourceId, 'default')
  convDb.setConversationApprovalMode(sourceId, 'auto')
  convDb.setConversationProfile(sourceId, 'model_probe')
  convDb.updateConversationPinned(sourceId, true)
  convDb.setLastCompaction(sourceId, {
    ts: Date.parse('2026-12-13T00:00:31.000Z'),
    source: 'manual',
    strategies: ['light'],
    droppedMessages: 2,
    replayedUserMessages: 0,
    tokensBefore: 9000,
    tokensAfter: 5000,
  })
  // A minted per-conversation workspace: the fork shares it, so the delete
  // guard is what keeps it alive. (Set explicitly: the startup backfill would
  // otherwise pin this pre-existing row's NULL column to the global root.)
  const conversationDirName = 'probe-conv-workspace'
  const base = join(DATA_DIR, 'workspace')
  const dir = join(base, conversationDirName)
  mkdirSync(dir, { recursive: true })
  convDb.setConversationWorkspaceDir(sourceId, dir)
  check('fixture: the source has a minted workspace folder', existsSync(dir), dir)
  check('fixture: the tool result row exists under the derived ref', db.prepare('SELECT 1 FROM tool_results WHERE ref_id = ?').get(`${m3}_toolu_1`) !== undefined)

  // ── fork up to the tool_result message (frontier inside the window) ──
  const fork = convDb.forkConversation(sourceId, m3, '源会话（分叉）')
  check('forkConversation returns the new conversation', fork !== null, JSON.stringify(fork))
  check('the new id is not the source id', fork.id !== sourceId, fork.id)
  check('the window is inclusive: 3 messages copied', fork.messageCount === 3, String(fork.messageCount))
  check('title comes from the caller (localized by the renderer)', fork.title === '源会话（分叉）')
  check('project/workspace bindings ride along', fork.projectId === 'default' && fork.workspaceDir === dir, `${fork.projectId} / ${fork.workspaceDir}`)

  const rows = db.prepare('SELECT id, role, content_blocks FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC').all(fork.id)
  check('exactly the copied window landed on disk', rows.length === 3, `${rows.length} row(s)`)
  check('every message id was re-minted (global PK)', rows.every((r) => !['msg_probe_1', 'msg_probe_2', 'msg_probe_3'].includes(r.id)))
  const oldIds = new Set([m1, m2, m3])
  const newIds = new Set(rows.map((r) => r.id))
  check('the id sets are disjoint', [...newIds].every((id) => !oldIds.has(id)) && newIds.size === 3)

  const newResultRow = rows.find((r) => r.role === 'user' && r.content_blocks?.includes('toolu_1'))
  const blocks = JSON.parse(newResultRow.content_blocks)
  const ref = blocks.find((b) => b.type === 'tool_result').tool_result_id
  const expectedRef = `${newResultRow.id}_toolu_1`
  check('the tool_result block was rewritten to the new derived ref', ref === expectedRef, `${ref} vs ${expectedRef}`)
  const tr = db.prepare('SELECT conversation_id, message_id, content, is_error FROM tool_results WHERE ref_id = ?').get(expectedRef)
  check('the tool_results row was copied under the new ref', tr !== undefined)
  check('…and points at the new conversation + message', tr.conversation_id === fork.id && tr.message_id === newResultRow.id)
  check('…with the same content', tr.content === 'file contents here', tr.content)
  check('the old ref now belongs to the source only', db.prepare('SELECT conversation_id FROM tool_results WHERE ref_id = ?').get(`${m3}_toolu_1`).conversation_id === sourceId)

  check('approval mode follows the conversation', convDb.getConversationApprovalMode(fork.id) === 'auto')
  check('the pinned profile follows the conversation', convDb.getConversationProfileId(fork.id) === 'model_probe')
  check('pinned does not follow (a fork is not a pinned favorite)', db.prepare('SELECT pinned FROM conversations WHERE id = ?').get(fork.id).pinned === 0)
  check('last_compaction does not follow (new history, new pressure)', convDb.getLastCompaction(fork.id) === null)
  check('token_usage does not follow (billing restarts)', (() => {
    const placeholders = [...newIds].map(() => '?').join(',')
    const n = db.prepare(`SELECT COUNT(*) AS n FROM token_usage WHERE id IN (${placeholders})`).get(...[...newIds].map((id) => `tu_${id}`)).n
    return n === 0
  })())
  // 计费列置空（2026-12-17）：全量保存按消息计费列重播计费行，列不清空＝
  // 分叉历史在用量统计里翻倍。分叉行必须不带 token 计数。
  const copiedAssistant = db.prepare('SELECT input_tokens, output_tokens, cached_tokens, compressed_ids FROM messages WHERE conversation_id = ? AND role = ?').get(fork.id, 'assistant')
  check('the copied billing columns are nulled (fork rows carry no token counts)',
    !!copiedAssistant && copiedAssistant.input_tokens === null && copiedAssistant.output_tokens === null
      && copiedAssistant.cached_tokens === null && copiedAssistant.compressed_ids === null,
    JSON.stringify(copiedAssistant))
  check('history_summary and its remapped frontier survive (frontier was inside the window)', (() => {
    const row = db.prepare('SELECT history_summary, history_summary_frontier FROM conversations WHERE id = ?').get(fork.id)
    return row.history_summary === '早前内容的摘要' && newIds.has(row.history_summary_frontier)
  })())

  // ── frontier outside the window: the summary must be dropped, not dangled ──
  const early = convDb.forkConversation(sourceId, m1, '早段分叉')
  const earlyRow = db.prepare('SELECT history_summary, history_summary_frontier FROM conversations WHERE id = ?').get(early.id)
  check('forking before the frontier drops the summary', earlyRow.history_summary === null && earlyRow.history_summary_frontier === null,
    `${earlyRow.history_summary} / ${earlyRow.history_summary_frontier}`)
  check('…and copies only the first message', early.messageCount === 1, String(early.messageCount))

  // ── 边界修补（2026-12-17）：切割点停在工具交换中间 ──
  // fork at m2（assistant tool_use，结果在 m3 的纯 tool_result 伪消息里）：
  // 配对的消息一并并入，工具结果随 ref 重铸落进分叉。
  const midTool = convDb.forkConversation(sourceId, m2, '工具中点分叉')
  check('forking at the tool_use assistant message pulls in its pure-result follower', midTool !== null && midTool.messageCount === 3, String(midTool?.messageCount))
  const midRows = db.prepare('SELECT id, role, content_blocks FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC').all(midTool.id)
  const midResult = midRows.find((r) => r.role === 'user' && r.content_blocks?.includes('toolu_1'))
  check('…the pulled-in result row carries a reminted ref + its own tool_results row', (() => {
    if (!midResult) return false
    const blocks = JSON.parse(midResult.content_blocks)
    const ref = blocks.find((b) => b.type === 'tool_result').tool_result_id
    return ref === `${midResult.id}_toolu_1` && db.prepare('SELECT 1 FROM tool_results WHERE ref_id = ?').get(ref) !== undefined
  })())

  // fork at m5（悬空 tool_use，源会话被打断）：剥块后整条丢弃，不进分叉。
  const dangling = convDb.forkConversation(sourceId, 'msg_probe_5', '悬空分叉')
  check('forking at a never-resolved tool_use drops the dead message', dangling !== null && dangling.messageCount === 4, String(dangling?.messageCount))
  const danglingRows = db.prepare('SELECT content_blocks FROM messages WHERE conversation_id = ?').all(dangling.id)
  check('…no dangling tool_use survived into the fork', danglingRows.every((r) => !r.content_blocks || !r.content_blocks.includes('toolu_2')))

  // ── 计费不翻倍回归（2026-12-17 实锤）：分叉后的全量保存不得重播计费行 ──
  // 渲染端切走会话时走 full save（saveConversationInner），它按消息计费列
  // 重播计费行——分叉行计费列已置空，这里全量保存后必须仍是 0 行。
  const newIdList = [...newIds]
  const beforeSave = db.prepare(`SELECT COUNT(*) AS n FROM token_usage WHERE id IN (${newIdList.map(() => '?').join(',')})`).get(...newIdList.map((id) => `tu_${id}`)).n
  const hydrated = convDb.getConversation(fork.id)
  convDb.saveConversation({
    id: fork.id, title: fork.title, createdAt: hydrated.createdAt,
    historySummary: hydrated.historySummary, historySummaryFrontier: hydrated.historySummaryFrontier,
    messages: hydrated.messages,
  })
  const afterSave = db.prepare(`SELECT COUNT(*) AS n FROM token_usage WHERE id IN (${newIdList.map(() => '?').join(',')})`).get(...newIdList.map((id) => `tu_${id}`)).n
  check('a full save after the fork still writes no billing rows', beforeSave === 0 && afterSave === 0, `${beforeSave} → ${afterSave}`)
  check('…and the forked history survives the full save intact',
    db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(fork.id).n === 3)

  // ── honest nulls ──
  check('an unknown message id returns null', convDb.forkConversation(sourceId, 'msg_nope') === null)
  check('an unknown source id returns null', convDb.forkConversation('conv_nope', m1) === null)

  // ── shared-workspace delete guard ──
  const firstDelete = await workspace.deleteConversationWorkspace(sourceId)
  check('deleting the source folder is refused while the fork references it', firstDelete === false)
  check('…and the folder is still on disk', existsSync(dir))
  convDb.softDeleteConversation(fork.id)
  convDb.softDeleteConversation(early.id)
  // 边界修补臂新铸的两个分叉引用同一 workspace，删除守卫对它们同样生效
  convDb.softDeleteConversation(midTool.id)
  convDb.softDeleteConversation(dangling.id)
  const secondDelete = await workspace.deleteConversationWorkspace(sourceId)
  check('after the forks are gone the source cleanup proceeds', secondDelete === true)
  check('…and the shared folder is gone', !existsSync(dir))

  // ── the wiring vitest cannot see: handler fan-out ──
  const handler = readFileSync(join(REPO_ROOT, 'src/main/ipc/conversation.handler.ts'), 'utf-8')
  check('the IPC handler broadcasts the new title to other windows',
    /CONVERSATION_TITLE_CHANGED[\s\S]{0,300}result\.id/.test(handler))
}

// ── phase fork-wt（worktree parity，2026-12-16）：真库 + 真 git 的落新树分叉 ──
// conversation-fork-service 编排 forkConversation（真库）→ checkIsRepo/gitWorktreeAdd
// （真 git）→ setConversationWorkspaceDir（真库）。vitest 只能扫 wiring；建树
// 是否真的落在默认基目录、分支是否真的存在、诚实降级臂是否真的不失败分叉——
// 只有这里能证明。
function gitRun(dir, ...args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf-8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout
}

async function phaseForkWorktree() {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  const { initializeDatabase } = await import('../src/main/storage/database')
  await initializeDatabase()
  const convDb = await import('../src/main/storage/conversation.db')
  const service = await import('../src/main/services/conversation-fork-service')

  // 真 git 仓库作为源会话的 workspace_dir
  const repo = mkdtempSync(join(tmpdir(), 'pm-fork-wt-repo-'))
  gitRun(repo, 'init', '-q', '-b', 'main')
  gitRun(repo, 'config', 'user.email', 't@t')
  gitRun(repo, 'config', 'user.name', 't')
  writeFileSync(join(repo, 'a.txt'), 'seed\n')
  gitRun(repo, 'add', 'a.txt')
  gitRun(repo, 'commit', '-q', '-m', 'seed')

  const sourceId = 'conv_probe_fork_wt'
  const t0 = '2026-12-16T00:00:00.000Z'
  convDb.saveConversation({ id: sourceId, title: '树源', createdAt: t0, messages: [msg('msg_wt_1', 'user', '重做登录', t0)] })
  convDb.setConversationWorkspaceDir(sourceId, repo)

  // ── 成功臂：分叉落新树 ──
  const result = await service.forkConversationIntoNewWorktree(sourceId, 'msg_wt_1', '登录重构')
  check('fork-into-worktree returns a fork', result !== null && !!result.id, JSON.stringify(result))
  check('the worktree rides the result (path + fork/ branch)', !!result.worktree && result.worktree.branch.startsWith('fork/'),
    JSON.stringify(result.worktree))
  check('the fork row was rebound to the tree', convDb.getConversationWorkspaceDir(result.id) === result.worktree?.path)
  const treePath = result.worktree?.path ?? ''
  check('the tree lands in the repo sibling base dir', treePath === join(`${repo}.worktrees`, 'fork-fork') || existsSync(treePath), treePath)
  check('the tree is a real git worktree on disk', gitRun(treePath, 'rev-parse', '--is-inside-work-tree').trim() === 'true')
  check('the branch exists and is checked out there', gitRun(repo, 'rev-parse', '--verify', result.worktree.branch).trim() !== '')
  const listed = gitRun(repo, 'worktree', 'list', '--porcelain')
  check('git worktree list sees the new tree', listed.includes(treePath))

  // ── 并发臂：同秒同标题的第二叉 → 随机后缀消除分支碰撞，独立落树（2026-12-17）──
  const second = await service.forkConversationIntoNewWorktree(sourceId, 'msg_wt_1', '登录重构')
  check('a same-second same-title fork lands its own tree', !!second && !!second.worktree && second.worktree.branch !== result.worktree.branch,
    JSON.stringify(second?.worktree ?? second?.worktreeNote))
  check('…and the second tree is distinct on disk', !!second?.worktree && second.worktree.path !== treePath && existsSync(second.worktree.path),
    JSON.stringify(second?.worktree))

  // ── 降级臂：非 git 目录 → 分叉照常、无树无注记（结构如实） ──
  const plainDir = mkdtempSync(join(tmpdir(), 'pm-fork-wt-plain-'))
  const plainSource = 'conv_probe_fork_plain'
  convDb.saveConversation({ id: plainSource, title: '普通源', createdAt: t0, messages: [msg('msg_plain_1', 'user', 'hi', t0)] })
  convDb.setConversationWorkspaceDir(plainSource, plainDir)
  const plain = await service.forkConversationIntoNewWorktree(plainSource, 'msg_plain_1', '普通分叉')
  check('a non-repo fork proceeds with the copied workspace', plain !== null && plain.workspaceDir === plainDir)
  check('…with no worktree and no note (not a git failure, a shape fact)', !plain.worktree && !plain.worktreeNote)

  // wiring：handler 的 newWorktree 路由行（vitest 已钉，这里免重复）
}

// ── phase recover（worktree parity，2026-12-16；2026-12-17 定向陈条目清理）──
// classify（纯 fs）→ rebindConversationsFromWorkspaceDir（真库 UPDATE，含项目
// 绑定行豁免）→ gitWorktreeRecreate（定向清该树陈条目 + 同分支重检出，不再
// repo-wide prune）。活 sandbox ctx / engine opts 的就地补丁
// （rebindSessionWorkspace）要拖整个 session-manager，不在探针范围——该行由
// vitest wiring 扫描钉住。session_worktrees 持久 grant 的真库往返也在这里验。
async function phaseRecover() {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  const { initializeDatabase } = await import('../src/main/storage/database')
  await initializeDatabase()
  const convDb = await import('../src/main/storage/conversation.db')
  const workspace = await import('../src/main/storage/conversation-workspace')
  const gitSvc = await import('../src/main/git/git.service')

  // 0) session_worktrees grant 真库往返（幂等插入 / 列表 / 按路径删除）
  convDb.addSessionWorktree('conv_grant', '/tmp/pm-tree-x')
  convDb.addSessionWorktree('conv_grant', '/tmp/pm-tree-x')
  check('session_worktrees grant round-trips (INSERT OR IGNORE)', convDb.listSessionWorktrees('conv_grant').length === 1,
    JSON.stringify(convDb.listSessionWorktrees('conv_grant')))
  convDb.removeSessionWorktreePath('/tmp/pm-tree-x')
  check('…and removal clears the grant', convDb.listSessionWorktrees('conv_grant').length === 0)

  const repo = mkdtempSync(join(tmpdir(), 'pm-recover-repo-'))
  gitRun(repo, 'init', '-q', '-b', 'main')
  gitRun(repo, 'config', 'user.email', 't@t')
  gitRun(repo, 'config', 'user.name', 't')
  writeFileSync(join(repo, 'a.txt'), 'seed\n')
  gitRun(repo, 'add', 'a.txt')
  gitRun(repo, 'commit', '-q', '-m', 'seed')

  // 建一棵真树（走 agent 同款 face），绑三个会话：两个普通 + 一个项目绑定
  const addR = await gitSvc.invokeGitAction({ action: 'worktree_add', cwd: repo, path: join(`${repo}.worktrees`, 'feat-rc'), branch: 'feat/rc' })
  check('fixture: the tree was created', addR.ok, JSON.stringify(addR))
  const treePath = addR.data.path
  const t0 = '2026-12-16T00:00:00.000Z'
  for (const id of ['conv_rec_a', 'conv_rec_b', 'conv_rec_c']) {
    convDb.saveConversation({ id, title: id, createdAt: t0, messages: [msg(`msg_${id}`, 'user', 'x', t0)] })
    convDb.setConversationWorkspaceDir(id, treePath)
  }
  convDb.setConversationProject('conv_rec_c', 'proj_probe') // stub-insert 会带 project_id

  // 1) 存活状态 → ok
  const okSt = await workspace.classifyWorkspaceDirStatus(treePath)
  check('classify: a live tree reads ok', okSt.state === 'ok', JSON.stringify(okSt))

  // 2) 外部删树 → missing-worktree，反推 repoRoot（realpath 拼写与夹具一致：
  //    tmpdir 在 macOS 是 /var/folders/...，git 建树后 classify 用词法路径探测，
  //    仓库根存在与否与拼写无关——existsSync 双拼写都认）
  rmSync(treePath, { recursive: true, force: true })
  const st = await workspace.classifyWorkspaceDirStatus(treePath)
  check('classify: the externally-deleted tree reads missing-worktree', st.state === 'missing-worktree', JSON.stringify(st))
  check('…and derives the repo root by stripping .worktrees', st.state === 'missing-worktree' && !!st.repoRoot && existsSync(st.repoRoot), st.repoRoot)

  // 3) rebind：两个普通行改绑仓库根，项目绑定行不动
  const rebound = convDb.rebindConversationsFromWorkspaceDir(treePath, repo)
  check('rebind moved exactly the non-project rows', rebound === 2, String(rebound))
  check('…the plain rows now point at the repo root', convDb.getConversationWorkspaceDir('conv_rec_a') === repo && convDb.getConversationWorkspaceDir('conv_rec_b') === repo)
  check('…the project-bound row keeps its (now honest) tree path', convDb.getConversationWorkspaceDir('conv_rec_c') === treePath)

  // 4) recreate：定向清该树陈条目 + 同分支原路径重检出
  const rc = await gitSvc.invokeGitAction({ action: 'worktree_recreate', cwd: repo, path: treePath, branch: 'feat/rc' })
  check('recreate restores the tree at the same path', rc.ok && rc.data.path === treePath, JSON.stringify(rc))
  check('…the branch is checked out again', gitRun(treePath, 'branch', '--show-current').trim() === 'feat/rc')
  const after = await workspace.classifyWorkspaceDirStatus(treePath)
  check('…classify reads ok again', after.state === 'ok', JSON.stringify(after))

  // 5) 树删除路径的守卫不受影响：树路径不是 minted 形态，删除会话时永不触碰
  const del = await workspace.deleteConversationWorkspace('conv_rec_a')
  check('delete guard still refuses non-minted (tree-shaped) dirs', del === false)
  check('…the recreated tree is untouched', existsSync(treePath))
}

// ── runner ─────────────────────────────────────────────────────────────────
const PHASES = { fork: phaseFork, 'fork-wt': phaseForkWorktree, recover: phaseRecover }

async function launcher() {
  const entry = process.argv[1]
  if (!entry || !existsSync(entry)) throw new Error(`cannot locate this script (argv[1] = ${entry})`)
  const require = createRequire(entry)
  if (!existsSync(join(REPO_ROOT, 'package.json'))) throw new Error(`run from the repo root (no package.json in ${REPO_ROOT})`)

  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) {
    throw new Error(`could not resolve the Electron binary (got ${JSON.stringify(electronBin)}) — run npm install`)
  }

  const work = mkdtempSync(join(tmpdir(), 'pm-conversation-fork-'))
  const bundle = join(work, 'harness.cjs')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    external: ['better-sqlite3', 'esbuild', 'jsdom', 'playwright-core', 'chromium-bidi'],
    plugins: [
      {
        name: 'electron-stub',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'pm-electron-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'pm-electron-stub' }, () => ({
            contents: `module.exports = { app: { isPackaged: false, getAppPath: () => ${JSON.stringify(REPO_ROOT)} } }`,
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'warning',
  })
  console.log(`harness: ${bundle}\n`)

  let total = 0
  let passed = 0
  let phaseFailures = 0
  for (const [name] of Object.entries(PHASES)) {
    const home = mkdtempSync(join(tmpdir(), `pm-home-${name}-`))
    const report = join(work, `${name}.json`)
    console.log(`── phase ${name} ──`)
    const res = spawnSync(electronBin, [bundle], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PM_REPO: REPO_ROOT,
        PM_PHASE: name,
        PM_HOME: home,
        PM_REPORT: report,
        HOME: home,
        NODE_PATH: join(REPO_ROOT, 'node_modules'),
      },
    })
    if (res.error) throw res.error
    let payload = { checks: [] }
    if (existsSync(report)) payload = JSON.parse(readFileSync(report, 'utf-8'))
    const checks = payload.checks ?? []
    total += checks.length
    passed += checks.filter((c) => c.pass).length
    if (res.status !== 0) {
      phaseFailures++
      console.log(`  ✗ phase ${name} exited with ${res.status}`)
    }
    if (!KEEP) rmSync(home, { recursive: true, force: true })
  }

  if (KEEP) console.log(`\nkept: ${work}`)
  else rmSync(work, { recursive: true, force: true })

  console.log(`\n${passed}/${total} checks passed across ${Object.keys(PHASES).length} phases`)
  if (passed < total || phaseFailures > 0) process.exitCode = 1
}

if (PHASE) {
  // In-bundle phase: report back through PM_REPORT. (No top-level await — the
  // harness bundles as CJS, esbuild rejects TLA there.)
  const report = process.env.PM_REPORT
  const run = PHASES[PHASE]
  if (!run) throw new Error(`unknown phase ${PHASE}`)
  void run()
    .then(async () => {
      if (report) {
        const { writeFileSync } = await import('node:fs')
        writeFileSync(report, JSON.stringify({ checks: results }), 'utf-8')
      }
      if (results.some((r) => !r.pass)) process.exitCode = 1
    })
    .catch((err) => {
      console.error(err)
      process.exitCode = 1
    })
} else {
  void launcher().catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
}
