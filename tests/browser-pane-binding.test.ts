// @vitest-environment jsdom
// Runtime coverage for the main-window browser pane binding: what-is-on-screen
// push, DOM slot passthrough, chat width measurement, and the action wrappers.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBrowserPaneBinding, useBrowserPaneActions } from '../src/renderer/src/hooks/useBrowserPane'
import { useBrowserPaneStore } from '../src/renderer/src/stores/browserPaneStore'
import { useNavigationStore } from '../src/renderer/src/stores/navigationStore'
import { useWorkbenchStore } from '../src/renderer/src/stores/workbenchStore'
import { setNotifySink } from '../src/renderer/src/utils/notify-core'
import { CHAT_VIEW } from '../src/renderer/src/navigation/types'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

let host: HTMLDivElement
let root: ReturnType<typeof createRoot> | null = null
let setState: ReturnType<typeof vi.fn>
let setWidth: ReturnType<typeof vi.fn>
let actionMock: ReturnType<typeof vi.fn>
let resizeObservers: Array<{ cb: ResizeObserverCallback; observed: Element[]; disconnected: boolean }>
const RealResizeObserver = globalThis.ResizeObserver

class FakeResizeObserver {
  entry: { cb: ResizeObserverCallback; observed: Element[]; disconnected: boolean }
  constructor(cb: ResizeObserverCallback) {
    this.entry = { cb, observed: [], disconnected: false }
    resizeObservers.push(this.entry)
  }
  observe(el: Element) {
    this.entry.observed.push(el)
  }
  disconnect() {
    this.entry.disconnected = true
  }
}

interface ProbeProps {
  conversationId: string | undefined
  rootRef: React.RefObject<HTMLDivElement | null>
  grab?: (v: ReturnType<typeof useBrowserPaneBinding>) => void
}

function Probe({ conversationId, rootRef, grab }: ProbeProps): React.ReactElement {
  const result = useBrowserPaneBinding(conversationId, rootRef)
  grab?.(result)
  return React.createElement('div', { ref: rootRef })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  resizeObservers = []
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  setState = vi.fn(async () => {})
  setWidth = vi.fn(async () => {})
  actionMock = vi.fn(async () => {})
  vi.stubGlobal('electronAPI', {
    browserPaneSetState: setState,
    browserPaneSetWidth: setWidth,
    browserPaneAction: actionMock,
    onBrowserPaneUpdate: vi.fn(),
  })
  useBrowserPaneStore.getState().setUpdate({
    visible: false,
    width: 420,
    conversationId: null,
    tabs: [],
    viewportW: 1280,
    viewportH: 720,
    zoom: null,
  })
  useBrowserPaneStore.getState().setWebviewSlot(null)
  useBrowserPaneStore.getState().setChatAreaWidth(700)
  useNavigationStore.getState().navigate(CHAT_VIEW)
  useWorkbenchStore.setState({
    openByConversation: {},
    primaryByConversation: {},
    activeTabByConversation: {},
    widthByConversation: {},
  })
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  if (root) {
    act(() => root!.unmount())
    root = null
  }
  host?.remove()
  setNotifySink(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (RealResizeObserver) vi.stubGlobal('ResizeObserver', RealResizeObserver)
})

describe('useBrowserPaneBinding (main window)', () => {
  it('pushes chat state with browserActive derived from workbench tab and primary mode', async () => {
    const ref = React.createRef<HTMLDivElement>()
    await act(async () => {
      root = createRoot(host)
      root.render(React.createElement(Probe, { conversationId: 'conv-1', rootRef: ref }))
    })
    await flush()
    expect(setState).toHaveBeenLastCalledWith({
      viewKind: 'chat',
      conversationId: 'conv-1',
      chatAreaWidth: 700,
      browserActive: false,
    })

    act(() => {
      useWorkbenchStore.getState().setOpen('conv-1', true)
      useWorkbenchStore.getState().setActiveTab('conv-1', 'browser')
    })
    await flush()
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ browserActive: true }))

    // Primary-browser mode keeps the pane active even when the workbench tab
    // is not 'browser' (the browser IS the main card in that layout).
    act(() => {
      useWorkbenchStore.getState().setActiveTab('conv-1', 'workspace')
      useWorkbenchStore.getState().setConversationPrimary('conv-1', 'browser')
    })
    await flush()
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ browserActive: true }))

    act(() => {
      useWorkbenchStore.getState().setConversationPrimary('conv-1', 'chat')
    })
    await flush()
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ browserActive: false }))
  })

  it('passes a measured webview slot through and hides the pane on non-chat views', async () => {
    const ref = React.createRef<HTMLDivElement>()
    await act(async () => {
      root = createRoot(host)
      root.render(React.createElement(Probe, { conversationId: 'conv-2', rootRef: ref }))
    })
    await flush()
    const slot = { x: 100, y: 50, width: 500, height: 300 }
    act(() => {
      useBrowserPaneStore.getState().setWebviewSlot(slot)
    })
    await flush()
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ webviewSlot: slot }))

    act(() => {
      useNavigationStore.getState().navigate({ kind: 'settings' })
    })
    await flush()
    expect(setState).toHaveBeenLastCalledWith({
      viewKind: 'settings',
      conversationId: null,
      chatAreaWidth: 700,
      browserActive: false,
      webviewSlot: slot,
    })
  })

  it('uses the draft key and null conversation when conversationId is absent', async () => {
    const ref = React.createRef<HTMLDivElement>()
    await act(async () => {
      root = createRoot(host)
      root.render(React.createElement(Probe, { conversationId: undefined, rootRef: ref }))
    })
    await flush()
    expect(setState).toHaveBeenLastCalledWith({
      viewKind: 'chat',
      conversationId: null,
      chatAreaWidth: 700,
      browserActive: false,
    })
  })

  it('measures the chat root with ResizeObserver and ignores zero-width reports', async () => {
    const ref = React.createRef<HTMLDivElement>()
    await act(async () => {
      root = createRoot(host)
      root.render(React.createElement(Probe, { conversationId: 'conv-3', rootRef: ref }))
    })
    await flush()
    expect(resizeObservers.length).toBeGreaterThan(0)
    const entry = resizeObservers[0]
    const el = ref.current!
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 840 })
    act(() => entry.cb([], entry.observed[0] as never))
    expect(useBrowserPaneStore.getState().chatAreaWidth).toBe(840)

    // A collapsed chat column reports 0 — the last real width must survive.
    Object.defineProperty(el, 'clientWidth', { configurable: true, value: 0 })
    act(() => entry.cb([], entry.observed[0] as never))
    expect(useBrowserPaneStore.getState().chatAreaWidth).toBe(840)

    act(() => root!.unmount())
    root = null
    expect(entry.disconnected).toBe(true)
  })

  it('skips observation when the root ref is empty or ResizeObserver is unavailable', async () => {
    const nullRef = React.createRef<HTMLDivElement>()
    const grab = vi.fn()
    await act(async () => {
      root = createRoot(host)
      root.render(React.createElement(Probe, { conversationId: 'conv-4', rootRef: nullRef, grab }))
    })
    await flush()
    // Probe attaches the ref, so mount a ref-less variant via a custom component.
    act(() => root!.unmount())
    root = null

    function NoRef(): React.ReactElement {
      const neverAttached = React.useRef<HTMLDivElement | null>(null)
      useBrowserPaneBinding('conv-4', neverAttached)
      return React.createElement('div')
    }
    const observersBeforeNoRef = resizeObservers.length
    await act(async () => {
      root = createRoot(host)
      root.render(React.createElement(NoRef))
    })
    await flush()
    // A null ref returns before constructing an observer.
    expect(resizeObservers.length).toBe(observersBeforeNoRef)

    act(() => root!.unmount())
    root = null
    const countBefore = resizeObservers.length
    vi.stubGlobal('ResizeObserver', undefined)
    const ref2 = React.createRef<HTMLDivElement>()
    await act(async () => {
      root = createRoot(host)
      root.render(React.createElement(Probe, { conversationId: 'conv-4', rootRef: ref2 }))
    })
    await flush()
    expect(resizeObservers.length).toBe(countBefore)
  })

  it('clamps pushed widths and reports action failures through the toast outlet', async () => {
    let api: ReturnType<typeof useBrowserPaneActions> | null = null
    function ActionsProbe(): React.ReactElement {
      api = useBrowserPaneActions()
      return React.createElement('div')
    }
    await act(async () => {
      root = createRoot(host)
      root.render(React.createElement(ActionsProbe))
    })
    await flush()
    expect(api).not.toBeNull()
    act(() => api!.pushWidth(9999, 1000))
    expect(setWidth).toHaveBeenCalledWith(680)
    act(() => api!.pushWidth(10, 1000))
    expect(setWidth).toHaveBeenCalledWith(320)

    const errors: string[] = []
    setNotifySink({ success: vi.fn(), error: (m) => errors.push(m), warning: vi.fn(), info: vi.fn() })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    act(() => api!.action({ type: 'navigate', url: 'https://example.com' } as never))
    await flush()
    expect(actionMock).toHaveBeenCalledWith({ type: 'navigate', url: 'https://example.com' })

    actionMock.mockRejectedValueOnce(new Error('navigation failed'))
    act(() => api!.action({ type: 'reload' } as never))
    await flush()
    expect(errors).toEqual(['navigation failed'])
    expect(consoleError).toHaveBeenCalled()
  })
})
