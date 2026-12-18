// PLAN-webview-pivot wave 3: GuestPage raw-CDP mode — snapshot refs, selector
// host operations, input routing, check/select/files/drag and screenshots.
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import type { CdpEventMessage } from '../src/main/browser/backends/raw-cdp'
import { GuestPage } from '../src/main/browser/backends/GuestPage'
import { ELEMENT_RECT_FN, ELEMENT_VISIBLE_FN } from '../src/main/browser/backends/cdp-selector'

type Handler = (
  method: string,
  params: Record<string, unknown>,
  options?: { sessionId?: string },
) => unknown | Promise<unknown>

class FakeRawConn {
  childTargets = new Map()
  open = true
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
    this.open = false
    for (const h of [...this.closeHandlers]) h()
    this.closeHandlers.clear()
  }
}

class FakeGuest extends EventEmitter {
  id = 88
  url = 'https://host.test/'
  title = 'Host'
  zoom = 1
  reloads = 0

  getURL(): string {
    return this.url
  }
  getTitle(): string {
    return this.title
  }
  getZoomFactor(): number {
    return this.zoom
  }
  reload(): void {
    this.reloads++
    queueMicrotask(() => this.emit('did-navigate', {}, this.url))
  }
  loadURL(): Promise<void> {
    return Promise.resolve()
  }
}

function makePage() {
  const guest = new FakeGuest()
  const conn = new FakeRawConn()
  const overrides = new Map<string, Handler>()
  conn.handler = async (method, params, options) => {
    const custom = overrides.get(method)
    if (custom) return await custom(method, params, options)
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'main', url: guest.url } } }
      case 'Runtime.evaluate':
        return { result: { value: 1 } }
      case 'Page.captureScreenshot':
        return { data: Buffer.from('png-bytes').toString('base64') }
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
    isOverride(method: string): boolean {
      return overrides.has(method)
    },
  }
}

const handle = (objectId = 'h1', sessionId?: string) => ({
  objectId,
  ...(sessionId ? { sessionId } : {}),
})

describe('snapshot refs & selector host', () => {
  it('pulls an ARIA tree, assigns refs and resolves/validates stale refs', async () => {
    const { page, override, conn } = makePage()
    const tree = await page.pullAriaTree()
    expect(tree).toHaveLength(1)
    expect(tree[0].role).toBe('document')
    expect(tree[0].ref).toBe('e1')
    expect(tree[0].children?.[0]).toMatchObject({ role: 'button', name: 'OK', ref: 'e2' })

    expect(await page.countSelector('aria-ref=e2')).toBe(1)
    const resolved = await page.resolveHandle('aria-ref=e2')
    expect(resolved).toMatchObject({ objectId: 'resolved-1' })
    expect(await page.resolveHandle('aria-ref=nope')).toBeNull()
    expect(await page.resolveHandle('aria-ref=')).toBeNull()
    expect(await page.countSelector('aria-ref=nope')).toBe(0)

    // Detached DOM node: connected probe returns false -> count 0 / null.
    override('Runtime.callFunctionOn', () => ({ result: { value: false } }))
    expect(await page.resolveHandle('aria-ref=e2')).toBeNull()
    expect(await page.countSelector('aria-ref=e2')).toBe(0)
    // DOM.resolveNode failure is contained.
    override('Runtime.callFunctionOn', () => ({ result: { value: true } }))
    override('DOM.resolveNode', () => {
      throw new Error('node gone')
    })
    expect(await page.resolveHandle('aria-ref=e1')).toBeNull()
    expect(await page.countSelector('aria-ref=e1')).toBe(0)
    override('DOM.resolveNode', () => ({}))
    expect(await page.resolveHandle('aria-ref=e1')).toBeNull()
    expect(conn.calls.some((c) => c.method === 'Accessibility.getFullAXTree')).toBe(true)
  })

  it('resolves CSS handles and handles null/exception/null-subtype results', async () => {
    const { page, override } = makePage()
    override('Runtime.evaluate', () => ({ result: { objectId: 'css-1' } }))
    expect(await page.resolveHandle('#a', 2)).toMatchObject({ objectId: 'css-1' })
    override('Runtime.evaluate', () => ({ result: { objectId: 'x', subtype: 'null' } }))
    expect(await page.resolveHandle('#a')).toBeNull()
    override('Runtime.evaluate', () => ({ result: {} }))
    expect(await page.resolveHandle('#a')).toBeNull()
    override('Runtime.evaluate', () => ({ exceptionDetails: { text: 'bad selector' } }))
    expect(await page.resolveHandle('#a')).toBeNull()
    override('Runtime.evaluate', () => {
      throw new Error('eval failed')
    })
    expect(await page.resolveHandle('#a')).toBeNull()
    override('Runtime.evaluate', () => ({ result: { value: 4 } }))
    expect(await page.countSelector('li')).toBe(4)
    expect(await page.countSelector('li')).not.toBeNaN()
    override('Runtime.evaluate', () => ({ result: { value: '6' } }))
    expect(await page.countSelector('li')).toBe(6)
    override('Runtime.evaluate', () => ({ result: { value: null } }))
    expect(await page.countSelector('li')).toBe(0)
  })

  it('evaluates selector tails and handle helpers with the right session/arguments', async () => {
    const { page, override, conn } = makePage()
    override('Runtime.evaluate', (method, params) => {
      expect(String(params.expression)).toContain('__pmEls.map')
      return { result: { value: ['a', 'b'] } }
    })
    expect(await page.evalSelector('li', '__pmEls.map(x => x)')).toEqual(['a', 'b'])
    expect(await page.selectorAllTextContents('li')).toEqual(['a', 'b'])
    override('Runtime.evaluate', () => ({ result: { value: 'not-array' } }))
    expect(await page.selectorAllTextContents('li')).toEqual([])

    const calls: Array<Record<string, unknown>> = []
    override('Runtime.callFunctionOn', (method, params, options) => {
      calls.push({ ...params, sessionId: options?.sessionId })
      if (String(params.functionDeclaration).includes('return (fn)')) return { result: { value: 'custom' } }
      if (String(params.functionDeclaration).includes('this.innerText')) return { result: { value: 'Hello inner' } }
      if (String(params.functionDeclaration).includes('this.textContent')) return { result: { value: 'Hello' } }
      if (String(params.functionDeclaration).includes('this.value')) return { result: { value: 42 } }
      if (String(params.functionDeclaration).includes('getAttribute')) return { result: { value: 'attr-v' } }
      return { result: { value: true } }
    })
    const h = handle('h1', 's1')
    expect(await page.selectorElementTextContent('x', null, 'textContent')).toBeNull()
    expect(await page.selectorElementTextContent('x', h, 'textContent')).toBe('Hello')
    expect(await page.selectorElementTextContent('x', h, 'innerText')).toBe('Hello inner')
    expect(await page.selectorElementTextContent('x', h, 'inputValue')).toBe('42')
    expect(calls.every((c) => c.sessionId === 's1')).toBe(true)
    override('Runtime.callFunctionOn', () => ({ result: {} }))
    expect(await page.selectorElementTextContent('x', h, 'textContent')).toBeNull()
    expect(await page.selectorGetAttribute('x', h, 'data-k')).toBeNull()
    expect(await page.selectorGetAttribute('x', null, 'data-k')).toBeNull()
    override('Runtime.callFunctionOn', (method, params) => {
      if (String(params.functionDeclaration).includes('getAttribute')) return { result: { value: 'v' } }
      return { result: { value: undefined } }
    })
    expect(await page.selectorGetAttribute('x', h, 'data-k')).toBe('v')
    expect(await page.selectorIsVisible('x', null)).toBe(false)
    override('Runtime.callFunctionOn', () => ({ result: { value: true } }))
    expect(await page.selectorIsVisible('x', h)).toBe(true)

    override('Runtime.callFunctionOn', (method, params) => {
      if (String(params.functionDeclaration).includes('return (fn)')) return { result: { value: 99 } }
      if (String(params.functionDeclaration).includes('this.textContent')) return { result: { value: 'RefText' } }
      return { result: { value: true } }
    })
    expect(await page.evalOnHandle(h, 'fn')).toBe(99)
    const lastCall = calls.length
    expect(await page.evalOnHandle(h, 'fn', 'arg')).toBe(99)
    expect(conn.calls.some((c) => c.method === 'Runtime.callFunctionOn')).toBe(true)
    expect(lastCall).toBeGreaterThan(0)
    expect(await page.callHandle(h, 'function(){}', ['a'])).toBe(true)
    override('Runtime.callFunctionOn', () => ({ exceptionDetails: { text: 'boom' } }))
    await expect(page.evalOnHandle(h, 'fn')).rejects.toThrow('boom')

    // aria-ref handle text path and missing ref
    const registry = (page as unknown as { registry: { assign: (k: string, id: number) => string } }).registry
    const token = registry.assign('main', 10)
    override('Runtime.callFunctionOn', (method, params) => {
      if (String(params.functionDeclaration).includes('isConnected')) return { result: { value: true } }
      if (String(params.functionDeclaration).includes('textContent')) return { result: { value: 'FromRef' } }
      return { result: { value: true } }
    })
    override('DOM.resolveNode', () => ({ object: { objectId: 'ref-obj' } }))
    expect(await page.selectorAllTextContents(`aria-ref=${token}`)).toEqual(['FromRef'])
    expect(await page.selectorAllTextContents('aria-ref=missing')).toEqual([])
  })
})

describe('element state & mouse/keyboard helpers', () => {
  it('checks visibility, enabled, rect predicates and tolerates failures', async () => {
    const { page, override } = makePage()
    const h = handle('h1', 's1')
    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn === ELEMENT_VISIBLE_FN) return { result: { value: true } }
      if (fn.includes('this.disabled')) return { result: { value: true } }
      if (fn === ELEMENT_RECT_FN) return { result: { value: { x: 1, y: 2, width: 30, height: 40 } } }
      return { result: { value: null } }
    })
    expect(await page.handleVisible(h)).toBe(true)
    expect(await page.handleEnabled(h)).toBe(true)
    expect(await page.handleRect(h)).toEqual({ x: 1, y: 2, width: 30, height: 40 })
    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn === ELEMENT_VISIBLE_FN) return { result: { value: false } }
      if (fn.includes('this.disabled')) return { result: { value: false } }
      if (fn === ELEMENT_RECT_FN) return { result: { value: { x: 1, y: 2, width: 0, height: 4 } } }
      return { result: { value: null } }
    })
    expect(await page.handleVisible(h)).toBe(false)
    expect(await page.handleEnabled(h)).toBe(false)
    expect(await page.handleRect(h)).toBeNull()
    override('Runtime.callFunctionOn', (method, params) => {
      if (String(params.functionDeclaration) === ELEMENT_RECT_FN) return { result: { value: null } }
      if (String(params.functionDeclaration).includes('this.disabled')) return { result: { value: true } }
      return { result: { value: true } }
    })
    expect(await page.handleRect(h)).toBeNull()
    override('Runtime.callFunctionOn', () => {
      throw new Error('gone')
    })
    expect(await page.handleVisible(h)).toBe(false)
    expect(await page.handleEnabled(h)).toBe(false)
    expect(await page.handleRect(h)).toBeNull()
  })

  it('clicks/hovers elements via mouse input and reports wait failures', async () => {
    const { page, override, conn } = makePage()
    const h = handle('h1', 's1')
    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn === ELEMENT_VISIBLE_FN) return { result: { value: true } }
      if (fn.includes('this.disabled')) return { result: { value: true } }
      if (fn === ELEMENT_RECT_FN) return { result: { value: { x: 10, y: 20, width: 100, height: 40 } } }
      return { result: { value: true } }
    })
    await page.mouseClickHandle(h, { clickCount: 2, button: 'right' })
    const clicks = conn.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')
    expect(clicks.length).toBeGreaterThanOrEqual(3)
    expect(clicks.some((c) => c.params.type === 'mouseMoved' && c.options?.sessionId === 's1')).toBe(true)
    const pressed = clicks.filter((c) => c.params.type === 'mousePressed')
    expect(pressed).toHaveLength(2)
    expect(pressed[0].params).toMatchObject({ x: 60, y: 40, button: 'right', clickCount: 1 })
    expect(pressed[1].params).toMatchObject({ clickCount: 2 })

    conn.calls.length = 0
    await page.mouseHoverHandle(h)
    const hover = conn.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')
    expect(hover[0].params).toMatchObject({ type: 'mouseMoved', x: 60, y: 40 })
    expect(hover[0].options?.sessionId).toBe('s1')

    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn === ELEMENT_VISIBLE_FN) return { result: { value: false } }
      if (fn.includes('this.disabled')) return { result: { value: true } }
      return { result: { value: true } }
    })
    await expect(page.mouseClickHandle(h, { timeout: 1 })).rejects.toThrow(/element is not visible/)
    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn === ELEMENT_VISIBLE_FN) return { result: { value: true } }
      if (fn.includes('this.disabled')) return { result: { value: false } }
      return { result: { value: true } }
    })
    await expect(page.mouseHoverHandle(h, { timeout: 1 })).rejects.toThrow(/element is disabled/)
    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn === ELEMENT_RECT_FN) return { result: { value: null } }
      return { result: { value: true } }
    })
    await expect(page.mouseClickHandle(h, { timeout: 1 })).rejects.toThrow(/element not visible/)
  })

  it('focus/fill/press route input to the element session and mouse click clears it', async () => {
    const { page, override, conn } = makePage()
    const h = handle('h1', 's1')
    const fnCalls: string[] = []
    override('Runtime.callFunctionOn', (method, params) => {
      fnCalls.push(String(params.functionDeclaration))
      return { result: { value: true } }
    })
    await page.focusHandle(h)
    expect(conn.calls.filter((c) => c.method === 'Runtime.callFunctionOn').every((c) => c.options?.sessionId === 's1')).toBe(true)
    conn.calls.length = 0
    await page.keyboard.type('ab')
    const typed = conn.calls.filter((c) => c.method === 'Input.dispatchKeyEvent')
    expect(typed).toHaveLength(4)
    expect(typed.every((c) => c.options?.sessionId === 's1')).toBe(true)

    conn.calls.length = 0
    await page.fillHandle(h, 'hello')
    const fillCalls = conn.calls.filter((c) => c.method === 'Runtime.callFunctionOn')
    expect(fillCalls).toHaveLength(2)
    expect(String(fillCalls[0].params.functionDeclaration)).toContain('HTMLInputElement.prototype')
    expect(fillCalls[0].params.arguments).toEqual([{ value: 'hello' }])
    expect(String(fillCalls[1].params.functionDeclaration)).toContain('this.focus')
    expect(fillCalls.every((c) => c.options?.sessionId === 's1')).toBe(true)

    conn.calls.length = 0
    await page.pressSequentiallyHandle(h, 'é!', 0)
    const seq = conn.calls.filter((c) => c.method === 'Input.insertText' || c.method === 'Input.dispatchKeyEvent')
    expect(seq.map((c) => c.method)).toContain('Input.insertText')
    expect(seq.every((c) => c.options?.sessionId === 's1')).toBe(true)

    conn.calls.length = 0
    await page.pressOnHandle(h, 'Enter')
    expect(conn.calls.filter((c) => c.method === 'Input.dispatchKeyEvent').every((c) => c.options?.sessionId === 's1')).toBe(true)
    expect(fnCalls.length).toBeGreaterThan(0)

    // fillHandle tolerates focus failure after filling...
    let fillAttempt = 0
    override('Runtime.callFunctionOn', () => {
      fillAttempt++
      if (fillAttempt === 2) throw new Error('focus fail')
      return { result: { value: true } }
    })
    await expect(page.fillHandle(h, 'x')).resolves.toBeUndefined()
    // ...but surfaces a failure of the fill call itself.
    override('Runtime.callFunctionOn', () => {
      throw new Error('fill fail')
    })
    await expect(page.fillHandle(h, 'x')).rejects.toThrow('fill fail')
    override('Runtime.callFunctionOn', () => ({ result: { value: true } }))
    conn.calls.length = 0
    await page.fillHandle(h, 'x')

    // mouse.click resets the active session; keyboard then goes to the root session.
    conn.calls.length = 0
    await page.mouse.click(5, 6)
    await page.keyboard.press('a')
    const keyAfterMouse = conn.calls.find((c) => c.method === 'Input.dispatchKeyEvent')
    expect(keyAfterMouse?.options).toBeUndefined()
    await page.keyboard.down('Shift')
    await page.keyboard.up('Shift')
    await page.keyboard.insertText('x')
    expect(conn.calls.some((c) => c.method === 'Input.insertText' && c.params.text === 'x')).toBe(true)
  })

  it('checks/unchecks via click and selection/files/drag/screenshot handles', async () => {
    const { page, override, conn, guest } = makePage()
    const h = handle('h1', 's1')
    let state: boolean | null = false
    let stateReads = 0
    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn.includes('aria-checked')) {
        stateReads++
        return { result: { value: state } }
      }
      if (fn === ELEMENT_VISIBLE_FN) return { result: { value: true } }
      if (fn.includes('this.disabled')) return { result: { value: true } }
      if (fn === ELEMENT_RECT_FN) return { result: { value: { x: 0, y: 0, width: 20, height: 20 } } }
      if (fn.includes('scrollX')) return { result: { value: { x: 5, y: 6 } } }
      if (fn.includes('this.tagName !==')) return { result: { value: true } }
      if (fn.includes('SELECT')) return { result: { value: true } }
      return { result: { value: true } }
    })
    override('Input.dispatchMouseEvent', (method, params) => {
      if (params.type === 'mousePressed') state = true
      return {}
    })
    await page.checkHandle(h, true, 500)
    expect(state).toBe(true)
    expect(stateReads).toBeGreaterThanOrEqual(2)
    // Already checked is a no-op.
    const readsBefore = stateReads
    conn.calls.length = 0
    await page.checkHandle(h, true, 500)
    expect(stateReads).toBe(readsBefore + 1)
    expect(conn.calls.some((c) => c.method === 'Input.dispatchMouseEvent')).toBe(false)

    // Non-checkable element throws.
    state = null
    await expect(page.checkHandle(h, true, 50)).rejects.toThrow('element is not checkable')

    // Uncheck that never settles times out.
    state = true
    override('Input.dispatchMouseEvent', () => ({}))
    await expect(page.checkHandle(h, false, 5)).rejects.toThrow(/locator\.uncheck: Timeout 5ms/)

    // selectOption success then option-not-found.
    override('Runtime.callFunctionOn', (method, params) => {
      if (String(params.functionDeclaration).includes('HTMLSelectElement')) {
        return { result: { value: params.arguments?.[0] && (params.arguments[0] as { value?: string }).value === 'b' } }
      }
      return { result: { value: true } }
    })
    await page.selectOptionHandle(h, 'b')
    await expect(page.selectOptionHandle(h, 'missing')).rejects.toThrow('option not found: missing')

    // setInputFiles parses JSON arrays/strings and falls back to nodeId.
    override('DOM.setFileInputFiles', (method, params) => {
      if ((params.objectId as string) === 'h1') throw new Error('objectId rejected')
      return {}
    })
    override('DOM.describeNode', () => ({ node: { nodeId: 7 } }))
    await page.setInputFilesHandle(h, JSON.stringify(['/a', '/b']))
    const fileCalls = conn.calls.filter((c) => c.method === 'DOM.setFileInputFiles')
    expect(fileCalls[0].params).toEqual({ objectId: 'h1', files: ['/a', '/b'] })
    expect(fileCalls[0].options?.sessionId).toBe('s1')
    expect(fileCalls[1].params).toEqual({ nodeId: 7, files: ['/a', '/b'] })
    // direct objectId success handles plain string / invalid JSON
    override('DOM.setFileInputFiles', () => ({}))
    conn.calls.length = 0
    await page.setInputFilesHandle(h, 'plain-path')
    expect(conn.calls.find((c) => c.method === 'DOM.setFileInputFiles')?.params.files).toEqual(['plain-path'])
    override('Runtime.evaluate', (method, params) => {
      if (String(params.expression).includes('__pmResolveSelector')) return { result: { objectId: 'target' } }
      return { result: { objectId: 'x' } }
    })
    override('DOM.setFileInputFiles', (method, params) => {
      if ((params.objectId as string) === 'h1') throw new Error('no')
      return {}
    })
    override('DOM.describeNode', () => ({}))
    await expect(page.setInputFilesHandle(h, 'path')).rejects.toThrow('cannot resolve input node')

    // dragHandleTo: target must resolve; success emits press-move-release path.
    override('Runtime.evaluate', () => ({ result: {} }))
    await expect(page.dragHandleTo(h, '.missing', 50)).rejects.toThrow(/target not found/)
    override('Runtime.evaluate', () => ({ result: { objectId: 'target' } }))
    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn === ELEMENT_VISIBLE_FN) return { result: { value: true } }
      if (fn.includes('this.disabled')) return { result: { value: true } }
      if (fn === ELEMENT_RECT_FN) {
        return {
          result: {
            value: params.objectId === 'target' ? { x: 100, y: 100, width: 20, height: 20 } : { x: 0, y: 0, width: 20, height: 20 },
          },
        }
      }
      return { result: { value: true } }
    })
    conn.calls.length = 0
    await page.dragHandleTo(h, '.target', 500)
    const dragEvents = conn.calls.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params.type)
    expect(dragEvents).toContain('mousePressed')
    expect(dragEvents).toContain('mouseReleased')
    expect(dragEvents.filter((t) => t === 'mouseMoved').length).toBeGreaterThanOrEqual(6)

    // screenshotHandle clips with scroll+zoom; errors on missing node/data.
    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn === ELEMENT_RECT_FN) return { result: { value: { x: 0, y: 0, width: 20, height: 20 } } }
      if (fn.includes('scrollX')) return { result: { value: { x: 5, y: 6 } } }
      return { result: { value: true } }
    })
    await expect(page.screenshotHandle(h)).resolves.toEqual(Buffer.from('png-bytes'))
    conn.calls.length = 0
    await page.screenshotHandle(h)
    const clipCall = conn.calls.find((c) => c.method === 'Page.captureScreenshot')!
    expect(clipCall.params).toMatchObject({
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 5, y: 6, width: 20, height: 20, scale: 1 },
    })
    guest.zoom = 2
    override('Runtime.callFunctionOn', (method, params) => {
      const fn = String(params.functionDeclaration)
      if (fn === ELEMENT_RECT_FN) return { result: { value: { x: 10, y: 20, width: 30, height: 40 } } }
      if (fn.includes('scrollX')) return { result: { value: { x: 5, y: 6 } } }
      throw new Error('scroll fail')
    })
    conn.calls.length = 0
    await page.screenshotHandle(h)
    const zoomCall = conn.calls.find((c) => c.method === 'Page.captureScreenshot')!
    expect(zoomCall.params.clip).toEqual({ x: 30, y: 52, width: 60, height: 80, scale: 1 })
    override('Runtime.callFunctionOn', () => ({ result: { value: null } }))
    await expect(page.screenshotHandle(h)).rejects.toThrow('element not visible')
    override('Runtime.callFunctionOn', (method, params) => {
      if (String(params.functionDeclaration) === ELEMENT_RECT_FN) return { result: { value: { x: 1, y: 1, width: 5, height: 5 } } }
      if (String(params.functionDeclaration).includes('scrollX')) return { result: { value: { x: 0, y: 0 } } }
      return { result: { value: true } }
    })
    override('Page.captureScreenshot', () => ({ data: '' }))
    await expect(page.screenshotHandle(h)).rejects.toThrow('empty capture')
  })

  it('captures viewport/fullPage screenshots with clip and zoom semantics', async () => {
    const { page, override, conn, guest } = makePage()
    await page.screenshot()
    let call = conn.calls.find((c) => c.method === 'Page.captureScreenshot')!
    expect(call.params).toEqual({ format: 'png' })

    guest.zoom = 1.5
    override('Page.getLayoutMetrics', () => ({ cssContentSize: { width: 800, height: 600 } }))
    conn.calls.length = 0
    await page.screenshot({ fullPage: true })
    call = conn.calls.find((c) => c.method === 'Page.captureScreenshot')!
    expect(call.params).toEqual({
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 1200, height: 900, scale: 1 },
    })

    override('Page.getLayoutMetrics', () => ({ cssContentSize: { width: 0, height: 600 } }))
    conn.calls.length = 0
    await page.screenshot({ fullPage: true })
    call = conn.calls.find((c) => c.method === 'Page.captureScreenshot')!
    expect(call.params).toEqual({ format: 'png' })

    override('Page.getLayoutMetrics', () => ({}))
    conn.calls.length = 0
    await page.screenshot({ fullPage: true })
    expect(conn.calls.find((c) => c.method === 'Page.captureScreenshot')?.params).toEqual({ format: 'png' })

    override('Page.captureScreenshot', () => ({}))
    await expect(page.screenshot()).rejects.toThrow('page.screenshot: empty capture')
    vi.restoreAllMocks()
  })
})
