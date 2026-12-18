// Probe body — runs INSIDE a real Electron main process (bundled by the driver).
// Imports the production gate so the test is the shipped wall, not a copy.
import { app, BrowserWindow } from 'electron'
import http from 'node:http'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import {
  WEBVIEW_INITIAL_SRC,
  installWebviewGate,
  markWebviewHost,
} from '../src/main/browser/webview-gate'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let checks = 0
let failures = 0
function check(label, cond, detail = '') {
  checks++
  if (!cond) failures++
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${String(detail).slice(0, 500)}` : ''}`)
}
const eq = (label, got, expected) => check(label, got === expected, `got=${JSON.stringify(got)} expected=${JSON.stringify(expected)}`)

const tempHome = mkdtempSync(join(tmpdir(), 'pm-probe-webview-gate-'))
process.env.HOME = tempHome
app.setPath('userData', join(tempHome, 'userData'))
mkdirSync(join(tempHome, 'Downloads'), { recursive: true })
const preloadFile = join(tempHome, 'evil-preload.cjs')
writeFileSync(preloadFile, 'window.__probePreloadRan = true\n')
const logFile = join(tempHome, '.pulsemind', 'logs', 'main.log')

const H = { 'content-type': 'text/html; charset=utf-8' }
const hostHtml = (frame = false) => `<!doctype html><html><body>
${frame ? '<iframe id="child" src="/frame" style="width:400px;height:300px;border:0"></iframe>' : ''}
<script>
window.__pmLast = null
window.__pmCreate = (attrs) => {
  if (window.__pmLast) { try { window.__pmLast.remove() } catch {} }
  const wv = document.createElement('webview')
  for (const [k, v] of Object.entries(attrs)) wv.setAttribute(k, v)
  document.body.appendChild(wv)
  window.__pmLast = wv
  return true
}
</script></body></html>`
const frameHtml = `<!doctype html><html><body><script>
window.__pmLast = null
window.__pmCreate = (attrs) => {
  if (window.__pmLast) { try { window.__pmLast.remove() } catch {} }
  const wv = document.createElement('webview')
  for (const [k, v] of Object.entries(attrs)) wv.setAttribute(k, v)
  document.body.appendChild(wv)
  window.__pmLast = wv
  return true
}
</script></body></html>`

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, H)
      if (req.url === '/host') res.end(hostHtml(false))
      else if (req.url === '/host-frame') res.end(hostHtml(true))
      else if (req.url === '/frame') res.end(frameHtml)
      else if (req.url === '/other') res.end(hostHtml(false))
      else res.end('<!doctype html><html><body>guest page</body></html>')
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function logReasons() {
  if (!existsSync(logFile)) return []
  return readFileSync(logFile, 'utf-8')
    .split('\n')
    .filter((l) => l.includes('webview-gate'))
    .map((l) => {
      const m = /reason=([a-z-]+)/.exec(l)
      return m ? m[1] : ''
    })
    .filter(Boolean)
}

app.whenReady().then(async () => {
  const s1 = await startServer()
  const s2 = await startServer()
  const ownOrigin = `http://127.0.0.1:${s1.port}/`
  const ownUrl = `${ownOrigin}host`
  const foreignUrl = `http://127.0.0.1:${s2.port}/other`
  process.env.ELECTRON_RENDERER_URL = ownOrigin

  // The production gate must be installed before any host window exists.
  installWebviewGate()

  const probe = { attached: [], events: [], windowMacs: 0 }
  app.on('browser-window-created', () => {
    probe.windowMacs++
  })

  const makeHost = async (url, trusted) => {
    const win = new BrowserWindow({
      width: 700,
      height: 500,
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: true,
      },
    })
    if (trusted) markWebviewHost(win.webContents)
    win.webContents.on('did-attach-webview', (_e, guest) => probe.attached.push({ winId: win.id, guest }))
    win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
      let senderUrl = null
      let frameInfo = null
      try {
        senderUrl = event.sender && typeof event.sender.getURL === 'function' ? event.sender.getURL() : null
      } catch {
        /* event metadata unavailable */
      }
      try {
        const f = event.senderFrame
        frameInfo = f ? { url: f.url, parentNull: f.parent == null } : null
      } catch {
        frameInfo = 'throws'
      }
      probe.events.push({
        prevented: !!event.defaultPrevented,
        webPreferences: { ...webPreferences },
        params: { ...params },
        senderUrl,
        frameInfo,
      })
    })
    await win.loadURL(url)
    return win
  }

  /** Trigger one attach attempt in the host's main frame (or same-origin
   *  iframe when frame=true), then wait for the gate event and, when allowed,
   *  the guest attachment. Returns the event recorded by the probe. */
  const attempt = async (win, attrs, opts = {}) => {
    const beforeEvents = probe.events.length
    const beforeAttached = probe.attached.length
    const args = JSON.stringify(attrs)
    if (opts.frame) {
      for (let i = 0; i < 80; i++) {
        const ready = await win.webContents
          .executeJavaScript('!!(document.querySelector("iframe")?.contentWindow?.__pmCreate)', true)
          .catch(() => false)
        if (ready) break
        await sleep(25)
      }
      await win.webContents.executeJavaScript(
        `document.querySelector('iframe').contentWindow.__pmCreate(${args})`,
        true,
      )
    } else {
      await win.webContents.executeJavaScript(`window.__pmCreate(${args})`, true)
    }
    for (let i = 0; i < 80 && probe.events.length === beforeEvents; i++) await sleep(25)
    const event = probe.events[probe.events.length - 1]
    const eventFresh = probe.events.length > beforeEvents
    if (eventFresh && !event.prevented) {
      for (let i = 0; i < 80 && probe.attached.length === beforeAttached; i++) await sleep(25)
    }
    await sleep(120)
    const attached = probe.attached.length > beforeAttached ? probe.attached[probe.attached.length - 1] : null
    return { event: eventFresh ? event : null, attached }
  }

  const goodAttrs = (extra = {}) => ({
    src: WEBVIEW_INITIAL_SRC,
    partition: 'persist:pane',
    webpreferences: 'backgroundThrottling=false',
    allowpopups: '',
    ...extra,
  })

  try {
    // ── 1. Trusted marked host: allowed attach + forced posture + stripped preload ──
    const host = await makeHost(ownUrl, true)
    const allowed = await attempt(host, goodAttrs({ preload: pathToFileURL(preloadFile).href }))
    check('trusted marked host attaches a good webview', !!allowed.event && !allowed.event.prevented && !!allowed.attached, JSON.stringify(allowed.event))
    check('preload stripped from webPreferences + params', !!allowed.event && !('preload' in allowed.event.webPreferences) && !('preload' in allowed.event.params), JSON.stringify({ wp: allowed.event?.webPreferences, params: allowed.event?.params }))
    check('allowed event params.src is about:blank and partition is persist:pane', allowed.event?.params?.src === WEBVIEW_INITIAL_SRC && allowed.event?.params?.partition === 'persist:pane', JSON.stringify(allowed.event?.params))
    eq('allowed webpreferences normalized in params', allowed.event?.params?.webpreferences, 'backgroundThrottling=false')
    check('posture forced on event webPreferences', allowed.event?.webPreferences?.sandbox === true && allowed.event?.webPreferences?.contextIsolation === true && allowed.event?.webPreferences?.nodeIntegration === false && allowed.event?.webPreferences?.webviewTag === false && allowed.event?.webPreferences?.webSecurity === true, JSON.stringify(allowed.event?.webPreferences))
    const guest = allowed.attached?.guest
    check('guest attached with webContents', !!guest && !guest.isDestroyed())
    if (guest) {
      const evalGuest = async (expr, userGesture = true) => {
        let lastErr = null
        for (let i = 0; i < 120; i++) {
          try {
            return await guest.executeJavaScript(expr, userGesture)
          } catch (e) {
            lastErr = e
            await sleep(25)
          }
        }
        throw lastErr
      }
      check('guest is ready for evaluation', !!(await evalGuest('1 + 1', false)))
      const lastWp = guest.getLastWebPreferences?.() ?? {}
      check('guest last webPreferences sandboxed', lastWp.sandbox === true && lastWp.contextIsolation === true && lastWp.nodeIntegration === false, JSON.stringify(lastWp))
      const env = await evalGuest("({ require: typeof require, process: typeof process, node: typeof process === 'undefined' ? 'undefined' : typeof process.versions.node, preload: typeof window.__probePreloadRan })", false)
      check('guest main world has no node globals and preload did not run', env.require === 'undefined' && env.process === 'undefined' && env.node === 'undefined' && env.preload === 'undefined', JSON.stringify(env))
      // Default-deny window-open handler: allowpopups is present, yet window.open
      // must neither return a window nor create a native BrowserWindow.
      const windowsBefore = probe.windowMacs
      const popup = await evalGuest("(() => { try { return window.open('https://example.com/gate-probe') === null ? 'null' : 'window' } catch (e) { return 'err:' + e.message } })()").catch((e) => 'err:' + e.message)
      await sleep(250)
      check('guest window.open is denied by the gate default handler', popup === 'null' && probe.windowMacs === windowsBefore, `popup=${popup} windows=${windowsBefore}->${probe.windowMacs}`)
    }

    // ── 2. Rejection matrix on real Electron attach events ──────────────────
    const rejectCase = async (label, attrs, expectedReason, opts = {}) => {
      const before = logReasons().length
      const r = await attempt(host, attrs, opts)
      const reasons = logReasons().slice(before)
      check(`${label} rejected`, !r.attached && (!r.event || r.event.prevented) && reasons.includes(expectedReason), `event=${JSON.stringify(r.event)} log=${JSON.stringify(reasons)}`)
    }

    await rejectCase('foreign initial src', goodAttrs({ src: 'https://example.com/' }), 'src-not-blank')
    await rejectCase('bad partition persist:evil', goodAttrs({ partition: 'persist:evil' }), 'partition-not-allowed')
    await rejectCase('default partition (attribute omitted)', { src: WEBVIEW_INITIAL_SRC }, 'partition-not-allowed')
    await rejectCase('webpreferences nodeIntegration=yes', goodAttrs({ webpreferences: 'nodeIntegration=yes' }), 'webpreferences-not-allowed')
    await rejectCase('webpreferences malformed', goodAttrs({ webpreferences: 'backgroundThrottling' }), 'webpreferences-not-allowed')
    await rejectCase('webpreferences contextIsolation=no', goodAttrs({ webpreferences: 'contextIsolation=no' }), 'webpreferences-not-allowed')

    // ── 3. Untrusted host (same app URL, NOT marked) rejects ────────────────
    const untrustedWin = await makeHost(ownUrl, false)
    const beforeUntrusted = logReasons().length
    const rUntrusted = await attempt(untrustedWin, goodAttrs())
    const reasonsUntrusted = logReasons().slice(beforeUntrusted)
    check('unmarked host rejected as sender-not-trusted-host', !rUntrusted.attached && (!rUntrusted.event || rUntrusted.event.prevented) && reasonsUntrusted.includes('sender-not-trusted-host'), `event=${JSON.stringify(rUntrusted.event)} log=${JSON.stringify(reasonsUntrusted)}`)
    untrustedWin.destroy()

    // ── 4. Marked host navigated to a foreign origin rejects ────────────────
    const foreignWin = await makeHost(foreignUrl, true)
    const beforeForeign = logReasons().length
    const rForeign = await attempt(foreignWin, goodAttrs())
    const reasonsForeign = logReasons().slice(beforeForeign)
    check('marked host on foreign origin rejected as sender-not-renderer', !rForeign.attached && (!rForeign.event || rForeign.event.prevented) && reasonsForeign.includes('sender-not-renderer'), `event=${JSON.stringify(rForeign.event)} log=${JSON.stringify(reasonsForeign)}`)
    foreignWin.destroy()

    // ── 5. Secondary (popout) window: marked host also allowed ──────────────
    const popoutHost = await makeHost(ownUrl, true)
    const rPopout = await attempt(popoutHost, goodAttrs())
    check('marked secondary host also attaches a good webview', !!rPopout.event && !rPopout.event.prevented && !!rPopout.attached)
    popoutHost.destroy()

    // ── 6. Subframe attempt: rejected when the event exposes frame metadata ──
    const frameHost = await makeHost(`${ownOrigin}host-frame`, true)
    const beforeFrame = logReasons().length
    const rFrame = await attempt(frameHost, goodAttrs(), { frame: true })
    const reasonsFrame = logReasons().slice(beforeFrame)
    if (rFrame.attached || (rFrame.event && !rFrame.event.prevented)) {
      check('subframe attempt is rejected (or not attachable from an iframe)', false, `attached=${!!rFrame.attached} event=${JSON.stringify(rFrame.event)}`)
    } else if (rFrame.event) {
      check('subframe attempt rejected with frame reason', reasonsFrame.includes('sender-frame-not-main') || reasonsFrame.includes('sender-frame-not-renderer') || reasonsFrame.length > 0, `log=${JSON.stringify(reasonsFrame)} event=${JSON.stringify(rFrame.event)}`)
    } else {
      check('subframe does not produce an allowed attach', true, 'no attach event from iframe')
    }
    frameHost.destroy()

    // all hosts get destroyed; any lingering guests should be gone
    host.destroy()

    check('no unexpected native windows were created', probe.windowMacs === 5, `windowMacs=${probe.windowMacs}`)
    const reasonsAll = logReasons()
    check('gate log carries rejection reasons', reasonsAll.includes('src-not-blank') && reasonsAll.includes('partition-not-allowed') && reasonsAll.includes('webpreferences-not-allowed') && reasonsAll.includes('sender-not-trusted-host') && reasonsAll.includes('sender-not-renderer'), JSON.stringify(reasonsAll))
  } catch (err) {
    failures++
    console.error('PROBE ERROR:', err && err.stack ? err.stack : err)
  } finally {
    for (const w of BrowserWindow.getAllWindows()) {
      try { w.destroy() } catch {}
    }
    s1.server.close()
    s2.server.close()
    try { rmSync(tempHome, { recursive: true, force: true }) } catch {}
    console.log(`WEBVIEW_GATE_PROBE checks=${checks - failures}/${checks} failures=${failures}`)
    if (failures === 0) console.log('PASS: webview gate rejection matrix verified on real Electron')
    app.exit(failures ? 1 : 0)
  }
}).catch((err) => {
  console.error('FATAL', err && err.stack ? err.stack : err)
  try { rmSync(tempHome, { recursive: true, force: true }) } catch {}
  app.exit(2)
})
