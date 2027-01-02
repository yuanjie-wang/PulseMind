/**
 * 计划模式 DB 探针（2026-12-31；真 SQLite、真主进程模块、无 Electron 窗口）
 *
 * vitest 开不了 better-sqlite3（Electron ABI），这里补 DB 层验证：
 *   1. legacy：老库 conversations 无 plan_mode 列，initializeDatabase 的 ALTER
 *      补列且既有行保留（默认 0 = 执行模式）；
 *   2. persist：新进程真函数往返——setter/getter、stub-insert、saveConversation
 *      不覆盖 plan_mode、listConversations / getConversation 带出 planMode、
 *      forkConversation 复制源会话的 plan_mode。
 *
 * 配方同 probe-cached-tokens-db.mjs：esbuild 打包 + `electron` 桩 + 包内
 * ELECTRON_RUN_AS_NODE 执行，HOME/PM_HOME 均指向临时目录（绝不碰 ~/.pulsemind）。
 *
 * Usage: node scripts/probe-plan-mode-db.mjs [--keep]
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const REPO_ROOT = process.env.PM_REPO ?? process.cwd()
const PHASE = process.env.PM_PHASE
const KEEP = process.argv.includes('--keep')

const CONV = 'conv_plan_mode_probe'
const STUB = 'conv_plan_mode_stub'
const STAMP = '2026-12-31T10:00:00.000Z'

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

const dbPath = (dataDir) => join(dataDir, 'db', 'pulsemind.db')
const columns = (db, table) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((c) => c.name)

const fromRepo = createRequire(join(REPO_ROOT, 'package.json'))

// ── phase 1 · an existing install upgrades in place ───────────────────────
async function phaseLegacy() {
  const Database = fromRepo('better-sqlite3')
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)

  mkdirSync(join(DATA_DIR, 'db'), { recursive: true })
  const seed = new Database(dbPath(DATA_DIR))
  // Pre-change conversations: no plan_mode (and no approval/profile — those
  // migrations run earlier; what matters here is the plan_mode ALTER landing
  // on a table that already holds rows).
  seed.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '新对话',
      type TEXT NOT NULL DEFAULT 'normal', rect_id TEXT, summary TEXT, keywords TEXT,
      pinned INTEGER NOT NULL DEFAULT 0, project_id TEXT, workspace_dir TEXT, plan_json TEXT,
      extracted_msg_count INTEGER NOT NULL DEFAULT 0, experience_extracted_count INTEGER NOT NULL DEFAULT 0,
      history_summary TEXT, history_summary_frontier TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `)
  seed.prepare("INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, '旧任务', ?, ?)").run(CONV, STAMP, STAMP)
  check('fixture: the pre-upgrade conversations table has no plan_mode', !columns(seed, 'conversations').includes('plan_mode'))
  seed.close()

  ensureDataDir()
  const { initializeDatabase, getDb } = await import('../src/main/storage/database')
  await initializeDatabase()
  const db = getDb()
  check('migration adds plan_mode to the existing conversations table', columns(db, 'conversations').includes('plan_mode'))
  const row = db.prepare('SELECT title, plan_mode FROM conversations WHERE id = ?').get(CONV)
  check('the legacy row survives and defaults to execution mode (0)', row && row.title === '旧任务' && row.plan_mode === 0, JSON.stringify(row))

  const { getConversationPlanMode, getConversation } = await import('../src/main/storage/conversation.db')
  check('getConversationPlanMode reads the migrated row as false', getConversationPlanMode(CONV) === false)
  check('getConversation exposes planMode=false', getConversation(CONV)?.planMode === false)
}

// ── phase 2 · write→read round trip through the real functions ────────────
async function phasePersist() {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  const { initializeDatabase, getDb } = await import('../src/main/storage/database')
  await initializeDatabase()
  const db = getDb()
  const {
    saveConversation,
    setConversationPlanMode,
    getConversationPlanMode,
    getConversation,
    listConversations,
    forkConversation,
  } = await import('../src/main/storage/conversation.db')

  const rawPlan = (id) => db.prepare('SELECT plan_mode FROM conversations WHERE id = ?').get(id)?.plan_mode

  // Seed a real conversation with messages (listConversations only shows ones
  // with messages).
  saveConversation({
    id: CONV,
    title: '计划模式探针',
    createdAt: STAMP,
    updatedAt: STAMP,
    messages: [
      { id: 'msg_plan_1', role: 'user', content: '先给计划', createdAt: STAMP },
      { id: 'msg_plan_2', role: 'assistant', content: '1. 做这个 2. 做那个', createdAt: STAMP },
    ],
  })
  check('fresh conversation defaults to execution mode (plan_mode 0)', rawPlan(CONV) === 0 && getConversationPlanMode(CONV) === false)

  setConversationPlanMode(CONV, true)
  check('setConversationPlanMode(true) writes plan_mode=1', rawPlan(CONV) === 1)
  check('getConversationPlanMode reads true', getConversationPlanMode(CONV) === true)
  check('getConversation exposes planMode=true', getConversation(CONV)?.planMode === true)
  const listed = listConversations().find((c) => c.id === CONV)
  check('listConversations carries planMode=true', listed?.planMode === true, JSON.stringify(listed?.planMode))

  setConversationPlanMode(CONV, false)
  check('setConversationPlanMode(false) writes plan_mode=0', rawPlan(CONV) === 0 && getConversationPlanMode(CONV) === false)
  setConversationPlanMode(CONV, true)

  // stub-insert path: no row exists yet (welcome composer pick before first send)
  setConversationPlanMode(STUB, true)
  const stubRow = db.prepare('SELECT plan_mode, type FROM conversations WHERE id = ?').get(STUB)
  check('setConversationPlanMode stub-inserts a missing row with plan_mode=1', stubRow && stubRow.plan_mode === 1, JSON.stringify(stubRow))
  check('getConversationPlanMode reads the stub row as true', getConversationPlanMode(STUB) === true)

  // A later full save must not clobber the column (upsert touches title only).
  saveConversation({
    id: STUB,
    title: '存根后来有消息了',
    createdAt: STAMP,
    updatedAt: STAMP,
    messages: [{ id: 'msg_stub_1', role: 'user', content: 'hi', createdAt: STAMP }],
  })
  check('saveConversation does not overwrite plan_mode', rawPlan(STUB) === 1, `plan_mode=${rawPlan(STUB)}`)

  // fork copies the source's plan_mode
  const forked = forkConversation(CONV, 'msg_plan_1', '分叉计划')
  check('forkConversation returns a new conversation id', !!forked?.id, JSON.stringify(forked?.id))
  if (forked?.id) {
    check('forkConversation copies plan_mode=1', rawPlan(forked.id) === 1, `plan_mode=${rawPlan(forked.id)}`)
    check('getConversation reads the fork as planMode=true', getConversation(forked.id)?.planMode === true)
  }

  // unknown id getter is safe and false
  check('getConversationPlanMode(nonexistent) is false', getConversationPlanMode('conv_does_not_exist') === false)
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

  const work = mkdtempSync(join(tmpdir(), 'pm-plan-mode-db-'))
  const bundle = join(work, 'harness.cjs')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    external: ['better-sqlite3', 'esbuild', 'jsdom', 'playwright-core', 'chromium-bidi', 'sharp', '@img/*'],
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

  const run = (phase, home) => {
    const report = join(work, `${phase}.json`)
    const res = spawnSync(electronBin, [bundle], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PM_REPO: REPO_ROOT,
        PM_PHASE: phase,
        PM_HOME: home,
        PM_REPORT: report,
        HOME: home,
        NODE_PATH: join(REPO_ROOT, 'node_modules'),
      },
    })
    if (res.error) throw res.error
    let payload = { checks: [] }
    if (existsSync(report)) payload = JSON.parse(readFileSync(report, 'utf-8'))
    return { status: res.status, ...payload }
  }

  const home = mkdtempSync(join(tmpdir(), 'pm-home-plan-mode-'))
  const homes = [work, home]
  let failed = 0
  let total = 0

  console.log(`① an existing install upgrades in place        HOME=${home}`)
  const one = run('legacy', home)
  total += one.checks.length
  failed += one.checks.filter((c) => !c.pass).length
  if (one.status !== 0) {
    failed++
    console.log(`  ✗ phase legacy exited with ${one.status}`)
  }

  console.log('\n② write→read round trip through the real functions')
  const two = run('persist', home)
  total += two.checks.length
  failed += two.checks.filter((c) => !c.pass).length
  if (two.status !== 0) {
    failed++
    console.log(`  ✗ phase persist exited with ${two.status}`)
  }

  if (KEEP) console.log(`\nkept: ${homes.join(' ')}`)
  else for (const h of homes) rmSync(h, { recursive: true, force: true })

  console.log(`\n${total - failed}/${total} checks passed`)
  process.exit(failed === 0 ? 0 : 1)
}

async function phaseMain() {
  if (PHASE === 'legacy') return phaseLegacy()
  if (PHASE === 'persist') return phasePersist()
  throw new Error(`unknown PM_PHASE ${PHASE}`)
}

if (PHASE) {
  phaseMain()
    .then(() => {
      if (process.env.PM_REPORT) writeFileSync(process.env.PM_REPORT, JSON.stringify({ checks: results }))
      process.exit(results.every((r) => r.pass) ? 0 : 1)
    })
    .catch((err) => {
      console.error(`\n✗ phase ${PHASE} threw: ${err?.stack || err}`)
      process.exit(1)
    })
} else {
  launcher().catch((err) => {
    console.error(err?.stack || err)
    process.exit(1)
  })
}
