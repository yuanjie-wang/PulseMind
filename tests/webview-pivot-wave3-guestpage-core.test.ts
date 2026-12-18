// PLAN-webview-pivot wave 3: GuestPage raw-CDP mode — connection lifecycle,
// navigation, evaluate/frames, DOM events, dialogs and network bridge.
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CdpEventMessage } from '../src/main/browser/backends/raw-cdp'
import { GuestPage } from '../src/main/browser/backends/GuestPage'

type Handler = (
  method: string,
  params: Record<string, unknown>,
  options?: { sessionId?: string },
) => unknown | Promise<unknown>

class FakeRawConn {
  childTargets = new Map<string, { sessionId: string; targetId: string; type: string; url: string; title: string }>()
  open = true
  closedByClient = 0
  calls: Array<{ method: string; params: Record<string, unknown>; options?: { sessionId?: string } }> = []
  eventHandlers = new Set<(event: CdpEventMessage) => void>()
  closeHandlers = new Set<() => void>()
  handler: Handler = () => ({})

  isOpen(): boolean {
    return this.open
  }

  onEvent(handler: (event: CdpEventMessage) => void): () => void {
    this.eventHandlers.add(handler)
    return () => this.eventHandlers.delete(handler)
  }

  onClose(handler: () => void): () => void {
    if (!this.open) {
      handler()
      return () => {}
    }
    this.closeHandlers.add(handler)
    return () => this.closeHandlers.delete(handler)
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    options?: { sessionId?: string },
  ): Promise<unknown> {
    this.calls.push({ method, params, options })
    if (!this.open) throw new Error('connection closed')
    return await this.handler(method, params, options)
  }

  close(): void {
    this.closedByClient++
    this.fireClose()
  }

  fireClose(): void {
    if (!this.open) return
    this.open = false
    for (const h of [...this.closeHandlers]) h()
    this.closeHandlers.clear()
  }

  emitEvent(method: string, params: Record<string, unknown> = {}, sessionId?: string): void {
    const ev: CdpEventMessage = { method, params, ...(sessionId ? { sessionId } : {}) }
    for (const h of [...this.eventHandlers]) h(ev)
  }
}

class FakeGuest extends EventEmitter {
  id = 77
  url = 'https://initial.test/'
  title = 'Guest title'
  zoom = 1
  reloads = 0
  loadCalls: Array<{ url: string; options?: Record<string, unknown> }> = []
  failLoad: { code: number; desc: string; isMainFrame?: boolean } | null = null

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  getZoomFactor(): number {
    return this.zoom
  }

  isLoading(): boolean {
    return false
  }

  reload(): void {
    this.reloads++
    queueMicrotask(() => this.emit('did-navigate', {}, this.url))
  }

  loadURL(url: string, options?: Record<string, unknown>): Promise<void> {
    this.loadCalls.push({ url, options })
    this.url = url
    queueMicrotask(() => {
      if (this.failLoad) {
        const f = this.failLoad
        this.emit('did-fail-load', {}, f.code, f.desc, url, f.isMainFrame ?? true)
        if (f.isMainFrame === false) this.emit('did-navigate', {}, url)
        return
      }
      this.emit('did-navigate', {}, url)
    })
    return Promise.resolve()
  }
}

const flush = async (ticks = 3): Promise<void> => {
  for (let i = 0; i < ticks; i++) await new Promise((r) => setTimeout(r, 0))
}

function defaultEvaluate(params: Record<string, unknown>): unknown {
  const expr = String(params.expression ?? '')
  if (expr === 'document.title') return { result: { value: 'CDP Title' } }
  if (expr.startsWith('document.documentElement')) return { result: { value: '<html>cdp</html>' } }
  if (expr === 'document.readyState') return { result: { value: 'complete' } }
  if (expr.includes('__pmResolveSelector')) return { result: { objectId: 'oid-1' } }
  if (expr.includes('__pmCount')) return { result: { value: 2 } }
  return { result: { value: 7 } }
}

function makePage(opts: { url?: string; frameTree?: unknown; childTargets?: boolean } = {}) {
  const guest = new FakeGuest()
  if (opts.url) guest.url = opts.url
  const conn = new FakeRawConn()
  if (opts.childTargets) {
    conn.childTargets.set('s1', {
      sessionId: 's1',
      targetId: 't1',
      type: 'iframe',
      url: 'https://child.test/',
      title: 'Child',
    })
  }
  const overrides = new Map<string, Handler>()
  let defaultFrameTree = opts.frameTree ?? { frame: { id: 'main', url: guest.url } }
  conn.handler = async (method, params, options) => {
    const custom = overrides.get(method)
    if (custom) return await custom(method, params, options)
    switch (method) {
      case 'Page.getFrameTree':
        if (options?.sessionId === 's1') {
          return {
          frameTree: {
            frame: { id: 'child-frame', url: 'https://child.test/' },
            childFrames: [{ frame: { id: 'child-nested', parentId: 'child-frame', url: 'https://nested.test/' } }],
          },
        }
        }
        return { frameTree: defaultFrameTree }
      case 'Page.navigate': {
        const url = String(params.url ?? '')
        setTimeout(() => {
          conn.emitEvent('Page.frameNavigated', { frame: { id: 'main', url } })
          conn.emitEvent('Page.lifecycleEvent', { frameId: 'main', name: 'DOMContentLoaded' })
          conn.emitEvent('Page.lifecycleEvent', { frameId: 'main', name: 'load' })
        }, 0)
        return { loaderId: 'loader-1' }
      }
      case 'Page.getNavigationHistory':
        return { currentIndex: 0, entries: [{ id: 1, url: guest.url }] }
      case 'Page.navigateToHistoryEntry': {
        const targetUrl =
          (params.entryId as number) === 3
            ? 'https://fwd.test/'
            : (params.entryId as number) === 2
              ? 'https://current.test/'
              : 'https://back.test/'
        const url = targetUrl
        setTimeout(() => {
          conn.emitEvent('Page.frameNavigated', { frame: { id: 'main', url } })
          conn.emitEvent('Page.lifecycleEvent', { frameId: 'main', name: 'load' })
        }, 0)
        return {}
      }
      case 'Runtime.evaluate':
        return defaultEvaluate(params)
      case 'Page.captureScreenshot':
        return { data: Buffer.from('image').toString('base64') }
      case 'Page.getLayoutMetrics':
        return { cssContentSize: { width: 800, height: 600 } }
      case 'Accessibility.getFullAXTree':
        return {
          nodes: [
            {
              nodeId: 'n1',
              role: { value: 'RootWebArea' },
              name: { value: 'Doc' },
              backendDOMNodeId: 10,
              childIds: ['n2'],
            },
            { nodeId: 'n2', role: { value: 'button' }, name: { value: 'OK' }, backendDOMNodeId: 11 },
          ],
        }
      case 'DOM.resolveNode':
        return { object: { objectId: 'resolved-1' } }
      case 'Runtime.callFunctionOn':
        return { result: { value: true } }
      default:
        return {}
    }
  }
  const page = new GuestPage(guest as unknown as WebContents, { acquire: async () => conn as never })
  return {
    page,
    conn,
    guest,
    override(method: string, fn: Handler) {
      overrides.set(method, fn)
    },
    setFrameTree(tree: unknown) {
      defaultFrameTree = tree
    },
  }
}

beforeEach(() => {
  process.env.HOME = process.env.HOME || '/tmp'
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('GuestPage raw connection & evaluate', () => {
  it('acquires once, initializes domains and frame tree, and unsubscribes cleanly on dispose', async () => {
    const { page, conn, override } = makePage({ url: 'https://a.test/start' })
    expect(page.locator !== undefined).toBe(true)
    expect(await page.evaluate('document.title')).toBe('CDP Title')
    expect(conn.calls.filter((c) => c.method === 'Page.enable').length).toBeGreaterThan(0)
    expect(conn.calls.some((c) => c.method === 'Page.getFrameTree')).toBe(true)
    expect(page.url()).toBe('https://a.test/start')
    expect(await page.title()).toBe('CDP Title')
    expect(await page.content()).toBe('<html>cdp</html>')
    expect(page.hasClosedConnection()).toBe(false)

    // Init errors from a connection are surfaced and tear the connection down.
    override('Runtime.enable', () => {
      throw new Error('init failed')
    })
    // New page whose init fails.
    const second = makePage()
    second.override('Runtime.enable', () => {
      throw new Error('init failed')
    })
    await expect(second.page.evaluate('1')).rejects.toThrow('init failed')
    expect(second.conn.closedByClient).toBe(1)
    expect(second.page.hasClosedConnection()).toBe(true)

    const closed = vi.fn()
    page.on('close', closed)
    page.dispose()
    page.dispose()
    const eventsBefore = [...conn.eventHandlers].length
    const closeBefore = [...conn.closeHandlers].length
    expect(eventsBefore).toBe(0)
    expect(closeBefore).toBe(0)
    await expect(page.evaluate('1')).rejects.toThrow('应用内浏览器会话已关闭')
    // on() after dispose still registers (adapter does not reject) — just ensure no crash.
    page.on('console', () => {})
  })

  it('evaluates strings/functions, serializes special values, and throws detailed exceptions', async () => {
    const { page, override, conn } = makePage({ url: 'https://a.test/' })
    const results: unknown[] = [
      { result: { value: 'string-result' } },
      { result: { unserializableValue: 'NaN' } },
      { result: { unserializableValue: 'Infinity' } },
      { result: { unserializableValue: '-Infinity' } },
      { result: { unserializableValue: '-0' } },
      { result: { unserializableValue: 'undefined' } },
      { result: { unserializableValue: 'weird' } },
      { result: {} },
    ]
    override('Runtime.evaluate', () => results.shift() ?? { result: { value: null } })
    expect(await page.evaluate('1')).toBe('string-result')
    expect(Number.isNaN(await page.evaluate('2'))).toBe(true)
    expect(await page.evaluate('3')).toBe(Infinity)
    expect(await page.evaluate('4')).toBe(-Infinity)
    expect(Object.is(await page.evaluate('5'), -0)).toBe(true)
    expect(await page.evaluate('6')).toBeUndefined()
    expect(await page.evaluate('7')).toBe('weird')
    expect(await page.evaluate('8')).toBeUndefined()

    override('Runtime.evaluate', (method, params) => {
      expect(String(params.expression)).toContain('(arg) => arg * 2')
      expect(String(params.expression)).toContain('(21)')
      return { result: { value: 42 } }
    })
    const fn = (arg: number) => arg * 2
    expect(await page.evaluate(fn, 21)).toBe(42)
    await expect(page.evaluate(null)).rejects.toThrow('GuestPage.evaluate 只支持字符串或函数')

    override('Runtime.evaluate', () => ({
      exceptionDetails: { exception: { description: 'TypeError: bad thing' } },
    }))
    await expect(page.evaluate('boom')).rejects.toMatchObject({ name: 'TypeError', message: 'TypeError: bad thing' })
    override('Runtime.evaluate', () => ({ exceptionDetails: { text: 'Uncaught' } }))
    await expect(page.evaluate('boom')).rejects.toThrow('Uncaught')
    override('Runtime.evaluate', () => ({}))
    expect(await page.evaluate('void 0')).toBeUndefined()
    override('Runtime.evaluate', () => {
      throw new Error('transport down')
    })
    expect(await page.title()).toBe('Guest title')
    expect(page.url()).toBe('https://a.test/')
    expect(conn.calls.length).toBeGreaterThan(0)
  })

  it('tracks main frame and OOPIF child sessions, execution contexts and frame evaluation', async () => {
    const { page, conn, override } = makePage({
      url: 'https://a.test/',
      childTargets: true,
      frameTree: {
        frame: { id: 'main', url: 'https://a.test/' },
        childFrames: [{ frame: { id: 'same-child', parentId: 'main', url: 'https://same.test/' } }],
      },
    })
    await page.evaluate('1')
    expect(page.mainFrame().url()).toBe('https://a.test/')
    expect(page.mainFrame().name()).toBe('')
    expect(page.frames().map((f) => f.url())).toEqual([
      'https://a.test/',
      'https://same.test/',
      'https://child.test/',
      'https://nested.test/',
    ])
    expect(conn.calls.some((c) => c.method === 'Runtime.enable' && c.options?.sessionId === 's1')).toBe(true)
    expect(conn.calls.some((c) => c.method === 'Page.getFrameTree' && c.options?.sessionId === 's1')).toBe(true)

    conn.emitEvent('Runtime.executionContextCreated', {
      context: { id: 5, auxData: { frameId: 'same-child', isDefault: true } },
    })
    conn.emitEvent('Runtime.executionContextCreated', {
      context: { id: 6, auxData: { frameId: 'child-frame', isDefault: true } },
    }, 's1')
    conn.emitEvent('Runtime.executionContextCreated', {
      context: { id: 7, auxData: { frameId: 'child-nested', isDefault: true } },
    }, 's1')
    await flush()
    const childFrame = page.frames().find((f) => f.url() === 'https://child.test/')!
    const nestedFrame = page.frames().find((f) => f.url() === 'https://nested.test/')!
    override('Runtime.evaluate', (method, params, options) => {
      expect(options?.sessionId).toBe('s1')
      // The root frame of an OOPIF session evaluates without an explicit context.
      expect(params.contextId).toBeUndefined()
      return { result: { value: 'root-child' } }
    })
    expect(await childFrame.evaluate('location.href')).toBe('root-child')
    expect(childFrame.name()).toBe('')
    override('Runtime.evaluate', (method, params, options) => {
      expect(options?.sessionId).toBe('s1')
      expect(params.contextId).toBe(7)
      return { result: { value: 'in-nested' } }
    })
    expect(await nestedFrame.evaluate('location.href')).toBe('in-nested')
    override('Runtime.evaluate', (method, params) => defaultEvaluate(params))
    expect(await page.mainFrame().evaluate('location.href')).toBe(7)

    // Context destruction clears frame context ids.
    conn.emitEvent('Runtime.executionContextDestroyed', { executionContextId: 7 })
    conn.emitEvent('Runtime.executionContextsCleared', {}, 's1')
    await flush()
    override('Runtime.evaluate', (method, params, options) => {
      expect(options?.sessionId).toBe('s1')
      expect(params.contextId).toBeUndefined()
      return { result: { value: 'after-clear' } }
    })
    expect(await nestedFrame.evaluate('1')).toBe('after-clear')
  })
})

describe('GuestPage navigation & waiting', () => {
  it('navigates via Page.navigate, reports errorText, and supports commit/same-document waits', async () => {
    const { page, conn, override } = makePage({ url: 'https://a.test/' })
    await page.goto('https://a.test/next', { waitUntil: 'commit', referrer: 'https://ref.test/' })
    expect(page.url()).toBe('https://a.test/next')
    const navCall = conn.calls.find((c) => c.method === 'Page.navigate')
    expect(navCall?.params).toEqual({ url: 'https://a.test/next', referrer: 'https://ref.test/' })
    await page.goto('https://a.test/load', { waitUntil: 'load', timeout: 1_000 })
    expect(page.url()).toBe('https://a.test/load')
    override('Runtime.evaluate', () => ({ result: { value: 'complete' } }))
    override('Page.navigate', () => ({ loaderId: '' }))
    await page.goto('https://a.test/hash', { timeout: 1_000 })
    expect(page.url()).toBe('https://a.test/load')

    override('Page.navigate', () => ({ errorText: 'net::ERR_FAILED' }))
    await expect(page.goto('https://bad.test/', { timeout: 100 })).rejects.toThrow('page.goto: net::ERR_FAILED')

    override('Page.navigate', () => ({ loaderId: 'slow' }))
    override('Runtime.evaluate', () => ({ result: { value: 'loading' } }))
    await expect(page.goto('https://slow.test/', { timeout: 1, waitUntil: 'domcontentloaded' })).rejects.toThrow(
      /page\.goto: Timeout 1ms exceeded/,
    )
  })

  it('supports goBack/goForward, reload via guest, and gotoWithPost', async () => {
    const { page, conn, guest, override } = makePage({ url: 'https://a.test/' })
    await page.evaluate('1')
    override('Page.getNavigationHistory', () => ({
      currentIndex: 1,
      entries: [
        { id: 1, url: 'https://back.test/' },
        { id: 2, url: 'https://current.test/' },
        { id: 3, url: 'https://fwd.test/' },
      ],
    }))
    await page.goBack({ timeout: 1_000 })
    expect(page.url()).toBe('https://back.test/')
    await page.goForward({ timeout: 1_000 })
    expect(page.url()).toBe('https://fwd.test/')
    await page.goForward({ timeout: 1_000 }) // past the end: no-op
    expect(page.url()).toBe('https://fwd.test/')

    override('Runtime.evaluate', () => ({ result: { value: 'complete' } }))
    override('Page.getNavigationHistory', () => ({ currentIndex: 0, entries: [] }))
    await page.goBack({ timeout: 100 })

    await page.reload({ waitUntil: 'commit', timeout: 1_000 })
    expect(guest.reloads).toBe(1)
    await page.reload({ waitUntil: 'load', timeout: 1_000 })
    expect(guest.reloads).toBe(2)

    await page.gotoWithPost('https://post.test/', { data: 'a=1&b=2', contentType: 'text/plain' }, 'https://ref.test/', 1_000)
    expect(guest.loadCalls).toHaveLength(1)
    const load = guest.loadCalls[0]
    expect(load.url).toBe('https://post.test/')
    expect(load.options).toMatchObject({
      extraHeaders: 'content-type: text/plain\r\n',
      httpReferrer: 'https://ref.test/',
    })
    expect(String(load.options?.extraHeaders)).not.toContain('content-length')
    expect(load.options?.postData).toEqual([{ type: 'rawData', bytes: Buffer.from('a=1&b=2') }])

    guest.failLoad = { code: -2, desc: 'ERR_FAILED', isMainFrame: true }
    await expect(page.gotoWithPost('https://fail.test/', { data: 'x' }, undefined, 1_000)).rejects.toThrow(
      /页面加载失败：ERR_FAILED \(-2\)/,
    )
    guest.failLoad = { code: -2, desc: 'subframe', isMainFrame: false }
    override('Page.getFrameTree', () => ({ frameTree: { frame: { id: 'main', url: 'https://post.test/' } } }))
    override('Runtime.evaluate', () => ({ result: { value: 'complete' } }))
    await expect(page.gotoWithPost('https://ok.test/', { data: 'y' }, undefined, 1_000)).resolves.toBeUndefined()
    expect(conn.calls.some((c) => c.method === 'Page.getFrameTree')).toBe(true)
  })

  it('waits for load states, URLs and functions with timeouts', async () => {
    const { page, override, conn } = makePage({ url: 'https://a.test/path?x=1' })
    await page.evaluate('1')
    await page.waitForLoadState('load', { timeout: 500 })
    await page.waitForLoadState('domcontentloaded', { timeout: 500 })
    ;(page as unknown as { network: { lastActivity: number } | null }).network!.lastActivity = Date.now() - 600
    await page.waitForLoadState('networkidle', { timeout: 500 })
    override('Runtime.evaluate', () => ({ result: { value: 'loading' } }))
    await expect(page.waitForLoadState('load', { timeout: 1 })).rejects.toThrow(
      /page\.waitForLoadState: Timeout 1ms exceeded/,
    )

    override('Runtime.evaluate', defaultEvaluate)
    await page.waitForURL('https://a.test/path?x=1', { timeout: 100 })
    await page.waitForURL(/a\.test\/path/, { timeout: 100 })
    await page.waitForURL('https://a.test/*', { timeout: 100 })
    await page.waitForURL((u) => u.pathname === '/path', { timeout: 100 })
    await expect(page.waitForURL((u) => u.pathname === '/other', { timeout: 1 })).rejects.toThrow(/waitForURL/)
    await expect(page.waitForURL('https://a.test/other', { timeout: 1 })).rejects.toThrow(/waitForURL/)
    // Invalid URL input to a predicate is treated as non-matching.
    conn.emitEvent('Page.frameNavigated', { frame: { id: 'main', url: 'not a url' } })
    await flush()
    await expect(page.waitForURL((u) => u.pathname === '/', { timeout: 1 })).rejects.toThrow(/waitForURL/)

    override('Runtime.evaluate', () => ({ result: { value: false } }))
    await expect(page.waitForFunction(() => true, 1, { timeout: 1 })).rejects.toThrow(/waitForFunction/)
    let n = 0
    override('Runtime.evaluate', (method, params) => {
      expect(String(params.expression)).toContain('(x) => x > 0')
      expect(String(params.expression)).toContain('(3)')
      return { result: { value: ++n >= 2 } }
    })
    await page.waitForFunction((x: number) => x > 0, 3, { timeout: 500 })
    expect(n).toBe(2)
    override('Runtime.evaluate', () => {
      throw new Error('eval boom')
    })
    await expect(page.waitForFunction('document.readyState', undefined, { timeout: 1 })).rejects.toThrow(/waitForFunction/)
  })
})

describe('GuestPage DOM events, dialogs and network bridge', () => {
  it('handles console/pageerror events and nested frame removal', async () => {
    const { page, conn } = makePage({ url: 'https://a.test/' })
    await page.evaluate('1')
    const consoles: Array<{ type: string; text: string }> = []
    const errors: Error[] = []
    page.on('console', (msg: unknown) => {
      const m = msg as { type(): string; text(): string; location(): { url: string } }
      consoles.push({ type: m.type(), text: m.text() })
      expect(m.location().url).toBe('')
    })
    page.on('console', () => {
      throw new Error('listener throw')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    page.on('pageerror', (err: unknown) => errors.push(err as Error))
    conn.emitEvent('Runtime.consoleAPICalled', {
      type: 'warning',
      args: [{ value: 'a' }, { unserializableValue: 'NaN' }, { description: 'obj' }, { value: '' }, null],
    })
    conn.emitEvent('Runtime.consoleAPICalled', { type: 'assert', args: [{ value: 1 }] })
    conn.emitEvent('Runtime.exceptionThrown', {
      exceptionDetails: { exception: { description: 'RangeError: oops' } },
    })
    await flush()
    expect(consoles).toEqual([
      { type: 'warning', text: 'a NaN obj null' },
      { type: 'error', text: '1' },
    ])
    expect(errors[0]).toMatchObject({ name: 'RangeError', message: 'RangeError: oops' })
    warn.mockRestore()

    // frameAttached + nested frameDetached removes the entire subtree.
    conn.emitEvent('Page.frameAttached', { frameId: 'f1', parentFrameId: 'main' })
    conn.emitEvent('Page.frameAttached', { frameId: 'f2', parentFrameId: 'f1' })
    conn.emitEvent('Page.frameNavigated', { frame: { id: 'f1', parentId: 'main', url: 'https://f1/' } })
    conn.emitEvent('Page.frameNavigated', { frame: { id: 'f2', parentId: 'f1', url: 'https://f2/' } })
    conn.emitEvent('Page.navigatedWithinDocument', { frameId: 'f1', url: 'https://f1/#new' })
    await flush()
    expect(page.frames().map((f) => f.url())).toEqual(expect.arrayContaining(['https://f1/#new', 'https://f2/']))
    conn.emitEvent('Page.frameDetached', { frameId: 'f1' })
    await flush()
    expect(page.frames().map((f) => f.url())).not.toContain('https://f1/#new')
    expect(page.frames().map((f) => f.url())).not.toContain('https://f2/')

    // Main frame navigation resets refs/tree and notifies waiters.
    conn.emitEvent('Page.frameNavigated', { frame: { id: 'main', url: 'https://new-main/' } })
    conn.emitEvent('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://new-main/#h' })
    conn.emitEvent('Page.lifecycleEvent', { frameId: 'main', name: 'DOMContentLoaded' })
    conn.emitEvent('Page.lifecycleEvent', { frameId: 'main', name: 'load' })
    conn.emitEvent('Page.lifecycleEvent', { frameId: 'other', name: 'load' })
    conn.emitEvent('Page.domContentEventFired', {})
    conn.emitEvent('Page.loadEventFired', {})
    await flush()
    expect(page.url()).toBe('https://new-main/#h')
  })

  it('emits dialog events when watched and auto-dismisses unhandled dialogs', async () => {
    const { page, conn } = makePage({ url: 'https://a.test/' })
    await page.evaluate('1')
    conn.emitEvent('Page.javascriptDialogOpening', { type: 'prompt', message: 'Name?', defaultPrompt: 'def' })
    await flush()
    expect(conn.calls.filter((c) => c.method === 'Page.handleJavaScriptDialog')).toEqual([
      { method: 'Page.handleJavaScriptDialog', params: { accept: false }, options: undefined },
    ])

    const dialogs: Array<{ type: string; message: string; defaultValue: string }> = []
    page.on('dialog', (raw: unknown) => {
      const d = raw as {
        type(): string
        message(): string
        defaultValue(): string
        accept(text?: string): Promise<void>
        dismiss(): Promise<void>
      }
      dialogs.push({ type: d.type(), message: d.message(), defaultValue: d.defaultValue() })
      if (d.type() === 'prompt') void d.accept('Alice')
      else void d.dismiss()
      void d.dismiss() // second call is ignored
    })
    conn.emitEvent('Page.javascriptDialogOpening', { type: 'prompt', message: 'Name?', defaultPrompt: 'def' })
    conn.emitEvent('Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' })
    await flush()
    expect(dialogs).toEqual([
      { type: 'prompt', message: 'Name?', defaultValue: 'def' },
      { type: 'confirm', message: 'Sure?', defaultValue: '' },
    ])
    expect(conn.calls.filter((c) => c.method === 'Page.handleJavaScriptDialog')).toEqual([
      { method: 'Page.handleJavaScriptDialog', params: { accept: false }, options: undefined },
      { method: 'Page.handleJavaScriptDialog', params: { accept: true, promptText: 'Alice' }, options: undefined },
      { method: 'Page.handleJavaScriptDialog', params: { accept: false }, options: undefined },
    ])
  })

  it('bridges network events and waitForResponse with string/regex/predicate forms', async () => {
    const { page, conn, override } = makePage({ url: 'https://a.test/' })
    await page.evaluate('1')
    const events: string[] = []
    page.on('request', () => events.push('request'))
    page.on('response', () => events.push('response'))
    page.on('requestfailed', () => events.push('requestfailed'))
    override('Network.getResponseBody', () => ({ body: 'ok-body' }))
    const waitStr = page.waitForResponse('target', { timeout: 1_000 })
    const waitRe = page.waitForResponse(/target$/, { timeout: 1_000 })
    const waitFn = page.waitForResponse((res) => res.status() === 200, { timeout: 1_000 })
    await flush()
    conn.emitEvent('Network.requestWillBeSent', {
      requestId: 'r1',
      request: { url: 'https://a.test/target', method: 'GET' },
      type: 'Fetch',
    }, 'net-session')
    conn.emitEvent('Network.responseReceived', {
      requestId: 'r1',
      response: { status: 200, headers: { 'Content-Type': 'text/plain' } },
    }, 'net-session')
    conn.emitEvent('Network.loadingFinished', { requestId: 'r1' }, 'net-session')
    conn.emitEvent('Network.requestWillBeSent', {
      requestId: 'r2',
      request: { url: 'https://a.test/fail', method: 'POST' },
      type: 'XHR',
    })
    conn.emitEvent('Network.loadingFailed', { requestId: 'r2', errorText: 'net::ERR_FAILED' })
    await flush()
    const [s, r, f] = await Promise.all([waitStr, waitRe, waitFn])
    expect(s.url()).toBe('https://a.test/target')
    expect(r.status()).toBe(200)
    expect(f.serverAddr).toBeUndefined()
    await expect(s.text()).resolves.toBe('ok-body')
    expect(events).toEqual(['request', 'response', 'request', 'requestfailed'])

    const never = page.waitForResponse(() => false, { timeout: 1 })
    await expect(never).rejects.toThrow(/waitForResponse: Timeout 1ms/)

    const generic = page.waitForResponse(undefined, { timeout: 500 })
    await flush()
    conn.emitEvent('Network.responseReceived', { requestId: 'r3', response: { status: 204, headers: {} } })
    await expect(generic).resolves.toMatchObject({ status: expect.any(Function) })
    await expect(page.route()).rejects.toThrow('不支持请求拦截')
    await expect(page.unroute()).resolves.toBeUndefined()
    override('Runtime.evaluate', defaultEvaluate)
    const session = await page.context().newCDPSession()
    await expect((session as { send: (m: string, p?: Record<string, unknown>) => Promise<unknown> }).send('Echo.method', { a: 1 })).resolves.toEqual({})
    await expect((session as { detach: () => Promise<void> }).detach()).resolves.toBeUndefined()
  })

  it('handles connection close and dispose without leaving waiters hanging', async () => {
    const { page, conn } = makePage({ url: 'https://a.test/' })
    await page.evaluate('1')
    const closed = vi.fn()
    page.on('close', closed)
    const pending = page.waitForResponse(() => true, { timeout: 5_000 })
    conn.fireClose()
    await expect(pending).rejects.toThrow('应用内浏览器 CDP 连接已断开')
    expect(page.hasClosedConnection()).toBe(true)
    expect(closed).toHaveBeenCalledTimes(1)
    await expect(page.evaluate('1')).rejects.toThrow('应用内浏览器 CDP 连接已断开')
    conn.fireClose()
    expect(closed).toHaveBeenCalledTimes(1)

    const second = makePage()
    await second.page.evaluate('1')
    const waiting = second.page.waitForResponse(() => true, { timeout: 5_000 })
    second.page.dispose()
    await expect(waiting).rejects.toThrow('应用内浏览器会话已关闭')
    await expect(second.page.content()).rejects.toThrow('应用内浏览器会话已关闭')
  })

  it('covers defensive frame/result/listener branches', async () => {
    const { page, conn } = makePage()
    const priv = page as any
    priv.mergeFrameTree({}, undefined, false)
    priv.mergeFrameTree({ frame: null }, undefined, false)
    priv.mergeFrameTree({ frame: { id: 'loose' } }, undefined, true)
    expect(priv.frameForId('missing')).toBeUndefined()
    expect(priv.frameSession(undefined)).toBeUndefined()
    expect(priv.frameSession({ id: 'x', url: '', parentId: undefined, sessionId: undefined })).toBeUndefined()
    expect(priv.contextForFrame(undefined)).toBeUndefined()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    page.on('bad', () => {
      throw new Error('listener boom')
    })
    priv.emit('bad')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    conn.handler = async () => undefined
    await expect(priv.send('Echo.undefined')).resolves.toEqual({})
    const second = makePage().page as any
    await expect(second.rawSend('X')).rejects.toThrow('未建立')
    second.dispose()
    await expect(second.rawSend('X')).rejects.toThrow('已关闭')
  })
})
