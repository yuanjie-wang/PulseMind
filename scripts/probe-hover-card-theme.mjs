// ── Hover-card theme probe (2026-12-04) ──
// Real packaged `out/` build, real data clone, CDP. Hovers a sidebar
// conversation title and reads the tooltip card's computed colors in light and
// dark, proving the shared skin (components/common/hover-card.ts) follows
// html[data-theme] instead of antd's fixed `colorBgSpotlight` bubble.
//
// Usage: node scripts/probe-hover-card-theme.mjs
// Writes screenshots to .cache/hover-card-<mode>.png and prints one JSON line.
// The temp HOME is a clonefile of ~/.pulsemind (hooks/logs stripped so the
// login gate does not run) — the user's real data is never touched.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = process.cwd()
const home = mkdtempSync(join(tmpdir(), 'pm-hover-home-'))
const userData = mkdtempSync(join(tmpdir(), 'pm-hover-ud-'))
const data = join(home, '.pulsemind')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sh = (cmd) =>
  new Promise((res) => {
    spawn(cmd[0], cmd.slice(1), { stdio: 'ignore' }).on('exit', (c) => res(c ?? 1))
  })

await sh(['cp', '-cR', join(process.env.HOME, '.pulsemind'), data])
for (const junk of ['hooks', 'logs', 'tmp']) rmSync(join(data, junk), { recursive: true, force: true })
const settingsPath = join(data, 'settings.json')
const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
settings.theme = 'light'
writeFileSync(settingsPath, JSON.stringify(settings, null, 2))

const electron = join(REPO, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
const child = spawn(electron, [`--user-data-dir=${userData}`, REPO], {
  cwd: REPO,
  env: { ...process.env, HOME: home },
  stdio: ['ignore', 'pipe', 'pipe']
})
let logs = ''
const capture = (b) => {
  logs += b.toString()
}
child.stdout.on('data', capture)
child.stderr.on('data', capture)

let browser
try {
  const waitFor = async (fn, ms, what) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      try {
        const v = await fn()
        if (v) return v
      } catch {}
      await sleep(400)
    }
    throw new Error(`timeout: ${what}\n${logs.slice(-2000)}`)
  }

  // The requested --remote-debugging-port is ignored by this app; Chromium
  // prints the real one on stdout, so parse it.
  const port = await waitFor(() => {
    const m = logs.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
    return m ? Number(m[1]) : 0
  }, 90000, 'devtools listening')

  const { chromium } = await import('playwright-core')
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const ctx = browser.contexts()[0]
  const pick = () =>
    ctx.pages().find((p) => !p.isClosed() && !p.url().startsWith('devtools://') && !p.url().includes('/splash/'))
  await waitFor(pick, 60000, 'main window')
  const page = pick()
  await page.waitForSelector('[data-conv-row]', { timeout: 60000 })

  const measure = async () => {
    const row = page.locator('[data-conv-row]').first()
    // The list re-renders while data loads; retry the hover until the card opens.
    let opened = false
    for (let attempt = 0; attempt < 6 && !opened; attempt += 1) {
      await row.hover({ force: true }).catch(() => {})
      await row.locator('span').nth(1).hover({ force: true }).catch(() => {})
      opened = await page
        .waitForSelector('.ant-tooltip:not(.ant-tooltip-hidden) .ant-tooltip-container', { timeout: 3000 })
        .then(() => true)
        .catch(() => false)
      if (!opened) await sleep(700)
    }
    if (!opened) throw new Error('tooltip did not open')

    const out = await page.evaluate(() => {
      const root = document.querySelector('.ant-tooltip:not(.ant-tooltip-hidden)')
      const container = root.querySelector('.ant-tooltip-container')
      const arrow = root.querySelector('.ant-tooltip-arrow')
      const cs = getComputedStyle(container)
      const panel = root.querySelector('[data-pm-sidebar-info-panel]')
      return {
        theme: document.documentElement.dataset.theme,
        bg: cs.backgroundColor,
        color: cs.color,
        border: `${cs.borderTopColor} / ${cs.borderTopWidth}`,
        shadow: cs.boxShadow,
        arrow: arrow ? getComputedStyle(arrow, '::before').backgroundColor : null,
        arrowVar: root.style.getPropertyValue('--ant-tooltip-arrow-background-color'),
        panelText: panel ? (panel.textContent ?? '').replace(/\s+/g, ' ').slice(0, 80) : null
      }
    })
    await page.screenshot({ path: join(REPO, '.cache', `hover-card-${out.theme}.png`) })
    await page.mouse.move(5, 5)
    await sleep(400)
    return out
  }

  const light = await measure()
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark'
    localStorage.setItem('pm.theme', 'dark')
  })
  await sleep(600)
  const dark = await measure()
  console.log(JSON.stringify({ light, dark }, null, 2))
} finally {
  await browser?.close().catch(() => {})
  child.kill()
  rmSync(home, { recursive: true, force: true })
  rmSync(userData, { recursive: true, force: true })
}
