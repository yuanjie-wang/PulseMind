/**
 * Sub-agent unification performance / resource probe
 * (PLAN-subagent-unification nonfunctional 7).
 *
 * Runs the REAL renderer engine + main storage modules under Electron's Node
 * ABI in a temp HOME (same recipe as probe-subagent-persistence-db.mjs). No
 * cloud provider is called — this measures local request assembly, fork
 * dispatch, seed compression/DB footprint, process memory, and request-dump
 * growth. It is deliberately a Node harness (not the Electron renderer UI):
 * memory rows are process-level and labeled as such, not claimed as renderer
 * numbers.
 *
 * Usage: node scripts/probe-subagent-perf.mjs [--samples=15]
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const REPO_ROOT = process.env.PM_REPO ?? process.cwd()
const work = mkdtempSync(join(tmpdir(), 'pm-subagent-perf-'))
const home = join(work, 'home')
const require = createRequire(join(REPO_ROOT, 'package.json'))
const sampleArg = process.argv.find(a => a.startsWith('--samples='))
const samples = sampleArg ? Math.max(5, Number(sampleArg.split('=')[1]) || 15) : 15

const source = `
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const SAMPLES = ${samples}
const hr = () => Number(process.hrtime.bigint()) / 1e6
const q = (arr, p) => {
  const sorted = [...arr].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
}
const fmt = (n, d = 2) => Number(n).toFixed(d)
function bench(fn, runs = SAMPLES) {
  fn()
  const out = []
  for (let i = 0; i < runs; i++) { const s = hr(); fn(); out.push(hr() - s) }
  return out
}
function memMb() {
  const m = process.memoryUsage()
  return { rss: m.rss / 1024 / 1024, heapUsed: m.heapUsed / 1024 / 1024, heapTotal: m.heapTotal / 1024 / 1024 }
}
const dirBytes = (dir) => {
  try {
    let bytes = 0, files = 0
    for (const name of readdirSync(dir)) {
      try { const st = statSync(join(dir, name)); if (st.isFile()) { bytes += st.size; files++ } } catch {}
    }
    return { bytes, files }
  } catch { return { bytes: 0, files: 0 } }
}

async function main() {
  if (process.env.HOME !== ${JSON.stringify(home)}) throw new Error('Unsafe HOME')
  const { DATA_DIR, ensureDataDir } = await import('./src/main/storage/index')
  if (!DATA_DIR.startsWith(process.env.HOME + '/')) throw new Error('Unsafe DATA_DIR')
  ensureDataDir()
  const { initializeDatabase, getDb } = await import('./src/main/storage/database')
  await initializeDatabase()
  const db = getDb()
  const { setHost } = await import('./src/renderer/src/agent/host')
  const { AgentEngine } = await import('./src/renderer/src/agent/AgentEngine')
  const { ToolManager } = await import('./src/renderer/src/tools/ToolManager')
  const { SkillManager } = await import('./src/renderer/src/skills/SkillManager')
  const { BUILT_IN_TOOLS } = await import('./src/renderer/src/tools/built-in-tools')
  const { SubagentRunner } = await import('./src/renderer/src/agent/engine/subagent-runner')
  const { openaiAdapter } = await import('./src/renderer/src/llm/OpenAIAdapter')
  const { resetSubAgentLimiter } = await import('./src/renderer/src/agent/engine/subagent-limiter')
  const { saveForkSeed, loadForkSeedPayload, clearForkSeedCache, saveConversation } = await import('./src/main/storage/conversation.db')
  const { dumpLlmRequest, resetLlmDumpSubagentSampling, LLM_DUMP_DIR } = await import('./src/main/llm/request-dump')

  const noop = () => Promise.resolve([])
  const host = {
    onApiStreamChunk: () => () => {}, onApiStreamError: () => () => {}, onApiStreamDone: () => () => {}, onApiStreamRetry: () => () => {},
    onTerminalOutput: () => () => {}, onTerminalExit: () => () => {}, onTerminalError: () => () => {},
    onMcpServersChanged: () => () => {}, onSkillsChanged: () => () => {},
    mcpListServers: noop, expertList: noop,
    getSkillPreferences: () => Promise.resolve({}),
    getSettings: () => Promise.resolve({ locale: 'zh', git: { contextInjection: false }, commands: { projectInjection: false } }),
    readFile: async () => null,
    getFileStat: async () => null,
    listExperienceFiles: async () => [],
    gitInvoke: async () => ({ ok: false }),
    saveConversation: async () => {}, appendConversationMessages: async () => {}, persistToolResults: async () => {},
    backgroundTaskList: async () => [],
    saveForkSeed: async () => null,
  }
  let hostCalls = 0
  const countedHost = new Proxy(host, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args) => { hostCalls += 1; return value.apply(target, args) }
    },
  })
  setHost(countedHost)
  resetSubAgentLimiter()

  const fill = (n) => 'subagent perf filler text '.repeat(Math.ceil(n / 24)).slice(0, n)
  function makeMessages(turns = 30) {
    const out = []
    const at = '2027-01-01T00:00:00.000Z'
    for (let i = 0; i < turns; i++) {
      out.push({ id: 'u' + i, role: 'user', createdAt: at, contentBlocks: [{ type: 'text', text: 'question ' + i + ': ' + fill(600) }] })
      out.push({ id: 'a' + i, role: 'assistant', createdAt: at, contentBlocks: [{ type: 'text', text: 'answer ' + i + ': ' + fill(900) }] })
    }
    return out
  }
  const parentMessages = makeMessages(30)

  function makeToolManager() {
    const tm = new ToolManager()
    tm.applyPreferences({ enabledTools: BUILT_IN_TOOLS.map(t => t.name) })
    return tm
  }
  const baseOpts = {
    apiKey: 'probe-key', baseURL: 'https://example.invalid/v1', model: 'probe-model', maxTokens: 2048,
    myName: 'probe', soul: '', yourName: 'user', locale: 'zh',
    adapter: openaiAdapter, toolManager: makeToolManager(), skillManager: new SkillManager(),
    workspaceDir: undefined, platformInfo: { platform: 'darwin', platformName: 'macOS', release: 'probe', arch: 'arm64' },
    sessionRootId: 'conv_perf_root',
  }
  const parent = new AgentEngine({ ...baseOpts, conversationId: 'conv_perf_parent' })
  parent.messages = parentMessages
  // Skip real conversation persistence (this probe's conversation id is not in the DB).
  parent.opts.conversationId = undefined
  const buildReq = (engine) => engine.prepareLoopRequest(engine.opts)
  await buildReq(parent)
  const snapBytes = JSON.stringify(parent.prefixSnapshot?.finalMessages ?? []).length
  console.log('=== request build cost (ms; real AgentEngine.prepareLoopRequest; messages=' + parentMessages.length + ', snapshot=' + Math.round(snapBytes / 1024) + 'KB) ===')
  const mainSamples = bench(() => buildReq(parent))
  hostCalls = 0; await buildReq(parent); const mainHostCalls = hostCalls
  console.log('  main      p50=' + fmt(q(mainSamples, 0.5), 3) + '  p95=' + fmt(q(mainSamples, 0.95), 3) + '  min=' + fmt(Math.min(...mainSamples), 3) + '  hostCalls/build=' + mainHostCalls)

  const runner = new SubagentRunner(parent)
  const runnerSpec = (mode) => ({
    origin: { kind: 'spawn', toolUseId: 'perf_' + mode },
    task: 'probe performance task',
    taskMessage: '## 你的任务\\nprobe performance task',
    contextMode: mode,
  })

  function makeChild(ctx, conversationId, suspended = false) {
    const child = new AgentEngine({
      ...baseOpts,
      conversationId,
      sessionRole: 'subagent',
      ...(ctx.fixedPrefix ? { fixedPrefix: ctx.fixedPrefix } : {}),
      ...(ctx.sessionContextOverride !== undefined ? { sessionContextOverride: ctx.sessionContextOverride } : {}),
    })
    child.opts.conversationId = undefined
    child.messages = [...ctx.messages]
    child.isSpawnedSubAgent = !suspended
    return child
  }

  const isoCtx = runner.prepareContext(runnerSpec('isolated'))
  const isoChild = makeChild(isoCtx, undefined)
  await buildReq(isoChild)
  const isoBytes = JSON.stringify(isoChild.messages).length
  const isoSamples = bench(() => buildReq(isoChild))
  hostCalls = 0; await buildReq(isoChild); const isoHostCalls = hostCalls
  console.log('  isolated  p50=' + fmt(q(isoSamples, 0.5), 3) + '  p95=' + fmt(q(isoSamples, 0.95), 3) + '  min=' + fmt(Math.min(...isoSamples), 3) + '  body=' + fmt(isoBytes / 1024, 1) + 'KB  hostCalls/build=' + isoHostCalls)

  const forkCtx = runner.prepareContext(runnerSpec('fork'))
  const forkChild = makeChild(forkCtx, undefined)
  await buildReq(forkChild)
  const forkReq = await buildReq(forkChild)
  const forkBodyBytes = JSON.stringify(forkReq.resolvedBody).length
  const forkSamples = bench(() => buildReq(forkChild))
  hostCalls = 0; await buildReq(forkChild); const forkHostCalls = hostCalls
  console.log('  fork      p50=' + fmt(q(forkSamples, 0.5), 3) + '  p95=' + fmt(q(forkSamples, 0.95), 3) + '  min=' + fmt(Math.min(...forkSamples), 3) + '  body=' + fmt(forkBodyBytes / 1024, 1) + 'KB  hostCalls/build=' + forkHostCalls)

  // Fork dispatch -> first request latency (fresh deep-cloned context + child + build).
  const dispatchSamples = bench(() => {
    const ctx = runner.prepareContext(runnerSpec('fork'))
    const child = makeChild(ctx, undefined)
    return buildReq(child)
  })
  console.log('  fork dispatch→first request  p50=' + fmt(q(dispatchSamples, 0.5), 3) + '  p95=' + fmt(q(dispatchSamples, 0.95), 3) + '  min=' + fmt(Math.min(...dispatchSamples), 3))

  const retained = []
  async function forkOnce() {
    const ctx = runner.prepareContext(runnerSpec('fork'))
    const child = makeChild(ctx, undefined, true)
    const req = await buildReq(child)
    const bodyLen = JSON.stringify(req.resolvedBody).length
    retained.push(child)
    return { bodyLen, messages: child.messages.length }
  }
  const singleMem0 = memMb(); const singleT0 = hr()
  const single = await forkOnce()
  const singleMs = hr() - singleT0; const singleMem1 = memMb()
  const fiveMem0 = memMb(); const fiveT0 = hr()
  const five = await Promise.all([forkOnce(), forkOnce(), forkOnce(), forkOnce(), forkOnce()])
  const fiveMs = hr() - fiveT0; const fiveMem1 = memMb()
  console.log('=== fork concurrency memory (Node harness process, NOT renderer UI; children retained while measured) ===')
  console.log('  1 fork: ' + fmt(singleMs) + 'ms, rss ' + fmt(singleMem0.rss) + '→' + fmt(singleMem1.rss) + 'MB (+' + fmt(singleMem1.rss - singleMem0.rss) + '), heapUsed ' + fmt(singleMem0.heapUsed) + '→' + fmt(singleMem1.heapUsed) + 'MB (+' + fmt(singleMem1.heapUsed - singleMem0.heapUsed) + ')')
  console.log('  5 fork: ' + fmt(fiveMs) + 'ms total, rss ' + fmt(fiveMem0.rss) + '→' + fmt(fiveMem1.rss) + 'MB (+' + fmt(fiveMem1.rss - fiveMem0.rss) + '), heapUsed ' + fmt(fiveMem0.heapUsed) + '→' + fmt(fiveMem1.heapUsed) + 'MB (+' + fmt(fiveMem1.heapUsed - fiveMem0.heapUsed) + '), bodies=' + Math.round(five.reduce((n, x) => n + x.bodyLen, 0) / 1024) + 'KB, retained=' + retained.length + ', msgs=' + (single.messages + five.reduce((n, x) => n + x.messages, 0)))
  retained.length = 0

  // ForkSeed compression + DB footprint / write accounting.
  const seedPayload = parentMessages
  saveConversation({ id: 'conv_perf_parent', title: 'perf parent', createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z', messages: seedPayload })
  const seedInput = (i) => ({ rootConversationId: 'conv_perf_parent', prefixKey: 'conv_perf_parent:snap_' + i, sessionContext: '<session-context>probe</session-context>', finalMessages: seedPayload })
  const dbBefore = dirBytes(join(DATA_DIR, 'db'))
  const changesBefore = db.prepare('SELECT total_changes() AS n').get().n
  const saveSamples = []
  let seedId = null
  for (let i = 0; i < 5; i++) {
    const s = hr(); seedId = await saveForkSeed(seedInput(i)); saveSamples.push(hr() - s)
  }
  const changesAfter = db.prepare('SELECT total_changes() AS n').get().n
  const dbAfter = dirBytes(join(DATA_DIR, 'db'))
  const loadSamples = []
  for (let i = 0; i < 5; i++) {
    clearForkSeedCache()
    const s = hr(); const loaded = loadForkSeedPayload(seedId); loadSamples.push(hr() - s)
    assert.equal(loaded.finalMessages.length, seedPayload.length)
  }
  const compressSamples = []
  for (let i = 0; i < 5; i++) {
    clearForkSeedCache()
    const s = hr(); await saveForkSeed(seedInput('recompress_' + i)); compressSamples.push(hr() - s)
  }
  const pages = db.prepare('PRAGMA page_count').get().page_count
  const pageSize = db.prepare('PRAGMA page_size').get().page_size
  console.log('=== ForkSeed CPU / DB / disk ===')
  console.log('  saveForkSeed (first write) p50=' + fmt(q(saveSamples, 0.5)) + 'ms  recompress p50=' + fmt(q(compressSamples, 0.5)) + 'ms')
  console.log('  loadForkSeedPayload (cold cache) p50=' + fmt(q(loadSamples, 0.5)) + 'ms')
  console.log('  seed SQL changes=' + (changesAfter - changesBefore) + '  db files bytes ' + dbBefore.bytes + ' → ' + dbAfter.bytes + '  page_count=' + pages + ' page_size=' + pageSize)

  // Request-dump directory growth: main vs sampled sub-agent.
  resetLlmDumpSubagentSampling()
  const dumpBytesBefore = dirBytes(LLM_DUMP_DIR)
  const bigBody = JSON.stringify({ model: 'probe-model', messages: seedPayload })
  for (let i = 0; i < 8; i++) await dumpLlmRequest({ requestId: 'perf_main_' + i, url: 'https://example.invalid', method: 'POST', body: bigBody, agentRole: 'main', sessionId: 'main_perf' })
  const dumpMain = dirBytes(LLM_DUMP_DIR)
  resetLlmDumpSubagentSampling()
  for (let i = 0; i < 12; i++) await dumpLlmRequest({ requestId: 'perf_sub_' + i, url: 'https://example.invalid', method: 'POST', body: bigBody, agentRole: 'subagent', sessionId: 'sub_perf' })
  const dumpSub = dirBytes(LLM_DUMP_DIR)
  console.log('=== request-dump directory growth (body=' + Math.round(bigBody.length / 1024) + 'KB) ===')
  console.log('  main 8 requests: files +' + (dumpMain.files - dumpBytesBefore.files) + ', bytes +' + Math.round((dumpMain.bytes - dumpBytesBefore.bytes) / 1024) + 'KB')
  console.log('  sub-agent 12 requests (sampled): files +' + (dumpSub.files - dumpMain.files) + ', bytes +' + Math.round((dumpSub.bytes - dumpMain.bytes) / 1024) + 'KB')
  console.log('PASS: subagent perf/resource baseline captured')
}
main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1) })
`

try {
  const { build } = await import('esbuild')
  const bundle = join(work, 'probe.cjs')
  await build({
    stdin: { contents: source, resolveDir: REPO_ROOT, loader: 'ts' },
    outfile: bundle, bundle: true, platform: 'node', format: 'cjs', packages: 'external',
    plugins: [{ name: 'esm-stubs', setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `module.exports={app:{isPackaged:false,getAppPath:()=>${JSON.stringify(REPO_ROOT)},getPath:()=>${JSON.stringify(home)}}}`,
        loader: 'js',
      }))
    } }],
  })
  const run = spawnSync(require('electron'), [bundle], {
    cwd: REPO_ROOT, stdio: 'inherit',
    env: {
      ...process.env,
      HOME: home,
      ELECTRON_RUN_AS_NODE: '1',
      NODE_PATH: join(REPO_ROOT, 'node_modules'),
    },
  })
  if (run.error) throw run.error
  process.exitCode = run.status === 0 ? 0 : 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
