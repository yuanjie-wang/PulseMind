// ── App-view backend (A-M3, pane integration A-M5, webview pivot wave 2) ──
// Tabs are `<webview>` guests owned by the renderer's persistent tab host;
// main owns tab identity, navigation authority and the tab mirror. The guest
// attaches at about:blank through the wave-1 gate, reports its webContentsId
// back over IPC, and the backend then wires window-open routing, download
// routing, zoom re-stamping and (until wave 3 swaps in the raw-CDP adapter)
// a manual-browsing GuestPage handle. Playwright's connectOverCDP cannot see
// `type:"webview"` targets (spike §2), so the old CDP-only page lookup is
// retained solely for the reconnect heal sweep until wave 3 rewrites it.
//
// Persistence/reload contract: the tab record (url/title/origin/scopeId/
// ownerWindowId) lives here in main, NOT in the DOM. Renderer reload kills
// the guests; the fresh renderer asks for the manifest and recreates the
// elements; bindGuest() reattaches the same record and restores its URL on
// the persistent `persist:pane` session (login state untouched).

import { prefixedId } from '../../utils/id'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { app, session, type WebContents } from 'electron'
import type { Browser, BrowserContext, Page } from 'playwright-core'
import { readDevToolsPort } from '../cdp-port'
import { healOopifBlindPage } from '../oopif-heal'
import {
  routeWindowOpen,
  PANE_SESSION_PARTITION,
  type PaneGuestTab,
  type WindowOpenRoute,
} from '../../../shared/browser/pane'
import { WORKSPACE_DIR } from '../../storage'
import type { BackendAdapter, BackendTab } from './BackendAdapter'
import type { BackendDescriptor } from '../../../shared/browser-client/protocol'
import { GuestPage } from './GuestPage'

const MARKER_KEY = '__pulsemindAgentTab'

export type PaneTabOrigin = 'user' | 'agent'

/** How long the renderer tab host gets to create a `<webview>` and report its
 *  webContentsId before newTab() fails instead of hanging the tool call. */
const GUEST_ATTACH_TIMEOUT_MS = 15_000

/** How long the connectOverCDP session survives with no browser command.
 *  (Kept from the WebContentsView era: the idle policy is unchanged; wave 3
 *  replaces the Playwright connection with raw CDP.) */
const CDP_IDLE_DISCONNECT_MS = 90_000

interface DownloadMeta {
  origin: PaneTabOrigin
  scopeId: string
}

interface GuestRecord {
  tabId: string
  origin: PaneTabOrigin
  scopeId: string
  ownerWindowId?: number
  token: string
  guest: WebContents | null
  url: string
  title: string
  started: boolean
  attached: boolean
}

/** A live guest wrapper kept shaped like the old view handle for
 *  BrowserService's hot reads (only `webContents` is consumed once the DOM
 *  host owns layout). */
export interface AppViewGuestHandle {
  tabId: string
  webContents: WebContents
}

export class AppViewBackend implements BackendAdapter {
  private browser: Browser | null = null
  /** tabId → persistent mirror record (the source of truth for recovery). */
  private views = new Map<string, GuestRecord>()
  /** tabId → the MARKER token injected into that guest (wave-3 raw-CDP
   *  lookup will consume it; kept keyed as before). */
  private tokens = new Map<string, string>()
  private idleTimer: NodeJS.Timeout | null = null
  private downloadMeta = new WeakMap<WebContents, DownloadMeta>()
  private downloadsWired = false
  private wiredGuests = new WeakSet<WebContents>()
  private pendingBind = new Map<string, (ok: boolean) => void>()
  /** Tab URL/title changes → BrowserService re-broadcasts the pane state. */
  onTabActivity: ((tabId: string) => void) | null = null
  /** Ask the renderer host to create a `<webview>` for a newly minted tab. */
  onGuestNeeded: ((tab: PaneGuestTab) => void) | null = null
  /** Ask the renderer host to destroy a tab's `<webview>` when main closes it. */
  onGuestRemoved: ((tabId: string, ownerWindowId?: number) => void) | null = null
  /** Re-stamp the pane width/display zoom on the guest after navigation. */
  onGuestZoom: ((tabId: string, guest: WebContents) => void) | null = null
  /** window.open / target=_blank from a pane page (its setWindowOpenHandler
   *  below denies the native window): BrowserService turns the routed
   *  survivors into pane tabs of the opener's conversation. */
  onWindowOpen: ((openerTabId: string, route: WindowOpenRoute) => void) | null = null

  descriptor(): BackendDescriptor {
    return {
      id: 'app-view',
      type: 'app-view',
      capabilities: {
        browser: ['open', 'tabs', 'favorites', 'downloads', 'documentation', 'network', 'user'],
        tab: ['navigate', 'snapshot', 'readText', 'waitFor', 'screenshot', 'playwright', 'evaluate'],
      },
    }
  }

  rawBrowser(): Browser | null {
    return this.browser
  }

  contextOf(): BrowserContext | null {
    return null
  }

  async start(): Promise<void> {
    if (this.browser?.isConnected?.()) {
      this.armIdleDisconnect()
      return
    }
    const port = readDevToolsPort()
    if (!port) throw new Error('应用内嵌浏览器后端不可用：调试端口未就绪')
    const { chromium } = await import('playwright-core')
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    if (this.views.size > 0) await this.healAdoptedViews()
    this.armIdleDisconnect()
  }

  async stop(): Promise<void> {
    this.clearIdleDisconnect()
    for (const [tabId] of this.views) this.releaseRecord(tabId, false)
    this.views.clear()
    this.tokens.clear()
    if (this.browser) {
      try {
        this.browser.close()
      } catch {
        /* already gone */
      }
      this.browser = null
    }
  }

  /** Re-arm on every command path: start() is the lazy entry each backend
   *  method shares, so this is the keepalive. Fires → disconnectCdp(). */
  private armIdleDisconnect(): void {
    this.clearIdleDisconnect()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.disconnectCdp()
    }, CDP_IDLE_DISCONNECT_MS)
    this.idleTimer.unref?.()
  }

  private clearIdleDisconnect(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private disconnectCdp(): void {
    if (!this.browser) return
    try {
      this.browser.close()
    } catch {
      /* already gone */
    }
    this.browser = null
  }

  /** A live BackendTab for an EXISTING tab after the old handle died (reload
   *  / idle reconnect). The guest itself is the page handle now; the marker
   *  is re-injected best-effort. */
  async refreshTab(tabId: string): Promise<BackendTab> {
    const rec = this.views.get(tabId)
    const token = this.tokens.get(tabId)
    if (!rec || !token || !rec.guest || rec.guest.isDestroyed()) {
      throw new Error(`应用窗格中没有这个标签页：${tabId}`)
    }
    await rec.guest.executeJavaScript(`${MARKER_KEY} = ${JSON.stringify(token)}`, true).catch(() => {})
    const page = this.pageFor(rec)
    return {
      page: page as unknown as Page,
      close: async () => {
        this.releaseRecord(tabId)
      },
    }
  }

  async newTab(options: {
    url?: string
    tabId: string
    downloadsDir?: string
    origin?: PaneTabOrigin
    scopeId?: string
    ownerWindowId?: number
  }): Promise<BackendTab> {
    await this.start()
    const origin: PaneTabOrigin = options.origin ?? 'agent'
    const scopeId = options.scopeId ?? 'unscoped'
    const token = prefixedId('tok', 12)
    const rec: GuestRecord = {
      tabId: options.tabId,
      origin,
      scopeId,
      ...(options.ownerWindowId != null ? { ownerWindowId: options.ownerWindowId } : {}),
      token,
      guest: null,
      url: '',
      title: '',
      started: false,
      attached: false,
    }
    this.views.set(options.tabId, rec)
    this.tokens.set(options.tabId, token)
    this.wireDownloadRouting()
    if (!this.onGuestNeeded) {
      this.views.delete(options.tabId)
      this.tokens.delete(options.tabId)
      throw new Error('应用内嵌浏览器缺少标签宿主（renderer WebviewTabHost 未接线）')
    }
    const bound = new Promise<boolean>((resolve) => {
      this.pendingBind.set(options.tabId, resolve)
    })
    this.onGuestNeeded(this.guestTabOf(rec, true))
    let timeout: NodeJS.Timeout | null = null
    const timer = new Promise<boolean>((resolve) => {
      timeout = setTimeout(() => resolve(false), GUEST_ATTACH_TIMEOUT_MS)
      timeout.unref?.()
    })
    const ok = await Promise.race([bound, timer])
    if (timeout) clearTimeout(timeout)
    this.pendingBind.delete(options.tabId)
    if (!ok) {
      this.views.delete(options.tabId)
      this.tokens.delete(options.tabId)
      throw new Error('未能挂载应用内浏览器标签页：renderer 未在超时内创建 <webview>')
    }
    const page = this.pageFor(rec)
    if (options.url) await page.goto(options.url, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    return {
      page: page as unknown as Page,
      close: async () => {
        this.releaseRecord(options.tabId)
      },
    }
  }

  /** Renderer → main guest binding. Called after `will-attach-webview` let the
   *  element through and the renderer reported its webContentsId. Resolves the
   *  pending newTab() wait, or — for a reload recovery — restores the record's
   *  last URL on the fresh guest. */
  async bindGuest(tabId: string, guest: WebContents, ownerWindowId?: number): Promise<boolean> {
    const rec = this.views.get(tabId)
    if (!rec || !guest || guest.isDestroyed?.()) return false
    if (rec.guest && rec.guest !== guest && !rec.guest.isDestroyed?.()) {
      try {
        rec.guest.close()
      } catch {
        /* old guest already gone */
      }
    }
    rec.guest = guest
    if (ownerWindowId != null) rec.ownerWindowId = ownerWindowId
    this.downloadMeta.set(guest, { origin: rec.origin, scopeId: rec.scopeId })
    this.wireDownloadRouting()
    try {
      // Spike item 4: the webpreferences attribute restores timers but not
      // rAF; the main-process API restores both while the pane is folded or
      // behind another tab.
      guest.setBackgroundThrottling(false)
    } catch {
      /* stub/old electron */
    }
    this.setupGuest(rec, guest)
    try {
      this.onGuestZoom?.(rec.tabId, guest)
    } catch {
      /* service not wired yet */
    }
    // Same timing as the old newTab: token lands on the blank guest before
    // newTab() resolves (wave 3's raw-CDP lookup reads it; manual browsing
    // does not depend on it). Recovery re-binds inject it again on the fresh
    // guest.
    await guest.executeJavaScript(`${MARKER_KEY} = ${JSON.stringify(rec.token)}`, true).catch(() => {})
    if (rec.started) {
      // Renderer reload / guest crashed: recreate the last committed page.
      if (rec.url && rec.url !== 'about:blank') {
        void this.pageFor(rec).goto(rec.url, { timeout: 20_000 }).catch(() => {})
      }
      rec.attached = false
    } else {
      rec.started = true
      rec.attached = false
    }
    const pending = this.pendingBind.get(tabId)
    if (pending) {
      this.pendingBind.delete(tabId)
      pending(true)
    }
    return true
  }

  markGuestAttached(tabId: string): void {
    const rec = this.views.get(tabId)
    if (rec) rec.attached = true
  }

  /** The renderer's `<webview>` vanished (reload/navigate/crash). Keep the
   *  record: the manifest-driven rebuild binds a fresh guest to it. */
  handleGuestDestroyed(tabId: string, webContentsId?: number): void {
    const rec = this.views.get(tabId)
    if (!rec) return
    if (webContentsId != null && rec.guest && rec.guest.id !== webContentsId) return
    rec.guest = null
    rec.attached = false
  }

  viewOf(tabId: string): AppViewGuestHandle | null {
    const rec = this.views.get(tabId)
    if (!rec || !rec.guest || rec.guest.isDestroyed()) return null
    return { tabId, webContents: rec.guest }
  }

  guestOf(tabId: string): WebContents | null {
    return this.viewOf(tabId)?.webContents ?? null
  }

  /** Metadata mirror for the pane UI while a guest is intentionally absent
   *  (reload window) or for reload recovery. */
  tabMeta(tabId: string): { url: string; title: string; origin: PaneTabOrigin; scopeId: string; ownerWindowId?: number } | null {
    const rec = this.views.get(tabId)
    if (!rec) return null
    if (rec.guest && !rec.guest.isDestroyed()) {
      try {
        rec.url = rec.guest.getURL()
        rec.title = rec.guest.getTitle()
      } catch {
        /* mid-destroy */
      }
    }
    return {
      url: rec.url,
      title: rec.title,
      origin: rec.origin,
      scopeId: rec.scopeId,
      ...(rec.ownerWindowId != null ? { ownerWindowId: rec.ownerWindowId } : {}),
    }
  }

  listGuestTabs(ownerWindowId?: number): PaneGuestTab[] {
    const out: PaneGuestTab[] = []
    for (const rec of this.views.values()) {
      if (ownerWindowId != null && rec.ownerWindowId !== ownerWindowId) continue
      const meta = this.tabMeta(rec.tabId)
      out.push(this.guestTabOf(rec, false, meta?.url, meta?.title))
    }
    return out
  }

  setOwner(tabId: string, windowId: number): void {
    const rec = this.views.get(tabId)
    if (rec) rec.ownerWindowId = windowId
  }

  forEachGuest(cb: (tabId: string, guest: WebContents) => void): void {
    for (const [tabId, rec] of this.views) {
      if (rec.guest && !rec.guest.isDestroyed()) cb(tabId, rec.guest)
    }
  }

  async userOpenTabs(): Promise<Array<{ id: string; url: string; title: string }>> {
    return [...this.views.keys()].map((id) => {
      const meta = this.tabMeta(id)
      return { id, url: meta?.url ?? '', title: meta?.title ?? '' }
    })
  }

  async claimTab(tabId: string): Promise<void> {
    if (!this.views.has(tabId)) throw new Error(`应用窗格中没有这个标签页：${tabId}`)
  }

  /** ── internals ── */

  private guestTabOf(rec: GuestRecord, active: boolean, url?: string, title?: string): PaneGuestTab {
    const meta = this.tabMeta(rec.tabId)
    return {
      tabId: rec.tabId,
      url: url ?? meta?.url ?? rec.url,
      title: title ?? meta?.title ?? rec.title,
      origin: rec.origin,
      scopeId: rec.scopeId,
      ...(rec.ownerWindowId != null ? { ownerWindowId: rec.ownerWindowId } : {}),
      active,
    }
  }

  private pageFor(rec: GuestRecord): GuestPage {
    if (!rec.guest || rec.guest.isDestroyed()) {
      throw new Error(`标签页尚未挂载 <webview>：${rec.tabId}`)
    }
    return new GuestPage(rec.guest)
  }

  private releaseRecord(tabId: string, notifyRenderer = true): void {
    const rec = this.views.get(tabId)
    if (!rec) {
      this.tokens.delete(tabId)
      return
    }
    this.views.delete(tabId)
    this.tokens.delete(tabId)
    const pending = this.pendingBind.get(tabId)
    if (pending) {
      this.pendingBind.delete(tabId)
      pending(false)
    }
    const guest = rec.guest
    rec.guest = null
    if (notifyRenderer) this.onGuestRemoved?.(tabId, rec.ownerWindowId)
    if (guest && !guest.isDestroyed?.()) {
      try {
        guest.close()
      } catch {
        /* already gone */
      }
    }
  }

  private setupGuest(rec: GuestRecord, guest: WebContents): void {
    if (this.wiredGuests.has(guest)) return
    this.wiredGuests.add(guest)
    const syncMeta = (): void => {
      try {
        rec.url = guest.getURL()
        rec.title = guest.getTitle()
      } catch {
        /* mid-destroy */
      }
    }
    const notify = (): void => {
      syncMeta()
      this.onTabActivity?.(rec.tabId)
    }
    guest.on('did-navigate', () => {
      notify()
      // Chromium applies the destination host's own persisted zoom at commit;
      // the pane's display zoom must ride again or the new page renders at
      // the previous host's scale until the next layout change. Moved off the
      // dock in wave 2: the guest webContents is the only surface now.
      void guest.executeJavaScript(`${MARKER_KEY} = ${JSON.stringify(rec.token)}`, true).catch(() => {})
      this.onGuestZoom?.(rec.tabId, guest)
    })
    guest.on('did-navigate-in-page', notify)
    guest.on('page-title-updated', notify)
    // Only the main-process handler is wired for popups (spike §10: Electron
    // 33 webview guests no longer dispatch DOM new-window). allowpopups is
    // explicit on the element; the wave-1 gate installed a default-deny
    // handler at creation, replaced here once the guest is bound.
    guest.setWindowOpenHandler((details) => {
      const route = routeWindowOpen(details.url, details.disposition, details.postBody, details.referrer?.url)
      if (route.action !== 'ignore') this.onWindowOpen?.(rec.tabId, route)
      return { action: 'deny' }
    })
  }

  /** Every page across all CDP contexts — retained for the reconnect heal
   *  sweep until wave 3's raw-CDP rewrite. */
  private allPages(): Page[] {
    return this.browser?.contexts().flatMap((context) => context.pages()) ?? []
  }

  private async findPageByToken(token: string) {
    if ((this.browser?.contexts().length ?? 0) === 0) throw new Error('CDP 连接没有可用的浏览器上下文')
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      for (const page of this.allPages()) {
        try {
          const marker = await page.evaluate(`window[${JSON.stringify(MARKER_KEY)}]`)
          if (marker === token) return page
        } catch {
          /* not ours, or not ready */
        }
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error(`未能通过 CDP 定位到新标签页（app=${app.isPackaged ? 'packaged' : 'dev'}）`)
  }

  /** Reconnect healing (legacy CDP sweep): guest targets are invisible to
   *  Playwright connectOverCDP, so no candidate matches and the sweep skips
   *  harmlessly; wave 3 rewrites this against independent iframe targets. */
  private async healAdoptedViews(): Promise<void> {
    if ((this.browser?.contexts().length ?? 0) === 0) return
    for (const [, rec] of this.views) {
      const wc = rec.guest
      if (!wc || wc.isDestroyed()) continue
      try {
        const tag = `heal_${Math.random().toString(36).slice(2)}`
        await wc.executeJavaScript(`window.__pmHealTag = ${JSON.stringify(tag)}`, true)
        let page: Page | null = null
        for (const candidate of this.allPages()) {
          const seen = await candidate.evaluate('window.__pmHealTag').catch(() => undefined)
          if (seen === tag) {
            page = candidate
            break
          }
        }
        void wc.executeJavaScript('delete window.__pmHealTag', true).catch(() => {})
        if (!page) continue
        const frameUrls = wc.mainFrame.frames.map((f) => f.url)
        const reloaded = await healOopifBlindPage(page, frameUrls)
        if (reloaded) {
          console.warn(
            '[browser] app-view 重连修复：标签页的跨域 iframe 对新 CDP 连接不可见，已重载页面恢复控制:',
            wc.getURL(),
          )
        }
      } catch (err) {
        console.warn('[browser] app-view reconnect heal skipped a tab:', err instanceof Error ? err.message : err)
      }
    }
  }

  /** One session-level will-download handler routes every pane download by
   *  the owning tab's origin: user → ~/Downloads, agent → the conversation
   *  workspace. Tolerates early downloads before any token injection: the
   *  webContents association is recorded at guest bind time, with a mirror
   *  scan as a backstop (spike §7 locates by wcId, not executeJavaScript). */
  private wireDownloadRouting(): void {
    if (this.downloadsWired) return
    this.downloadsWired = true
    session.fromPartition(PANE_SESSION_PARTITION).on('will-download', (_event, item, webContents) => {
      const meta = webContents
        ? (this.downloadMeta.get(webContents) ?? this.findDownloadMetaByWebContents(webContents))
        : undefined
      if (!meta) return
      const dir = meta.origin === 'agent' ? join(WORKSPACE_DIR, 'downloads', meta.scopeId) : app.getPath('downloads')
      try {
        mkdirSync(dir, { recursive: true })
      } catch {
        /* exists */
      }
      let name = item.getFilename() || `download_${Date.now()}`
      if (existsSync(join(dir, name))) name = `${Date.now()}_${name}`
      item.setSavePath(join(dir, name))
    })
  }

  private findDownloadMetaByWebContents(webContents: WebContents): DownloadMeta | undefined {
    for (const rec of this.views.values()) {
      if (rec.guest === webContents) return { origin: rec.origin, scopeId: rec.scopeId }
    }
    return undefined
  }
}
