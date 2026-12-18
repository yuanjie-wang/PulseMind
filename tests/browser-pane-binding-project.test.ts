// @vitest-environment jsdom
// Project-window (immersive) branch of the pane binding: the push is driven by
// the right-card panel selector, with the conversation always bound to the
// window's own conversation and viewKind pinned to 'chat'.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/renderer/src/popout/boot', () => ({
  IS_PROJECT_WINDOW: true,
  IS_POPOUT: true,
  parsePopoutParam: () => null,
  parseProjectParam: () => ({ projectId: 'proj-1' }),
}))

import { useBrowserPaneBinding } from '../src/renderer/src/hooks/useBrowserPane'
import { useBrowserPaneStore } from '../src/renderer/src/stores/browserPaneStore'
import { useSecondaryLayoutStore } from '../src/renderer/src/stores/secondaryLayoutStore'
import { useNavigationStore } from '../src/renderer/src/stores/navigationStore'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

let host: HTMLDivElement
let root: ReturnType<typeof createRoot> | null = null
let setState: ReturnType<typeof vi.fn>

function Probe({ conversationId }: { conversationId?: string }): React.ReactElement {
  const ref = React.useRef<HTMLDivElement | null>(null)
  useBrowserPaneBinding(conversationId, ref)
  return React.createElement('div', { ref })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  setState = vi.fn(async () => {})
  vi.stubGlobal('electronAPI', {
    browserPaneSetState: setState,
    browserPaneSetWidth: vi.fn(async () => {}),
    browserPaneAction: vi.fn(async () => {}),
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
  useBrowserPaneStore.getState().setChatAreaWidth(720)
  useSecondaryLayoutStore.getState().setRightPanel('chat')
  host = document.createElement('div')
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

describe('useBrowserPaneBinding (project window)', () => {
  it('pushes viewKind chat and follows the right-card panel selector', async () => {
    await act(async () => {
      root = createRoot(host)
      root.render(React.createElement(Probe, { conversationId: 'conv-9' }))
    })
    await flush()
    expect(setState).toHaveBeenLastCalledWith({
      viewKind: 'chat',
      conversationId: 'conv-9',
      chatAreaWidth: 720,
      browserActive: false,
    })

    act(() => useSecondaryLayoutStore.getState().setRightPanel('browser'))
    await flush()
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ browserActive: true }))

    const slot = { x: 20, y: 40, width: 600, height: 400 }
    act(() => useBrowserPaneStore.getState().setWebviewSlot(slot))
    await flush()
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ browserActive: true, webviewSlot: slot }))

    // Navigation store changes do not alter the project push (viewKind pinned).
    act(() => useNavigationStore.getState().navigate({ kind: 'settings' }))
    await flush()
    expect(setState).toHaveBeenLastCalledWith({
      viewKind: 'chat',
      conversationId: 'conv-9',
      chatAreaWidth: 720,
      browserActive: true,
      webviewSlot: slot,
    })

    await act(async () => {
      root!.render(React.createElement(Probe, { conversationId: undefined }))
    })
    await flush()
    expect(setState).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: null }))
  })
})
