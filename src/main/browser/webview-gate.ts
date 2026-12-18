// ── `<webview>` attach gate (PLAN-webview-pivot wave 1) ──────────────────
// Turning on `webviewTag` gives the renderer a new Electron primitive. The
// main renderer shows AI-generated content, so `will-attach-webview` is the
// load-bearing wall: only the two app window hosts (main + secondary windows
// created by popout-window.ts) may attach a guest, and every guest is forced
// into the pane's own sandboxed posture. Default deny — any unexpected shape
// calls event.preventDefault().
//
// `will-attach-webview` is a HOST webContents event, not an app event (spike
// webview-guest §1): the canonical Electron hardening pattern is to attach a
// listener to every webContents from `web-contents-created`, then validate the
// attach against a trust set populated explicitly for the main window and the
// secondary window factory. The gate is installed once, before any window is
// constructed, so no host can be missed.
//
// Wave 2 context from the same spike:
//   • `webpreferences` is whitelisted to `backgroundThrottling` only. The
//     attribute alone restores timers but not rAF; the pane backend will call
//     `guest.setBackgroundThrottling(false)` in main (spike item 4).
//   • A guest created with `allowpopups` and no window-open handler falls
//     through to Electron's native BrowserWindow default and bypasses this
//     gate entirely. Every guest therefore gets a default-deny
//     `setWindowOpenHandler` at creation; the pane backend may replace it
//     with its routeWindowOpen handler once the guest is ready (spike item
//     10).
import { app, type WebContents, type WebPreferences } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PANE_SESSION_PARTITION } from '../../shared/browser/pane'
import { logMain } from '../main-log'

/** A `<webview>` with no src attribute never instantiates a guest at all
 *  (spike §1) — the creation protocol always attaches at about:blank and lets
 *  main/renderer drive navigation afterwards. */
export const WEBVIEW_INITIAL_SRC = 'about:blank'

/** The only `webpreferences` attribute keys the gate lets through. Values are
 *  parsed and re-written as booleans; anything else rejects the whole attach
 *  rather than silently dropping a security-sensitive pref. */
export const WEBVIEW_WEBPREFERENCES_WHITELIST: Readonly<Record<string, readonly string[]>> = {
  backgroundThrottling: ['true', 'false'],
}

export interface WebviewGatePolicy {
  /** Dev Vite URL when running with ELECTRON_RENDERER_URL, else null. */
  devRendererUrl?: string | null
  /** Packaged renderer entry URL (`out/renderer/index.html`). */
  rendererFileUrl: string
}

export type WebviewRejectReason =
  | 'sender-not-trusted-host'
  | 'sender-not-renderer'
  | 'sender-frame-not-main'
  | 'sender-frame-not-renderer'
  | 'src-not-blank'
  | 'partition-not-allowed'
  | 'webpreferences-not-allowed'

export type WebviewGateVerdict = { allowed: true } | { allowed: false; reason: WebviewRejectReason }

export interface WebviewGateInput {
  hostTrusted: boolean
  hostUrl: string | null
  /** `event.sender.getURL()` when the event carries a sender. */
  eventSenderUrl?: string | null
  /** `event.senderFrame?.url` when Electron provides one for this event. */
  senderFrameUrl?: string | null
  /** Whether the sender frame is the host's top-level frame (null = unknown). */
  senderFrameIsMainFrame?: boolean | null
  policy: WebviewGatePolicy
  params: Record<string, string>
  webPreferences: WebPreferences | Record<string, unknown>
}

/** Resolve the app renderer's own URL policy at call time (dev env is set at
 *  process start; production loads the bundled renderer entry). */
export function resolveWebviewGatePolicy(): WebviewGatePolicy {
  const dev = process.env.ELECTRON_RENDERER_URL?.trim()
  return {
    devRendererUrl: dev || null,
    rendererFileUrl: pathToFileURL(join(__dirname, '../renderer/index.html')).href,
  }
}

/** True when `url` is the app's own renderer surface: its dev origin in dev
 *  mode, or the packaged renderer entry file (query strings such as
 *  `?popout=<id>` / `?project=<id>` are ignored). */
export function isOwnRendererUrl(url: string, policy: WebviewGatePolicy): boolean {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return false
  }
  if (policy.devRendererUrl) {
    try {
      const dev = new URL(policy.devRendererUrl)
      return target.origin === dev.origin
    } catch {
      return false
    }
  }
  let expected: URL
  try {
    expected = new URL(policy.rendererFileUrl)
  } catch {
    return false
  }
  if (target.protocol !== 'file:' || expected.protocol !== 'file:') return false
  return process.platform === 'win32'
    ? target.pathname.toLowerCase() === expected.pathname.toLowerCase()
    : target.pathname === expected.pathname
}

/** Parse the `<webview webpreferences="...">` attribute into allowed pairs.
 *  Returns null when any key/value is outside the whitelist or malformed —
 *  the caller turns null into a reject. */
function parseWebPreferencesAttr(raw: string | undefined): Array<[string, boolean]> | null {
  if (!raw) return []
  const out: Array<[string, boolean]> = []
  for (const piece of raw.split(',')) {
    const entry = piece.trim()
    if (!entry) continue
    const eq = entry.indexOf('=')
    if (eq <= 0 || eq === entry.length - 1) return null
    const key = entry.slice(0, eq).trim()
    const value = entry.slice(eq + 1).trim().toLowerCase()
    const allowedValues = WEBVIEW_WEBPREFERENCES_WHITELIST[key]
    if (!allowedValues || !allowedValues.includes(value)) return null
    out.push([key, value === 'true'])
  }
  return out
}

/**
 * Pure decision + sanitization for one `will-attach-webview` event. On allow
 * the provided `webPreferences` object is forced into the pane guest posture;
 * on deny it is left untouched. Exported so the rejection matrix is pinned in
 * tests without Electron.
 */
export function gateWebviewAttach(input: WebviewGateInput): WebviewGateVerdict {
  const { params, webPreferences, policy } = input

  if (!input.hostTrusted) return { allowed: false, reason: 'sender-not-trusted-host' }
  if (!input.hostUrl || !isOwnRendererUrl(input.hostUrl, policy)) {
    return { allowed: false, reason: 'sender-not-renderer' }
  }
  if (input.eventSenderUrl && !isOwnRendererUrl(input.eventSenderUrl, policy)) {
    return { allowed: false, reason: 'sender-not-renderer' }
  }
  if (input.senderFrameIsMainFrame === false) {
    return { allowed: false, reason: 'sender-frame-not-main' }
  }
  if (input.senderFrameUrl && !isOwnRendererUrl(input.senderFrameUrl, policy)) {
    return { allowed: false, reason: 'sender-frame-not-renderer' }
  }
  // The webview must start blank; navigation is owned by main / the tab host.
  if (params.src !== WEBVIEW_INITIAL_SRC) return { allowed: false, reason: 'src-not-blank' }
  // Pane tabs ride their own persistent partition, never defaultSession.
  if (params.partition !== PANE_SESSION_PARTITION) {
    return { allowed: false, reason: 'partition-not-allowed' }
  }
  const attrPrefs = parseWebPreferencesAttr(params.webpreferences)
  if (attrPrefs === null) return { allowed: false, reason: 'webpreferences-not-allowed' }

  // ── Allowed: force the guest posture (never trust inherited values) ────
  const wp = webPreferences as Record<string, unknown>
  wp.sandbox = true
  wp.contextIsolation = true
  wp.nodeIntegration = false
  wp.nodeIntegrationInSubFrames = false
  wp.nodeIntegrationInWorker = false
  wp.webSecurity = true
  wp.allowRunningInsecureContent = false
  wp.webviewTag = false
  wp.plugins = false
  wp.experimentalFeatures = false
  wp.partition = PANE_SESSION_PARTITION
  delete wp.preload
  delete wp.additionalArguments
  delete wp.enableBlinkFeatures
  delete wp.disableBlinkFeatures
  for (const [key, value] of attrPrefs) wp[key] = value

  // Sanitize the raw params too: Electron copies some values from here after
  // the event, so unknown attribute keys must not survive.
  delete params.preload
  params.webpreferences = attrPrefs.map(([key, value]) => `${key}=${value}`).join(',')

  return { allowed: true }
}

/** Hosts explicitly allowed to attach a `<webview>` (main window + the
 *  popout/project windows built by createSecondaryWindow). WeakSet so a
 *  destroyed/recreated host leaves no stale id behind. */
const trustedHosts = new WeakSet<WebContents>()

/** Mark one host webContents as an allowed `<webview>` embedder. */
export function markWebviewHost(contents: WebContents): void {
  trustedHosts.add(contents)
}

let installed = false

function safeUrl(contents: { getURL?: () => string } | null | undefined): string | null {
  try {
    return contents?.getURL?.() ?? null
  } catch {
    return null
  }
}

/**
 * Install the app-wide gate once. Every webContents created from here on gets
 * the `will-attach-webview` validator (default deny for anything not marked
 * with markWebviewHost). Must run before the first BrowserWindow is created.
 */
export function installWebviewGate(): void {
  if (installed) return
  installed = true
  app.on('web-contents-created', (_event, contents) => {
    // `allowpopups` without a handler opens a native BrowserWindow that
    // bypasses this gate (spike §10). Install a default deny before the guest
    // can run any page script; wave 2's pane backend replaces it with
    // routeWindowOpen once the guest is attached.
    if (contents.getType() === 'webview') {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    }
    contents.on('will-attach-webview', (event, webPreferences, params) => {
      const eventWithMeta = event as unknown as {
        sender?: { getURL?: () => string }
        senderFrame?: { url?: string; parent?: unknown } | null
      }
      const frame = eventWithMeta.senderFrame
      const hostUrl = safeUrl(contents)
      const verdict = gateWebviewAttach({
        hostTrusted: trustedHosts.has(contents),
        hostUrl,
        eventSenderUrl: safeUrl(eventWithMeta.sender),
        senderFrameUrl: frame?.url,
        senderFrameIsMainFrame:
          frame && typeof frame === 'object' && 'parent' in frame ? frame.parent == null : null,
        policy: resolveWebviewGatePolicy(),
        params,
        webPreferences,
      })
      if (!verdict.allowed) {
        logMain('WARN', 'webview-gate', `rejected attach reason=${verdict.reason} host=${String(hostUrl ?? '').slice(0, 160)}`)
        event.preventDefault()
      }
    })
  })
}
