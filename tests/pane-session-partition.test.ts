// The in-app browser pane must ride its OWN persistent session
// (PANE_SESSION_PARTITION = 'persist:pane'), never defaultSession.
//
// Why (2026-10-06, 「整体界面被缩放」): the dock stamps every pane page at
// zoomForWidth(width) ≈ 0.33× via webContents.setZoomFactor, and Chromium
// persists that per HOST NAME (scheme and port ignored). While the pane
// shared the default session with the main window, a pane visit to
// localhost:8899 stamped host "localhost" at 0.33× and the dev renderer at
// localhost:5173 loaded at a third of its size — surviving restarts, since
// the stamp lands in Preferences per_host_zoom_levels.
//
// vitest cannot run Electron (no app/session), so this scan owns the wiring:
// a revert of the partition, a download handler left on defaultSession, or a
// CDP page search pinned to contexts()[0] (pane pages now live in another
// context) fails here.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const pane = readFileSync(join(ROOT, 'src/shared/browser/pane.ts'), 'utf-8')
const backend = readFileSync(join(ROOT, 'src/main/browser/backends/AppViewBackend.ts'), 'utf-8')
const hookBrowser = readFileSync(join(ROOT, 'src/main/hook-browser.ts'), 'utf-8')
const host = readFileSync(join(ROOT, 'src/renderer/src/components/browser/WebviewTabHost.tsx'), 'utf-8')
const gate = readFileSync(join(ROOT, 'src/main/browser/webview-gate.ts'), 'utf-8')
const service = readFileSync(join(ROOT, 'src/main/browser/BrowserService.ts'), 'utf-8')

describe('pane tabs ride an isolated persistent session', () => {
  it('the partition constant exists and is persistent (persist: prefix)', () => {
    const m = pane.match(/export const PANE_SESSION_PARTITION = '([^']+)'/)
    expect(m).toBeTruthy()
    expect(m![1].startsWith('persist:')).toBe(true)
  })

  it('every pane guest rides the pane partition (imperative webview + attach gate)', () => {
    // Wave 2: the tab surface is a DOM <webview>, created imperatively once
    // with src=about:blank + partition=persist:pane. The main-process gate
    // rejects any other partition, so neither side can silently drift.
    expect(host).toContain("document.createElement('webview')")
    expect(host).toContain("el.setAttribute('src', 'about:blank')")
    expect(host).toContain("el.setAttribute('partition', PANE_SESSION_PARTITION)")
    expect(host).toContain("el.setAttribute('allowpopups', '')")
    expect(host).toContain("el.setAttribute('webpreferences', 'backgroundThrottling=false')")
    // React never renders <webview> JSX / diffs its attributes (setting src or
    // partition after attach resets the guest).
    const hostCode = host.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(hostCode).not.toMatch(/<webview[\s>]/)
    // The old native WebContentsView construction is gone from the backend.
    expect(backend).not.toContain('new WebContentsView')
    expect(gate).toContain('params.partition !== PANE_SESSION_PARTITION')
  })

  it('the pane canvas stays the ruled #F4F4F5 (DOM pane body behind transparent host)', () => {
    // 用户裁定 2026-12-16「给个背景色」（同日由 #F2F2F2 修订为 #F4F4F5）：
    // webview pivot 后没有原生 WebContentsView 画布；BrowserPaneChrome 的
    // --pm-pane-body 垫在透明 WebviewTabHost 之下，guest 挂载/首绘前露出的
    // 仍是裁定底色（值在 palette，两主题各一份）。
    const chrome = readFileSync(join(ROOT, 'src/renderer/src/components/browser/BrowserPaneChrome.tsx'), 'utf-8')
    const palette = readFileSync(join(ROOT, 'src/renderer/src/theme/palette.ts'), 'utf-8')
    expect(chrome).toContain("background: 'var(--pm-pane-body)'")
    expect(palette).toMatch(/'--pm-pane-body': '#f4f4f5'/)
    expect(host).toContain("style.background = 'transparent'")
    expect(host).toContain("background: 'transparent'")
  })

  it('download routing rides the pane session, not defaultSession', () => {
    expect(backend).toContain("session.fromPartition(PANE_SESSION_PARTITION).on('will-download'")
    expect(backend).not.toContain("session.defaultSession.on('will-download'")
  })

  it('CDP page matching rides the raw-CDP target pool — no Playwright contexts pin', () => {
    // Wave 3: pane webviews are type:"webview" targets invisible to
    // connectOverCDP; matching goes through the raw pool + marker token
    // instead of whatever order Playwright reports contexts in.
    expect(backend).not.toContain('contexts()[0]')
    expect(backend).not.toContain('chromium.connectOverCDP')
    expect(backend).toContain('new RawCdpBrowser(port)')
    expect(backend).toContain('private async findPageByToken')
    expect(backend).toContain('connectionForGuest(guest, rec.token, MARKER_KEY)')
  })

  it('guest did-navigate restamps the width zoom (moved off the retired dock)', () => {
    // Wave 2: each guest webContents re-stamps its zoom on did-navigate — the
    // dock's restampZoom is no longer called by the backend.
    expect(backend).toMatch(/on\('did-navigate', \(\) => \{[\s\S]*?this\.onGuestZoom\?\.\(rec\.tabId, guest\)/)
    expect(backend).not.toContain('appViewDock.restampZoom')
    expect(service).toContain('private handleGuestDidNavigate(tabId: string, guest: WebContents)')
    expect(service).toMatch(/guest\.setZoomFactor\(this\.guestZoomFor\(tab\)\)/)
    expect(service).toContain('appView.onGuestZoom = (tabId, guest) => this.handleGuestDidNavigate(tabId, guest)')
  })

  it('non-vacuity + the hook login window stays on the default session on purpose', () => {
    // The scans must read the real wiring, not vacuously pass.
    expect(backend).toContain("session.fromPartition(PANE_SESSION_PARTITION).on('will-download'")
    expect(backend).toContain("from '../../../shared/browser/pane'")
    // The login window deliberately shares the app session (hook flow polls
    // the server the user just logged into) — it must NOT pick up the pane
    // partition.
    expect(hookBrowser).not.toContain('PANE_SESSION_PARTITION')
  })
})
