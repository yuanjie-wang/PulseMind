// PLAN-webview-pivot wave 2: main-process guest lifecycle + GuestPage adapter
// + shared slot geometry + BrowserService handshake/ownership/popup wiring.
//
// vitest runs without Electron's runtime, but AppViewBackend and GuestPage only
// need a WebContents-shaped object (EventEmitter + a handful of methods) and
// the repo's electron stub now provides `session.fromPartition` + app.getPath.
// Real backend/service instances are driven end-to-end against a FakeGuest so
// the handshake, token timing, early download routing, zoom restamp, reload
// recovery and popup inheritance are behaviour assertions, not source scans.

import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow, WebContents } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-webview-wave2-'))

const {
  emitStubSessionEvent,
  registerStubWebContents,
  resetStubSessions,
  resetStubWebContents,
} = await import('./stubs/electron')
const { AppViewBackend } = await import('../src/main/browser/backends/AppViewBackend')
const { GuestPage, isGuestPage } = await import('../src/main/browser/backends/GuestPage')
const { BrowserService } = await import('../src/main/browser/BrowserService')
const { WORKSPACE_DIR } = await import('../src/main/storage')
const {
  PANE_SESSION_PARTITION,
  webviewSlotGeometry,
  paneDisplayGeometry,
  PANE_BORDER_WIDTH,
} = await import('../src/shared/browser/pane')

const flush = async (n = 8): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

const waitUntil = async (cond: () => boolean, tries = 80): Promise<void> => {
  for (let i = 0; i < tries; i++) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 0))
  }
  throw new Error('waitUntil timed out')
}

interface FakeGuestOptions {
  id?: number
  url?: string
  title?: string
  deferJs?: boolean
}

class FakeGuest extends EventEmitter {
  id: number
  url: string
  title: string
  destroyed = false
  jsCalls: string[] = []
  loadCalls: Array<{ url: string; options?: Record<string, unknown> }> = []
  bgCalls: boolean[] = []
  zoomCalls: number[] = []
  reloads = 0
  windowOpenHandler: ((details: Record<string, unknown>) => unknown) | null = null
  hostWebContents: unknown
  type = 'webview'
  canGoBack = false
  canGoForward = false
  historyOps: string[] = []
  isLoadingFlag = false
  emitFailOnLoad: { code: number; desc: string; isMainFrame?: boolean } | null = null
  private jsResolve: ((value: unknown) => void) | null = null
  private jsPromise: Promise<unknown> | null = null
  readonly navigationHistory = {
    canGoBack: () => this.canGoBack,
    canGoForward: () => this.canGoForward,
    goBack: () => {
      this.historyOps.push('back')
      this.emit('did-navigate', {}, this.url)
    },
    goForward: () => {
      this.historyOps.push('forward')
      this.emit('did-navigate', {}, this.url)
    },
  }

  constructor(opts: FakeGuestOptions = {}) {
    super()
    this.id = opts.id ?? 101
    this.url = opts.url ?? 'about:blank'
    this.title = opts.title ?? ''
    if (opts.deferJs) {
      this.jsPromise = new Promise((resolve) => {
        this.jsResolve = resolve
      })
    }
  }

  resolveJs(): void {
    this.jsResolve?.(true)
    this.jsResolve = null
  }

  getType(): string {
    return this.type
  }

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isLoading(): boolean {
    return this.isLoadingFlag
  }

  executeJavaScript(code: string): Promise<unknown> {
    this.jsCalls.push(code)
    if (this.jsPromise) {
      const p = this.jsPromise
      this.jsPromise = null
      return p
    }
    return Promise.resolve(true)
  }

  setBackgroundThrottling(value: boolean): void {
    this.bgCalls.push(value)
  }

  setZoomFactor(value: number): void {
    this.zoomCalls.push(value)
  }

  setWindowOpenHandler(handler: (details: Record<string, unknown>) => unknown): void {
    this.windowOpenHandler = handler
  }

  loadURL(url: string, options?: Record<string, unknown>): Promise<void> {
    this.loadCalls.push({ url, options })
    this.url = url
    queueMicrotask(() => {
      if (this.emitFailOnLoad) {
        const f = this.emitFailOnLoad
        this.emit('did-fail-load', {}, f.code, f.desc, url, f.isMainFrame ?? true)
        // A subframe failure does not stop the main frame from committing.
        if (f.isMainFrame !== false) return
      }
      this.emit('did-navigate', {}, url)
    })
    return Promise.resolve()
  }

  reload(): void {
    this.reloads += 1
    queueMicrotask(() => this.emit('did-navigate', {}, this.url))
  }

  close(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('destroyed')
  }
}

function makeBackend() {
  const backend = new AppViewBackend()
  // Skip connectOverCDP: wave 2's manual paths don't need a Playwright handle.
  ;(backend as unknown as { start: () => Promise<void> }).start = async () => {}
  const ensured: Array<Record<string, unknown>> = []
  backend.onGuestNeeded = (tab) => ensured.push(tab as unknown as Record<string, unknown>)
  return { backend, ensured }
}

async function startTab(
  backend: InstanceType<typeof AppViewBackend>,
  ensured: Array<Record<string, unknown>>,
  opts: { tabId?: string; origin?: 'user' | 'agent'; scopeId?: string; ownerWindowId?: number; url?: string } = {},
) {
  const tabId = opts.tabId ?? 't1'
  const pending = backend.newTab({
    tabId,
    origin: opts.origin ?? 'user',
    scopeId: opts.scopeId ?? 'conv1',
    ownerWindowId: opts.ownerWindowId ?? 1,
    ...(opts.url ? { url: opts.url } : {}),
  })
  await waitUntil(() => ensured.some((t) => t.tabId === tabId))
  const guest = new FakeGuest({ id: 101 })
  const bound = await backend.bindGuest(tabId, guest as never, opts.ownerWindowId ?? 1)
  const tab = await pending
  return { tab, guest, bound }
}

beforeEach(() => {
  resetStubWebContents()
  resetStubSessions()
})

describe('AppViewBackend guest lifecycle', () => {
  it('newTab asks the renderer host for a guest, waits for bind, injects the marker token before resolving, and disables throttling', async () => {
    const { backend, ensured } = makeBackend()
    const pending = backend.newTab({ tabId: 't1', origin: 'user', scopeId: 'conv1', ownerWindowId: 7 })
    await waitUntil(() => ensured.length === 1)
    expect(ensured[0]).toMatchObject({
      tabId: 't1',
      origin: 'user',
      scopeId: 'conv1',
      ownerWindowId: 7,
      active: true,
    })
    const guest = new FakeGuest({ id: 101, deferJs: true })
    const binding = backend.bindGuest('t1', guest as never, 7)
    await flush()
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await flush()
    // Token injection is awaited before the handshake resolves (wave-3 raw CDP
    // marker lookup relies on it; manual browsing does not).
    expect(settled).toBe(false)
    expect(guest.jsCalls[0]).toContain('__pulsemindAgentTab')
    guest.resolveJs()
    const tab = await pending
    expect(await binding).toBe(true)
    expect(settled).toBe(true)
    expect(guest.bgCalls).toEqual([false])
    expect(tab.page).toBeInstanceOf(GuestPage)
    expect(isGuestPage(tab.page)).toBe(true)
  })

  it('newTab rejects when no tab host is wired and leaves no record behind', async () => {
    const { backend } = makeBackend()
    backend.onGuestNeeded = null
    await expect(backend.newTab({ tabId: 't1', origin: 'user', scopeId: 'conv1' })).rejects.toThrow('标签宿主')
    expect(backend.tabMeta('t1')).toBeNull()
    expect(backend.listGuestTabs()).toEqual([])
  })

  it('bindGuest rejects unknown tab / destroyed guest and tolerates closing a superseded guest', async () => {
    const { backend, ensured } = makeBackend()
    const pending = backend.newTab({ tabId: 't1', origin: 'user', scopeId: 'conv1' })
    await waitUntil(() => ensured.length === 1)
    expect(await backend.bindGuest('missing', new FakeGuest() as never)).toBe(false)
    const oldGuest = new FakeGuest({ id: 101 })
    expect(await backend.bindGuest('t1', oldGuest as never, 1)).toBe(true)
    await pending
    const dead = new FakeGuest({ id: 102 })
    dead.destroyed = true
    expect(await backend.bindGuest('t1', dead as never, 1)).toBe(false)
    const replacement = new FakeGuest({ id: 103 })
    expect(await backend.bindGuest('t1', replacement as never, 1)).toBe(true)
    expect(oldGuest.destroyed).toBe(true)
  })

  it('did-navigate re-injects the token and triggers onGuestZoom (zoom restamp hook)', async () => {
    const { backend, ensured } = makeBackend()
    const zoomCalls: Array<{ tabId: string; guest: unknown }> = []
    let activity = 0
    backend.onGuestZoom = (tabId, guest) => zoomCalls.push({ tabId, guest })
    backend.onTabActivity = () => {
      activity += 1
    }
    const { guest } = await startTab(backend, ensured, { tabId: 't1' })
    guest.jsCalls.length = 0
    zoomCalls.length = 0
    guest.url = 'https://example.test/page'
    guest.title = 'Example'
    guest.emit('did-navigate', {}, guest.url)
    await flush()
    expect(zoomCalls.length).toBeGreaterThanOrEqual(1)
    expect(zoomCalls[0]).toEqual({ tabId: 't1', guest })
    expect(guest.jsCalls[0]).toContain('__pulsemindAgentTab')
    expect(activity).toBe(1)
    expect(backend.tabMeta('t1')).toMatchObject({ url: 'https://example.test/page', title: 'Example' })
  })

  it('reload recovery re-binds a fresh guest, re-injects the token, and restores the last URL', async () => {
    const { backend, ensured } = makeBackend()
    const { guest } = await startTab(backend, ensured, { tabId: 't1' })
    guest.url = 'https://example.test/restored'
    guest.title = 'Restored'
    guest.emit('did-navigate', {}, guest.url)
    backend.handleGuestDestroyed('t1', guest.id)
    expect(backend.guestOf('t1')).toBeNull()
    expect(backend.tabMeta('t1')).toMatchObject({ url: 'https://example.test/restored', title: 'Restored' })

    const fresh = new FakeGuest({ id: 202 })
    const ok = await backend.bindGuest('t1', fresh as never, 1)
    await flush(12)
    expect(ok).toBe(true)
    expect(fresh.jsCalls.some((c) => c.includes('__pulsemindAgentTab'))).toBe(true)
    expect(fresh.loadCalls.some((c) => c.url === 'https://example.test/restored')).toBe(true)
    expect(backend.guestOf('t1')).toBe(fresh)
  })

  it('will-download routes early downloads by webContents identity without waiting for the token', async () => {
    const { backend, ensured } = makeBackend()
    const pending = backend.newTab({ tabId: 'tu', origin: 'user', scopeId: 'conv1', ownerWindowId: 1 })
    await waitUntil(() => ensured.length === 1)
    const guest = new FakeGuest({ id: 101, deferJs: true })
    void backend.bindGuest('tu', guest as never, 1)
    await flush(2)
    // Token JS is still pending; downloadMeta was recorded before the await.
    const item = {
      getFilename: () => 'report.pdf',
      setSavePath: vi.fn(),
    }
    emitStubSessionEvent(PANE_SESSION_PARTITION, 'will-download', {}, item, guest)
    expect(item.setSavePath).toHaveBeenCalledTimes(1)
    const saved = String(item.setSavePath.mock.calls[0][0])
    expect(saved).toBe(join(process.env.HOME!, 'Downloads', 'report.pdf'))
    guest.resolveJs()
    await pending
  })

  it('agent-origin downloads land in the conversation workspace downloads dir', async () => {
    const { backend, ensured } = makeBackend()
    const { guest } = await startTab(backend, ensured, { tabId: 'ta', origin: 'agent', scopeId: 'scopeA' })
    const item = { getFilename: () => 'data.csv', setSavePath: vi.fn() }
    emitStubSessionEvent(PANE_SESSION_PARTITION, 'will-download', {}, item, guest)
    expect(item.setSavePath).toHaveBeenCalledTimes(1)
    const saved = String(item.setSavePath.mock.calls[0][0])
    expect(saved).toBe(join(WORKSPACE_DIR, 'downloads', 'scopeA', 'data.csv'))
    expect(existsSync(join(WORKSPACE_DIR, 'downloads', 'scopeA'))).toBe(true)
  })

  it('duplicate download filename gets a timestamp prefix', async () => {
    const { backend, ensured } = makeBackend()
    const { guest } = await startTab(backend, ensured, { tabId: 'tu', origin: 'user', scopeId: 'conv1' })
    const downloads = join(process.env.HOME!, 'Downloads')
    mkdirSync(downloads, { recursive: true })
    writeFileSync(join(downloads, 'dup.txt'), 'existing')
    const item = { getFilename: () => 'dup.txt', setSavePath: vi.fn() }
    emitStubSessionEvent(PANE_SESSION_PARTITION, 'will-download', {}, item, guest)
    expect(item.setSavePath).toHaveBeenCalledTimes(1)
    const saved = String(item.setSavePath.mock.calls[0][0])
    expect(saved).toMatch(/\/\d+_dup\.txt$/)
    expect(saved.startsWith(downloads)).toBe(true)
  })

  it('window-open handler replaces the default deny, routes http(s) POST to onWindowOpen, and always returns deny', async () => {
    const { backend, ensured } = makeBackend()
    const routed: Array<{ tabId: string; route: unknown }> = []
    backend.onWindowOpen = (tabId, route) => routed.push({ tabId, route })
    const { guest } = await startTab(backend, ensured, { tabId: 't1' })
    expect(guest.windowOpenHandler).not.toBeNull()
    const payload = new TextEncoder().encode('a=1&b=2')
    const decision = guest.windowOpenHandler!({
      url: 'https://idp.example/sso',
      disposition: 'new-window',
      postBody: { data: [{ type: 'rawData', bytes: payload }], contentType: 'application/x-www-form-urlencoded' },
      referrer: { url: 'https://app.example/' },
    })
    expect(decision).toEqual({ action: 'deny' })
    expect(routed).toHaveLength(1)
    expect(routed[0]).toEqual({
      tabId: 't1',
      route: {
        action: 'tab',
        url: 'https://idp.example/sso',
        postBody: { data: 'a=1&b=2', contentType: 'application/x-www-form-urlencoded' },
        referrer: 'https://app.example/',
      },
    })
    const ignored = guest.windowOpenHandler!({ url: 'https://x.test/f', disposition: 'save-to-disk' })
    expect(ignored).toEqual({ action: 'deny' })
    expect(routed).toHaveLength(1)
  })

  it('userOpenTabs / listGuestTabs / setOwner reflect the persistent mirror', async () => {
    const { backend, ensured } = makeBackend()
    const { guest } = await startTab(backend, ensured, { tabId: 't1', origin: 'user', scopeId: 'conv1', ownerWindowId: 1 })
    guest.url = 'https://a.test/'
    guest.title = 'A'
    expect(await backend.userOpenTabs()).toEqual([{ id: 't1', url: 'https://a.test/', title: 'A' }])
    expect(backend.listGuestTabs(1).map((t) => t.tabId)).toEqual(['t1'])
    expect(backend.listGuestTabs(2)).toEqual([])
    backend.setOwner('t1', 2)
    expect(backend.listGuestTabs(2).map((t) => t.tabId)).toEqual(['t1'])
  })

  it('stop closes guests and clears the mirror', async () => {
    const { backend, ensured } = makeBackend()
    const { guest } = await startTab(backend, ensured, { tabId: 't1' })
    await backend.stop()
    expect(guest.destroyed).toBe(true)
    expect(backend.listGuestTabs()).toEqual([])
  })
})

describe('GuestPage adapter', () => {
  it('goto resolves on main-frame commit and rejects on main-frame load failure (subframe failures ignored)', async () => {
    const guest = new FakeGuest({ id: 301 })
    const page = new GuestPage(guest as never)
    const ok = page.goto('https://a.test/')
    await ok
    expect(guest.loadCalls[0].url).toBe('https://a.test/')

    guest.emitFailOnLoad = { code: -105, desc: 'ERR_NAME_NOT_RESOLVED', isMainFrame: false }
    await expect(page.goto('https://subframe-fail.test/')).resolves.toBeUndefined()
    guest.emitFailOnLoad = { code: -105, desc: 'ERR_NAME_NOT_RESOLVED', isMainFrame: true }
    await expect(page.goto('https://bad.test/')).rejects.toThrow('ERR_NAME_NOT_RESOLVED')
  })

  it('gotoWithPost passes rawData/extraHeaders/httpReferrer to loadURL', async () => {
    const guest = new FakeGuest({ id: 302 })
    const page = new GuestPage(guest as never)
    await page.gotoWithPost(
      'https://idp.test/sso',
      { data: 'SAMLResponse=abc', contentType: 'application/x-www-form-urlencoded' },
      'https://sp.test/app',
    )
    const call = guest.loadCalls[0]
    expect(call.url).toBe('https://idp.test/sso')
    const opts = call.options as {
      postData: Array<{ type: string; bytes: Buffer }>
      extraHeaders: string
      httpReferrer: string
    }
    expect(opts.postData[0].type).toBe('rawData')
    expect(opts.postData[0].bytes.toString('utf8')).toBe('SAMLResponse=abc')
    expect(opts.extraHeaders).toContain('content-type: application/x-www-form-urlencoded')
    // Electron rejects a manual content-length on loadURL postData (-4), so
    // the header must be absent and left to Chromium.
    expect(opts.extraHeaders).not.toContain('content-length')
    expect(opts.httpReferrer).toBe('https://sp.test/app')
  })

  it('back/forward/reload use navigationHistory and reload; evaluate supports string and function+arg', async () => {
    const guest = new FakeGuest({ id: 303 })
    const page = new GuestPage(guest as never)
    guest.canGoBack = true
    await page.goBack()
    expect(guest.historyOps).toEqual(['back'])
    guest.canGoForward = true
    await page.goForward()
    expect(guest.historyOps).toEqual(['back', 'forward'])
    guest.reloads = 0
    await page.reload()
    expect(guest.reloads).toBe(1)
    await page.evaluate('1+1')
    expect(guest.jsCalls[guest.jsCalls.length - 1]).toBe('1+1')
    await page.evaluate((x: number) => x + 1, 4)
    expect(guest.jsCalls[guest.jsCalls.length - 1]).toContain('x + 1')
    expect(guest.jsCalls[guest.jsCalls.length - 1]).toContain('(4)')
  })

  it('wave-3-only methods fail loudly rather than silently pretending', async () => {
    const page = new GuestPage(new FakeGuest() as never)
    await expect(page.context().newCDPSession(null)).rejects.toThrow('波次 3')
    await expect(page.waitForResponse()).rejects.toThrow('波次 3')
    await expect(page.route()).rejects.toThrow('波次 3')
    expect(() => page.locator()).toThrow('波次 3')
  })
})

describe('webviewSlotGeometry — one geometry for renderer host and main zoom', () => {
  it('fits inside the slot and matches paneDisplayGeometry width arithmetic', () => {
    const slot = { width: 800, height: 420 }
    const g = webviewSlotGeometry(slot.width, slot.height, 1280, 720, null)
    expect(g.box.width).toBeLessThanOrEqual(slot.width)
    expect(g.box.height).toBeLessThanOrEqual(slot.height)
    expect(g.box.x).toBeGreaterThanOrEqual(0)
    expect(g.box.y).toBeGreaterThanOrEqual(0)
    const boxInner = { x: g.box.x + 2, y: g.box.y, width: g.box.width, height: g.box.height }
    const legacy = paneDisplayGeometry(slot.width + PANE_BORDER_WIDTH * 3, 0, slot.height, 0, 1280, 720, null)
    expect(boxInner.width).toBe(legacy.box.width)
    expect(boxInner.height).toBe(legacy.box.height)
    expect(g.zoom).toBe(legacy.zoom)
  })

  it('fixed zoom override keeps the pane-width box semantics and centers it in the slot', () => {
    const g = webviewSlotGeometry(1000, 600, 1280, 720, 0.5)
    expect(g.zoom).toBe(0.5)
    expect(g.box.width).toBe(1000)
    expect(g.box.height).toBe(563)
    expect(g.box.x).toBe(0)
    expect(g.box.y).toBe(18)
    expect(g.box.height).toBeLessThanOrEqual(600)
  })

  it('zero/degenerate slot does not produce negative boxes', () => {
    const g = webviewSlotGeometry(0, 0, 1280, 720, null)
    expect(g.box.width).toBeGreaterThanOrEqual(0)
    expect(g.box.height).toBeGreaterThanOrEqual(0)
    expect(g.box.x).toBeGreaterThanOrEqual(0)
    expect(g.box.y).toBeGreaterThanOrEqual(0)
  })
})

// ── BrowserService integration with a fake app-view backend ──

type FakeWin = BrowserWindow & { destroyed: boolean; destroy(): void }

const makeWindow = (id: number): FakeWin => {
  const win = {
    id,
    destroyed: false,
    isDestroyed() {
      return this.destroyed
    },
    on() {
      return win
    },
    getContentSize() {
      return [1280, 800]
    },
    contentView: {
      addChildView() {},
      removeChildView() {},
    },
    destroy() {
      this.destroyed = true
    },
  }
  return win as unknown as FakeWin
}

type Sender = WebContents & { __sent: Array<{ channel: string; payload: unknown }> }

let nextSenderId = 9000
const makeSender = (): Sender => {
  const sender = {
    id: nextSenderId++,
    destroyed: false,
    __sent: [] as Array<{ channel: string; payload: unknown }>,
    isDestroyed() {
      return this.destroyed
    },
    send(channel: string, payload: unknown) {
      this.__sent.push({ channel, payload })
    },
  }
  return sender as unknown as Sender
}

function makeService() {
  const svc = new BrowserService()
  const winBySender = new Map<WebContents, FakeWin>()
  ;(svc as unknown as { resolveWindow: (s: WebContents) => FakeWin | null }).resolveWindow = (s) => winBySender.get(s) ?? null
  const fakeBackend: Record<string, any> = {
    start: vi.fn(async () => {}),
    newTab: vi.fn(),
    bindGuest: vi.fn(async () => true),
    markGuestAttached: vi.fn(),
    handleGuestDestroyed: vi.fn(),
    listGuestTabs: vi.fn(() => []),
    setOwner: vi.fn(),
    guestOf: vi.fn(() => null),
    tabMeta: vi.fn(() => null),
    viewOf: vi.fn(() => null),
  }
  ;(svc as unknown as { backends: Map<string, unknown> }).backends.set('app-view', fakeBackend)
  const stateOf = (convId: string) => ({
    viewKind: 'chat',
    conversationId: convId,
    chatAreaWidth: 1000,
    browserActive: true,
  })
  return { svc, winBySender, fakeBackend, stateOf }
}

const resetService = (svc: InstanceType<typeof BrowserService>) => {
  for (const key of ['paneWindows', 'lastPanePush', 'lastShownFresh', 'lastPaneVisible', 'tabs', 'paneActiveTab', 'paneTabCreation', 'popupInFlight', 'lastPopupAt', 'activeBackend', 'networkLogs', 'routeRegistries', 'traces'] as const) {
    ;(svc as unknown as Record<string, Map<unknown, unknown>>)[key] = new Map()
  }
  ;(svc as unknown as { popupTabIds: Set<string> }).popupTabIds = new Set()
  ;(svc as unknown as { paneWidth: number | null }).paneWidth = null
  const display = svc as unknown as { paneViewportW: number; paneViewportH: number; paneZoom: number | null }
  display.paneViewportW = 1280
  display.paneViewportH = 720
  display.paneZoom = null
}

describe('BrowserService guest handshake validation + ownership', () => {
  it('doCreatePaneTab registers a placeholder tab BEFORE awaiting newTab so guest-created validates mid-handshake', async () => {
    const { svc, winBySender, fakeBackend, stateOf } = makeService()
    resetService(svc)
    const win = makeWindow(1)
    const sender = makeSender()
    winBySender.set(sender, win)
    svc.handlePaneState(stateOf('conv1'), sender)

    let resolveNewTab: ((tab: unknown) => void) | null = null
    let capturedTabId = ''
    fakeBackend.newTab = vi.fn((opts: { tabId: string }) => {
      capturedTabId = opts.tabId
      return new Promise((resolve) => {
        resolveNewTab = resolve
      })
    })
    const fakeCreatedTab = { page: { url: () => 'https://a.test/', title: async () => 'A' }, close: async () => {} }
    fakeBackend.bindGuest = vi.fn(async () => {
      resolveNewTab?.(fakeCreatedTab)
      return true
    })
    fakeBackend.guestOf = vi.fn(() => ({ setZoomFactor: vi.fn(), isDestroyed: () => false }))

    const action = svc.handlePaneAction({ op: 'newTab' } as never, sender)
    await waitUntil(() => capturedTabId !== '')
    const tabs = (svc as unknown as { tabs: Map<string, { tab: unknown }> }).tabs
    expect(tabs.has(capturedTabId)).toBe(true)

    const guestObj = {
      id: 77,
      getType: () => 'webview',
      hostWebContents: sender,
      isDestroyed: () => false,
    }
    registerStubWebContents(77, guestObj)
    const ok = await svc.handlePaneGuestCreated({ tabId: capturedTabId, webContentsId: 77 }, sender)
    expect(ok).toBe(true)
    expect(fakeBackend.bindGuest).toHaveBeenCalledWith(capturedTabId, guestObj, 1)
    await action
    const entry = tabs.get(capturedTabId) as { tab: unknown; ownerWindowId?: number }
    expect(entry.tab).toBe(fakeCreatedTab)
    expect(entry.ownerWindowId).toBe(1)
  })

  it('rejects guest-created payloads that fail id/type/host/tab/owner validation', async () => {
    const { svc, winBySender, fakeBackend, stateOf } = makeService()
    resetService(svc)
    const win1 = makeWindow(1)
    const win2 = makeWindow(2)
    const sender1 = makeSender()
    const sender2 = makeSender()
    winBySender.set(sender1, win1)
    winBySender.set(sender2, win2)
    svc.handlePaneState(stateOf('conv1'), sender1)
    const tabs = (svc as unknown as { tabs: Map<string, unknown> }).tabs
    tabs.set('t1', {
      id: 't1',
      backendId: 'app-view',
      scopeId: 'conv1',
      origin: 'user',
      ownerWindowId: 1,
      createdAt: new Date().toISOString(),
      tab: { close: async () => {} },
    })

    const good = { id: 80, getType: () => 'webview', hostWebContents: sender1, isDestroyed: () => false }
    registerStubWebContents(80, good)
    const badHost = { id: 81, getType: () => 'webview', hostWebContents: sender2, isDestroyed: () => false }
    registerStubWebContents(81, badHost)
    const badType = { id: 82, getType: () => 'window', hostWebContents: sender1, isDestroyed: () => false }
    registerStubWebContents(82, badType)
    const dead = { id: 83, getType: () => 'webview', hostWebContents: sender1, isDestroyed: () => true }
    registerStubWebContents(83, dead)

    expect(await svc.handlePaneGuestCreated({ tabId: 't1', webContentsId: 80 }, makeSender())).toBe(false) // unknown window
    expect(await svc.handlePaneGuestCreated(null as never, sender1)).toBe(false)
    expect(await svc.handlePaneGuestCreated({ tabId: '', webContentsId: 80 }, sender1)).toBe(false)
    expect(await svc.handlePaneGuestCreated({ tabId: 't1', webContentsId: 1.5 }, sender1)).toBe(false)
    expect(await svc.handlePaneGuestCreated({ tabId: 't1', webContentsId: 999 }, sender1)).toBe(false) // not registered
    expect(await svc.handlePaneGuestCreated({ tabId: 'missing', webContentsId: 80 }, sender1)).toBe(false)
    expect(await svc.handlePaneGuestCreated({ tabId: 't1', webContentsId: 81 }, sender1)).toBe(false) // other host
    expect(await svc.handlePaneGuestCreated({ tabId: 't1', webContentsId: 82 }, sender1)).toBe(false) // not webview
    expect(await svc.handlePaneGuestCreated({ tabId: 't1', webContentsId: 83 }, sender1)).toBe(false) // destroyed
    expect(await svc.handlePaneGuestCreated({ tabId: 't1', webContentsId: 80 }, sender2)).toBe(false) // wrong owner window
    expect(fakeBackend.bindGuest).not.toHaveBeenCalled()
    expect(await svc.handlePaneGuestCreated({ tabId: 't1', webContentsId: 80 }, sender1)).toBe(true)
    expect(fakeBackend.bindGuest).toHaveBeenCalledTimes(1)
  })

  it('manifest/attached/destroyed handlers route to the backend and reject foreign owners', async () => {
    const { svc, winBySender, fakeBackend, stateOf } = makeService()
    resetService(svc)
    const win1 = makeWindow(1)
    const win2 = makeWindow(2)
    const sender1 = makeSender()
    const sender2 = makeSender()
    winBySender.set(sender1, win1)
    winBySender.set(sender2, win2)
    svc.handlePaneState(stateOf('conv1'), sender1)
    svc.handlePaneState(stateOf('conv2'), sender2)
    const tabs = (svc as unknown as { tabs: Map<string, unknown> }).tabs
    tabs.set('t1', {
      id: 't1',
      backendId: 'app-view',
      scopeId: 'conv1',
      origin: 'user',
      ownerWindowId: 1,
      createdAt: new Date().toISOString(),
      tab: { close: async () => {} },
    })
    const listed = [{ tabId: 't1', origin: 'user', scopeId: 'conv1', url: '', title: '', active: false }]
    fakeBackend.listGuestTabs = vi.fn((owner?: number) => (owner === 1 ? listed : []))

    expect(svc.handlePaneGuestManifest(sender1)).toEqual(listed)
    expect(svc.handlePaneGuestManifest(sender2)).toEqual([])

    svc.handlePaneGuestAttached({ tabId: 't1', webContentsId: 77 }, sender1)
    expect(fakeBackend.markGuestAttached).toHaveBeenCalledWith('t1')
    fakeBackend.markGuestAttached.mockClear()
    svc.handlePaneGuestAttached({ tabId: 't1', webContentsId: 77 }, sender2)
    expect(fakeBackend.markGuestAttached).not.toHaveBeenCalled()

    svc.handlePaneGuestDestroyed({ tabId: 't1', webContentsId: 77 }, sender2)
    expect(fakeBackend.handleGuestDestroyed).not.toHaveBeenCalled()
    svc.handlePaneGuestDestroyed({ tabId: 't1', webContentsId: 77 }, sender1)
    expect(fakeBackend.handleGuestDestroyed).toHaveBeenCalledWith('t1', 77)
  })

  it('pane state push claims scope ownership and emits the guest manifest on a new sender', async () => {
    const { svc, winBySender, fakeBackend, stateOf } = makeService()
    resetService(svc)
    const win = makeWindow(1)
    const sender = makeSender()
    winBySender.set(sender, win)
    const tabs = (svc as unknown as { tabs: Map<string, { ownerWindowId?: number }> }).tabs
    tabs.set('t1', {
      id: 't1',
      backendId: 'app-view',
      scopeId: 'conv1',
      origin: 'user',
      ownerWindowId: 9,
      createdAt: new Date().toISOString(),
      tab: { close: async () => {} },
    })
    fakeBackend.listGuestTabs = vi.fn(() => [{ tabId: 't1', origin: 'user', scopeId: 'conv1', url: '', title: '', active: false }])
    fakeBackend.guestOf = vi.fn(() => ({ setZoomFactor: vi.fn(), isDestroyed: () => false }))
    svc.handlePaneState(stateOf('conv1'), sender)
    expect(tabs.get('t1')?.ownerWindowId).toBe(1)
    expect(fakeBackend.setOwner).toHaveBeenCalledWith('t1', 1)
    expect(fakeBackend.listGuestTabs).toHaveBeenCalled()
    const ensure = sender.__sent.find((m) => m.channel === 'browser:pane-guest-ensure')
    expect(ensure?.payload).toMatchObject({ tabId: 't1' })
  })

  it('guest did-navigate callback applies the shared slot geometry zoom', async () => {
    const { svc, winBySender, fakeBackend, stateOf } = makeService()
    resetService(svc)
    const win = makeWindow(1)
    const sender = makeSender()
    winBySender.set(sender, win)
    const zoomCalls: number[] = []
    const guest = { setZoomFactor: vi.fn((z: number) => zoomCalls.push(z)), isDestroyed: () => false }
    const tabs = (svc as unknown as { tabs: Map<string, any> }).tabs
    tabs.set('t1', {
      id: 't1',
      backendId: 'app-view',
      scopeId: 'conv1',
      origin: 'user',
      ownerWindowId: 1,
      createdAt: new Date().toISOString(),
      tab: { close: async () => {} },
    })
    fakeBackend.guestOf = vi.fn(() => guest)
    svc.handlePaneState({ ...stateOf('conv1'), webviewSlot: { x: 0, y: 0, width: 800, height: 420 } }, sender)
    zoomCalls.length = 0
    const expected = webviewSlotGeometry(800, 420, 1280, 720, null).zoom
    ;(svc as unknown as { handleGuestDidNavigate: (tabId: string, g: unknown) => void }).handleGuestDidNavigate('t1', guest)
    expect(zoomCalls).toEqual([expected])
  })

  it('popup opens inherit the opener owner + origin and guest POST replays via loadURL', async () => {
    const { svc, winBySender, fakeBackend, stateOf } = makeService()
    resetService(svc)
    const win1 = makeWindow(1)
    const sender1 = makeSender()
    winBySender.set(sender1, win1)
    svc.handlePaneState(stateOf('conv1'), sender1)
    const popupGuest = new FakeGuest({ id: 500 })
    const newTabOpts: Array<Record<string, unknown>> = []
    fakeBackend.newTab = vi.fn(async (opts: Record<string, unknown>) => {
      newTabOpts.push(opts)
      return { page: new GuestPage(popupGuest as never), close: async () => {} }
    })
    const tabs = (svc as unknown as { tabs: Map<string, any> }).tabs
    const openerTab = { page: { url: () => '', title: async () => '' }, close: async () => {} }
    tabs.set('opener', {
      id: 'opener',
      backendId: 'app-view',
      scopeId: 'conv1',
      origin: 'user',
      ownerWindowId: 1,
      createdAt: new Date().toISOString(),
      tab: openerTab,
    })
    svc.handleWindowOpen('opener', {
      action: 'tab',
      url: 'https://idp.test/sso',
      postBody: { data: 'SAMLResponse=xyz', contentType: 'application/x-www-form-urlencoded' },
      referrer: 'https://sp.test/app',
    })
    await waitUntil(() => popupGuest.loadCalls.length > 0)
    expect(newTabOpts[0]).toMatchObject({
      scopeId: 'conv1',
      origin: 'user',
      ownerWindowId: 1,
    })
    const call = popupGuest.loadCalls[0]
    expect(call.url).toBe('https://idp.test/sso')
    const opts = call.options as { postData: Array<{ bytes: Buffer }>; httpReferrer: string }
    expect(opts.postData[0].bytes.toString('utf8')).toBe('SAMLResponse=xyz')
    expect(opts.httpReferrer).toBe('https://sp.test/app')
  })

  it('agent newTab inherits the owner window showing the scope and registers its tab', async () => {
    const { svc, winBySender, fakeBackend, stateOf } = makeService()
    resetService(svc)
    const win = makeWindow(1)
    const sender = makeSender()
    winBySender.set(sender, win)
    svc.handlePaneState(stateOf('convA'), sender)
    const guest = new FakeGuest({ id: 600 })
    const newTabOpts: Array<Record<string, unknown>> = []
    fakeBackend.newTab = vi.fn(async (opts: Record<string, unknown>) => {
      newTabOpts.push(opts)
      return { page: new GuestPage(guest as never), close: async () => {} }
    })
    fakeBackend.tabMeta = vi.fn(() => ({ url: guest.url, title: guest.title, origin: 'agent', scopeId: 'convA', ownerWindowId: 1 }))
    const res = await svc.executeCommand({ method: 'newTab', url: 'https://agent.test/' } as never, 'convA')
    expect(res.ok).toBe(true)
    expect(newTabOpts[0]).toMatchObject({ origin: 'agent', scopeId: 'convA', ownerWindowId: 1, url: 'https://agent.test/' })
    const tabs = (svc as unknown as { tabs: Map<string, { tab: unknown }> }).tabs
    expect(tabs.size).toBe(1)
    const [id] = [...tabs.keys()]
    expect(tabs.get(id)?.tab.page).toBeInstanceOf(GuestPage)
  })
})

describe('permission audit stays defaultSession-only (wave 2 records, does not change semantics)', () => {
  it('media permission handlers attach only to defaultSession; pane guests ride their own partition', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const media = readFileSync(join(__dirname, '../src/main/media-permissions.ts'), 'utf-8')
    expect(media).toContain('session.defaultSession')
    expect(media).not.toContain('fromPartition')
    expect(media).not.toContain('PANE_SESSION_PARTITION')
    const service = readFileSync(join(__dirname, '../src/main/browser/BrowserService.ts'), 'utf-8')
    expect(service).toContain('Permission audit (wave 2)')
    expect(service).toContain('installMediaPermissionHandlers')
  })
})

describe('Wave 3 GuestPage handle caching & disposal', () => {
  it('reuses one legacy page handle per guest and drops it on destroy/release', async () => {
    const { backend, ensured } = makeBackend()
    const { guest } = await startTab(backend, ensured, { tabId: 't-legacy' })
    const first = await backend.refreshTab('t-legacy')
    const second = await backend.refreshTab('t-legacy')
    expect(first.page).toBe(second.page)
    expect(first.page).toBeInstanceOf(GuestPage)
    expect((first.page as unknown as { rawDeps?: unknown }).rawDeps).toBeFalsy()
    const disposeSpy = vi.spyOn(first.page as GuestPage, 'dispose')
    backend.handleGuestDestroyed('t-legacy', guest.id)
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    await expect(backend.refreshTab('t-legacy')).rejects.toThrow('标签页')
    const fresh = new FakeGuest({ id: 203 })
    await backend.bindGuest('t-legacy', fresh as never, 1)
    const third = await backend.refreshTab('t-legacy')
    expect(third.page).not.toBe(first.page)
    expect(third.page).toBeInstanceOf(GuestPage)
    const disposeThird = vi.spyOn(third.page as GuestPage, 'dispose')
    await third.close()
    expect(disposeThird).toHaveBeenCalledTimes(1)
    expect(backend.tabMeta('t-legacy')).toBeNull()
  })

  it('keys cached raw pages by pool, replaces closed connections and disposes on guest swap', async () => {
    const { RawCdpBrowser } = await import('../src/main/browser/backends/raw-cdp')
    const backend = new AppViewBackend()
    ;(backend as unknown as { start: () => Promise<void> }).start = async () => {}
    const ensured: Array<Record<string, unknown>> = []
    backend.onGuestNeeded = (tab) => ensured.push(tab as unknown as Record<string, unknown>)
    const pending = backend.newTab({ tabId: 't-raw', origin: 'user', scopeId: 'conv1', ownerWindowId: 1 })
    await waitUntil(() => ensured.some((t) => t.tabId === 't-raw'))
    const guest = new FakeGuest({ id: 301 })
    await backend.bindGuest('t-raw', guest as never, 1)
    await pending
    const pool = new RawCdpBrowser(12345)
    ;(backend as unknown as { browser: unknown }).browser = pool
    const first = await backend.refreshTab('t-raw')
    const second = await backend.refreshTab('t-raw')
    expect(first.page).toBe(second.page)
    const rawPage = first.page as unknown as {
      rawDeps?: unknown
      connClosed?: boolean
      dispose: () => void
    }
    expect(rawPage.rawDeps).toBeTruthy()
    const disposeSpy = vi.spyOn(rawPage, 'dispose')
    // Connection closed -> cache invalidated and old handle disposed.
    rawPage.connClosed = true
    const third = await backend.refreshTab('t-raw')
    expect(third.page).not.toBe(first.page)
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    // Pool swap -> different pagePool, old handle disposed even when open.
    const disposeThird = vi.spyOn(third.page as unknown as { dispose: () => void }, 'dispose')
    const pool2 = new RawCdpBrowser(23456)
    ;(backend as unknown as { browser: unknown }).browser = pool2
    const fourth = await backend.refreshTab('t-raw')
    expect(fourth.page).not.toBe(third.page)
    expect(disposeThird).toHaveBeenCalledTimes(1)
    // bindGuest swap drops the cached handle for the old guest.
    const disposeFourth = vi.spyOn(fourth.page as unknown as { dispose: () => void }, 'dispose')
    const replacement = new FakeGuest({ id: 302 })
    await backend.bindGuest('t-raw', replacement as never, 1)
    expect(disposeFourth).toHaveBeenCalledTimes(1)
    expect(guest.destroyed).toBe(true)
    // Destroy without a bound guest surfaces the documented unmounted error.
    backend.handleGuestDestroyed('t-raw', replacement.id)
    await expect(backend.refreshTab('t-raw')).rejects.toThrow('没有这个标签页')
  })
})

describe('Wave 2 renderer wiring scans', () => {
  it('WebviewTabHost is mounted at the renderer root and BrowserPaneChrome reports the DOM slot', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const main = readFileSync(join(__dirname, '../src/renderer/src/main.tsx'), 'utf-8')
    expect(main).toContain('WebviewTabHost')
    expect(main).toMatch(/<WebviewTabHost\s*\/>/)
    const chrome = readFileSync(join(__dirname, '../src/renderer/src/components/browser/BrowserPaneChrome.tsx'), 'utf-8')
    expect(chrome).toContain('data-pm-webview-slot')
    expect(chrome).toContain('setWebviewSlot')
    expect(chrome).not.toContain('setPaneToolbarMenuHeight')
    expect(chrome).not.toContain('setChromeOverlayHeight')
    const store = readFileSync(join(__dirname, '../src/renderer/src/stores/browserPaneStore.ts'), 'utf-8')
    expect(store).toContain('webviewSlot')
  })

  it('main-side guest validation uses webContents.fromId and requires a webview embedded in the sender', () => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs')
    const service = readFileSync(join(__dirname, '../src/main/browser/BrowserService.ts'), 'utf-8')
    expect(service).toContain('webContents.fromId(webContentsId)')
    expect(service).toContain("guest.getType() !== 'webview'")
    expect(service).toContain('guest.hostWebContents')
    expect(service).not.toContain('appViewDock')
    expect(service).toContain('this.paneWindows.values()')
  })
})

describe('AppViewBackend defensive lifecycle branches', () => {
  it('covers stop with browser, idle timer clear, defaults, missing records and throwing guests', async () => {
    const { backend, ensured } = makeBackend()
    // stop with a browser whose close throws + active idle timer
    ;(backend as any).browser = { close: () => { throw new Error('already closed') } }
    ;(backend as any).armIdleDisconnect()
    expect((backend as any).idleTimer).toBeTruthy()
    await backend.stop()
    expect((backend as any).browser).toBeNull()
    expect((backend as any).idleTimer).toBeNull()

    // newTab with missing origin/scope uses defaults
    const pending = backend.newTab({ tabId: 'd1' })
    await waitUntil(() => ensured.some((t) => t.tabId === 'd1'))
    expect(ensured.find((t) => t.tabId === 'd1')).toMatchObject({ origin: 'agent', scopeId: 'unscoped' })
    const guest = new FakeGuest({ id: 201 })
    expect(await backend.bindGuest('d1', guest as never)).toBe(true)
    await pending

    // handleGuestDestroyed: missing record and webContentsId mismatch
    backend.handleGuestDestroyed('missing')
    backend.handleGuestDestroyed('d1', 999)
    expect(backend.viewOf('d1')).not.toBeNull()

    // userOpenTabs / guestTabOf when metadata is unavailable
    backend.tabMeta = () => null
    expect(await backend.userOpenTabs()).toEqual([{ id: 'd1', url: '', title: '' }])
    const rec = (backend as any).views.get('d1')
    expect((backend as any).guestTabOf(rec, false)).toMatchObject({ url: '', title: '' })

    // pageFor without a guest throws
    expect(() => (backend as any).pageFor({ tabId: 'x', guest: null })).toThrow('尚未挂载')

    // releaseRecord: missing record, pending bind resolution, throwing guest close
    ;(backend as any).releaseRecord('missing')
    const pending2 = backend.newTab({ tabId: 'd2' })
    await waitUntil(() => ensured.some((t) => t.tabId === 'd2'))
    ;(backend as any).releaseRecord('d2')
    await expect(pending2).rejects.toThrow('未在超时内')
    const stubGuest = { id: 5, isDestroyed: () => false, close: () => { throw new Error('gone') } }
    const rec2 = { tabId: 'd3', origin: 'user', scopeId: 's', token: 't', guest: stubGuest, url: '', title: '', started: false, attached: false }
    ;(backend as any).views.set('d3', rec2)
    ;(backend as any).releaseRecord('d3')
    expect((backend as any).views.has('d3')).toBe(false)

    // dropPage dispose throws is swallowed
    const rec3 = (backend as any).views.get('d1')
    rec3.page = { dispose: () => { throw new Error('torn') } }
    ;(backend as any).dropPage(rec3)
    expect(rec3.page).toBeUndefined()
  })

  it('bindGuest tolerates an old guest whose close throws and setupGuest dedupes', async () => {
    const { backend, ensured } = makeBackend()
    const pending = backend.newTab({ tabId: 'g1', origin: 'user', scopeId: 'conv1' })
    await waitUntil(() => ensured.some((t) => t.tabId === 'g1'))
    const oldGuest = new FakeGuest({ id: 301 })
    oldGuest.close = () => { throw new Error('already dead') }
    expect(await backend.bindGuest('g1', oldGuest as never, 1)).toBe(true)
    await pending
    const replacement = new FakeGuest({ id: 302 })
    expect(await backend.bindGuest('g1', replacement as never, 1)).toBe(true)
    const rec = (backend as any).views.get('g1')
    ;(backend as any).setupGuest(rec, replacement)
    expect(backend.viewOf('g1')?.webContents).toBe(replacement)
  })
})
