// @vitest-environment jsdom
// browserPaneStore is the renderer's live pane snapshot + DOM webview slot.
// These cases pin the slot's write discipline (zero/identical reports are
// no-ops so layout observers can fire freely) and the bridge replay wiring.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserPaneUpdate, PaneBox } from '../src/shared/browser/pane'

const update = (over: Partial<BrowserPaneUpdate> = {}): BrowserPaneUpdate => ({
  visible: true,
  width: 420,
  conversationId: 'conv-1',
  tabs: [],
  viewportW: 1280,
  viewportH: 720,
  zoom: null,
  ...over,
})

describe('browserPaneStore', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('updates the snapshot, clears the optimistic active id, and stores geometry', async () => {
    const { useBrowserPaneStore } = await import('../src/renderer/src/stores/browserPaneStore')
    const store = useBrowserPaneStore.getState()
    expect(store.update.zoom).toBeNull() // default zoom = 自适应
    expect(store.optimisticActiveId).toBeNull()
    expect(store.webviewSlot).toBeNull()
    expect(store.chatAreaWidth).toBe(Math.max(600, window.innerWidth - 240))

    store.setOptimisticActive('tab-2')
    expect(useBrowserPaneStore.getState().optimisticActiveId).toBe('tab-2')
    store.setUpdate(update({ width: 500 }))
    expect(useBrowserPaneStore.getState().update.width).toBe(500)
    expect(useBrowserPaneStore.getState().optimisticActiveId).toBeNull()
    store.setOptimisticActive('tab-3')
    store.setChatAreaWidth(900)
    expect(useBrowserPaneStore.getState().chatAreaWidth).toBe(900)
    expect(useBrowserPaneStore.getState().optimisticActiveId).toBe('tab-3')
  })

  it('validates webview slot reports: null, zero-size and identical are no-ops, real changes land', async () => {
    const { useBrowserPaneStore } = await import('../src/renderer/src/stores/browserPaneStore')
    const setSlot = useBrowserPaneStore.getState().setWebviewSlot
    setSlot(null)
    expect(useBrowserPaneStore.getState().webviewSlot).toBeNull()

    const first: PaneBox = { x: 10, y: 20, width: 640, height: 360 }
    setSlot(first)
    expect(useBrowserPaneStore.getState().webviewSlot).toEqual(first)

    // Same box: reducer returns the previous state object (no subscriber churn).
    const before = useBrowserPaneStore.getState()
    setSlot({ ...first })
    expect(useBrowserPaneStore.getState()).toBe(before)

    // Zero width/height reports are ignored while hidden.
    setSlot({ ...first, width: 0 })
    expect(useBrowserPaneStore.getState()).toBe(before)
    setSlot({ ...first, height: 0 })
    expect(useBrowserPaneStore.getState()).toBe(before)

    const moved: PaneBox = { x: 12, y: 20, width: 640, height: 360 }
    setSlot(moved)
    expect(useBrowserPaneStore.getState().webviewSlot).toEqual(moved)

    setSlot(null)
    expect(useBrowserPaneStore.getState().webviewSlot).toBeNull()
    const cleared = useBrowserPaneStore.getState()
    setSlot(null)
    expect(useBrowserPaneStore.getState()).toBe(cleared)
  })

  it('module load subscribes to the bridge pane-update stream when available', async () => {
    let listener: ((u: BrowserPaneUpdate) => void) | null = null
    vi.stubGlobal('electronAPI', {
      onBrowserPaneUpdate: vi.fn((cb: (u: BrowserPaneUpdate) => void) => {
        listener = cb
      }),
    })
    const { useBrowserPaneStore } = await import('../src/renderer/src/stores/browserPaneStore')
    expect(listener).toBeTypeOf('function')
    listener!(update({ visible: false, width: 333 }))
    expect(useBrowserPaneStore.getState().update.width).toBe(333)
    expect(useBrowserPaneStore.getState().update.visible).toBe(false)
    vi.unstubAllGlobals()
  })
})
