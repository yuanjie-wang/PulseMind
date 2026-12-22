/**
 * proactive-work probe (real SQLite, real routine store, no Electron window,
 * no network, no model) — the main-process companion of the 2026-12-22
 * 「主动工作（一）」 tests, trimmed the same day to what survived the user's
 * 「把【一句话创建】【每日简报】都去掉吧」: the startup sweep that retires the
 * seeded daily brief, and the URL trigger's round trip through the real store.
 *
 * Why a probe: vitest cannot open the database (better-sqlite3 is built for
 * Electron's ABI), and both pieces only exist at the seam between modules and
 * disk — the sweep deleting a task file and its run rows, the URL poller
 * writing its baseline back through the real store normalizer. Everything that
 * would reach a model (the fire door, the fetch) is injected.
 *
 * Recipe (probe-cached-tokens-db.mjs): bundled with esbuild, `electron`
 * stubbed, `./task-triggers` stubbed (it would otherwise pull the whole runner
 * graph into the bundle for a door the probe never opens), executed by the
 * Electron binary in ELECTRON_RUN_AS_NODE mode with HOME at a temp dir.
 *
 * Usage: node scripts/probe-proactive-work.mjs [--keep]
 *        (run from the repo root; needs electron installed)
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

/** Predicate wait — never a fixed sleep. */
async function until(pred, timeoutMs = 8000) {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('until() timed out')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

const urlTriggerOf = (routine) => routine.triggers.find((t) => t.type === 'url')

// ── the one phase: seed, todos, poller, digest — against a fresh HOME ─────
async function runMainPhase() {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  const { initializeDatabase } = await import('../src/main/storage/database')
  await initializeDatabase()

  // ① 退役清扫：只删带应用标记的播种任务，用户自己建的任务原样保留，被删任务
  //    的运行记录随之清空（与删除按钮同一条路）。
  const { routineStore } = await import('../src/main/storage/routine-store')
  const mine = routineStore.create({ name: '我的任务', description: '', prompt: 'p', enabled: true })
  const seeded = routineStore.create({ name: '每日简报', description: '', prompt: 'p', enabled: true, builtin: 'daily-brief', schedule: { cron: '0 8 * * *', catchUp: 'once' } })
  const seededRun = routineStore.startRun(seeded.id, 'schedule', `routine_${Date.now()}_brief`)
  routineStore.finishRun(seededRun.id, { status: 'success', conversationId: seededRun.conversationId })
  const { retireSeededBrief } = await import('../src/main/routine/brief-retirement')
  const removed = await retireSeededBrief()
  check('the sweep removes exactly the seeded brief', removed === 1 && routineStore.list().every((r) => r.builtin !== 'daily-brief'), `${removed} removed`)
  check("a task the user created is untouched", routineStore.get(mine.id)?.name === '我的任务')
  check('the removed task\'s run rows are gone', routineStore.listRuns(seeded.id).length === 0, `${routineStore.listRuns(seeded.id).length} rows`)
  check('a second launch finds nothing to sweep', (await retireSeededBrief()) === 0)

  // ② 网址触发器：真实 store 的归一化往返 + 轮询器写回基线。
  const watched = routineStore.create({
    name: '盯页面', description: '', prompt: 'p', enabled: true,
    triggers: [{ type: 'url', url: ' https://example.com/watched ', intervalMinutes: 5 }],
  })
  check(
    'the store normalizes a url trigger (address, clamped interval) and keeps it on disk',
    watched.triggers.length === 1 && watched.triggers[0].url === 'https://example.com/watched' && watched.triggers[0].intervalMinutes === 15 && urlTriggerOf(routineStore.get(watched.id)) != null,
    JSON.stringify(watched.triggers),
  )
  const { UrlTriggerManager } = await import('../src/main/task/url-watch')
  let html = '<html><body><p>价格 100 元</p></body></html>'
  let clock = Date.parse('2026-12-22T01:00:00.000Z')
  const fired = []
  const poller = new UrlTriggerManager({
    fetchImpl: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }),
    now: () => clock,
    isPrivateHost: async () => false,
    fire: (key, context) => { fired.push({ key, context }); return true },
    log: (message) => console.log(`    [poller] ${message}`),
  })
  poller.tick(clock)
  await until(() => urlTriggerOf(routineStore.get(watched.id)).lastHash != null)
  const baseline = urlTriggerOf(routineStore.get(watched.id))
  check('first check records the baseline hash on disk and fires nothing', fired.length === 0 && /^[0-9a-f]{64}$/.test(baseline.lastHash) && baseline.lastChangedAt === undefined)
  clock += 16 * 60_000
  poller.tick(clock)
  await new Promise((resolve) => setTimeout(resolve, 100))
  check('unchanged content does not fire', fired.length === 0)
  html = '<html><body><p>价格 90 元</p><p>今日特价</p></body></html>'
  clock += 16 * 60_000
  poller.tick(clock)
  await until(() => fired.length === 1)
  const after = urlTriggerOf(routineStore.get(watched.id))
  check(
    'a content change fires once through the door with a change summary',
    fired[0].key === `routine:${watched.id}` && fired[0].context.source === 'url' && fired[0].context.body.includes('今日特价') && fired[0].context.body.includes('价格 100 元'),
    fired[0].context.body.split('\n').slice(0, 3).join(' / '),
  )
  check(
    'the detector advances on disk (new hash, change stamp) and survives the store normalizer',
    after.lastHash !== baseline.lastHash && after.lastChangedAt === new Date(clock).toISOString() && after.intervalMinutes === 15,
    JSON.stringify({ lastChangedAt: after.lastChangedAt }),
  )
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

  const work = mkdtempSync(join(tmpdir(), 'pm-proactive-work-'))
  const bundle = join(work, 'harness.cjs')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    // sharp rides in as a *dynamic* import on the memory-page image path that
    // brief-service reaches; esbuild would otherwise try to inline its .node
    // binary. Nothing on this probe's path invokes it.
    external: ['better-sqlite3', 'esbuild', 'jsdom', 'playwright-core', 'chromium-bidi', 'sharp'],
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
      {
        // The sweep's run-history cleanup (routine-run-history) drags in the
        // whole agent graph through conversation deletion; the probe keeps the
        // store-level step it performs first and drops the conversation files.
        name: 'run-history-stub',
        setup(b) {
          b.onResolve({ filter: /\/routine-run-history$/ }, (args) => (/\/routine\/brief-retirement\.tsx?$/.test(args.importer) ? { path: 'routine-run-history', namespace: 'pm-run-history-stub' } : null))
          b.onLoad({ filter: /.*/, namespace: 'pm-run-history-stub' }, () => ({
            contents: `import { routineStore } from ${JSON.stringify(join(REPO_ROOT, 'src/main/storage/routine-store'))}
export const routineRunHistory = { clearRoutine: (id, includeRunning = false) => Promise.resolve(routineStore.removeRunsOfRoutine(id, includeRunning).length) }`,
            loader: 'js',
            resolveDir: REPO_ROOT,
          }))
        },
      },
      {
        // The fire door the poller defaults to imports the runner graph; the
        // probe injects its own door and must never reach the real one.
        name: 'task-triggers-stub',
        setup(b) {
          b.onResolve({ filter: /\/task-triggers$/ }, (args) => (/\/(main\/task\/url-watch|routine\/brief-retirement)\.tsx?$/.test(args.importer) ? { path: 'task-triggers', namespace: 'pm-task-triggers-stub' } : null))
          b.onLoad({ filter: /.*/, namespace: 'pm-task-triggers-stub' }, () => ({
            contents: 'module.exports = { taskTriggerManager: { sync () { /* stubbed: the probe never opens the door */ }, fireTrigger: () => { throw new Error("probe: the real fire door must not be reached") } } }',
            loader: 'js',
          }))
        },
      },
    ],
    logLevel: 'warning',
  })
  console.log(`harness: ${bundle}\n`)

  const home = mkdtempSync(join(tmpdir(), 'pm-home-proactive-'))
  const report = join(work, 'main.json')
  const res = spawnSync(electronBin, [bundle], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PM_REPO: REPO_ROOT,
      PM_PHASE: 'main',
      PM_HOME: home,
      PM_REPORT: report,
      HOME: home,
      NODE_PATH: join(REPO_ROOT, 'node_modules'),
    },
  })
  if (res.error) throw res.error
  let payload = { checks: [] }
  if (existsSync(report)) payload = JSON.parse(readFileSync(report, 'utf-8'))
  const total = payload.checks.length + (res.status === 0 ? 0 : 1)
  const failed = payload.checks.filter((c) => !c.pass).length + (res.status === 0 ? 0 : 1)
  if (res.status !== 0) console.log(`  ✗ phase main exited with ${res.status}`)

  if (KEEP) console.log(`\nkept: ${work} ${home}`)
  else for (const h of [work, home]) rmSync(h, { recursive: true, force: true })

  console.log(`\n${total - failed}/${total} checks passed`)
  process.exit(failed === 0 ? 0 : 1)
}

async function phaseMain() {
  if (PHASE === 'main') return runMainPhase()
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
