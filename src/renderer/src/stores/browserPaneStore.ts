// ── Browser pane store (A-M5) ──
// Live pane state pushed from the main process (tab list, url/title, width,
// visibility) plus the measured chat width, held in a module-level zustand
// store so any component can read it without prop drilling — and without a
// custom hook boundary the react-hooks/refs rule could flag. The
// main→renderer subscription is wired once at module load (the preload
// bridge is available before any import).

import { create } from 'zustand'
import { PANE_DEFAULT_VIEWPORT, PANE_DEFAULT_ZOOM, type BrowserPaneUpdate, type PaneBox } from '../../../shared/browser/pane'

interface BrowserPaneStore {
  update: BrowserPaneUpdate
  /** Measured chat-column width — the clamp input for pane width. */
  chatAreaWidth: number
  /** Clicked-this-frame active tab id (PLAN-browser-pane-ux T1.1): the
   *  highlight lands on the click, one IPC round-trip ahead of main's
   *  authoritative snapshot — under load that round-trip is the whole of
   *  "页签慢、网页快". Main is the source of truth: every arriving snapshot
   *  clears it, so it only ever papers the transit window. */
  optimisticActiveId: string | null
  /** The DOM slot `<webview>` elements live in (viewport coordinates,
   *  measured by BrowserPaneChrome). The persistent WebviewTabHost positions
   *  itself over this box; 0-sized reports are ignored so hiding the chat
   *  column keeps the last non-zero size alive. */
  webviewSlot: PaneBox | null
  setUpdate: (update: BrowserPaneUpdate) => void
  setOptimisticActive: (id: string | null) => void
  setWebviewSlot: (slot: PaneBox | null) => void
  setChatAreaWidth: (width: number) => void
}

export const useBrowserPaneStore = create<BrowserPaneStore>((set) => ({
  update: { visible: false, width: 380, conversationId: null, tabs: [], viewportW: PANE_DEFAULT_VIEWPORT.w, viewportH: PANE_DEFAULT_VIEWPORT.h, zoom: PANE_DEFAULT_ZOOM },
  chatAreaWidth: Math.max(600, typeof window !== 'undefined' ? window.innerWidth - 240 : 800),
  optimisticActiveId: null,
  webviewSlot: null,
  setUpdate: (update) => set({ update, optimisticActiveId: null }),
  setOptimisticActive: (id) => set({ optimisticActiveId: id }),
  setWebviewSlot: (slot) =>
    set((state) => {
      if (slot === null) return state.webviewSlot === null ? state : { webviewSlot: null }
      if (slot.width <= 0 || slot.height <= 0) return state
      const prev = state.webviewSlot
      if (prev && prev.x === slot.x && prev.y === slot.y && prev.width === slot.width && prev.height === slot.height) return state
      return { webviewSlot: slot }
    }),
  setChatAreaWidth: (width) => set({ chatAreaWidth: width }),
}))

if (typeof window !== 'undefined' && window.electronAPI?.onBrowserPaneUpdate) {
  window.electronAPI.onBrowserPaneUpdate((update) => useBrowserPaneStore.getState().setUpdate(update))
}
