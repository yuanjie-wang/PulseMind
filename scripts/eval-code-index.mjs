/**
 * code_index A/B evaluation harness (gap ⑥: measure the bet, not just assert it).
 *
 * Compares one `code_index explore` call against the conventional grep-then-read
 * route on a deterministic fixture (default) or any project + task catalog:
 *
 *   node scripts/eval-code-index.mjs                 # built-in fixture suite
 *   node scripts/eval-code-index.mjs --project /abs/path --tasks /abs/tasks.json
 *   node scripts/eval-code-index.mjs --json          # machine-readable report
 *
 * Task JSON shape:
 *   [{ id, query, expectedFiles: ["src/a.ts"], expectedSymbols: ["foo"], grep?: ["foo"], baselineMaxFiles?: 3 }]
 *
 * Metrics: expected file/symbol recall, model-visible chars (token estimate =
 * chars/4, relative only), operations (explore = 1; baseline = 1 rg + full file
 * reads, capped at baselineMaxFiles), wall ms. Gates: every explore task finds
 * all expected files/symbols, explore recall is not worse than baseline, and
 * total explore chars < total baseline chars.
 *
 * Same sandbox recipe as probe-code-index-db.mjs: main modules are bundled with
 * esbuild, run under the repo Electron binary with ELECTRON_RUN_AS_NODE=1,
 * HOME/PM_HOME pointed at a temp dir (the real ~/.pulsemind is never opened).
 * Fixture mode keeps its project under the temp HOME; --project writes the index to
 * `<project>/.pulsemind/codeindex/index.db` and forgetProjectIndex removes it afterwards.
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const REPO_ROOT = process.env.PM_REPO ?? process.cwd()
const PHASE = process.env.PM_PHASE
const KEEP = process.argv.includes('--keep')
const JSON_ONLY = process.argv.includes('--json')
const argOf = (flag) => {
  const i = process.argv.indexOf(flag)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : undefined
}
const PROJECT_ARG = argOf('--project')
const TASKS_ARG = argOf('--tasks')

const pad = (tag, n = 70) =>
  Array.from({ length: n }, (_, i) => `// ${tag} padding line ${i + 1} — unrelated note for read-cost realism`).join('\n')
const withPad = (body, tag, n = 70) => `${body}\n${pad(tag, n)}\n`

const FIXTURE_FILES = {
  'src/utils/retry.ts': withPad(
    `/** 指数退避重试（retry backoff）：最多 MAX_RETRIES 次 */
export const MAX_RETRIES = 2
export function withRetry<T>(fn: () => T, attempts: number = MAX_RETRIES): T {
  let last: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return fn()
    } catch (err) {
      last = err
    }
  }
  throw last instanceof Error ? last : new Error('retry failed')
}`, 'retry'),
  'src/auth/session.ts': withPad(
    `import { withRetry, MAX_RETRIES } from '../utils/retry'
export interface Session { id: string; token: string; expiresAt: number }
export function verifySession(token: string): boolean {
  return token.startsWith('sess_') && token.length > 8
}
/** 刷新会话令牌：失败时按 MAX_RETRIES 重试 */
export function refreshSession(session: Session): Session {
  return withRetry(() => ({ ...session, token: issueToken(session.id), expiresAt: session.expiresAt + 60_000 }), MAX_RETRIES)
}
function issueToken(id: string): string {
  return 'sess_' + id
}`, 'auth session'),
  'src/auth/store.ts': withPad(
    `import type { Session } from './session'
const sessions = new Map<string, Session>()
export function getSession(id: string): Session | undefined { return sessions.get(id) }
export function putSession(session: Session): void { sessions.set(session.id, session) }`, 'auth store'),
  'src/orders/pricing.ts': withPad(
    `export interface OrderItem { sku: string; price: number; qty: number }
export const DISCOUNT_THRESHOLD = 100
/** 订单总价折扣规则：满 DISCOUNT_THRESHOLD 打九折 */
export function applyDiscount(total: number, tier: string): number {
  if (tier === 'vip') return total * 0.8
  return total >= DISCOUNT_THRESHOLD ? total * 0.9 : total
}
export function computeOrderTotal(items: OrderItem[], tier: string): number {
  const sum = items.reduce((n, item) => n + item.price * item.qty, 0)
  return applyDiscount(sum, tier)
}`, 'pricing'),
  'src/orders/repository.ts': withPad(
    `export interface OrderRecord { id: string; total: number }
const orderCache = new Map<string, OrderRecord>()
/** 订单缓存失效：订单写入后清掉旧缓存 */
export function invalidateOrderCache(id: string): void { orderCache.delete(id) }
export function saveOrder(record: OrderRecord): string {
  orderCache.set(record.id, record)
  invalidateOrderCache(record.id)
  return record.id
}`, 'repository'),
  'src/orders/order-service.ts': withPad(
    `import { computeOrderTotal, applyDiscount, type OrderItem } from './pricing'
import { saveOrder, invalidateOrderCache } from './repository'
export function createOrder(id: string, items: OrderItem[], tier: string): string {
  const total = computeOrderTotal(items, tier)
  const adjusted = applyDiscount(total, tier)
  const saved = saveOrder({ id, total: adjusted })
  invalidateOrderCache(saved)
  return saved
}`, 'order service'),
  'src/http/middleware/auth.ts': withPad(
    `import { verifySession } from '../../auth/session'
/** 校验请求 Authorization 请求头（Bearer token） */
export function requireAuth(header: string | undefined): boolean {
  if (!header || !header.startsWith('Bearer ')) return false
  return verifySession(header.slice(7))
}`, 'auth middleware'),
  'src/http/router.ts': withPad(
    `import { requireAuth } from './middleware/auth'
export function routeRequest(path: string, header: string | undefined): string {
  if (!requireAuth(header)) return '401'
  return path === '/orders' ? 'orders' : 'ok'
}`, 'router'),
  'src/noise/order-events.ts': withPad(
    `/** order processing events (noise: unrelated to pricing discount logic) */
export function publishOrderEvent(id: string): string { return 'event:' + id }
export function handleOrderEvent(id: string): string { return 'handled:' + id }`, 'order events noise'),
  'src/noise/session-notes.ts': withPad(
    `/** session notes (noise: unrelated to token refresh retry) */
export function formatSessionNotes(name: string): string { return 'notes:' + name }`, 'session noise'),
  'src/noise/cache-utils.ts': withPad(
    `/** generic cache helper (noise: no order invalidation rules here) */
export function readCacheEntry(key: string): string | null { return key.length > 0 ? null : null }`, 'cache noise'),
}

const FIXTURE_TASKS = [
  {
    id: 'session-refresh',
    query: 'session token refresh retry MAX_RETRIES withRetry',
    expectedFiles: ['src/auth/session.ts', 'src/utils/retry.ts'],
    expectedSymbols: ['refreshSession', 'withRetry'],
    grep: ['refreshSession', 'withRetry'],
    baselineMaxFiles: 2,
  },
  {
    id: 'session-refresh-zh',
    query: '刷新会话令牌失败时怎么重试',
    expectedFiles: ['src/auth/session.ts', 'src/utils/retry.ts'],
    expectedSymbols: ['refreshSession', 'withRetry'],
    grep: ['刷新会话令牌', 'MAX_RETRIES'],
    baselineMaxFiles: 2,
  },
  {
    id: 'order-pricing',
    query: 'order total price discount computeOrderTotal applyDiscount pricing',
    expectedFiles: ['src/orders/order-service.ts', 'src/orders/pricing.ts'],
    expectedSymbols: ['computeOrderTotal', 'applyDiscount'],
    grep: ['computeOrderTotal', 'applyDiscount'],
    baselineMaxFiles: 2,
  },
  {
    id: 'order-cache',
    query: 'order cache invalidation invalidateOrderCache saveOrder repository',
    expectedFiles: ['src/orders/repository.ts'],
    expectedSymbols: ['invalidateOrderCache', 'saveOrder'],
    grep: ['invalidateOrderCache', 'saveOrder'],
    baselineMaxFiles: 2,
  },
  {
    id: 'auth-header',
    query: 'authorization header verify middleware requireAuth verifySession',
    expectedFiles: ['src/http/middleware/auth.ts', 'src/auth/session.ts'],
    expectedSymbols: ['requireAuth', 'verifySession'],
    grep: ['requireAuth', 'verifySession'],
    baselineMaxFiles: 2,
  },
  {
    id: 'retry-constant',
    query: 'max retry attempts exponential backoff MAX_RETRIES',
    expectedFiles: ['src/utils/retry.ts'],
    expectedSymbols: ['MAX_RETRIES', 'withRetry'],
    grep: ['MAX_RETRIES', 'withRetry'],
    baselineMaxFiles: 2,
  },
]

function guardHome(dataDir) {
  const home = process.env.PM_HOME
  if (!home) throw new Error('PM_HOME is not set — refusing to run against the real ~/.pulsemind')
  if (!dataDir.startsWith(home)) throw new Error(`DATA_DIR ${dataDir} is outside PM_HOME ${home} — refusing to touch it`)
}

function formatNumberedFile(text) {
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.map((line, i) => `${i + 1}\t${line}`).join('\n')
}

function resolveRg() {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg'
  const bundled = join(REPO_ROOT, 'resources', 'bin', `${process.platform}-${process.arch}`, exe)
  const candidates = [bundled, exe]
  for (const bin of candidates) {
    if (bin.includes('/') && !existsSync(bin)) continue
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' })
    if (probe.status === 0) return bin
  }
  throw new Error('ripgrep (rg) is required for the grep+read baseline but was not found')
}

async function waitReady(project, timeoutMs) {
  const { ensureCodeIndex, getCodeIndexStatus } = await import('../src/main/code-index/service')
  const deadline = Date.now() + timeoutMs
  let status = await ensureCodeIndex(project, timeoutMs)
  while (status.state !== 'ready' && status.state !== 'error' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150))
    status = getCodeIndexStatus(project)
  }
  return status
}

async function phaseMain() {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  const { initializeDatabase } = await import('../src/main/storage/database')
  await initializeDatabase()
  const dataDir = DATA_DIR
  const { queryCodeGraph, forgetProjectIndex } = await import('../src/main/code-index/service')
  const { measureExplore, measureBaseline } = await import('../src/main/code-index/eval-metrics')

  let project
  let tasks
  if (process.env.PM_PROJECT) {
    project = resolve(process.env.PM_PROJECT)
    const tasksPath = process.env.PM_TASKS_JSON
    if (!tasksPath) throw new Error('--project requires --tasks <file.json>')
    tasks = JSON.parse(readFileSync(tasksPath, 'utf-8'))
    if (!Array.isArray(tasks)) throw new Error('tasks JSON must be an array')
  } else {
    project = join(dataDir, 'eval-fixture')
    mkdirSync(project, { recursive: true })
    for (const [rel, text] of Object.entries(FIXTURE_FILES)) {
      const abs = join(project, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, text)
    }
    tasks = FIXTURE_TASKS
  }
  const status = await waitReady(project, 300000)
  if (status.state !== 'ready') throw new Error(`code index did not become ready (state=${status.state}, error=${status.error ?? ''}, files=${status.filesIndexed})`)

  const rgBin = resolveRg()
  const rows = []
  for (const task of tasks) {
    const t0 = Date.now()
    const result = queryCodeGraph(project, { action: 'explore', symbol: String(task.query ?? '') })
    const exploreElapsed = Date.now() - t0
    const explore = measureExplore(task, result, exploreElapsed)
    const exploreMeta = {
      error: result.error ?? null,
      note: result.note ?? null,
      indexState: result.indexState,
      truncated: result.truncated === true,
    }

    const patterns = task.grep && task.grep.length > 0 ? task.grep : task.expectedSymbols?.length > 0 ? task.expectedSymbols : [task.query]
    const b0 = Date.now()
    const rg = spawnSync(
      rgBin,
      ['-n', '--no-heading', '--color', 'never', '--no-messages', '--glob', '!node_modules/**', '--glob', '!.git/**', '--glob', '!dist/**', ...patterns.flatMap((p) => ['-e', String(p)]), '.'],
      { cwd: project, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
    const rgText = rg.stdout ?? ''
    const matchedSet = new Set()
    for (const line of rgText.split(/\r?\n/)) {
      const m = /^(.+?):\d+:/.exec(line)
      if (m) matchedSet.add(m[1].replace(/^\.\//, ''))
    }
    const matchedFiles = [...matchedSet].sort()
    const maxFiles = Math.max(1, Math.min(20, Number(task.baselineMaxFiles ?? 3)))
    const readFiles = []
    for (const rel of matchedFiles.slice(0, maxFiles)) {
      try {
        const abs = join(project, rel)
        if (!statSync(abs).isFile()) continue
        const text = readFileSync(abs, 'utf-8')
        readFiles.push({ path: rel, text: formatNumberedFile(text.slice(0, 512 * 1024)) })
      } catch {
        /* unreadable match is skipped; baseline gets no credit for it */
      }
    }
    const baselineElapsed = Date.now() - b0
    const baseline = measureBaseline(task, { rgText, matchedFiles, readFiles, elapsedMs: baselineElapsed })
    rows.push({
      id: task.id,
      query: task.query,
      explore,
      baseline,
      exploreMeta,
      baselineMeta: { matchedFiles: matchedFiles.length, readFiles: readFiles.map((f) => f.path), patterns },
    })
  }
  forgetProjectIndex(project)

  const sum = (fn) => rows.reduce((n, r) => n + fn(r), 0)
  const totals = {
    tasks: rows.length,
    explore: {
      ops: sum((r) => r.explore.ops),
      chars: sum((r) => r.explore.chars),
      estTokens: sum((r) => r.explore.estTokens),
      elapsedMs: sum((r) => r.explore.elapsedMs),
      filesHit: sum((r) => r.explore.coverage.filesHit.length),
      filesExpected: sum((r) => r.explore.coverage.filesHit.length + r.explore.coverage.filesMissed.length),
      symbolsHit: sum((r) => r.explore.coverage.symbolsHit.length),
      symbolsExpected: sum((r) => r.explore.coverage.symbolsHit.length + r.explore.coverage.symbolsMissed.length),
    },
    baseline: {
      ops: sum((r) => r.baseline.ops),
      chars: sum((r) => r.baseline.chars),
      estTokens: sum((r) => r.baseline.estTokens),
      elapsedMs: sum((r) => r.baseline.elapsedMs),
      filesHit: sum((r) => r.baseline.coverage.filesHit.length),
      filesExpected: sum((r) => r.baseline.coverage.filesHit.length + r.baseline.coverage.filesMissed.length),
      symbolsHit: sum((r) => r.baseline.coverage.symbolsHit.length),
      symbolsExpected: sum((r) => r.baseline.coverage.symbolsHit.length + r.baseline.coverage.symbolsMissed.length),
    },
  }
  const pct = (a, b) => (b > 0 ? Math.round((1 - a / b) * 1000) / 10 : 0)
  totals.charReductionPct = pct(totals.explore.chars, totals.baseline.chars)
  totals.tokenReductionPct = pct(totals.explore.estTokens, totals.baseline.estTokens)
  totals.opsReductionPct = pct(totals.explore.ops, totals.baseline.ops)

  const gateFailures = []
  for (const r of rows) {
    if (r.exploreMeta.error) gateFailures.push(`${r.id}: explore error: ${r.exploreMeta.error}`)
    if (r.explore.coverage.fileRecall < 1) gateFailures.push(`${r.id}: explore missed files: ${r.explore.coverage.filesMissed.join(', ')}`)
    if (r.explore.coverage.symbolRecall < 1) gateFailures.push(`${r.id}: explore missed symbols: ${r.explore.coverage.symbolsMissed.join(', ')}`)
  }
  if (totals.explore.filesHit < totals.baseline.filesHit) gateFailures.push(`explore file hits ${totals.explore.filesHit} < baseline ${totals.baseline.filesHit}`)
  if (totals.explore.symbolsHit < totals.baseline.symbolsHit) gateFailures.push(`explore symbol hits ${totals.explore.symbolsHit} < baseline ${totals.baseline.symbolsHit}`)
  if (totals.explore.chars >= totals.baseline.chars) gateFailures.push(`explore is not smaller than baseline (${totals.explore.chars} >= ${totals.baseline.chars} chars)`)

  const report = { project, rows, totals, gateFailures }
  const { writeFileSync: w } = await import('node:fs')
  w(process.env.PM_REPORT ?? '/tmp/pm-eval-report.json', JSON.stringify(report))
  process.exit(gateFailures.length > 0 ? 1 : 0)
}

function renderReport(report) {
  const lines = []
  lines.push(`code_index eval — project: ${report.project}`)
  lines.push('')
  lines.push('id                  | explore ops/files/chars/tokens/ms/recall        | baseline ops/files/chars/tokens/ms/recall')
  lines.push('--------------------+------------------------------------------------+-----------------------------------------------')
  for (const r of report.rows) {
    const fmt = (m) => {
      const tok = `${m.ops} / ${m.coverage.filesHit.length}/${
        m.coverage.filesHit.length + m.coverage.filesMissed.length
      } files / ${m.chars} ch / ~${m.estTokens} tok / ${m.elapsedMs} ms / ${
        m.coverage.symbolsHit.length
      }/${m.coverage.symbolsHit.length + m.coverage.symbolsMissed.length} sym`
      return tok.padEnd(48)
    }
    lines.push(`${r.id.padEnd(20)}| ${fmt(r.explore)} | ${fmt(r.baseline)}`)
    if (r.explore.coverage.filesMissed.length > 0) lines.push(`  explore missed files: ${r.explore.coverage.filesMissed.join(', ')}`)
    if (r.explore.coverage.symbolsMissed.length > 0) lines.push(`  explore missed symbols: ${r.explore.coverage.symbolsMissed.join(', ')}`)
    if (r.exploreMeta.error) lines.push(`  explore error: ${r.exploreMeta.error}`)
  }
  const t = report.totals
  lines.push('')
  lines.push(`TOTAL (${t.tasks} tasks)`)
  lines.push(
    `  explore : ${t.explore.ops} ops, ${t.explore.chars} chars (~${t.explore.estTokens} tokens), ${t.explore.filesHit}/${t.explore.filesExpected} files, ${t.explore.symbolsHit}/${t.explore.symbolsExpected} symbols, ${t.explore.elapsedMs} ms`,
  )
  lines.push(
    `  baseline: ${t.baseline.ops} ops, ${t.baseline.chars} chars (~${t.baseline.estTokens} tokens), ${t.baseline.filesHit}/${t.baseline.filesExpected} files, ${t.baseline.symbolsHit}/${t.baseline.symbolsExpected} symbols, ${t.baseline.elapsedMs} ms`,
  )
  lines.push(
    `  delta   : chars ${t.charReductionPct}% smaller, tokens ${t.tokenReductionPct}% smaller, ops ${t.opsReductionPct}% fewer (token = chars/4 approximation)`,
  )
  lines.push('')
  if (report.gateFailures.length === 0) lines.push('PASS — all explore tasks covered expected facts and beat grep+read on size')
  else {
    lines.push(`FAIL — ${report.gateFailures.length} gate failure(s):`)
    for (const f of report.gateFailures) lines.push(`  - ${f}`)
  }
  return lines.join('\n')
}

async function launcher() {
  const entry = process.argv[1]
  if (!entry || !existsSync(entry)) throw new Error(`cannot locate this script (argv[1] = ${entry})`)
  const require = createRequire(entry)
  if (!existsSync(join(REPO_ROOT, 'package.json'))) throw new Error(`run from the repo root (no package.json in ${REPO_ROOT})`)
  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) {
    throw new Error(`could not resolve the Electron binary (got ${JSON.stringify(electronBin)}) — run npm install`)
  }
  const work = mkdtempSync(join(tmpdir(), 'pm-code-index-eval-'))
  const bundle = join(work, 'eval-harness.cjs')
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
  const home = mkdtempSync(join(tmpdir(), 'pm-home-cidx-eval-'))
  const reportPath = join(work, 'report.json')
  const res = spawnSync(electronBin, [bundle], {
    cwd: REPO_ROOT,
    // --json must keep stdout machine-readable: the child prints [init]/[DB]
    // diagnostics, so capture and drop them unless the child produced no report.
    stdio: JSON_ONLY ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PM_REPO: REPO_ROOT,
      PM_PHASE: 'main',
      PM_HOME: home,
      PM_REPORT: reportPath,
      PM_PROJECT: PROJECT_ARG ? resolve(PROJECT_ARG) : '',
      PM_TASKS_JSON: TASKS_ARG ? resolve(TASKS_ARG) : '',
      HOME: home,
      NODE_PATH: join(REPO_ROOT, 'node_modules'),
    },
  })
  let report = null
  if (existsSync(reportPath)) report = JSON.parse(readFileSync(reportPath, 'utf-8'))
  if (JSON_ONLY && !report) {
    if (res.stdout) process.stderr.write(res.stdout)
    if (res.stderr) process.stderr.write(res.stderr)
  }
  if (report) {
    if (JSON_ONLY) console.log(JSON.stringify(report, null, 2))
    else console.log(renderReport(report))
  }
  if (!KEEP) {
    try {
      rmSync(work, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    } catch {}
  } else {
    console.log(`(kept: ${work} / ${home})`)
  }
  process.exit(res.status === 0 && report && report.gateFailures.length === 0 ? 0 : 1)
}

async function main() {
  if (PHASE === 'main') {
    await phaseMain()
    return
  }
  await launcher()
}
main().catch((err) => {
  console.error(err)
  process.exit(1)
})
