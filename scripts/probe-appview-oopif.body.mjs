// Probe body — runs INSIDE a real Electron main process (bundled by the driver).
// Drives the shipped webview gate + RawCdpBrowser + GuestPage + heal module.
import { app, BrowserWindow } from 'electron'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { GuestPage } from '../src/main/browser/backends/GuestPage'
import { RawCdpBrowser } from '../src/main/browser/backends/raw-cdp'
import { healOopifBlindPage, missingFrameUrls } from '../src/main/browser/oopif-heal'
import { installWebviewGate, markWebviewHost, WEBVIEW_INITIAL_SRC } from '../src/main/browser/webview-gate'

const MARKER_KEY = '__pulsemindAgentTab'
const TOKEN = 'probe-oopif-token-' + Date.now()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let checks = 0
let failures = 0
function check(label, cond, detail = '') {
  checks++
  if (!cond) failures++
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${String(detail).slice(0, 500)}` : ''}`)
}
const eq = (label, got, expected) => check(label, got === expected, `got=${JSON.stringify(got)} expected=${JSON.stringify(expected)}`)

const tempHome = mkdtempSync(join(tmpdir(), 'pm-probe-oopif-'))
const userData = join(tempHome, 'userData')
mkdirSync(userData, { recursive: true })
process.env.HOME = tempHome
app.setPath('userData', userData)
app.commandLine.appendSwitch('remote-debugging-port', '0')

const H = { 'content-type': 'text/html; charset=utf-8' }
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  res.writeHead(200, H)
  if (url.pathname === '/child') {
    res.end(`<!doctype html><html><body style="margin:0;padding:20px">
      <button id="inner" aria-label="跨域按钮" style="width:180px;height:50px" onclick="window.__ic=(window.__ic||0)+1;document.getElementById('cbtnout').textContent='child-clicked'">跨域按钮</button>
      <div id="cbtnout"></div>
      <script>window.__iv=7</script>
    </body></html>`)
    return
  }
  if (url.pathname === '/parent') {
    res.end(`<!doctype html><html><body style="margin:0;padding:0">
      <button id="outer" aria-label="外层按钮" style="width:180px;height:50px" onclick="window.__oc=(window.__oc||0)+1">外层按钮</button>
      <iframe id="frame" src="http://127.0.0.1:${server.address().port}/child" style="width:400px;height:220px;border:0"></iframe>
    </body></html>`)
    return
  }
  if (url.pathname === '/plain') {
    res.end(`<!doctype html><html><body style="margin:0;padding:20px">
      <button id="only" aria-label="普通按钮" onclick="window.__only=(window.__only||0)+1">普通按钮</button>
    </body></html>`)
    return
  }
  if (url.pathname === '/host') {
    res.end(`<!doctype html><html><body style="margin:0">
      <script>
        window.__pmMake = () => {
          const wv = document.createElement('webview')
          wv.setAttribute('src', ${JSON.stringify(WEBVIEW_INITIAL_SRC)})
          wv.setAttribute('partition', 'persist:pane')
          wv.setAttribute('allowpopups', '')
          wv.setAttribute('webpreferences', 'backgroundThrottling=false')
          wv.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;border:0'
          document.body.appendChild(wv)
          window.__wv = wv
        }
      </script>
    </body></html>`)
    return
  }
  res.end('<!doctype html><html><body>not found</body></html>')
})

function devToolsPort() {
  try {
    const file = join(tempHome, 'userData', 'DevToolsActivePort')
    if (!existsSync(file)) return null
    const port = Number(readFileSync(file, 'utf-8').split('\n')[0]?.trim())
    return Number.isFinite(port) && port > 0 ? port : null
  } catch {
    return null
  }
}

function findRef(tree, name, role = null) {
  let found = null
  const walk = (nodes) => {
    if (!Array.isArray(nodes)) return
    for (const n of nodes) {
      if (typeof n === 'string') continue
      if (n.name === name && (!role || n.role === role)) found = n.ref
      if (n.children) walk(n.children)
    }
  }
  walk(tree)
  return found
}

async function waitFor(fn, timeoutMs = 8000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn().catch(() => null)
    if (value) return value
    await sleep(intervalMs)
  }
  return null
}

app.whenReady().then(async () => {
  await new Promise((r) => server.listen(0, '0.0.0.0', r))
  const port = server.address().port
  const ownOrigin = `http://127.0.0.1:${port}/`
  process.env.ELECTRON_RENDERER_URL = ownOrigin
  installWebviewGate()

  const hostWin = new BrowserWindow({
    width: 900,
    height: 700,
    show: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: true,
    },
  })
  markWebviewHost(hostWin.webContents)
  let guest = null
  hostWin.webContents.on('did-attach-webview', (_e, wc) => {
    guest = wc
  })
  await hostWin.loadURL(`${ownOrigin}host`)
  await hostWin.webContents.executeJavaScript('window.__pmMake()', true)
  guest = await waitFor(async () => guest, 5000)
  check('webview guest attached through the production gate', !!guest)
  if (!guest) throw new Error('no guest attached')
  guest.setBackgroundThrottling(false)
  guest.on('did-navigate', () => {
    void guest.executeJavaScript(`${MARKER_KEY} = ${JSON.stringify(TOKEN)}`, true).catch(() => {})
  })
  await guest.executeJavaScript(`${MARKER_KEY} = ${JSON.stringify(TOKEN)}`, true)

  const devPort = await waitFor(async () => devToolsPort(), 8000, 100)
  check('DevToolsActivePort appeared', !!devPort, String(devPort))
  if (!devPort) throw new Error('no devtools port')

  let pool = null
  let page = null
  const connectPage = async () => {
    pool = new RawCdpBrowser(devPort)
    page = new GuestPage(guest, { acquire: () => pool.connectionForGuest(guest, TOKEN, MARKER_KEY) })
    return page
  }
  const electronFrameUrls = () => guest.mainFrame.frames.map((f) => f.url)
  const rawFrameUrls = () => page.frames().map((f) => f.url())

  try {
    // ── 1. Adoption shape: navigate the webview BEFORE any CDP connection ──
    const parentUrl = `http://localhost:${port}/parent`
    await guest.loadURL(parentUrl)
    await sleep(700)
    await guest.executeJavaScript(`${MARKER_KEY} = ${JSON.stringify(TOKEN)}`, true)
    await connectPage()

    // First operation opens the raw-CDP connection; the page already owns its
    // cross-origin child target, so auto-attach has to replay it.
    eq('adopted page evaluate', await page.evaluate('1 + 1'), 2)
    await page.locator('html').ariaSnapshotJSON({ mode: 'ai' }).catch(() => null)
    const frames = page.frames()
    check('adopted page sees both main and child frame', frames.some((f) => f.url().includes('/parent')) && frames.some((f) => f.url().includes('/child')), frames.map((f) => f.url()).join(' | '))
    const childFrame = frames.find((f) => f.url().includes('/child'))
    check('adopted child frame evaluates', childFrame ? (await childFrame.evaluate(() => window.__iv)) === 7 : false)
    const electronUrls = electronFrameUrls()
    check('Electron sees the cross-origin child frame', electronUrls.some((u) => u.includes('/child')), electronUrls.join(' | '))
    check('raw CDP is not blind on an adopted OOPIF (missingFrameUrls empty)', missingFrameUrls(electronUrls, rawFrameUrls()).length === 0, JSON.stringify(missingFrameUrls(electronUrls, rawFrameUrls())))

    const tree = await page.locator('html').ariaSnapshotJSON({ mode: 'ai' })
    check('AI snapshot includes child-frame content', JSON.stringify(tree).includes('跨域按钮'), JSON.stringify(tree).slice(0, 500))
    const childRef = findRef(tree, '跨域按钮', 'button')
    check('child-frame ref is frame-prefixed', /^f\d+e\d+$/.test(childRef ?? ''), String(childRef))
    if (childRef) {
      await page.locator(`aria-ref=${childRef}`).click({ timeout: 6000 })
      eq('adopted child-frame click lands', childFrame ? await childFrame.evaluate(() => window.__ic || 0) : -1, 1)
    }

    // ── 2. Reconnect: new pool + new GuestPage over the same pre-existing OOPIF ──
    pool.close()
    await sleep(150)
    await connectPage()
    eq('reconnect evaluate', await page.evaluate('1 + 1'), 2)
    const tree2 = await page.locator('html').ariaSnapshotJSON({ mode: 'ai' })
    const frames2 = page.frames()
    const childFrame2 = frames2.find((f) => f.url().includes('/child'))
    check('reconnect still sees adopted OOPIF', !!childFrame2 && JSON.stringify(tree2).includes('跨域按钮'), frames2.map((f) => f.url()).join(' | '))
    check('reconnect missingFrameUrls empty', missingFrameUrls(electronFrameUrls(), rawFrameUrls()).length === 0, JSON.stringify(missingFrameUrls(electronFrameUrls(), rawFrameUrls())))
    const childRef2 = findRef(tree2, '跨域按钮', 'button')
    if (childRef2) {
      await page.locator(`aria-ref=${childRef2}`).click({ timeout: 6000 })
      // Unlike step 1's click this is the same document; count went 1 -> 2.
      eq('reconnect child-frame click lands', childFrame2 ? await childFrame2.evaluate(() => window.__ic || 0) : -1, 2)
    } else {
      check('reconnect child-frame ref present', false)
    }

    // ── 3. Heal channel: force the "blind" verdict and verify real GuestPage.reload() ──
    await page.evaluate('window.__healSentinel = 42')
    const realFrames = page.frames.bind(page)
    let hideChildOnce = true
    const blindWrapper = {
      frames: () => (hideChildOnce ? realFrames().filter((f) => !f.url().includes('/child')) : realFrames()),
      reload: (opts) => {
        hideChildOnce = false
        return page.reload(opts)
      },
    }
    const healed = await healOopifBlindPage(blindWrapper, electronFrameUrls())
    check('heal reloads a proven-blind page via GuestPage.reload()', healed === true)
    await sleep(700)
    const healedFrames = await waitFor(async () => {
      const fs = page.frames()
      return fs.some((f) => f.url().includes('/child')) ? fs : null
    }, 6000)
    check('after reload the child frame is visible again on the same raw connection', !!healedFrames, page.frames().map((f) => f.url()).join(' | '))
    check('reload kept the raw CDP connection alive', !page.hasClosedConnection())
    const tree3 = await page.locator('html').ariaSnapshotJSON({ mode: 'ai' })
    check('after reload snapshot again includes child content', JSON.stringify(tree3).includes('跨域按钮'), JSON.stringify(tree3).slice(0, 400))
    const childRef3 = findRef(tree3, '跨域按钮', 'button')
    const childFrame3 = page.frames().find((f) => f.url().includes('/child'))
    if (childRef3 && childFrame3) {
      await page.locator(`aria-ref=${childRef3}`).click({ timeout: 6000 })
      eq('after reload child-frame click lands in the fresh document', await childFrame3.evaluate(() => window.__ic || 0), 1)
    } else {
      check('after reload child ref + frame present', false, `ref=${childRef3} frame=${!!childFrame3}`)
    }

    // ── 4. Negative: no cross-origin frames -> heal does not reload ──
    await page.goto(`http://localhost:${port}/plain`, { waitUntil: 'load', timeout: 15000 })
    await page.evaluate('window.__keep = 42')
    const healedPlain = await healOopifBlindPage(page, electronFrameUrls())
    eq('plain page heal returns false', healedPlain, false)
    eq('plain page sentinel survives (no reload)', await page.evaluate('window.__keep'), 42)
  } catch (err) {
    failures++
    console.error('PROBE ERROR:', err && err.stack ? err.stack : err)
  } finally {
    try { pool?.close() } catch {}
    try { hostWin.destroy() } catch {}
    server.close()
    try { rmSync(tempHome, { recursive: true, force: true }) } catch {}
    console.log(`APPVIEW_OOPIF_PROBE checks=${checks - failures}/${checks} failures=${failures}`)
    if (failures === 0) console.log('PASS: webview + raw-CDP OOPIF adoption / heal / negative verified on real Electron')
    app.exit(failures ? 1 : 0)
  }
}).catch((err) => {
  console.error('FATAL', err && err.stack ? err.stack : err)
  try { rmSync(tempHome, { recursive: true, force: true }) } catch {}
  app.exit(2)
})
