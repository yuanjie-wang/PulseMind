#!/usr/bin/env electron
/**
 * Probe: the 2026-11-29 白屏 root cause, reduced to a handful of requests.
 *
 * Vite stamps optimized-dep bodies (`node_modules/.vite/deps/*.js`) with
 * `Cache-Control: max-age=31536000, immutable`; the dep URL's `?v=` is a
 * config/lockfile hash that does NOT move when a re-optimization rewrites the
 * chunk files. Chromium's persistent HTTP cache (the app's own userData dir)
 * then replays an importer body that names a chunk the current pass never
 * emitted; that import 404s, the whole `<script type="module">` graph dies and
 * #root never mounts — a pure white window that SURVIVES `npm run dev`
 * restarts, because the poisoned entries are on disk.
 *
 *   step 1  cold load gen A -> server rewrote /m.js and deleted chunk-A ->
 *           reload: the immutable body is replayed with NO request for /m.js,
 *           chunk-A 404s, the graph dies                        (reproduces)
 *   step 2  NEW process, SAME profile, no purge -> still replays the poisoned
 *           body and still dies                                 (restart alone
 *           does not heal — this is the user's own `npm run dev` retry)
 *   step 3  NEW process, SAME profile, clearCache() before the first load
 *           -> /m.js is fetched again, gen B wins, chunk-B runs  (heals)
 *
 * Steps 2 and 3 must be new processes: `session.clearCache()` does NOT evict
 * Blink's in-process resource cache, so a reload inside the same window still
 * replays the old body. That is also why the fix belongs at startup.
 *
 * Also records a dead end: injecting `Cache-Control: no-cache` on the request
 * (webRequest.onBeforeSendHeaders) does NOT force revalidation — that listener
 * only runs once a network request exists, and the cache answers `/m.js`
 * without one. Measured 2026-11-29; do not retry it as a fix.
 *
 * Run:  node_modules/.bin/electron scripts/probe-dev-cache-guard.cjs
 * Exit: 0 as expected, 1 mismatch.
 *
 * Offline and free: no model request, no ~/.pulsemind access, own temp profile.
 */
const http = require('node:http')
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const PORT = 5233
const ORIGIN = `http://127.0.0.1:${PORT}`
const IS_CHILD = process.env.PM_CACHE_GUARD_CHILD === '1'
const STEP = process.env.PM_CACHE_GUARD_STEP || ''

// ─────────────────────────────────────────────────────────────────────────────
// Fixture server (driver only). Stable URL, content-addressed chunk name
// inside, immutable caching — the shape Vite gives its dep files.
// ─────────────────────────────────────────────────────────────────────────────
let generation = 'A'
const requestLog = []
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0]
  if (url === '/__flip') {
    generation = 'B'
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('B')
    return
  }
  requestLog.push(`${req.method} ${url} inm=${req.headers['if-none-match'] || '-'}`)
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache' })
    res.end(`<!doctype html><div id="root"></div>
<script>window.addEventListener('error', function (e) { window.__err = String((e && e.message) || e) }, true)</script>
<script type="module" src="/m.js"></script>`)
    return
  }
  if (url === '/m.js') {
    const etag = `"gen-${generation}"`
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag })
      res.end()
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/javascript',
      'Cache-Control': 'max-age=31536000, immutable',
      ETag: etag,
    })
    res.end(`import './chunk-${generation}.js'`)
    return
  }
  const chunk = url.match(/^\/chunk-([AB])\.js$/)
  if (chunk && chunk[1] === generation) {
    // no-store: the real ghost chunk was not in the cache either — the page
    // asked for it and got 404. Only the importer's body was replayed.
    res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' })
    res.end(`window.__chunk = '${chunk[1]}'`)
    return
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' })
  res.end('not found')
})

// ─────────────────────────────────────────────────────────────────────────────
// Driver: one fixture server, two Electron processes sharing one profile.
// ─────────────────────────────────────────────────────────────────────────────
async function driver() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-dev-cache-guard-'))
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r))
  let failed = 0
  const say = (ok, msg, detail) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}${detail ? `: ${detail}` : ''}`)
    if (!ok) failed++
  }

  const runStep = (step) =>
    new Promise((resolve) => {
      const start = requestLog.length
      const child = spawn(process.execPath, [__filename], {
        env: {
          ...process.env,
          PM_CACHE_GUARD_CHILD: '1',
          PM_CACHE_GUARD_STEP: step,
          PM_CACHE_GUARD_USERDATA: userData,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (out += d))
      child.on('close', () => {
        const line = out
          .split('\n')
          .map((l) => l.trim())
          .reverse()
          .find((l) => l.startsWith('{'))
        let state = null
        try {
          state = line ? JSON.parse(line) : null
        } catch {
          state = null
        }
        resolve({ state: state || {}, requests: requestLog.slice(start), raw: out })
      })
    })

  // step 1 — reproduce
  const one = await runStep('1')
  const s1 = one.state
  say(s1.afterColdChunk === 'A', 'step1 cold load runs generation A', JSON.stringify(s1))
  say(
    one.requests.filter((r) => r.includes('GET /m.js')).length === 1,
    'step1 reload does not ask for /m.js (immutable body replayed)',
    JSON.stringify(one.requests),
  )
  say(one.requests.some((r) => r.includes('GET /chunk-A.js')), 'step1 reload asks for the deleted chunk-A')
  say(s1.afterReloadChunk == null && s1.afterReloadError, 'step1 reproduces the white-screen class (graph dies)')

  // step 2 — restart alone: new process, same poisoned profile, no purge
  const two = await runStep('2')
  say(
    !two.requests.some((r) => r.includes('GET /m.js')),
    'step2 restart alone still replays the poisoned importer',
    JSON.stringify(two.requests),
  )
  say(
    two.state.afterColdChunk == null && two.state.afterColdError,
    'step2 restart alone still shows the white screen',
    JSON.stringify(two.state),
  )

  // step 3 — heal: new process, same profile, purge before the first load
  const three = await runStep('3')
  say(three.requests.some((r) => r.includes('GET /m.js')), 'step3 fetches the importer again after clearCache()', JSON.stringify(three.requests))
  say(three.state.afterColdChunk === 'B', 'step3 loads generation B (poisoned entry gone)', JSON.stringify(three.state))

  console.log(
    JSON.stringify(
      { step1: one.state, step1Requests: one.requests, step2: two.state, step2Requests: two.requests, step3: three.state, step3Requests: three.requests },
      null,
      2,
    ),
  )
  server.close()
  process.exit(failed ? 1 : 0)
}

// ─────────────────────────────────────────────────────────────────────────────
// Child: one Electron process = one renderer (mirrors two `npm run dev`s).
// ─────────────────────────────────────────────────────────────────────────────
async function child() {
  const { app, BrowserWindow, session } = require('electron')
  app.setPath('userData', process.env.PM_CACHE_GUARD_USERDATA)
  app.disableHardwareAcceleration()
  const report = (obj) => console.log(JSON.stringify(obj))

  const settle = async (win) => {
    for (let i = 0; i < 40; i++) {
      const s = await win.webContents
        .executeJavaScript('({ chunk: window.__chunk || null, err: window.__err || null })')
        .catch(() => null)
      if (s && (s.chunk || s.err)) return s
      await new Promise((r) => setTimeout(r, 100))
    }
    return { chunk: null, err: null }
  }

  const flip = () =>
    new Promise((resolve) => {
      http
        .get(ORIGIN + '/__flip', (res) => {
          res.resume()
          res.on('end', resolve)
        })
        .on('error', resolve)
    })

  await app.whenReady()
  const result = {}
  try {
    if (STEP === '3') await session.defaultSession.clearCache()
    const win = new BrowserWindow({ show: false })
    await win.loadURL(ORIGIN + '/')
    const cold = await settle(win)
    result.afterColdChunk = cold.chunk
    result.afterColdError = cold.err
    if (STEP === '1') {
      await flip()
      await win.loadURL(ORIGIN + '/')
      const stale = await settle(win)
      result.afterReloadChunk = stale.chunk
      result.afterReloadError = stale.err
    }
  } catch (err) {
    result.harnessError = String((err && err.stack) || err)
  }
  report(result)
  app.exit(0)
}

if (IS_CHILD) child()
else driver()
