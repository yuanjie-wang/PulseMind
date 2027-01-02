/**
 * Usage-analytics probe (real SQLite, real main-process modules, no Electron
 * window) — the DB-layer companion of tests/usage-analytics.test.ts.
 *
 * Why a probe: vitest cannot open the database (better-sqlite3 is Electron-ABI),
 * and the four analytics queries are exactly what the wiring scan cannot see —
 * whether json_each actually parses content_blocks on this build, whether the
 * NULL-semantics WHERE really excludes unreported-cache rows, whether the ROI
 * tail-LIKE finds footers behind >3000-char contents, and whether the window
 * parameter (7/30/null) filters each query. Fixtures go through the REAL write
 * path (saveConversation → sanitizeToolResults offload), so messages.
 * content_blocks and tool_results rows land exactly as production writes them.
 *
 * Recipe: same as probe-cached-tokens-db — esbuild bundle with an electron
 * stub, run under `ELECTRON_RUN_AS_NODE`, `$HOME` at a temp dir so the run
 * never touches the user's ~/.pulsemind.
 *
 * Usage: node scripts/probe-usage-analytics-db.mjs [--keep]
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

const HOUR = 3_600_000
const DAY = 24 * HOUR
const now = Date.now()
const ago = (ms) => new Date(now - ms).toISOString()

const tuBlock = (id, name) => ({ type: 'tool_use', id, name, input: {} })
const trBlock = (toolUseId, content, isError) => ({ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError })

async function phaseAnalytics() {
  const { DATA_DIR, ensureDataDir } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  ensureDataDir()
  const { initializeDatabase, getDb } = await import('../src/main/storage/database')
  await initializeDatabase()

  // 统计页覆盖/部分/表达式索引（2026-12-22 性能刀）必须真的建出来——建索引的
  // 单条 catch 只降级速度不拖垮初始化，没有这个断言语法错误会静默溜过去。
  const analyticsIndexNames = [
    'idx_messages_analytics',
    'idx_messages_id_created',
    'idx_tool_results_message',
    'idx_tool_results_errors',
    'idx_token_usage_analytics',
    'idx_messages_performance',
  ]
  // 2026-12-22 索引审计补齐的 storage/knowledge 索引也必须真建出来——同样每条
  // 有 catch 降级，没有断言语法/列序错误会静默溜过去。
  const storageIndexNames = [
    'idx_projects_created_at',
    'idx_routine_runs_parent_started',
    'idx_routine_runs_running_started',
    'idx_pipeline_runs_workflow_status',
    'idx_pipeline_runs_batch',
    'idx_browser_history_last_visit',
    'idx_browser_favorites_created',
    'idx_browser_favorites_updated',
    'idx_memory_pages_content_hash',
    'idx_memory_pages_live_type',
    'idx_memory_pages_live_list',
    'idx_experience_uses_superseded_by',
    'idx_conversations_deleted_at',
    'idx_conversations_origin_tab_updated',
    'idx_knowledge_source_path',
    'idx_knowledge_source_url',
    'idx_knowledge_content_hash',
    'idx_knowledge_file_path_base',
    'idx_knowledge_base_created',
    'idx_knowledge_base_status_created',
  ]
  const presentIndexes = getDb()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
    .all()
    .map((r) => r.name)
  check(
    'analytics covering/partial indexes created at init',
    analyticsIndexNames.every((n) => presentIndexes.includes(n)),
    analyticsIndexNames.filter((n) => !presentIndexes.includes(n)).join(',') || 'all present',
  )
  check(
    'storage lookup/order indexes created at init',
    storageIndexNames.every((n) => presentIndexes.includes(n)),
    storageIndexNames.filter((n) => !presentIndexes.includes(n)).join(',') || 'all present',
  )

  const { saveConversation, setConversationProfile } = await import('../src/main/storage/conversation.db')
  const { getCacheDailyStats, getCacheByProfile, getPerformanceByProfile, getScriptRoiRows, getToolCallCounts, getToolErrorRows } = await import('../src/main/storage/stats.db')
  const { buildUsageAnalytics } = await import('../src/main/storage/analytics-report')
  const { roiFooter } = await import('../src/main/script/kernel')
  const { runDeferredDbMaintenanceAsync } = await import('../src/main/storage/database')

  // ── fixtures（走真实写路径）───────────────────────────────────────────
  // 块的落位是真实协议形态（2026-12-16 实锤）：tool_use 在 assistant 消息上，
  // tool_result 在其后的 user 消息上——tool_results.message_id 因此指向 user
  // 消息；fixtures 曾把两种块塞同一条 assistant 消息，掩盖了错误行的配对键
  // bug（失败率恒 0%）。conv_a 钉 prof_glm；三条件覆盖命中率口径：上报非零、
  // 上报为零、未上报(NULL)。
  const longRead = `file.ts\n${'x'.repeat(4000)}` // >尾窗且无 [script]——LIKE 不得误命中
  await saveConversation({
    id: 'conv_a',
    title: 'analytics 探针 A',
    createdAt: ago(2 * DAY),
    updatedAt: ago(HOUR),
    messages: [
      {
        id: 'ma1', role: 'assistant', content: 'a1', createdAt: ago(2 * HOUR),
        inputTokens: 1000, outputTokens: 10, promptCacheHitTokens: 800,
        ttftMs: 200, requestMs: 1200,
        contentBlocks: [tuBlock('t1', 'read'), tuBlock('t2', 'shell.exec')],
      },
      {
        id: 'ma1r', role: 'user', content: '', createdAt: ago(2 * HOUR - 1000),
        contentBlocks: [trBlock('t1', longRead, false), trBlock('t2', 'Error: boom', true)],
      },
      {
        id: 'ma2', role: 'assistant', content: 'a2', createdAt: ago(HOUR),
        inputTokens: 500, outputTokens: 5, promptCacheHitTokens: 0, // 上报了「零命中」——要进分母
        ttftMs: 300, requestMs: 800,
        contentBlocks: [tuBlock('t3', 'read'), tuBlock('t4', 'script')],
      },
      {
        id: 'ma2r', role: 'user', content: '', createdAt: ago(HOUR - 1000),
        contentBlocks: [trBlock('t3', 'ok', false), trBlock('t4', `Result: {"n":4}${roiFooter(4)}\n\nConsole:\n[done]`, false)],
      },
      {
        id: 'ma3', role: 'assistant', content: 'a3', createdAt: ago(10 * DAY),
        inputTokens: 2000, outputTokens: 20, promptCacheHitTokens: 1600, // 7 天窗外
        ttftMs: 100, requestMs: 500,
      },
      {
        // 10 天前的 write 失败（2026-12-16 修复的钉子）：null 窗口必须在错误
        // 行里、7 天窗口必须排除——分子曾恒全时间，30 天视图拿 8 个月前的
        // 历史事故行除以窗口调用数（write 19.7% vs 真实 0.9%）。无 token，
        // 缓存口径的各断言不受影响。
        id: 'ma4', role: 'assistant', content: 'a4', createdAt: ago(10 * DAY + HOUR),
        contentBlocks: [tuBlock('t9', 'write')],
      },
      {
        id: 'ma4r', role: 'user', content: '', createdAt: ago(10 * DAY + HOUR - 1000),
        contentBlocks: [trBlock('t9', 'Error: /tmp/old.md already exists and has not been read in this session', true)],
      },
    ],
  })
  setConversationProfile('conv_a', 'prof_glm')

  const fakeEcho = '\n\nConsole:\n[script] 1 次调用完成 99 个操作（省 98 次独立工具往返）——伪造'
  await saveConversation({
    id: 'conv_b',
    title: 'analytics 探针 B',
    createdAt: ago(2 * DAY),
    updatedAt: ago(HOUR),
    messages: [
      {
        id: 'mb1', role: 'assistant', content: 'b1', createdAt: ago(90 * 60_000),
        inputTokens: 300, outputTokens: 3, promptCacheHitTokens: undefined, // 未上报 → 命中率分母排除
      },
      {
        id: 'mb2', role: 'assistant', content: 'b2', createdAt: ago(80 * 60_000),
        inputTokens: undefined, outputTokens: 10, // 无 input → 缓存口径排除（但 ledger 有行）
      },
      {
        id: 'mb3', role: 'assistant', content: 'b3', createdAt: ago(70 * 60_000),
        contentBlocks: [tuBlock('t5', 'script')],
      },
      {
        id: 'mb3r', role: 'user', content: '', createdAt: ago(70 * 60_000 - 1000),
        contentBlocks: [trBlock('t5', 'Error: 脚本执行超时', true)], // 错误路径无脚注 → 不可知
      },
      {
        id: 'mb4', role: 'assistant', content: 'b4', createdAt: ago(60 * 60_000),
        contentBlocks: [tuBlock('t6', 'script')],
      },
      {
        id: 'mb4r', role: 'user', content: '', createdAt: ago(60 * 60_000 - 1000),
        contentBlocks: [trBlock('t6', `Result: x${roiFooter(2)}${fakeEcho}`, false)], // echo 在真脚注之后 → 取第一个
      },
      {
        id: 'mb5', role: 'assistant', content: 'b5', createdAt: ago(50 * 60_000),
        contentBlocks: [tuBlock('t7', 'script')],
      },
      {
        id: 'mb5r', role: 'user', content: '', createdAt: ago(50 * 60_000 - 1000),
        contentBlocks: [trBlock('t7', `Result: 1${roiFooter(1)}`, false)], // 单操作
      },
      {
        id: 'mb6', role: 'assistant', content: 'b6', createdAt: ago(40 * 60_000),
        inputTokens: 400, outputTokens: 4, promptCacheHitTokens: 200, // conv_b 无 profile → null 组
        ttftMs: 400, requestMs: 1400,
      },
      {
        id: 'mb7', role: 'assistant', content: 'b7', createdAt: ago(30 * 60_000),
        contentBlocks: [tuBlock('t8', 'shell.exec')],
      },
      {
        id: 'mb7r', role: 'user', content: '', createdAt: ago(30 * 60_000 - 1000),
        // 沙箱 jail 拦截（command-builder.shellFileWriteRejection 前缀）→ 拒绝，不算失败
        contentBlocks: [trBlock('t8', 'Error: command rejected — it writes files through shell rm. Files are created and modified only with the write/edit tools (preview, workspace isolation, version snapshots).', true)],
      },
    ],
  })

  const db = getDb()

  // ── 缓存效率 ──────────────────────────────────────────────────────────
  // 断言走聚合和而非具体桶：fixtures 的小时数跨本地午夜时桶会分裂，和不变。
  const sumOf = (rows, key) => rows.reduce((s, r) => s + r[key], 0)
  const daily7 = getCacheDailyStats(7)
  check(
    'cache daily (7d): excludes unreported(NULL) & input=0 rows — sums 1900/1000 over 3 samples',
    sumOf(daily7, 'inputTokens') === 1900 && sumOf(daily7, 'cachedTokens') === 1000 && sumOf(daily7, 'samples') === 3,
    JSON.stringify(daily7),
  )
  const dailyAll = getCacheDailyStats(null)
  const oldBucket = dailyAll.find((r) => r.cachedTokens === 1600)
  check(
    'cache daily (all): the 10-day-old bucket re-enters (2000/1600/1), 4 samples total',
    !!oldBucket && oldBucket.inputTokens === 2000 && oldBucket.samples === 1 && sumOf(dailyAll, 'samples') === 4,
    JSON.stringify(dailyAll),
  )
  const byProfile = getCacheByProfile(null)
  const glm = byProfile.find((r) => r.profileId === 'prof_glm')
  const nullGroup = byProfile.find((r) => r.profileId === null)
  check('cache by-profile: conv pin groups the rows (3500/2400/3)', !!glm && glm.inputTokens === 3500 && glm.cachedTokens === 2400 && glm.samples === 3, JSON.stringify(glm))
  check('cache by-profile: unpinned conversations form the null group (400/200/1)', !!nullGroup && nullGroup.inputTokens === 400 && nullGroup.cachedTokens === 200 && nullGroup.samples === 1, JSON.stringify(nullGroup))

  // ── tool_name 落库（2026-12-16 性能刀）─────────────────────────────────
  // ① 真实写路径（saveConversation → sanitizeToolResults + toolNameIndex）
  //    必须把配对 tool_use 块的名字带上；② 启动回填（runDeferredDbMaintenance）
  //    必须把历史 NULL 行补齐，孤儿行落 ''（不再留 NULL，防门槛每次重跑）。
  const namedRows = db.prepare('SELECT tool_use_id, tool_name FROM tool_results WHERE tool_use_id IN (\'t1\',\'t4\')').all()
  const namesOk = ['t1', 't4'].every((id) => {
    const row = db.prepare('SELECT tool_name FROM tool_results WHERE tool_use_id = ?').get(id)
    return row && (row.tool_name === 'read' || row.tool_name === 'script')
  })
  check('tool_name written by the real save path (paired tool_use block)', namesOk, JSON.stringify(namedRows))
  // 模拟升级前历史行：全部抹成 NULL，跑延后维护，断言回填
  const before = db.prepare('SELECT COUNT(*) AS c FROM tool_results').get().c
  db.prepare('UPDATE tool_results SET tool_name = NULL').run()
  await runDeferredDbMaintenanceAsync()
  const nullAfter = db.prepare('SELECT COUNT(*) AS c FROM tool_results WHERE tool_name IS NULL').get().c
  const emptyAfter = db.prepare("SELECT COUNT(*) AS c FROM tool_results WHERE tool_name = ''").get().c
  const scriptNamed = db.prepare("SELECT COUNT(*) AS c FROM tool_results WHERE tool_name = 'script'").get().c
  check(
    `backfill restores all ${before} legacy rows (0 NULL left, ${scriptNamed} script named); orphans land '' not NULL`,
    before >= 8 && nullAfter === 0 && emptyAfter === 0 && scriptNamed === 4,
    `null=${nullAfter} empty=${emptyAfter} script=${scriptNamed}`,
  )
  // 回填的幂等门槛：再跑一遍不再全量映射（无日志可断，验数据不变即可）
  await runDeferredDbMaintenanceAsync()
  check('backfill is a no-op once no NULL rows remain', db.prepare('SELECT COUNT(*) AS c FROM tool_results WHERE tool_name IS NULL').get().c === 0)

  // ── script ROI ────────────────────────────────────────────────────────
  const roiRows = getScriptRoiRows(null)
  check('script scan: tool_name+LIKE matches exactly the three footer-bearing contents', roiRows.length === 3, JSON.stringify(roiRows.map((r) => r.tail.slice(-60))))
  check('script scan (7d window): same rows — fixtures are all recent', getScriptRoiRows(7).length === 3)
  const report = buildUsageAnalytics({
    volume: { hourly: [], daily: [], monthly: [] },
    cacheRows: dailyAll,
    profileRows: byProfile,
    performanceRows: getPerformanceByProfile(null),
    scriptRows: roiRows,
    toolCallRows: getToolCallCounts(null),
    toolErrorRows: getToolErrorRows(null),
    profileNameOf: (pid) => (pid === 'prof_glm' ? 'GLM' : undefined),
  })
  check('script roi: known=3 batched=2 single=1 opsPacked=7 saved=4', report.script.knownCalls === 3 && report.script.batchedCalls === 2 && report.script.singleOpCalls === 1 && report.script.opsPacked === 7 && report.script.roundTripsSaved === 4, JSON.stringify(report.script))
  check('script roi: error-path call stays unknown (not in knownCalls)', roiRows.every((r) => !r.tail.startsWith('Error:')))

  // ── 工具榜 ────────────────────────────────────────────────────────────
  const callRows = getToolCallCounts(null)
  const callsOf = (name) => callRows.find((r) => r.name === name)?.calls ?? 0
  check(
    'tool counts: GROUP BY tool_name over persisted rows (read 2, script 4, shell.exec 2, write 1)',
    callsOf('read') === 2 && callsOf('script') === 4 && callsOf('shell.exec') === 2 && callsOf('write') === 1 && callRows.every((r) => typeof r.calls === 'number'),
    JSON.stringify(callRows),
  )
  const errors = getToolErrorRows(null)
  check(
    'tool errors: four is_error rows carry name + head projection (no pairing key anymore)',
    errors.length === 4 && errors.every((e) => typeof e.name === 'string' && typeof e.head === 'string' && !('toolUseId' in e) && !('messageId' in e)),
    JSON.stringify(errors),
  )
  const errors7 = getToolErrorRows(7)
  check(
    'tool errors (7d window): the 10-day-old write error drops out — numerator shares the call window (2026-12-16 fix)',
    errors7.length === 3 && errors7.every((e) => e.name !== 'write'),
    JSON.stringify(errors7),
  )
  check(
    'tools fold: rejections split from errors — script 4/1err/0rej, shell.exec 2/1err/1rej, write 1/1err/0rej, totals 9/3/1',
    report.tools.totalCalls === 9 &&
      report.tools.totalErrors === 3 &&
      report.tools.totalRejected === 1 &&
      report.tools.top[0].name === 'script' &&
      report.tools.top[0].calls === 4 &&
      report.tools.top[0].errors === 1 &&
      report.tools.top[0].rejected === 0,
    JSON.stringify(report.tools),
  )
  const shellRow = report.tools.top.find((r) => r.name === 'shell.exec')
  check('tools fold: shell.exec carries both one real error and one sandbox rejection', !!shellRow && shellRow.errors === 1 && shellRow.rejected === 1, JSON.stringify(shellRow))
  const writeRow = report.tools.top.find((r) => r.name === 'write')
  check('tools fold: write keeps its old error at null window (1 call / 1 err / 0 rej)', !!writeRow && writeRow.calls === 1 && writeRow.errors === 1 && writeRow.rejected === 0, JSON.stringify(writeRow))
  const windowedCalls = getToolCallCounts(7)
  check('tool counts (7d window): 8 — the 10-day-old write pair drops out with the error row', windowedCalls.reduce((s, r) => s + r.calls, 0) === 8 && !windowedCalls.some((r) => r.name === 'write'), JSON.stringify(windowedCalls))

  // ── 缓存板块端到端 ─────────────────────────────────────────────────────
  check('cache overall: 3900/2600 over 4 samples (~66.7%)', report.cache.overall.inputTokens === 3900 && report.cache.overall.cachedTokens === 2600 && report.cache.overall.samples === 4, JSON.stringify(report.cache.overall))
  check('cache by-model names: pinned maps via profileNameOf, unpinned → ""', report.cache.byProfile[0].name === 'GLM' && report.cache.byProfile[1].name === '', JSON.stringify(report.cache.byProfile))

  // ── 输出性能（2027-01-02）──────────────────────────────────────────────
  // 只有带 request_ms 的消息进统计（mb1/mb2/ma4 等无计时行被排除）；窗口过滤与
  // 其它板块同口径。fixtures：prof_glm = ma1/ma2/ma3；null 组 = mb6。
  const perfAll = getPerformanceByProfile(null)
  const perfGlm = perfAll.find((r) => r.profileId === 'prof_glm')
  const perfNull = perfAll.find((r) => r.profileId === null)
  check(
    'performance (all): only timed assistant rows counted; prof_glm 3 requests / 35 out',
    !!perfGlm && perfGlm.requests === 3 && perfGlm.outputTokens === 35 && perfGlm.ttftTotalMs === 600 && perfGlm.durationTotalMs === 2500 && perfGlm.speedTokens === 35 && perfGlm.generationMs === 1900,
    JSON.stringify(perfAll),
  )
  check(
    'performance (all): unpinned conversation forms the null profile group (1 request / 4 out)',
    !!perfNull && perfNull.requests === 1 && perfNull.outputTokens === 4 && perfNull.ttftTotalMs === 400 && perfNull.generationMs === 1000,
    JSON.stringify(perfNull),
  )
  const perf7 = getPerformanceByProfile(7)
  const perfGlm7 = perf7.find((r) => r.profileId === 'prof_glm')
  check(
    'performance (7d window): 10-day-old ma3 drops out → prof_glm 2 requests / 15 out / 1500 generationMs',
    !!perfGlm7 && perfGlm7.requests === 2 && perfGlm7.outputTokens === 15 && perfGlm7.ttftTotalMs === 500 && perfGlm7.durationTotalMs === 2000 && perfGlm7.generationMs === 1500,
    JSON.stringify(perf7),
  )
  check(
    'performance fold: name mapping + weighted averages + overall speed (39 / 2.9s ≈ 13.4 tok/s)',
    report.performance.overall.requests === 4 &&
      report.performance.overall.outputTokens === 39 &&
      report.performance.overall.avgTtftMs === 250 &&
      report.performance.overall.avgDurationMs === 975 &&
      report.performance.overall.tokensPerSecond === 13.4 &&
      report.performance.byProfile[0].name === 'GLM' &&
      report.performance.byProfile[1].name === '',
    JSON.stringify(report.performance),
  )
  check(
    'performance migration: legacy messages table gains ttft_ms/request_ms columns',
    db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === 'ttft_ms') &&
      db.prepare("PRAGMA table_info(messages)").all().some((c) => c.name === 'request_ms'),
  )

  // ── volume 与命中率的数据源分叉（token_usage || 0 并态 vs messages NULL）──
  const volumeToday = db.prepare("SELECT COALESCE(SUM(input_tokens),0) AS i, COALESCE(SUM(cached_tokens),0) AS c FROM token_usage WHERE datetime(REPLACE(SUBSTR(created_at,1,19),'T',' ')) >= datetime('now','-1 days')").get()
  check('volume ledger conflates unreported with 0 (input 2200 / cached 1000) — documented two-source design', volumeToday.i === 2200 && volumeToday.c === 1000, JSON.stringify(volumeToday))
}

// ── runner（probe-cached-tokens-db 同款）────────────────────────────────────
async function launcher() {
  const entry = process.argv[1]
  if (!entry || !existsSync(entry)) throw new Error(`cannot locate this script (argv[1] = ${entry})`)
  const require = createRequire(entry)
  if (!existsSync(join(REPO_ROOT, 'package.json'))) throw new Error(`run from the repo root (no package.json in ${REPO_ROOT})`)

  const electronBin = require('electron')
  if (typeof electronBin !== 'string' || !existsSync(electronBin)) {
    throw new Error(`could not resolve the Electron binary (got ${JSON.stringify(electronBin)}) — run npm install`)
  }

  const work = mkdtempSync(join(tmpdir(), 'pm-usage-analytics-'))
  const bundle = join(work, 'harness.cjs')
  const { build } = await import('esbuild')
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    // sharp 只经 browser/screenshot-emit 的模块层级被拉进来（探针不调用）；外置避免
    // esbuild 试图解析平台 .node 二进制。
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
    ],
    logLevel: 'warning',
  })
  console.log(`harness: ${bundle}\n`)

  const home = mkdtempSync(join(tmpdir(), 'pm-home-analytics-'))
  const report = join(work, 'analytics.json')
  const res = spawnSync(electronBin, [bundle], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PM_REPO: REPO_ROOT,
      PM_PHASE: 'analytics',
      PM_HOME: home,
      PM_REPORT: report,
      HOME: home,
      NODE_PATH: join(REPO_ROOT, 'node_modules'),
    },
  })
  let payload = { checks: [] }
  if (existsSync(report)) payload = JSON.parse(readFileSync(report, 'utf-8'))
  const failed = payload.checks.filter((c) => !c.pass).length + (res.status !== 0 || res.error ? 1 : 0)
  if (res.error) console.error(res.error)

  if (KEEP) console.log(`\nkept: ${work} ${home}`)
  else {
    rmSync(work, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
  console.log(`\n${payload.checks.length - failed}/${payload.checks.length} checks passed`)
  process.exit(failed === 0 ? 0 : 1)
}

if (PHASE) {
  phaseAnalytics()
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
