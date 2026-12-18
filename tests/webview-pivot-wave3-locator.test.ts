// PLAN-webview-pivot wave 3: CdpLocator maps Playwright's locator subset onto
// the GuestPage LocatorHost primitives.
import { describe, expect, it, vi } from 'vitest'
import { CdpLocator, type ElementHandle, type LocatorHost } from '../src/main/browser/backends/cdp-locator'

const handle: ElementHandle = { objectId: 'obj-1', sessionId: 'sess-1', frameId: 'frame-1' }

function makeHost(overrides: Partial<LocatorHost> = {}) {
  const host: LocatorHost = {
    resolveHandle: vi.fn(async () => handle),
    countSelector: vi.fn(async () => 2),
    evalSelector: vi.fn(async () => null),
    evalOnHandle: vi.fn(async () => 'evaluated'),
    callHandle: vi.fn(async () => null),
    handleVisible: vi.fn(async () => true),
    handleEnabled: vi.fn(async () => true),
    handleRect: vi.fn(async () => ({ x: 1, y: 2, width: 30, height: 40 })),
    mouseClickHandle: vi.fn(async () => {}),
    mouseHoverHandle: vi.fn(async () => {}),
    focusHandle: vi.fn(async () => {}),
    fillHandle: vi.fn(async () => {}),
    pressSequentiallyHandle: vi.fn(async () => {}),
    pressOnHandle: vi.fn(async () => {}),
    checkHandle: vi.fn(async () => {}),
    selectOptionHandle: vi.fn(async () => {}),
    setInputFilesHandle: vi.fn(async () => {}),
    dragHandleTo: vi.fn(async () => {}),
    screenshotHandle: vi.fn(async () => Buffer.from('png')),
    ariaSnapshotString: vi.fn(async () => '- document'),
    waitForTimeout: vi.fn(async () => {}),
    selectorElementTextContent: vi.fn(async () => 'text'),
    selectorGetAttribute: vi.fn(async () => 'attr'),
    selectorAllTextContents: vi.fn(async () => ['a', 'b']),
    selectorIsVisible: vi.fn(async () => true),
    ...overrides,
  }
  return host
}

describe('CdpLocator read operations', () => {
  it('delegates count/read operations and tolerates missing handles', async () => {
    const host = makeHost()
    const loc = new CdpLocator(host, '#a')
    expect(await loc.count()).toBe(2)
    expect(host.countSelector).toHaveBeenCalledWith('#a')
    expect(await loc.textContent()).toBe('text')
    expect(host.selectorElementTextContent).toHaveBeenCalledWith('#a', handle, 'textContent')
    expect(await loc.innerText()).toBe('text')
    expect(await loc.allTextContents()).toEqual(['a', 'b'])
    expect(await loc.allInnerTexts()).toEqual(['a', 'b'])
    expect(await loc.getAttribute('href')).toBe('attr')
    expect(host.selectorGetAttribute).toHaveBeenCalledWith('#a', handle, 'href')
    expect(await loc.inputValue()).toBe('text')
    expect(await loc.isVisible()).toBe(true)
    expect(await loc.isHidden()).toBe(false)
    expect(await loc.isEnabled()).toBe(true)
    expect(await loc.isDisabled()).toBe(false)

    const missing = makeHost({ resolveHandle: vi.fn(async () => null) })
    const ml = new CdpLocator(missing, '#none')
    expect(await ml.textContent()).toBeNull()
    expect(await ml.getAttribute('id')).toBeNull()
    expect(await ml.isVisible()).toBe(false)
    expect(await ml.isHidden()).toBe(true)
    expect(await ml.isEnabled()).toBe(false)
    expect(await ml.isDisabled()).toBe(false)
    await expect(ml.innerText({ timeout: 123 })).rejects.toThrow('locator.innerText: Timeout 123ms exceeded')
    await expect(ml.inputValue({ timeout: 45 })).rejects.toThrow('locator.inputValue: Timeout 45ms exceeded')
  })

  it('handles null text, inputValue and attributes from the host', async () => {
    const host = makeHost({
      selectorElementTextContent: vi.fn(async () => null),
      selectorGetAttribute: vi.fn(async () => null),
    })
    const loc = new CdpLocator(host, '#a')
    expect(await loc.textContent()).toBeNull()
    expect(await loc.innerText()).toBe('')
    expect(await loc.inputValue()).toBe('')
    expect(await loc.getAttribute('x')).toBeNull()
  })

  it('evaluates functions and strings on the resolved handle', async () => {
    const host = makeHost()
    const loc = new CdpLocator(host, '#a')
    expect(await loc.evaluate('return this.id')).toBe('evaluated')
    expect(host.evalOnHandle).toHaveBeenCalledWith(handle, 'return this.id', undefined)
    function fn(this: Element, el: Element, arg: number): number {
      return arg
    }
    await loc.evaluate(fn, 7)
    expect(host.evalOnHandle).toHaveBeenLastCalledWith(handle, fn.toString(), 7)
    const missing = makeHost({ resolveHandle: vi.fn(async () => null) })
    await expect(new CdpLocator(missing, '#none').evaluate('1')).rejects.toThrow('locator.evaluate: element not found')
  })

  it('renders aria snapshots and JSON trees', async () => {
    const host = makeHost()
    const loc = new CdpLocator(host, 'html')
    expect(await loc.ariaSnapshot()).toBe('- document')
    expect(host.ariaSnapshotString).toHaveBeenCalledWith('html', handle)
    await expect(loc.ariaSnapshotJSON({ mode: 'ai' })).resolves.toEqual([])
    const tree = [{ role: 'document', ref: 'e1' }]
    ;(host as unknown as { pullAriaTree?: () => Promise<unknown> }).pullAriaTree = vi.fn(async () => tree)
    await expect(loc.ariaSnapshotJSON()).resolves.toEqual(tree)
    const missing = makeHost({ resolveHandle: vi.fn(async () => Promise.reject(new Error('gone'))) })
    await expect(new CdpLocator(missing, 'html').ariaSnapshotJSON()).resolves.toEqual([])
  })
})

describe('CdpLocator.waitFor', () => {
  it('waits for visible/attached states', async () => {
    let calls = 0
    const visible = makeHost({
      resolveHandle: vi.fn(async () => (++calls >= 2 ? handle : null)),
      handleVisible: vi.fn(async () => true),
    })
    await new CdpLocator(visible, '#x').waitFor({ state: 'visible', timeout: 1_000 })
    expect(calls).toBe(2)
    await new CdpLocator(makeHost(), '#x').waitFor({ state: 'attached' })
    await new CdpLocator(makeHost({ resolveHandle: vi.fn(async () => null) }), '#x').waitFor({ state: 'detached' })
    await new CdpLocator(makeHost({ resolveHandle: vi.fn(async () => null) }), '#x').waitFor({ state: 'hidden' })
    await new CdpLocator(makeHost({ handleVisible: vi.fn(async () => false) }), '#x').waitFor({ state: 'hidden' })
  })

  it('times out with the requested state in the error', async () => {
    const host = makeHost({ resolveHandle: vi.fn(async () => null), waitForTimeout: vi.fn(async () => {}) })
    await expect(new CdpLocator(host, '#missing').waitFor({ state: 'visible', timeout: 1 })).rejects.toThrow(
      /locator\.waitFor: Timeout 1ms exceeded\. state=visible selector=#missing/,
    )
  })
})

describe('CdpLocator actions', () => {
  it('clicks, double-clicks and hovers through the host', async () => {
    const host = makeHost()
    const loc = new CdpLocator(host, '#b')
    await loc.click()
    expect(host.mouseClickHandle).toHaveBeenLastCalledWith(handle, { clickCount: 1, button: 'left', timeout: 8_000 })
    await loc.click({ button: 'right', clickCount: 3, timeout: 50 })
    expect(host.mouseClickHandle).toHaveBeenLastCalledWith(handle, { clickCount: 3, button: 'right', timeout: 50 })
    await loc.dblclick({ button: 'middle', timeout: 60 })
    expect(host.mouseClickHandle).toHaveBeenLastCalledWith(handle, { clickCount: 2, button: 'middle', timeout: 60 })
    await loc.hover({ timeout: 70 })
    expect(host.mouseHoverHandle).toHaveBeenCalledWith(handle, { timeout: 70 })
  })

  it('focuses and produces host-backed input/clipboard actions', async () => {
    const host = makeHost()
    const loc = new CdpLocator(host, '#in')
    await loc.focus()
    expect(host.focusHandle).toHaveBeenCalledWith(handle)
    await loc.fill('abc', { timeout: 10 })
    expect(host.fillHandle).toHaveBeenCalledWith(handle, 'abc')
    await loc.pressSequentially('hi', { delay: 5 })
    expect(host.focusHandle).toHaveBeenCalledTimes(2)
    expect(host.pressSequentiallyHandle).toHaveBeenCalledWith(handle, 'hi', 5)
    await loc.type('yo')
    expect(host.pressSequentiallyHandle).toHaveBeenLastCalledWith(handle, 'yo', 0)
    await loc.press('Enter', { delay: 2 })
    expect(host.focusHandle).toHaveBeenCalledTimes(4)
    expect(host.pressOnHandle).toHaveBeenCalledWith(handle, 'Enter', 2)
    await loc.check()
    expect(host.checkHandle).toHaveBeenLastCalledWith(handle, true, 8_000)
    await loc.uncheck({ timeout: 20 })
    expect(host.checkHandle).toHaveBeenLastCalledWith(handle, false, 20)
    await expect(loc.selectOption('a')).resolves.toEqual(['a'])
    expect(host.selectOptionHandle).toHaveBeenCalledWith(handle, 'a')
    await expect(loc.selectOption(['b', 'c'])).resolves.toEqual(['b'])
    expect(host.selectOptionHandle).toHaveBeenLastCalledWith(handle, 'b')
    await loc.setInputFiles('/tmp/one.txt')
    expect(host.setInputFilesHandle).toHaveBeenCalledWith(handle, JSON.stringify(['/tmp/one.txt']))
    await loc.setInputFiles(['/tmp/a', '/tmp/b'])
    expect(host.setInputFilesHandle).toHaveBeenLastCalledWith(handle, JSON.stringify(['/tmp/a', '/tmp/b']))
  })

  it('scrolls, measures, screenshots and drags', async () => {
    const host = makeHost()
    const loc = new CdpLocator(host, '#a')
    await loc.scrollIntoViewIfNeeded()
    await expect(loc.boundingBox()).resolves.toEqual({ x: 1, y: 2, width: 30, height: 40 })
    expect(host.handleRect).toHaveBeenCalledTimes(2)
    await expect(loc.screenshot({ timeout: 30 })).resolves.toEqual(Buffer.from('png'))
    expect(host.screenshotHandle).toHaveBeenCalledWith(handle, 30)
    await loc.dragTo(new CdpLocator(host, '#target'), { timeout: 40 })
    expect(host.dragHandleTo).toHaveBeenCalledWith(handle, '#target', 40)

    const missing = makeHost({ resolveHandle: vi.fn(async () => null) })
    const ml = new CdpLocator(missing, '#none')
    await ml.scrollIntoViewIfNeeded()
    expect(await ml.boundingBox()).toBeNull()
    expect(missing.handleRect).not.toHaveBeenCalled()
  })

  it('reports timeout errors for missing elements on required actions', async () => {
    const host = makeHost({ resolveHandle: vi.fn(async () => null) })
    const loc = new CdpLocator(host, '#missing')
    await expect(loc.click({ timeout: 11 })).rejects.toThrow('locator.click: Timeout 11ms exceeded. selector=#missing')
    await expect(loc.hover({ timeout: 12 })).rejects.toThrow('locator.hover: Timeout 12ms exceeded')
    await expect(loc.focus()).rejects.toThrow('locator.focus: element not found')
    await expect(loc.fill('x', { timeout: 13 })).rejects.toThrow('locator.fill: Timeout 13ms exceeded')
    await expect(loc.pressSequentially('x', { timeout: 14 })).rejects.toThrow('locator.pressSequentially: Timeout 14ms exceeded')
    await expect(loc.press('a', { timeout: 15 })).rejects.toThrow('locator.press: Timeout 15ms exceeded')
    await expect(loc.check({ timeout: 16 })).rejects.toThrow('locator.check: Timeout 16ms exceeded')
    await expect(loc.uncheck({ timeout: 17 })).rejects.toThrow('locator.uncheck: Timeout 17ms exceeded')
    await expect(loc.selectOption('a', { timeout: 18 })).rejects.toThrow('locator.selectOption: Timeout 18ms exceeded')
    await expect(loc.setInputFiles('a', { timeout: 19 })).rejects.toThrow('locator.setInputFiles: Timeout 19ms exceeded')
    await expect(loc.screenshot({ timeout: 20 })).rejects.toThrow('locator.screenshot: Timeout 20ms exceeded')
    await expect(loc.dragTo(new CdpLocator(host, '#t'), { timeout: 21 })).rejects.toThrow('locator.dragTo: Timeout 21ms exceeded')
  })
})
