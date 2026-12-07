// ── Network observation ring (browser tool, 2026-12-05) ──
// The missing half of "why did nothing happen": page-watch.ts surfaces FAILED
// requests and console errors, but a page that fires a 4xx JSON error — or a
// click whose AJAX result never renders — looks identical in the snapshot to a
// page that worked. This ring keeps the last N request/response FACTS so the
// model can read `network.requests()` instead of guessing.
//
// Deliberate shape (same vocabulary as page-watch.ts / change-watch.ts):
// (1) FLAT FACTS ONLY — method/url/status/duration. No request headers, no
//     response bodies, no cookies. `waitForResponse({ includeBody: true })` is
//     the one opt-in body channel, capped at 4KB; nothing streams by default.
// (2) ONE RING PER CONVERSATION SCOPE (BrowserService owns the map): requests
//     from every tab of the conversation interleave in one ordered stream, and
//     `tabId` filters when the model needs one tab. Seqs are per scope, so a
//     `since` cursor survives new tabs.
// (3) ATTACHED ONLY WHEN THE AGENT TOUCHES A TAB — the same arming policy as
//     dialogs/faults. User browsing alone is not recorded. Idempotent per Page
//     handle (WeakSet) because the app-view backend mints a NEW Page after a
//     CDP idle reconnect.

import type { Page, Request, Response } from 'playwright-core'

/** Ring capacity. 200 is enough to see the shape of one page load + its XHRs,
 *  small enough that a `requests()` answer never balloons the context. */
export const MAX_NETWORK_NOTES = 200
/** URL cap — query strings can be enormous and the tail rarely matters. */
export const MAX_NETWORK_URL = 500
/** Failure text cap. */
export const MAX_NETWORK_FAILURE = 200

export interface NetworkNote {
  /** Per-scope monotonic cursor — pass the last one back as `since`. */
  seq: number
  /** Epoch ms of the REQUEST (duration is added on the response). */
  ts: number
  tabId: string
  method: string
  url: string
  resourceType: string
  status?: number
  ok?: boolean
  failure?: string
  durationMs?: number
  contentType?: string
}

export interface NetworkRequestLike {
  url(): string
  method(): string
  resourceType(): string
  failure(): { errorText: string } | null
}

export interface NetworkResponseLike {
  request(): NetworkRequestLike
  status(): number
  ok(): boolean
  headers(): Record<string, string>
}

export interface NetworkQuery {
  since?: number
  limit?: number
  urlContains?: string
  tabId?: string
}

function clampText(text: string, max: number): string {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export class NetworkLog {
  private ring: NetworkNote[] = []
  private nextSeq = 1
  /** Request object → the note it created, so the response updates the SAME
   *  row. WeakMap: entries die with Playwright's request objects, no purge. */
  private pending = new WeakMap<object, NetworkNote>()

  request(tabId: string, req: NetworkRequestLike, ts = Date.now()): NetworkNote {
    const note: NetworkNote = {
      seq: this.nextSeq++,
      ts,
      tabId,
      method: req.method(),
      url: clampText(req.url(), MAX_NETWORK_URL),
      resourceType: req.resourceType(),
    }
    this.ring.push(note)
    if (this.ring.length > MAX_NETWORK_NOTES) this.ring.splice(0, this.ring.length - MAX_NETWORK_NOTES)
    this.pending.set(req as object, note)
    return note
  }

  response(req: NetworkRequestLike, res: NetworkResponseLike, ts = Date.now()): void {
    const note = this.pending.get(req as object)
    if (!note) return
    note.status = res.status()
    note.ok = res.ok()
    note.durationMs = Math.max(0, ts - note.ts)
    const contentType = res.headers()['content-type']
    if (contentType) note.contentType = clampText(contentType, 120)
  }

  failed(req: NetworkRequestLike, ts = Date.now()): void {
    const note = this.pending.get(req as object)
    if (!note) return
    note.failure = clampText(req.failure()?.errorText ?? 'request failed', MAX_NETWORK_FAILURE)
    note.durationMs = Math.max(0, ts - note.ts)
  }

  /** Last `limit` matching notes in chronological order (so the newest is the
   *  last item and its `seq` is the next cursor). */
  query(options: NetworkQuery = {}): NetworkNote[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), MAX_NETWORK_NOTES)
    const since = typeof options.since === 'number' && Number.isFinite(options.since) ? options.since : undefined
    let list = this.ring.filter((n) => since === undefined || n.seq > since)
    if (options.tabId) list = list.filter((n) => n.tabId === options.tabId)
    if (options.urlContains) list = list.filter((n) => n.url.includes(options.urlContains as string))
    return list.slice(-limit)
  }

  /** Highest seq handed out — a scope with no traffic answers 0. */
  get cursor(): number {
    return this.nextSeq - 1
  }
}

/** Page handles already wired. Per log entry the Page is the identity: a
 *  reconnect hands out a new Page and must attach again. */
const watchedPages = new WeakSet<Page>()

export function watchNetworkPage(log: NetworkLog, page: Page, tabId: string): void {
  if (watchedPages.has(page)) return
  watchedPages.add(page)
  page.on('request', (req: Request) => {
    log.request(tabId, req)
  })
  page.on('response', (res: Response) => {
    log.response(res.request(), res)
  })
  page.on('requestfailed', (req: Request) => {
    log.failed(req)
  })
}
