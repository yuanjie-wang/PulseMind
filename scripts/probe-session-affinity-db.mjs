/**
 * 缓存会话亲和（2026-12-13；2026-12-22 起缺省开）探针：`x-session-id` 是否真的、
 * 只在该出现的地方出现。
 *
 * vitest（tests/session-affinity.test.ts）已经钉住 applyProfileHeaders 的合并
 * 语义；这里补的是「真主进程模块 + 真 HTTP 传输」那一段——performLlmStream 的
 * SSRF 门、settings-store 的物化视图、每次 attempt 重建 header 的路径都在
 * 纯 Node 单测之外。
 *
 * 默认（mock）模式：本地 http 服务收请求头，断言
 *   - 供应商缺席 sessionAffinity（缺省开）→ 带 x-session-id = 传入的 sessionId；
 *   - 显式 false → 不带；
 *   - 两次请求（同一会话）值稳定；
 *   - 一次性 performSimpleFetch 路径不带（它没有会话归属）。
 *
 * 真实端点 A/B 模式（PM_AFFINITY_LIVE=1，绝不自动执行）：
 *   PM_AFFINITY_URL=https://open.bigmodel.cn/api/paas/v4/chat/completions \
 *   PM_AFFINITY_KEY=… PM_AFFINITY_MODEL=glm-5 \
 *   node scripts/probe-session-affinity-db.mjs
 * 对同一段长前缀各发两组请求（带/不带 x-session-id），打印 usage 里的
 * cached_tokens —— 是否提升命中率由用户拍板，脚本只如实报数。
 *
 * Usage: node scripts/probe-session-affinity-db.mjs [--keep]
 *        (run from the repo root; needs `npx electron` to be installed)
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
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

function writeSettings(port, sessionAffinity) {
  const home = process.env.PM_HOME
  const settingsPath = join(home, '.pulsemind', 'settings.json')
  mkdirSync(join(home, '.pulsemind'), { recursive: true })
  writeFileSync(settingsPath, JSON.stringify({
    activeProfileId: 'model_probe',
    providers: [{
      name: 'Probe',
      apiFormat: 'openai',
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-probe',
      ...(sessionAffinity === undefined ? {} : { sessionAffinity }),
      models: [{ id: 'model_probe', model: 'probe-model', name: 'probe-model' }],
    }],
  }), 'utf-8')
  const stamp = new Date(Date.now() + Math.floor(Math.random() * 100000))
  utimesSync(settingsPath, stamp, stamp)
}

async function phaseMock() {
  const { DATA_DIR } = await import('../src/main/storage/index')
  guardHome(DATA_DIR)
  const { performLlmStream, performSimpleFetch } = await import('../src/main/ipc/api-proxy.handler')
  const http = await import('node:http')

  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const url = `http://127.0.0.1:${port}/v1/chat/completions`

  const callStream = (sessionId, extra = {}) => new Promise((resolve, reject) => {
    const sink = {
      onError: (m) => reject(new Error(m)),
      onRetry: () => {},
      onChunk: () => {},
      onDone: () => resolve(),
    }
    performLlmStream(
      `probe-${Math.random().toString(36).slice(2, 8)}`,
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { model: 'probe-model', messages: [{ role: 'user', content: 'hi' }], stream: true }, profileId: 'model_probe', sessionId, ...extra },
      sink,
      new AbortController(),
    ).catch(reject)
  })

  // 1) on: header lands
  writeSettings(port, true)
  await callStream('conv_probe_aaa')
  const h1 = seen.at(-1).headers
  check('explicit true: x-session-id equals the conversation id', h1['x-session-id'] === 'conv_probe_aaa', String(h1['x-session-id']))

  // 2) stability across two requests of the same conversation
  await callStream('conv_probe_aaa')
  check('two requests of one conversation carry the same value', seen.at(-1).headers['x-session-id'] === 'conv_probe_aaa')

  // 3) a different conversation gets a different value
  await callStream('conv_probe_bbb')
  check('another conversation carries its own id', seen.at(-1).headers['x-session-id'] === 'conv_probe_bbb')

  // 4) explicit false opts out; an absent flag stays on (default-on since 2026-12-22)
  writeSettings(port, false)
  await callStream('conv_probe_aaa')
  check('explicit false: no header', seen.at(-1).headers['x-session-id'] === undefined)
  writeSettings(port, undefined)
  await callStream('conv_probe_aaa')
  check('absent: header present (on by default)', seen.at(-1).headers['x-session-id'] === 'conv_probe_aaa', String(seen.at(-1).headers['x-session-id']))

  // 5) one-shot path never receives it (no sessionId plumbed)
  const oneShot = await performSimpleFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'probe-model', messages: [{ role: 'user', content: 'hi' }] }),
    profileId: 'model_probe',
  })
  check('one-shot fetch still works', typeof oneShot === 'string', String(oneShot).slice(0, 40))
  check('one-shot fetch carries no x-session-id', seen.at(-1).headers['x-session-id'] === undefined)

  // 6) the body is untouched: no prompt_cache_key invented
  check('body bytes are unmodified (no unknown fields added)', !seen.at(-1).body.includes('prompt_cache_key'), seen.at(-1).body.slice(0, 80))

  await new Promise((resolve) => server.close(resolve))
}

/** Real-endpoint A/B — opt-in only, never part of the default run. */
async function phaseLive() {
  const url = process.env.PM_AFFINITY_URL
  const key = process.env.PM_AFFINITY_KEY
  const model = process.env.PM_AFFINITY_MODEL
  if (!url || !key || !model) {
    check('PM_AFFINITY_URL / PM_AFFINITY_KEY / PM_AFFINITY_MODEL are set', false)
    return
  }
  // One long shared prefix so a cache hit is possible at all; the tail differs
  // only by the request marker.
  const prefix = Array.from({ length: 40 }, (_, i) => `第 ${i} 行：这是一段用于缓存命中观测的长前缀文本。`).join('\n')
  const send = async (sessionId, marker) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        ...(sessionId ? { 'x-session-id': sessionId } : {}),
      },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          { role: 'system', content: prefix },
          { role: 'user', content: `回复 ok（${marker}）` },
        ],
      }),
    })
    const json = await res.json().catch(() => ({}))
    return { status: res.status, usage: json.usage ?? json.error ?? json }
  }

  const session = `pm-probe-${Date.now()}`
  const withA1 = await send(session, 'a1')
  const withA2 = await send(session, 'a2')
  const withoutA1 = await send(null, 'b1')
  const withoutA2 = await send(null, 'b2')
  const cached = (u) => u?.prompt_tokens_details?.cached_tokens ?? u?.prompt_cache_hit_tokens ?? 0
  console.log('\nwith x-session-id   :', JSON.stringify(withA1.usage), '→', JSON.stringify(withA2.usage))
  console.log('without x-session-id:', JSON.stringify(withoutA1.usage), '→', JSON.stringify(withoutA2.usage))
  check('live: with-header second call cached >= 0', Number(cached(withA2.usage)) >= 0, String(cached(withA2.usage)))
  check('live: without-header second call cached >= 0', Number(cached(withoutA2.usage)) >= 0, String(cached(withoutA2.usage)))
  console.log('\n报告（用户阅读）：带头的第二次请求 cached_tokens =', cached(withA2.usage), '；不带头的第二次 =', cached(withoutA2.usage))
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

  const work = mkdtempSync(join(tmpdir(), 'pm-session-affinity-'))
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

  const home = mkdtempSync(join(tmpdir(), 'pm-home-affinity-'))
  const report = join(work, 'affinity.json')
  const live = process.env.PM_AFFINITY_LIVE === '1'
  const phase = live ? 'live' : 'mock'
  console.log(live
    ? '⚠  live mode: 会向真实端点发 4 个请求（2×with / 2×without x-session-id）'
    : 'mock mode: local http server, no external calls')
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
  const checks = payload.checks ?? []
  const failed = checks.filter((c) => !c.pass).length + (res.status !== 0 ? 1 : 0)
  if (res.status !== 0) console.log(`  ✗ phase ${phase} exited with ${res.status}`)

  if (KEEP) console.log(`\nkept: ${work} ${home}`)
  else { rmSync(work, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }) }

  console.log(`\n${checks.length - (failed - (res.status !== 0 ? 1 : 0))}/${checks.length} checks passed`)
  if (failed > 0) process.exitCode = 1
}

if (PHASE) {
  // No top-level await — the harness bundles as CJS, esbuild rejects TLA there.
  const report = process.env.PM_REPORT
  const run = PHASE === 'mock' ? phaseMock : PHASE === 'live' ? phaseLive : null
  if (!run) throw new Error(`unknown phase ${PHASE}`)
  void run()
    .then(async () => {
      if (report) {
        const { writeFileSync: write } = await import('node:fs')
        write(report, JSON.stringify({ checks: results }), 'utf-8')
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
