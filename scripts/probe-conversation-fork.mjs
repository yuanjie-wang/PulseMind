/**
 * 会话分叉（消息级，2026-12-13）真库探针：real SQLite、real main-process
 * modules、no Electron window。
 *
 * vitest 打不开数据库（better-sqlite3 是 Electron ABI，`npm test` 跑在纯 Node
 * 下——「DB-layer coverage is a known gap」），所以分叉的重铸/共享语义只有这里
 * 能看到：message id 全局 PK 必须换新、tool_results.ref_id 是派生键必须跟着
 * 换、history_summary 只在 frontier 落在复制区间内才带、共享 workspace_dir
 * 的删除守卫。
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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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

  // ── honest nulls ──
  check('an unknown message id returns null', convDb.forkConversation(sourceId, 'msg_nope') === null)
  check('an unknown source id returns null', convDb.forkConversation('conv_nope', m1) === null)

  // ── shared-workspace delete guard ──
  const firstDelete = await workspace.deleteConversationWorkspace(sourceId)
  check('deleting the source folder is refused while the fork references it', firstDelete === false)
  check('…and the folder is still on disk', existsSync(dir))
  convDb.softDeleteConversation(fork.id)
  convDb.softDeleteConversation(early.id)
  const secondDelete = await workspace.deleteConversationWorkspace(sourceId)
  check('after the forks are gone the source cleanup proceeds', secondDelete === true)
  check('…and the shared folder is gone', !existsSync(dir))

  // ── the wiring vitest cannot see: handler fan-out ──
  const handler = readFileSync(join(REPO_ROOT, 'src/main/ipc/conversation.handler.ts'), 'utf-8')
  check('the IPC handler broadcasts the new title to other windows',
    /CONVERSATION_TITLE_CHANGED[\s\S]{0,300}result\.id/.test(handler))
}

// ── runner ─────────────────────────────────────────────────────────────────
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

  const home = mkdtempSync(join(tmpdir(), 'pm-home-fork-'))
  const report = join(work, 'fork.json')
  const res = spawnSync(electronBin, [bundle], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PM_REPO: REPO_ROOT,
      PM_PHASE: 'fork',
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
  const failed = checks.filter((c) => !c.pass).length + (res.status !== 0 ? 1 : 0)
  if (res.status !== 0) console.log(`  ✗ phase fork exited with ${res.status}`)

  if (KEEP) console.log(`\nkept: ${work} ${home}`)
  else { rmSync(work, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }) }

  console.log(`\n${checks.length - (failed - (res.status !== 0 ? 1 : 0))}/${checks.length} checks passed`)
  if (failed > 0) process.exitCode = 1
}

if (PHASE) {
  // In-bundle phase: report back through PM_REPORT. (No top-level await — the
  // harness bundles as CJS, esbuild rejects TLA there.)
  const report = process.env.PM_REPORT
  const run = PHASE === 'fork' ? phaseFork : null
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
