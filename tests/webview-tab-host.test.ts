// @vitest-environment jsdom
// Persistent `<webview>` tab host (PLAN-webview-pivot wave 2): the renderer
// half of the guest creation protocol. These tests mount the real component
// with a stubbed bridge + synthetic webview elements, and pin the contract
// main depends on: one element per live tab with immutable gate-passing
// attributes, background tabs stacked visibly (never collapsed), dom-ready
// reported once, rejection dropping orphans, and destroyed rebuilt from the
// main manifest.

import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebviewTabHost, WEBVIEW_HOST_Z_INDEX } from '../src/renderer/src/components/browser/WebviewTabHost'
import { useBrowserPaneStore } from '../src/renderer/src/stores/browserPaneStore'
import { webviewSlotGeometry, type BrowserPaneUpdate, type PaneGuestTab } from '../src/shared/browser/pane'

interface FakeWebview extends HTMLElement {
  getWebContentsId: () => number
  __attrs: Array<[string, string]>
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 16; i++) await Promise.resolve()
}

const makeTab = (tabId: string, active = false): PaneGuestTab => ({
  tabId,
  url: `https://example.com/${tabId}`,
  title: tabId,
  origin: 'user',
  scopeId: 'scope-1',
  active,
})

const makeUpdate = (tabs: Array<{ id: string; active?: boolean }>, extra: Partial<BrowserPaneUpdate> = {}): BrowserPaneUpdate => ({
  visible: true,
  width: 800,
  conversationId: 'conv-1',
  tabs: tabs.map((t) => ({ id: t.id, url: `https://example.com/${t.id}`, title: t.id, active: !!t.active })),
  viewportW: 1280,
  viewportH: 720,
  zoom: null,
  ...extra,
})

type EnsureListener = (tab: PaneGuestTab) => void
type RemoveListener = (payload: { tabId: string }) => void

let host: HTMLDivElement
let root: ReturnType<typeof createRoot> | null = null
let manifest: ReturnType<typeof vi.fn>
let guestCreated: ReturnType<typeof vi.fn>
let guestAttached: ReturnType<typeof vi.fn>
let guestDestroyed: ReturnType<typeof vi.fn>
let ensureListeners: EnsureListener[]
let removeListeners: RemoveListener[]
let offEnsure: ReturnType<typeof vi.fn>
let offRemove: ReturnType<typeof vi.fn>
let webviews: FakeWebview[]
let nextWebContentsId: number
let origCreateElement: Document['createElement']

const webviewFor = (index: number): FakeWebview => {
  const w = webviews[index]
  if (!w) throw new Error(`missing webview at index ${index}`)
  return w
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  useBrowserPaneStore.getState().setWebviewSlot(null)
  useBrowserPaneStore.getState().setUpdate(makeUpdate([], { visible: false }))

  webviews = []
  nextWebContentsId = 200
  ensureListeners = []
  removeListeners = []
  offEnsure = vi.fn()
  offRemove = vi.fn()
  manifest = vi.fn(async () => [] as PaneGuestTab[])
  guestCreated = vi.fn(async () => true)
  guestAttached = vi.fn(async () => {})
  guestDestroyed = vi.fn()

  vi.stubGlobal('electronAPI', {
    browserPaneGuestManifest: manifest,
    browserPaneGuestCreated: guestCreated,
    browserPaneGuestAttached: guestAttached,
    browserPaneGuestDestroyed: guestDestroyed,
    onBrowserPaneGuestEnsure: vi.fn((cb: EnsureListener) => {
      ensureListeners.push(cb)
      return offEnsure
    }),
    onBrowserPaneGuestRemove: vi.fn((cb: RemoveListener) => {
      removeListeners.push(cb)
      return offRemove
    }),
  })

  origCreateElement = document.createElement.bind(document)
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const el = origCreateElement(tag, options) as HTMLElement
    if (tag.toLowerCase() !== 'webview') return el
    const fake = el as FakeWebview
    fake.__attrs = []
    const id = nextWebContentsId++
    fake.getWebContentsId = () => id
    const origSetAttribute = fake.setAttribute.bind(fake)
    fake.setAttribute = (name: string, value: string) => {
      fake.__attrs.push([name, value])
      origSetAttribute(name, value)
    }
    webviews.push(fake)
    return fake
  }) as typeof document.createElement)

  host = origCreateElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  if (root) {
    act(() => root!.unmount())
    root = null
  }
  host?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(): Promise<void> {
  await act(async () => {
    root = createRoot(host)
    root.render(React.createElement(WebviewTabHost))
  })
  await flush()
}

async function pushSlot(slot: { x: number; y: number; width: number; height: number } | null): Promise<void> {
  await act(async () => {
    useBrowserPaneStore.getState().setWebviewSlot(slot)
  })
  await flush()
}

async function pushUpdate(update: BrowserPaneUpdate): Promise<void> {
  await act(async () => {
    useBrowserPaneStore.getState().setUpdate(update)
  })
  await flush()
}

async function dispatch(el: HTMLElement, type: string): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new Event(type))
  })
  await flush()
}

function hostEl(): HTMLElement {
  const el = host.querySelector('[data-pm-webview-host]') as HTMLElement | null
  if (!el) throw new Error('webview host not mounted')
  return el
}

describe('WebviewTabHost — manifest & imperative element creation', () => {
  it('manifest builds one webview per tab with gate-passing attributes set exactly once', async () => {
    manifest.mockResolvedValueOnce([makeTab('t1', true), makeTab('t2')])
    await mount()

    expect(webviews).toHaveLength(2)
    expect(host.querySelectorAll('webview')).toHaveLength(2)
    for (const w of webviews) {
      expect(w.__attrs).toEqual([
        ['src', 'about:blank'],
        ['partition', 'persist:pane'],
        ['allowpopups', ''],
        ['webpreferences', 'backgroundThrottling=false'],
      ])
    }
    // Re-render with the same state must not touch the native attributes again
    // (React never diffs webview attributes; the host owns them once).
    await pushUpdate(makeUpdate([{ id: 't1', active: true }, { id: 't2' }], { width: 800 }))
    for (const w of webviews) {
      expect(w.__attrs).toHaveLength(4)
    }
  })

  it('manifest records shared with main are reused; unknown extra entries are not invented', async () => {
    manifest.mockResolvedValueOnce([makeTab('t1', true)])
    await mount()
    expect(webviews).toHaveLength(1)

    // A second ensure for the same tab updates metadata but creates no new
    // element (membership is main-authoritative).
    await act(async () => ensureListeners[0](makeTab('t1', true)))
    await flush()
    expect(webviews).toHaveLength(1)
  })
})

describe('WebviewTabHost — layout & visibility', () => {
  it('host sits fixed over the measured slot; background tabs stay stacked full-size and visible', async () => {
    manifest.mockResolvedValueOnce([makeTab('t1', true), makeTab('t2')])
    await mount()
    await pushSlot({ x: 100, y: 50, width: 800, height: 450 })
    await pushUpdate(makeUpdate([{ id: 't1', active: true }, { id: 't2' }]))

    const h = hostEl()
    expect(h.style.position).toBe('fixed')
    expect(h.style.left).toBe('100px')
    expect(h.style.top).toBe('50px')
    expect(h.style.width).toBe('800px')
    expect(h.style.height).toBe('450px')
    expect(h.style.zIndex).toBe(String(WEBVIEW_HOST_Z_INDEX))
    expect(h.style.opacity).toBe('1')
    expect(h.style.pointerEvents).toBe('auto')

    const geom = webviewSlotGeometry(800, 450, 1280, 720, null)
    const active = webviewFor(0)
    const background = webviewFor(1)
    expect(active.style.position).toBe('absolute')
    expect(active.style.left).toBe(`${Math.round(geom.box.x)}px`)
    expect(active.style.top).toBe(`${Math.round(geom.box.y)}px`)
    expect(active.style.width).toBe(`${Math.round(geom.box.width)}px`)
    expect(active.style.height).toBe(`${Math.round(geom.box.height)}px`)
    expect(active.style.zIndex).toBe('2')
    expect(active.style.pointerEvents).toBe('auto')
    for (const w of [active, background]) {
      expect(w.style.display).toBe('flex')
      expect(w.style.width).not.toBe('0px')
      expect(w.style.height).not.toBe('0px')
      expect(w.style.visibility).not.toBe('hidden')
    }
    expect(background.style.width).toBe(active.style.width)
    expect(background.style.height).toBe(active.style.height)
    expect(background.style.zIndex).toBe('1')
    expect(background.style.pointerEvents).toBe('none')
  })

  it('webviewVisible=false hides only the host layer; guest dimensions never collapse', async () => {
    manifest.mockResolvedValueOnce([makeTab('t1', true)])
    await mount()
    await pushSlot({ x: 10, y: 20, width: 640, height: 360 })
    await pushUpdate(makeUpdate([{ id: 't1', active: true }], { webviewVisible: true }))
    const w = webviewFor(0)
    const before = { width: w.style.width, height: w.style.height }
    expect(before.width).not.toBe('0px')

    await pushUpdate(makeUpdate([{ id: 't1', active: true }], { webviewVisible: false }))
    const h = hostEl()
    expect(h.style.opacity).toBe('0')
    expect(h.style.pointerEvents).toBe('none')
    expect(w.style.width).toBe(before.width)
    expect(w.style.height).toBe(before.height)
    expect(w.style.display).toBe('flex')
    // The active guest must not hit-test through the hidden host: an explicit
    // `pointer-events: auto` on the webview overrides the host's `none` and the
    // native guest surface ignores ancestor opacity — the whole window froze.
    expect(w.style.pointerEvents).toBe('none')

    await pushUpdate(makeUpdate([{ id: 't1', active: true }], { webviewVisible: true }))
    expect(w.style.pointerEvents).toBe('auto')
  })

  it('no measured slot or no active tab keeps the host invisible and all guests inert', async () => {
    manifest.mockResolvedValueOnce([makeTab('t1', true)])
    await mount()
    // no slot yet
    expect(hostEl().style.opacity).toBe('0')
    expect(hostEl().style.pointerEvents).toBe('none')
    expect(webviewFor(0).style.pointerEvents).toBe('none')

    await pushSlot({ x: 0, y: 0, width: 640, height: 360 })
    await pushUpdate(makeUpdate([{ id: 't1', active: true }]))
    expect(hostEl().style.opacity).toBe('1')
    expect(webviewFor(0).style.pointerEvents).toBe('auto')

    await pushSlot(null)
    expect(hostEl().style.opacity).toBe('0')
    expect(webviewFor(0).style.pointerEvents).toBe('none')

    await pushSlot({ x: 0, y: 0, width: 640, height: 360 })
    await pushUpdate(makeUpdate([]))
    expect(hostEl().style.opacity).toBe('0')
    expect(webviewFor(0).style.pointerEvents).toBe('none')
  })
})

describe('WebviewTabHost — dom-ready handshake & lifecycle', () => {
  it('dom-ready reports the webContents id once and attaches after main accepts', async () => {
    let resolveCreated!: (ok: boolean) => void
    guestCreated.mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveCreated = resolve }))
    manifest.mockResolvedValueOnce([makeTab('t1', true)])
    await mount()
    const w = webviewFor(0)
    const expectedId = w.getWebContentsId()

    await dispatch(w, 'dom-ready')
    expect(guestCreated).toHaveBeenCalledTimes(1)
    expect(guestCreated).toHaveBeenCalledWith({ tabId: 't1', webContentsId: expectedId })
    expect(guestAttached).not.toHaveBeenCalled()

    // A second dom-ready while attaching must be ignored.
    await dispatch(w, 'dom-ready')
    expect(guestCreated).toHaveBeenCalledTimes(1)

    await act(async () => resolveCreated(true))
    await flush()
    expect(guestAttached).toHaveBeenCalledTimes(1)
    expect(guestAttached).toHaveBeenCalledWith({ tabId: 't1', webContentsId: expectedId })

    await dispatch(w, 'dom-ready')
    expect(guestCreated).toHaveBeenCalledTimes(1)
    expect(guestAttached).toHaveBeenCalledTimes(1)
  })

  it('main rejection drops the orphan element and stops reporting', async () => {
    guestCreated.mockResolvedValueOnce(false)
    manifest.mockResolvedValueOnce([makeTab('t1', true)])
    await mount()
    const w = webviewFor(0)
    await dispatch(w, 'dom-ready')
    expect(guestCreated).toHaveBeenCalledTimes(1)
    expect(guestAttached).not.toHaveBeenCalled()
    expect(w.isConnected).toBe(false)
    expect(host.querySelectorAll('webview')).toHaveLength(0)
  })

  it('destroyed reports the bound id, removes the element and rebuilds from main manifest', async () => {
    manifest.mockResolvedValueOnce([makeTab('t1', true)])
    await mount()
    const w = webviewFor(0)
    const id = w.getWebContentsId()
    await dispatch(w, 'dom-ready')
    expect(host.querySelectorAll('webview')).toHaveLength(1)

    // A crash leaves the record in main: the rebuilt element is a fresh one.
    manifest.mockResolvedValueOnce([makeTab('t1', true)])
    await dispatch(w, 'destroyed')
    expect(guestDestroyed).toHaveBeenCalledWith({ tabId: 't1', webContentsId: id })
    expect(manifest).toHaveBeenCalledTimes(2)
    expect(host.querySelectorAll('webview')).toHaveLength(1)
    const rebuilt = host.querySelector('webview') as FakeWebview
    expect(rebuilt).not.toBe(w)
    expect(rebuilt.isConnected).toBe(true)
  })

  it('guest-ensure / guest-remove listener callbacks add and remove elements', async () => {
    await mount()
    expect(webviews).toHaveLength(0)

    await act(async () => ensureListeners[0](makeTab('t9', true)))
    await flush()
    expect(host.querySelectorAll('webview')).toHaveLength(1)
    await pushSlot({ x: 5, y: 6, width: 400, height: 300 })
    await pushUpdate(makeUpdate([{ id: 't9', active: true }]))
    const w = webviewFor(0)
    expect(w.style.width).not.toBe('0px')

    await act(async () => removeListeners[0]({ tabId: 't9' }))
    await flush()
    expect(host.querySelectorAll('webview')).toHaveLength(0)
    expect(w.isConnected).toBe(false)
  })

  it('unmount unsubscribes both main-push listeners', async () => {
    await mount()
    expect(ensureListeners).toHaveLength(1)
    expect(removeListeners).toHaveLength(1)
    await act(async () => root!.unmount())
    root = null
    expect(offEnsure).toHaveBeenCalledTimes(1)
    expect(offRemove).toHaveBeenCalledTimes(1)
  })
})
