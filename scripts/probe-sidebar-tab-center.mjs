/**
 * Sidebar 对话/项目 pill-tab vertical-center probe (real Chromium).
 *
 * The history switcher's two labels sat 1px low inside their pill on Windows
 * (user report 2026-09-21). The mechanism is font-shaped and therefore not
 * reproducible here: antd's Button centers the label's *line box*
 * (inline-flex + align-items:center, no line-height of its own), and where the
 * glyphs sit inside that box is decided by the font's ascent/descent
 * asymmetry — PingFang on macOS reads centered, Microsoft YaHei parks CJK
 * faces low, and DirectWrite's baseline snapping at fractional DPRs rounds
 * that to a visible device pixel. The fix is a 1px lift applied ONLY on
 * Windows, keyed off the data-platform attribute index.html stamps before
 * React mounts — the same hook that disables backdrop-filter there.
 *
 * What a mac-side harness CAN measure, and what this probe therefore asserts:
 *
 *   - the selector's dependency: antd wraps string children in exactly one
 *     direct <span> per button (spaceChildren), so `.sidebar-list-tab > span`
 *     reaches the label on both tabs;
 *   - inertness off-Windows: without `data-platform='win32'` the labels carry
 *     no offset — the macOS rendering is untouched by the rule;
 *   - the flip: with the attribute set, both labels read position:relative /
 *     top:-1px and their rects sit exactly 1px above the button's center;
 *   - the pill does not move: button and track rects are identical before and
 *     after — the correction lifts the label inside the pill, never the pill.
 *   - the segmented thumb (2026-12-03 iOS-style rework): it is decorative
 *     (aria-hidden, pointer-events:none), its box coincides with the active
 *     cell on all four edges, translateX(100%) lands it on the second cell, it
 *     is painted from --pm-seg-thumb / --pm-seg-thumb-ring (not a literal, and
 *     not the transparent fallback of a missing var), light and dark resolve to
 *     different values, and the 0.2s slide is suppressed under reduced motion.
 *
 * Non-vacuity is the flip itself: delete the rule and the win32 checks fail
 * on computed styles before the geometry ones run; drop the thumb's tokens and
 * the background checks resolve to transparent in both themes.
 *
 * Usage: node scripts/probe-sidebar-tab-center.mjs [--headed]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = join(mkdtempSync(join(tmpdir(), 'pm-tab-center-probe-')), 'harness.js')
const SHOTS = join(tmpdir(), 'pm-tab-center-shots')

const HARNESS = `
import { createRoot } from 'react-dom/client'
import { ConfigProvider } from 'antd'
import { TranslationProvider } from './src/renderer/src/i18n/useTranslation'
import { SettingsProvider } from './src/renderer/src/hooks/SettingsContext'
import AppLayout from './src/renderer/src/components/layout/AppLayout'
import { buildAntdTheme } from './src/renderer/src/theme/tokens'
import { installThemeVars, applyThemeAttr } from './src/renderer/src/theme/dom'

installThemeVars()
applyThemeAttr('light')

let root = null
const mount = (node) => {
  if (root) root.unmount()
  root = createRoot(document.getElementById('root'))
  root.render(
    <ConfigProvider theme={buildAntdTheme('light')}>
      <SettingsProvider>
        <TranslationProvider initialLocale="zh">{node}</TranslationProvider>
      </SettingsProvider>
    </ConfigProvider>
  )
}

window.__mountLayout = () => {
  mount(
    <AppLayout
      conversations={[]}
      activeConversationKey=""
      totalSessions={0}
      autoCleanup={true}
      onCreateNew={() => {}}
      onDeleteConversation={() => {}}
      onRenameConversation={() => {}}
      onSelectConversation={() => {}}
      onTogglePinConversation={() => {}}
    />
  )
  return true
}
window.__ready = true
window.__setTheme = (mode) => {
  applyThemeAttr(mode)
  return document.documentElement.dataset.theme
}
`

await build({
  stdin: { contents: HARNESS, resolveDir: process.cwd(), loader: 'tsx', sourcefile: 'harness.tsx' },
  bundle: true, format: 'iife', platform: 'browser', target: 'chrome114',
  outfile: OUT, tsconfig: 'tsconfig.web.json', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"', __APP_VERSION__: '"0.0.0-probe"' },
  loader: { '.css': 'text', '.png': 'dataurl', '.svg': 'dataurl', '.ttf': 'text', '.woff': 'text', '.woff2': 'text' },
})

const results = []
function check(name, pass, detail) {
  results.push({ name, pass })
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
const PAGE = '<!doctype html><html><body style="margin:0"><div id="root"></div></body></html>'
// index.html's boot order: the electronAPI stub first (AppLayout reads it at
// module scope), then the platform stamp — the '' a mac writes, which is what
// keeps the win32-scoped rule inert below.
const stub = (storage = '') => `window.electronAPI = new Proxy({}, { get: (_t, key) =>
    key === 'getWindowControls' ? () => ({ side: 'left', inset: 70 })
      : key === 'getPlatformInfo' ? () => Promise.resolve({ platform: 'darwin' })
      : key === 'getSettings' ? () => Promise.resolve({
          activeProfileId: '', profiles: [], theme: 'light', myName: '', soul: '', yourName: '',
          workspaceDir: '', autoCleanup: true, locale: 'zh',
        })
      : /[Ll]ist$/.test(key) ? () => Promise.resolve([])
      : /^on[A-Z]/.test(key) ? () => () => {}
      : () => Promise.resolve(undefined) })
  ${storage}
  document.documentElement.dataset.platform = ''`

/** Boots a fresh page and mounts AppLayout; the width preference must be in
 *  localStorage BEFORE the harness script loads, because zustand persist
 *  hydrates at module import. */
async function bootHarness(viewport, storage = '') {
  const p = await browser.newPage({ viewport })
  p.on('pageerror', (err) => console.log('  [page error]', err.message))
  await p.route('http://pm-probe.local/**', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }))
  await p.goto('http://pm-probe.local/')
  await p.addScriptTag({ content: stub(storage) })
  await p.addScriptTag({ path: OUT })
  await p.waitForFunction(() => window.__ready)
  await p.evaluate(() => window.__mountLayout())
  await p.waitForSelector('.sidebar-list-tab')
  return p
}

const page = await bootHarness({ width: 1200, height: 760 })
const WIDTH_STORAGE = (w) => `try { localStorage.setItem('pulsemind-sidebar', JSON.stringify({ state: { width: ${w} }, version: 0 })) } catch (e) {}`

/* ── Off-Windows: the rule is inert ─────────────────────────────────────── */

const defaultState = await page.evaluate(() => {
  const buttons = [...document.querySelectorAll('.sidebar-list-tab')]
  const snap = (btn) => {
    const span = btn.querySelector(':scope > span')
    const b = btn.getBoundingClientRect()
    const s = span.getBoundingClientRect()
    const cs = getComputedStyle(span)
    return {
      spans: btn.querySelectorAll(':scope > span').length,
      position: cs.position,
      top: cs.top,
      centerDelta: (s.top + s.height / 2) - (b.top + b.height / 2),
      button: { top: b.top, height: b.height },
    }
  }
  return {
    labels: buttons.map((b) => b.textContent),
    tabs: buttons.map(snap),
    track: (() => { const t = document.querySelector('.sidebar-list-track').getBoundingClientRect(); return { top: t.top, height: t.height } })(),
  }
})
check('both tabs render, one label span each', defaultState.labels.join('/') === '对话/项目' && defaultState.tabs.every((t) => t.spans === 1),
  `${defaultState.labels.join('/')} — spans ${defaultState.tabs.map((t) => t.spans).join(',')}`)
check('off-Windows the labels carry no offset', defaultState.tabs.every((t) => t.position === 'static' && t.top === 'auto'),
  defaultState.tabs.map((t) => `${t.position}/${t.top}`).join(' · '))
check('off-Windows flex centering reads centered', defaultState.tabs.every((t) => Math.abs(t.centerDelta) <= 0.5),
  `label-vs-pill center Δ ${defaultState.tabs.map((t) => t.centerDelta.toFixed(2)).join(' / ')} px`)

/* ── The segmented thumb (iOS-style track, 2026-12-03) ──────────────────────
 *
 * The thumb is a decorative absolutely-positioned span; the buttons sit above
 * it (z-index 1) and paint only ink. Everything below is geometry + token
 * resolution: does the thumb cover exactly the active cell, does it slide to
 * the second cell, and is it painted from the palette rather than a literal?
 */

/** Resolves a palette token on a throwaway element so the thumb's computed
 *  value can be compared against the token, not a hard-coded literal. */
const thumbSnapshot = () => page.evaluate(() => {
  const thumb = document.querySelector('.sidebar-list-thumb')
  const track = document.querySelector('.sidebar-list-track')
  const tabs = [...document.querySelectorAll('.sidebar-list-tab')]
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
  const token = (prop, cssProp, value) => {
    const probe = document.createElement('div')
    probe.style.cssText = `position:absolute;visibility:hidden;${cssProp}:${value}`
    document.body.appendChild(probe)
    const v = getComputedStyle(probe)[prop]
    probe.remove()
    return v
  }
  const cs = getComputedStyle(thumb)
  return {
    decorative: thumb.getAttribute('aria-hidden') === 'true' && cs.pointerEvents === 'none',
    firstChild: track.firstElementChild === thumb,
    active: track.dataset.active,
    thumb: box(thumb),
    tabs: tabs.map(box),
    background: cs.backgroundColor,
    tokenBackground: token('backgroundColor', 'background', 'var(--pm-seg-thumb)'),
    ringToken: token('color', 'color', 'var(--pm-seg-thumb-ring)'),
    bodyColor: getComputedStyle(document.body).color,
    boxShadow: cs.boxShadow,
    transitionProperty: cs.transitionProperty,
    transitionDuration: cs.transitionDuration,
  }
})

/** Largest edge distance between the thumb and a cell: 0 means they coincide. */
const edgeGap = (a, b) => Math.max(
  Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.right - b.right), Math.abs(a.bottom - b.bottom),
)
const fmtGap = (a, b) => `${edgeGap(a, b).toFixed(2)}px`

const lightThumb = await thumbSnapshot()
check('the thumb is decorative and leads the track', lightThumb.decorative && lightThumb.firstChild,
  `aria-hidden + pointer-events:none = ${lightThumb.decorative}, first child = ${lightThumb.firstChild}`)
check('chats: the thumb covers the active cell on every edge',
  lightThumb.active === 'chats' && edgeGap(lightThumb.thumb, lightThumb.tabs[0]) <= 1,
  `active=${lightThumb.active} max edge gap ${fmtGap(lightThumb.thumb, lightThumb.tabs[0])}`)
check('the thumb paints from --pm-seg-thumb, not a literal or a missing-var fallback',
  lightThumb.background === lightThumb.tokenBackground && lightThumb.background !== 'rgba(0, 0, 0, 0)',
  `computed ${lightThumb.background} vs token ${lightThumb.tokenBackground}`)
check('the hairline ring resolves --pm-seg-thumb-ring inside the box-shadow',
  lightThumb.ringToken !== lightThumb.bodyColor && lightThumb.boxShadow.includes(lightThumb.ringToken),
  `ring ${lightThumb.ringToken} in "${lightThumb.boxShadow.slice(0, 90)}"`)
check('the slide transition is declared on transform',
  lightThumb.transitionProperty.includes('transform') && lightThumb.transitionDuration === '0.2s',
  `${lightThumb.transitionProperty} / ${lightThumb.transitionDuration}`)

/* Reduced motion turns the slide off; measuring the projects cell under it is
 * also the deterministic moment — no mid-transition rects. */
await page.emulateMedia({ reducedMotion: 'reduce' })
const reducedThumb = await thumbSnapshot()
check('prefers-reduced-motion drops the slide', reducedThumb.transitionDuration === '0s',
  `transition-duration ${reducedThumb.transitionDuration}`)

await page.locator('.sidebar-list-tab').nth(1).click()
await page.waitForFunction(() => document.querySelector('.sidebar-list-track')?.dataset.active === 'projects')
const projectsThumb = await thumbSnapshot()
check('projects: translateX(100%) lands the thumb on the second cell',
  projectsThumb.active === 'projects' && edgeGap(projectsThumb.thumb, projectsThumb.tabs[1]) <= 1,
  `active=${projectsThumb.active} max edge gap ${fmtGap(projectsThumb.thumb, projectsThumb.tabs[1])}`)

await page.emulateMedia({ reducedMotion: 'no-preference' })
await page.locator('.sidebar-list-tab').nth(0).click()
await page.waitForFunction(() => document.querySelector('.sidebar-list-track')?.dataset.active === 'chats')

const darkThumb = await page.evaluate(() => window.__setTheme('dark')).then(() => thumbSnapshot())
check('dark resolves a different thumb from the same token',
  darkThumb.background === darkThumb.tokenBackground &&
    darkThumb.background !== 'rgba(0, 0, 0, 0)' &&
    darkThumb.background !== lightThumb.background,
  `light ${lightThumb.background} → dark ${darkThumb.background}`)
await page.evaluate(() => window.__setTheme('light'))

/* ── Durable visual: the track with breathing room, both halves, both themes.
 * Reduced motion freezes the thumb so every shot is a settled layout, not a
 * frame of the slide. */

await page.emulateMedia({ reducedMotion: 'reduce' })
const trackClip = () =>
  page.evaluate(() => {
    const r = document.querySelector('.sidebar-list-track').getBoundingClientRect()
    return { x: Math.floor(r.x - 40), y: Math.floor(r.y - 24), width: Math.ceil(r.width + 80), height: Math.ceil(r.height + 48) }
  })
const shotTrack = async (name) => {
  await page.screenshot({ path: join(SHOTS, name), clip: await trackClip() })
}
await shotTrack('light-chats.png')
await page.locator('.sidebar-list-tab').nth(1).click()
await page.waitForFunction(() => document.querySelector('.sidebar-list-track')?.dataset.active === 'projects')
await shotTrack('light-projects.png')
await page.evaluate(() => window.__setTheme('dark'))
await shotTrack('dark-projects.png')
await page.locator('.sidebar-list-tab').nth(0).click()
await page.waitForFunction(() => document.querySelector('.sidebar-list-track')?.dataset.active === 'chats')
await shotTrack('dark-chats.png')
await page.evaluate(() => window.__setTheme('light'))
await page.emulateMedia({ reducedMotion: 'no-preference' })

/* ── Windows: the 1px lift ──────────────────────────────────────────────── */

await page.evaluate(() => { document.documentElement.dataset.platform = 'win32' })

const winState = await page.evaluate(() => {
  const buttons = [...document.querySelectorAll('.sidebar-list-tab')]
  const snap = (btn) => {
    const span = btn.querySelector(':scope > span')
    const b = btn.getBoundingClientRect()
    const s = span.getBoundingClientRect()
    const cs = getComputedStyle(span)
    return {
      position: cs.position,
      top: cs.top,
      centerDelta: (s.top + s.height / 2) - (b.top + b.height / 2),
      button: { top: b.top, height: b.height },
    }
  }
  return {
    tabs: buttons.map(snap),
    track: (() => { const t = document.querySelector('.sidebar-list-track').getBoundingClientRect(); return { top: t.top, height: t.height } })(),
  }
})
check('win32 lifts the labels: relative, top -1px', winState.tabs.every((t) => t.position === 'relative' && t.top === '-1px'),
  winState.tabs.map((t) => `${t.position}/${t.top}`).join(' · '))
check('win32 label centers sit 1px above the pill center', winState.tabs.every((t) => Math.abs(t.centerDelta + 1) <= 0.25),
  `Δ ${winState.tabs.map((t) => t.centerDelta.toFixed(2)).join(' / ')} px (want −1.00)`)
check('the pill and the track do not move',
  winState.tabs.every((t, i) => t.button.top === defaultState.tabs[i].button.top && t.button.height === defaultState.tabs[i].button.height) &&
    winState.track.top === defaultState.track.top && winState.track.height === defaultState.track.height,
  `button ${defaultState.tabs[0].button.top}/${defaultState.tabs[0].button.height} → ${winState.tabs[0].button.top}/${winState.tabs[0].button.height}, track ${defaultState.track.height} → ${winState.track.height}`)

await page.locator('.sidebar-list-track').screenshot({ path: join(SHOTS, 'win32-lift.png') })

/* ── The 220px floor: the equal-column track gives way, the row cannot ───── */

const narrow = await bootHarness({ width: 900, height: 700 }, WIDTH_STORAGE(220))
const narrowState = await narrow.evaluate(() => {
  const track = document.querySelector('.sidebar-list-track')
  const row = track.parentElement
  const buttons = [...document.querySelectorAll('.sidebar-list-tab')]
  const thumb = document.querySelector('.sidebar-list-thumb')
  const r = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom } }
  return {
    sider: document.querySelector('.ant-layout-sider')?.getBoundingClientRect().width,
    row: { client: row.clientWidth, scroll: row.scrollWidth, right: row.getBoundingClientRect().right },
    actions: r(track.parentElement.lastElementChild),
    thumb: r(thumb),
    tabs: buttons.map(r),
    labels: buttons.map((btn) => btn.querySelector(':scope > span')),
    labelInk: buttons.map((btn) => {
      const span = btn.querySelector(':scope > span')
      const s = span.getBoundingClientRect()
      return { inside: s.left >= btn.getBoundingClientRect().left - 0.5 && s.right <= btn.getBoundingClientRect().right + 0.5, clipped: span.scrollWidth > span.clientWidth + 1 }
    }),
  }
})
check('the sidebar honours the 220px floor', Math.round(narrowState.sider) === 220, `sider ${narrowState.sider}px`)
check('at 220px the switcher row does not overflow',
  narrowState.row.scroll <= narrowState.row.client + 1 && narrowState.actions.right <= narrowState.row.right + 1,
  `row scroll ${narrowState.row.scroll} vs client ${narrowState.row.client}, actions right ${narrowState.actions.right.toFixed(1)} vs row ${narrowState.row.right.toFixed(1)}`)
check('at 220px labels stay inside their cells and the thumb still matches the active one',
  narrowState.labelInk.every((l) => l.inside) && edgeGap(narrowState.thumb, narrowState.tabs[0]) <= 1,
  `ink inside ${narrowState.labelInk.map((l) => l.inside).join('/')}, clipped ${narrowState.labelInk.map((l) => l.clipped).join('/')}, thumb gap ${fmtGap(narrowState.thumb, narrowState.tabs[0])}`)
await narrow.locator('.sidebar-list-track').screenshot({ path: join(SHOTS, 'narrow-220.png') })

await browser.close()

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} checks pass${failed.length ? ` — ${failed.length} FAILED` : ''}`)
process.exit(failed.length ? 1 : 0)
