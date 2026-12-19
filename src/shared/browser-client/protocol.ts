// ── Browser command protocol (PLAN: Browser Use A-M1) ──
// The only coupling between the three layers: the renderer-side facade turns
// method calls into these commands, the main-side BrowserService executes them
// against a backend. Pure types + pure URL policy — no Playwright import, so
// the vitest suite can cover the shared halves.

/** Schemes a browser command may navigate to; `file:` is only a backend
 *  selection hint, never a navigation target (安全边界 §6). */
export const BROWSER_ALLOWED_SCHEMES = ['http:', 'https:', 'about:'] as const

export const BROWSER_DEFAULT_TIMEOUT_MS = 60_000
/** Return values above this size are truncated — big payloads must go through
 *  emitImage/screenshot instead of the JSON return channel. */
export const BROWSER_MAX_RETURN_BYTES = 256 * 1024

export type BrowserBackendType = 'managed' | 'app-view'

export interface BackendDescriptor {
  id: string
  type: BrowserBackendType
  /** Capability names per object level; the manifest policy hides members the
   *  backend does not carry (M5R-style negotiation, ZCode-aligned). */
  capabilities: { browser: string[]; tab: string[] }
}

export interface BrowserTabInfo {
  id: string
  url: string
  title?: string
}

/** What `evaluate` takes: source text, or a function Playwright calls inside
 *  the page. Both are legal because BrowserCommand never crosses IPC — the
 *  kernel builds it in-process (main/host calls `runBrowserCode` with a code
 *  string), so a function value survives the trip. */
export type PageExpression = string | ((...args: unknown[]) => unknown)

export type BrowserCommand =
  | { method: 'getDescriptor' }
  | { method: 'setActiveBackend'; backend: 'managed' | 'app-view' }
  | { method: 'userOpenTabs' }
  | { method: 'claimTab'; tabId: string }
  | { method: 'listTabs' }
  | { method: 'listDownloads' }
  | { method: 'listFavorites' }
  | { method: 'addFavorite'; url: string; title?: string }
  | { method: 'removeFavorite'; url: string }
  | { method: 'newTab'; url?: string }
  | { method: 'getState'; tabId: string }
  | { method: 'navigate'; tabId: string; url: string }
  | { method: 'back'; tabId: string }
  | { method: 'forward'; tabId: string }
  | { method: 'reload'; tabId: string }
  | { method: 'close'; tabId: string }
  /** `full` prints the whole page; `ref` (a snapshot ref token — `e74`,
   *  `f7e74`) prints ONE subtree with its numbering intact. The two are
   *  mutually exclusive; default is the diff against the tab's last snapshot. */
  | { method: 'snapshot'; tabId: string; full?: boolean; ref?: string }
  /** Plain-text READING channel (read-text.ts): no selector → auto-detected
   *  main content; selector → one container. budget/offset page through. */
  | { method: 'readText'; tabId: string; selector?: string; budget?: number; offset?: number }
  /** Page-level conditional wait — exactly one trigger of selector / url / js
   *  / loadState (runTabWait validates and answers honestly on timeout). */
  | {
      method: 'waitFor'
      tabId: string
      selector?: string
      url?: string
      js?: PageExpression
      loadState?: 'domcontentloaded' | 'load' | 'networkidle'
      timeoutMs?: number
    }
  /** `save`: true → auto-named PNG in the OS Downloads folder; any other string
   *  is a destination — a bare filename goes to Downloads, while `~/…`,
   *  absolute and token paths (`desktop/名称.png`) are taken literally. Missing
   *  folders are created and existing files are never overwritten (see
   *  screenshot-save.ts). */
  | { method: 'screenshot'; tabId: string; fullPage?: boolean; selector?: string; save?: boolean | string }
  /** Canvas visual fallback: OCR the visible viewport into a structured
   *  element list with viewport-CSS boxes/centers (ocr-snapshot.ts). */
  | { method: 'ocrSnapshot'; tabId: string }
  | { method: 'evaluate'; tabId: string; expression: PageExpression }
  | { method: 'playwright'; tabId: string; selector: string; op: string; arg?: string; timeoutMs?: number }
  | { method: 'playwrightWaitForTimeout'; tabId: string; ms: number }
  // ── Real-input primitives (canvas apps) ──
  // Locator ops focus an ELEMENT and synthesize values; canvas-rendered apps
  // (WPS/腾讯文档 grids, whiteboards) have no per-cell DOM and ignore both.
  // These dispatch TRUSTED input at viewport coordinates / to the focused
  // target — the only channel such apps accept. Coordinates come from DOM
  // anchors (evaluate + getBoundingClientRect), never guesses.
  | { method: 'mouseClick'; tabId: string; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number; delayMs?: number }
  | { method: 'mouseMove'; tabId: string; x: number; y: number }
  | { method: 'mouseWheel'; tabId: string; deltaX: number; deltaY: number }
  /** Press/release WITHOUT moving — the primitives for drag chains the
   *  two-point mouseDrag can't express (press → move in steps → release). */
  | { method: 'mouseDown'; tabId: string; button?: 'left' | 'right' | 'middle' }
  | { method: 'mouseUp'; tabId: string; button?: 'left' | 'right' | 'middle' }
  | { method: 'mouseDrag'; tabId: string; fromX: number; fromY: number; toX: number; toY: number; steps?: number }
  | { method: 'keyboardPress'; tabId: string; key: string; delayMs?: number }
  | { method: 'keyboardType'; tabId: string; text: string; delayMs?: number }
  /** Hold/release a key WITHOUT typing — press → act → release chains that
   *  keyboardPress cannot express. Balance every down with an up. */
  | { method: 'keyboardDown'; tabId: string; key: string }
  | { method: 'keyboardUp'; tabId: string; key: string }
  // System clipboard, read/written in the main process — the read-back
  // channel for canvas apps (select → Control+c → read the TSV). `read` is
  // audited: the clipboard may hold the USER's own copied secrets.
  | { method: 'clipboardRead' }
  | { method: 'clipboardWrite'; text: string }
  // ── Network observation (read-only, 2026-12-05) ──
  // Facts only (method/url/status/duration) from the conversation-scope ring;
  // no headers or bodies. `since` is the last seq the caller saw.
  | { method: 'networkRequests'; tabId?: string; since?: number; limit?: number; urlContains?: string }
  | {
      method: 'networkWaitForResponse'
      tabId?: string
      /** URL SUBSTRING (not glob) the awaited response must contain. */
      urlContains: string
      timeoutMs?: number
      /** Opt-in response text, capped at 4KB by the service. */
      includeBody?: boolean
    }
  // ── Cookie / storage read-back (read-only, 2026-12-05) ──
  | { method: 'cookiesList'; urls?: string[] }
  | { method: 'storageState' }
  // ── Network WRITE + login-state import + tracing (managed only, second cut) ──
  // Route/mock traffic on the conversation's context. Playwright's unroute
  // matches the exact matcher object, so the service keeps the predicate.
  | {
      method: 'networkRoute'
      urlContains: string
      action: 'block' | 'mock'
      status?: number
      headers?: Record<string, string>
      body?: string
      contentType?: string
    }
  | { method: 'networkUnroute'; id: string }
  | { method: 'storageRestore'; state: string | { cookies?: unknown[]; origins?: unknown[] } }
  | { method: 'traceStart' }
  | { method: 'traceStop' }

export type BrowserCommandResult =
  | { ok: true; value?: unknown }
  | { ok: false; error: { code: string; message: string } }

export function browserOk(value?: unknown): BrowserCommandResult {
  return value === undefined ? { ok: true } : { ok: true, value }
}

export function browserError(code: string, message: string): BrowserCommandResult {
  return { ok: false, error: { code, message } }
}

/** Throw-on-bad URL policy shared by facade (pre-check) and service (enforce). */
export function assertAllowedUrl(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`非法 URL：${url}`)
  }
  if (!(BROWSER_ALLOWED_SCHEMES as readonly string[]).includes(parsed.protocol)) {
    throw new Error(`不允许的 URL scheme：${parsed.protocol}（仅支持 http/https）`)
  }
  return parsed.toString()
}
