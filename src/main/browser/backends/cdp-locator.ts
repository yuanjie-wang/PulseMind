// ── Playwright-Locator subset for raw-CDP guests ──
// runPlaywrightOp / takeDomSnapshot / screenshot helpers call the same locator
// surface as Playwright pages. This thin class maps every operation onto the
// host GuestPage's raw-CDP primitives (Runtime/DOM/Input/Page.captureScreenshot),
// keeping PlaywrightCommands backend-agnostic without a Playwright Page object.

export interface ElementHandle {
  objectId: string
  sessionId?: string
  frameId?: string
}

export interface LocatorHost {
  resolveHandle(selector: string, index?: number): Promise<ElementHandle | null>
  countSelector(selector: string): Promise<number>
  evalSelector<T = unknown>(selector: string, tail: string): Promise<T>
  evalOnHandle<T = unknown>(handle: ElementHandle, fnSource: string, arg?: unknown): Promise<T>
  callHandle<T = unknown>(handle: ElementHandle, fnDecl: string, args?: unknown[]): Promise<T>
  handleVisible(handle: ElementHandle): Promise<boolean>
  handleEnabled(handle: ElementHandle): Promise<boolean>
  handleRect(handle: ElementHandle): Promise<{ x: number; y: number; width: number; height: number } | null>
  mouseClickHandle(handle: ElementHandle, options?: { clickCount?: number; button?: string; timeout?: number }): Promise<void>
  mouseHoverHandle(handle: ElementHandle, options?: { timeout?: number }): Promise<void>
  focusHandle(handle: ElementHandle): Promise<void>
  fillHandle(handle: ElementHandle, value: string): Promise<void>
  pressSequentiallyHandle(handle: ElementHandle, text: string, delay?: number): Promise<void>
  pressOnHandle(handle: ElementHandle, key: string, delay?: number): Promise<void>
  checkHandle(handle: ElementHandle, checked: boolean, timeout?: number): Promise<void>
  selectOptionHandle(handle: ElementHandle, value: string): Promise<void>
  setInputFilesHandle(handle: ElementHandle, files: string): Promise<void>
  dragHandleTo(handle: ElementHandle, targetSelector: string, timeout?: number): Promise<void>
  screenshotHandle(handle: ElementHandle, timeout?: number): Promise<Buffer>
  ariaSnapshotString(selector: string, handle: ElementHandle | null): Promise<string>
  waitForTimeout(ms: number): Promise<void>
  selectorElementTextContent(selector: string, handle: ElementHandle | null, mode: 'textContent' | 'innerText' | 'inputValue'): Promise<string | null>
  selectorGetAttribute(selector: string, handle: ElementHandle | null, name: string): Promise<string | null>
  selectorAllTextContents(selector: string): Promise<string[]>
  selectorIsVisible(selector: string, handle: ElementHandle | null): Promise<boolean>
}

function timeoutError(message: string): Error {
  return new Error(message)
}

export class CdpLocator {
  constructor(
    readonly host: LocatorHost,
    readonly selector: string,
  ) {}

  private async handleOrNull(index = 0): Promise<ElementHandle | null> {
    return this.host.resolveHandle(this.selector, index)
  }

  async count(): Promise<number> {
    return this.host.countSelector(this.selector)
  }

  async textContent(_options?: { timeout?: number }): Promise<string | null> {
    const handle = await this.handleOrNull()
    if (!handle) return null
    return this.host.selectorElementTextContent(this.selector, handle, 'textContent')
  }

  async innerText(options?: { timeout?: number }): Promise<string> {
    const handle = await this.handleOrNull()
    if (!handle) throw timeoutError(`locator.innerText: Timeout ${options?.timeout ?? 8000}ms exceeded`)
    return (await this.host.selectorElementTextContent(this.selector, handle, 'innerText')) ?? ''
  }

  async allTextContents(): Promise<string[]> {
    return this.host.selectorAllTextContents(this.selector)
  }

  async allInnerTexts(): Promise<string[]> {
    return this.host.selectorAllTextContents(this.selector)
  }

  async getAttribute(name: string, _options?: { timeout?: number }): Promise<string | null> {
    const handle = await this.handleOrNull()
    if (!handle) return null
    return this.host.selectorGetAttribute(this.selector, handle, name)
  }

  async inputValue(options?: { timeout?: number }): Promise<string> {
    const handle = await this.handleOrNull()
    if (!handle) throw timeoutError(`locator.inputValue: Timeout ${options?.timeout ?? 8000}ms exceeded`)
    return (await this.host.selectorElementTextContent(this.selector, handle, 'inputValue')) ?? ''
  }

  async isVisible(): Promise<boolean> {
    const handle = await this.handleOrNull()
    if (!handle) return false
    return this.host.selectorIsVisible(this.selector, handle)
  }

  async isHidden(): Promise<boolean> {
    return !(await this.isVisible())
  }

  async isEnabled(): Promise<boolean> {
    const handle = await this.handleOrNull()
    if (!handle) return false
    return this.host.handleEnabled(handle)
  }

  async isDisabled(): Promise<boolean> {
    const handle = await this.handleOrNull()
    if (!handle) return false
    return !(await this.host.handleEnabled(handle))
  }

  async evaluate<T = unknown, A = unknown>(pageFunction: ((el: Element, arg: A) => T | Promise<T>) | string, arg?: A): Promise<T> {
    const handle = await this.handleOrNull()
    if (!handle) throw timeoutError('locator.evaluate: element not found')
    const source = typeof pageFunction === 'string' ? pageFunction : pageFunction.toString()
    return this.host.evalOnHandle<T>(handle, source, arg)
  }

  async ariaSnapshot(_options?: { timeout?: number }): Promise<string> {
    const handle = await this.handleOrNull()
    return this.host.ariaSnapshotString(this.selector, handle)
  }

  async ariaSnapshotJSON(_options?: { mode?: string; timeout?: number }): Promise<unknown> {
    // Only `page.locator('html').ariaSnapshotJSON({mode:'ai'})` is consumed
    // (snapshot-refs.ts); the host expands it to the full snapshot tree.
    const handle = await this.handleOrNull().catch(() => null)
    void handle
    return (this.host as unknown as { pullAriaTree?: () => Promise<unknown> }).pullAriaTree?.() ?? []
  }

  async waitFor(options?: { state?: 'visible' | 'hidden' | 'attached' | 'detached'; timeout?: number }): Promise<void> {
    const state = options?.state ?? 'visible'
    const timeout = Math.max(1, options?.timeout ?? 15_000)
    const deadline = Date.now() + timeout
    while (true) {
      const handle = await this.handleOrNull().catch(() => null)
      let met = false
      if (state === 'attached') met = handle != null
      else if (state === 'detached') met = handle == null
      else if (state === 'visible') met = handle != null && (await this.host.handleVisible(handle))
      else met = handle == null || !(await this.host.handleVisible(handle))
      if (met) return
      if (Date.now() >= deadline) {
        throw timeoutError(`locator.waitFor: Timeout ${timeout}ms exceeded. state=${state} selector=${this.selector}`)
      }
      await this.host.waitForTimeout(80)
    }
  }

  private async requireHandle(timeout: number, op: string): Promise<ElementHandle> {
    const handle = await this.handleOrNull().catch(() => null)
    if (!handle) throw timeoutError(`locator.${op}: Timeout ${timeout}ms exceeded. selector=${this.selector}`)
    return handle
  }

  async click(options?: { timeout?: number; button?: string; clickCount?: number; delay?: number }): Promise<void> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'click')
    await this.host.mouseClickHandle(handle, {
      clickCount: options?.clickCount ?? 1,
      button: options?.button ?? 'left',
      timeout,
    })
  }

  async dblclick(options?: { timeout?: number; button?: string }): Promise<void> {
    await this.click({ timeout: options?.timeout, button: options?.button, clickCount: 2 })
  }

  async hover(options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'hover')
    await this.host.mouseHoverHandle(handle, { timeout })
  }

  async focus(): Promise<void> {
    const handle = await this.handleOrNull()
    if (!handle) throw timeoutError('locator.focus: element not found')
    await this.host.focusHandle(handle)
  }

  async fill(value: string, options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'fill')
    await this.host.fillHandle(handle, value)
  }

  async pressSequentially(text: string, options?: { timeout?: number; delay?: number }): Promise<void> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'pressSequentially')
    await this.host.focusHandle(handle)
    await this.host.pressSequentiallyHandle(handle, text, options?.delay ?? 0)
  }

  async type(text: string, options?: { timeout?: number; delay?: number }): Promise<void> {
    await this.pressSequentially(text, options)
  }

  async press(key: string, options?: { timeout?: number; delay?: number }): Promise<void> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'press')
    await this.host.focusHandle(handle)
    await this.host.pressOnHandle(handle, key, options?.delay ?? 0)
  }

  async check(options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'check')
    await this.host.checkHandle(handle, true, timeout)
  }

  async uncheck(options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'uncheck')
    await this.host.checkHandle(handle, false, timeout)
  }

  async selectOption(values: string | string[], options?: { timeout?: number }): Promise<string[]> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'selectOption')
    const value = Array.isArray(values) ? values[0] : values
    await this.host.selectOptionHandle(handle, String(value ?? ''))
    return [String(value ?? '')]
  }

  async setInputFiles(files: string | string[], options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'setInputFiles')
    const list = Array.isArray(files) ? files : [files]
    await this.host.setInputFilesHandle(handle, JSON.stringify(list))
  }

  async scrollIntoViewIfNeeded(_options?: { timeout?: number }): Promise<void> {
    const handle = await this.handleOrNull()
    if (handle) await this.host.handleRect(handle)
  }

  async boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null> {
    const handle = await this.handleOrNull()
    if (!handle) return null
    return this.host.handleRect(handle)
  }

  async screenshot(options?: { timeout?: number }): Promise<Buffer> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'screenshot')
    return this.host.screenshotHandle(handle, timeout)
  }

  async dragTo(target: CdpLocator, options?: { timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? 8_000
    const handle = await this.requireHandle(timeout, 'dragTo')
    await this.host.dragHandleTo(handle, target.selector, timeout)
  }
}
