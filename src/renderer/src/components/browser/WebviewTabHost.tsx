// ── Persistent `<webview>` tab host (PLAN-webview-pivot wave 2) ──
// One guest per live pane tab, owned imperatively by this component (React
// never renders/diffs `<webview>` attributes: src/partition are set once at
// creation, navigation authority stays in main). The host is mounted once at
// the renderer root so guests survive view switches, conversation switches
// and chrome remounts; it overlays the chrome's measured content slot.
//
// Background tabs stay alive as stacked, full-size, *visible* elements — the
// spike showed display:none / visibility:hidden / 0×0 / offscreen guests stop
// producing fresh frames (and hang screenshots). Only the host layer is
// hidden with opacity:0 + pointerEvents:none while the browser is folded or
// another view is on top; guest dimensions never collapse to zero.
//
// Creation protocol: renderer appends `<webview src="about:blank"
// partition="persist:pane" allowpopups webpreferences="backgroundThrottling=false">`
// → `dom-ready` → report the webContents id to main
// (`browserPaneGuestCreated`) → main validates + binds + injects the tab token
// → renderer reports `browserPaneGuestAttached`. Main pushes `guest-ensure` /
// `guest-remove` to mirror its tab manifest; a renderer reload re-fetches the
// manifest and rebuilds elements while `persist:pane` keeps storage/cookies.
import { useEffect, useRef, type CSSProperties } from 'react'
import { useBrowserPaneStore } from '../../stores/browserPaneStore'
import {
  PANE_DEFAULT_VIEWPORT,
  PANE_SESSION_PARTITION,
  webviewSlotGeometry,
  type PaneBox,
  type PaneGuestTab,
} from '../../../../shared/browser/pane'

interface WebviewElement extends HTMLElement {
  getWebContentsId?: () => number
}

interface GuestEntry {
  tabId: string
  el: WebviewElement
  tab: PaneGuestTab
  reportedId?: number
  attaching: boolean
  attached: boolean
  onReady: () => void
  onDestroyed: () => void
}

/** Fixed layer z-index: below the address dropdown (40) and portaled menus
 *  (1000), above ordinary page DOM. */
export const WEBVIEW_HOST_Z_INDEX = 5

function hiddenBox(): PaneBox {
  return { x: 0, y: 0, width: PANE_DEFAULT_VIEWPORT.w, height: PANE_DEFAULT_VIEWPORT.h }
}

export function WebviewTabHost() {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const entriesRef = useRef<Map<string, GuestEntry>>(new Map())
  const mountedRef = useRef(false)
  const slot = useBrowserPaneStore((s) => s.webviewSlot)
  const update = useBrowserPaneStore((s) => s.update)
  const activeTabId = update?.tabs.find((t) => t.active)?.id ?? null
  const visible = !!slot && update?.webviewVisible !== false && activeTabId != null

  // The mount-once effect below calls layoutEntries from listener callbacks
  // that outlive their render — read the latest layout inputs through a ref
  // instead of a stale closure (a stale `visible`/`activeTabId` would leave a
  // hidden guest hit-testable over the whole window). Synced in the layout
  // effect, which runs before any later listener callback.
  const layoutRef = useRef({ activeTabId, visible, slot, update })

  const geometry = (): { box: PaneBox; zoom: number } => {
    const { slot, update } = layoutRef.current
    const vw = update?.viewportW ?? PANE_DEFAULT_VIEWPORT.w
    const vh = update?.viewportH ?? PANE_DEFAULT_VIEWPORT.h
    if (!slot) {
      const g = webviewSlotGeometry(PANE_DEFAULT_VIEWPORT.w, PANE_DEFAULT_VIEWPORT.h, vw, vh, update?.zoom ?? null)
      return { box: { ...hiddenBox(), x: g.box.x, y: g.box.y }, zoom: g.zoom }
    }
    return webviewSlotGeometry(slot.width, slot.height, vw, vh, update?.zoom ?? null)
  }

  const layoutEntries = () => {
    const { activeTabId, visible } = layoutRef.current
    const { box } = geometry()
    const width = Math.max(1, Math.round(box.width))
    const height = Math.max(1, Math.round(box.height))
    const left = Math.max(0, Math.round(box.x))
    const top = Math.max(0, Math.round(box.y))
    for (const entry of entriesRef.current.values()) {
      const active = entry.tabId === activeTabId
      const style = entry.el.style
      style.position = 'absolute'
      style.left = `${left}px`
      style.top = `${top}px`
      style.width = `${width}px`
      style.height = `${height}px`
      style.zIndex = active ? '2' : '1'
      // A guest with pointerEvents:auto still hit-tests through an ancestor
      // whose pointerEvents is none (CSS inherits but an explicit `auto` wins,
      // and the native guest surface ignores ancestor opacity). Gate the
      // active guest on host visibility too, or a folded/hidden browser layer
      // swallows every click on the window.
      style.pointerEvents = visible && active ? 'auto' : 'none'
      style.display = 'flex'
      style.background = 'transparent'
    }
  }

  const removeEntry = (tabId: string) => {
    const entry = entriesRef.current.get(tabId)
    if (!entry) return
    entriesRef.current.delete(tabId)
    entry.el.removeEventListener('dom-ready', entry.onReady)
    entry.el.removeEventListener('destroyed', entry.onDestroyed)
    try {
      entry.el.remove()
    } catch {
      /* element already detached */
    }
  }

  useEffect(() => {
    mountedRef.current = true
    const host = hostRef.current
    if (!host) return

    const reportReady = (entry: GuestEntry) => {
      if (entry.attaching || entry.attached) return
      let id = 0
      try {
        id = entry.el.getWebContentsId?.() ?? 0
      } catch {
        id = 0
      }
      if (!Number.isInteger(id) || id <= 0) return
      entry.attaching = true
      void window.electronAPI
        .browserPaneGuestCreated({ tabId: entry.tabId, webContentsId: id })
        .then((ok) => {
          if (!mountedRef.current || entriesRef.current.get(entry.tabId) !== entry) return
          if (!ok) {
            // Main rejected the guest (not a webview / wrong host / unknown
            // tab): drop the element so it cannot linger as an orphan.
            removeEntry(entry.tabId)
            layoutEntries()
            return
          }
          entry.reportedId = id
          entry.attached = true
          void window.electronAPI.browserPaneGuestAttached({ tabId: entry.tabId, webContentsId: id }).catch(() => {})
        })
        .catch(() => {
          entry.attaching = false
        })
    }

    const ensureGuest = (tab: PaneGuestTab) => {
      if (!mountedRef.current) return
      const existing = entriesRef.current.get(tab.tabId)
      if (existing) {
        existing.tab = tab
        layoutEntries()
        return
      }
      const el = document.createElement('webview') as WebviewElement
      // Set once at creation. The gate requires about:blank + persist:pane;
      // `allowpopups` is explicit and main's setWindowOpenHandler is the only
      // popup channel. backgroundThrottling=false restores timers; main also
      // calls setBackgroundThrottling(false) after attach to restore rAF.
      el.setAttribute('src', 'about:blank')
      el.setAttribute('partition', PANE_SESSION_PARTITION)
      el.setAttribute('allowpopups', '')
      el.setAttribute('webpreferences', 'backgroundThrottling=false')
      const entry: GuestEntry = {
        tabId: tab.tabId,
        el,
        tab,
        attaching: false,
        attached: false,
        onReady: () => reportReady(entry),
        onDestroyed: () => {
          const current = entriesRef.current.get(tab.tabId)
          if (current !== entry) return
          window.electronAPI.browserPaneGuestDestroyed({
            tabId: tab.tabId,
            ...(entry.reportedId != null ? { webContentsId: entry.reportedId } : {}),
          })
          removeEntry(tab.tabId)
          layoutEntries()
          // A guest can die unexpectedly (crash); ask main for the manifest
          // so a still-existing record is rebuilt and main restores its URL.
          void window.electronAPI
            .browserPaneGuestManifest()
            .then((tabs) => {
              if (!mountedRef.current) return
              for (const t of tabs ?? []) ensureGuest(t)
            })
            .catch(() => {})
        },
      }
      entriesRef.current.set(tab.tabId, entry)
      // dom-ready = the about:blank document is loaded; main can inject the
      // tab token immediately after this RPC (same timing as the old newTab).
      el.addEventListener('dom-ready', entry.onReady)
      el.addEventListener('destroyed', entry.onDestroyed)
      host.appendChild(el)
      layoutEntries()
    }

    const offEnsure = window.electronAPI.onBrowserPaneGuestEnsure((tab) => ensureGuest(tab))
    const offRemove = window.electronAPI.onBrowserPaneGuestRemove((payload) => {
      removeEntry(payload.tabId)
      layoutEntries()
    })
    void window.electronAPI
      .browserPaneGuestManifest()
      .then((tabs) => {
        if (!mountedRef.current) return
        const listed = new Set<string>()
        for (const tab of tabs ?? []) {
          listed.add(tab.tabId)
          ensureGuest(tab)
        }
        // Records main no longer has must not stay as visible ghosts.
        for (const id of [...entriesRef.current.keys()]) {
          if (!listed.has(id)) removeEntry(id)
        }
        layoutEntries()
      })
      .catch(() => {})
    layoutEntries()

    return () => {
      mountedRef.current = false
      offEnsure()
      offRemove()
    }
    // Intentionally mount-once: guests persist across React re-renders and
    // StrictMode's dev effect replay. Geometry/visibility are separate effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    layoutRef.current = { activeTabId, visible, slot, update }
    layoutEntries()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId, visible, slot?.x, slot?.y, slot?.width, slot?.height, update?.viewportW, update?.viewportH, update?.zoom])

  const rootStyle: CSSProperties = {
    position: 'fixed',
    left: slot?.x ?? 0,
    top: slot?.y ?? 0,
    width: slot?.width ?? PANE_DEFAULT_VIEWPORT.w,
    height: slot?.height ?? PANE_DEFAULT_VIEWPORT.h,
    zIndex: WEBVIEW_HOST_Z_INDEX,
    opacity: visible ? 1 : 0,
    pointerEvents: visible ? 'auto' : 'none',
    overflow: 'hidden',
    background: 'transparent',
  }

  return <div ref={hostRef} data-pm-webview-host style={rootStyle} />
}
