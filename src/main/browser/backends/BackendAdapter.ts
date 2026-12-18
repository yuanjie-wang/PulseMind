// ── Backend adapter seam (A-M1) ──
// A backend owns how tabs actually exist: `managed` launches a bundled/system
// Chromium via playwright-core; `app-view` (M3) drives the app's own
// `<webview>` guest over a loopback CDP connection. Both feed the same
// PlaywrightCommands executor — the command layer is backend-agnostic.

import type { Browser, BrowserContext, Page } from 'playwright-core'
import type { BackendDescriptor } from '../../../shared/browser-client/protocol'

/** A live tab as the backend sees it. The service wraps it with scope
 *  attribution and an id; backends only supply the playwright primitives. */
export interface BackendTab {
  page: Page
  /** Close the tab and anything the backend pinned for it (its context, e.g.). */
  close: () => Promise<void>
}

export interface BackendAdapter {
  descriptor(): BackendDescriptor
  /** Launch/connect. Must be idempotent; called lazily before first use. */
  start(): Promise<void>
  /** Release everything (app quit). */
  stop(): Promise<void>
  /** `tabId` is the service-assigned id — app-view uses it for user-surface
   *  listing; managed ignores it. `downloadsDir` routes page downloads into
   *  the conversation's workspace (managed). `origin`/`scopeId` let the
   *  app-view backend route downloads by actor (user → ~/Downloads,
   *  agent → workspace). */
  newTab(options: { url?: string; tabId: string; downloadsDir?: string; origin?: 'user' | 'agent'; scopeId?: string; ownerWindowId?: number }): Promise<BackendTab>
  /** Backends may keep browser-level state (the launch browser itself). */
  rawBrowser(): Browser | null
  /** Context of a tab, when the backend associates one (managed: shared per
 *  conversation scope, dedicated for scopeless tabs). */
  contextOf(tab: BackendTab): BrowserContext | null
  /** Tabs the user can see in the app pane (app-view only). */
  userOpenTabs?(): Promise<Array<{ id: string; url: string; title: string }>>
  /** Adopt a user-visible tab as controlled (app-view only). */
  claimTab?(tabId: string): Promise<void>
  /** A live tab handle for an EXISTING tabId, reconnecting as needed
   *  (app-view only): the CDP idle-disconnect invalidates old Page handles,
   *  and a command holding one re-resolves through here instead of failing. */
  refreshTab?(tabId: string): Promise<BackendTab>
  /** The conversation's cookie/storage jar (2026-12-05). Present only where
   *  the backend OWNS a per-conversation context (managed); the app-view pane
   *  shares the user's real browser session, so it deliberately omits this —
   *  cookies/storage commands answer UNSUPPORTED_BACKEND there. */
  contextForScope?(scopeId: string): Promise<BrowserContext | null>
}
