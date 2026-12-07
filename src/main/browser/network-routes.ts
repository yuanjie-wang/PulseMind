// ── Route registry (browser tool, 2026-12-05, second cut) ──
// `network.route()` is the one WRITE capability in the network family: it
// blocks or mocks requests on the conversation's context. Kept out of
// BrowserService so the registry + handler shape can be unit-tested without a
// browser; the service only owns the Playwright wiring.
//
// Playwright's unroute matches the SAME matcher object handed to route(), so
// entries carry the predicate and handler they were registered with — a fresh
// equivalent function would leave the rule armed forever. That is the whole
// reason this module exists instead of a Map<id, spec>.

import type { Route } from 'playwright-core'
import { prefixedId } from '../utils/id'

export type RouteAction = 'block' | 'mock'

export interface RouteSpec {
  /** URL SUBSTRING any request URL must contain (empty is rejected upstream —
   *  an accidental catch-all would block the whole conversation's traffic). */
  urlContains: string
  action: RouteAction
  /** mock only: response status (default 200). */
  status?: number
  /** mock only: response headers. */
  headers?: Record<string, string>
  /** mock only: response body (default empty). */
  body?: string
  /** mock only: response content-type (default text/plain). */
  contentType?: string
}

export interface RouteEntry extends RouteSpec {
  id: string
  createdAt: number
  /** The exact matcher/handler handed to Playwright — reuse on unroute. */
  predicate: (url: URL) => boolean
  handler: (route: Route) => Promise<void>
}

export function routePredicateFor(urlContains: string): (url: URL) => boolean {
  return (url) => url.toString().includes(urlContains)
}

export function routeHandlerFor(spec: RouteSpec): (route: Route) => Promise<void> {
  return async (route) => {
    try {
      if (spec.action === 'block') {
        await route.abort('blockedbyclient')
        return
      }
      await route.fulfill({
        status: spec.status ?? 200,
        headers: spec.headers,
        body: spec.body ?? '',
        contentType: spec.contentType ?? 'text/plain',
      })
    } catch {
      // A route whose own action throws would leave the request hanging — let
      // it through instead of wedging the page.
      await route.continue().catch(() => {})
    }
  }
}

export class RouteRegistry {
  private routes = new Map<string, RouteEntry>()

  add(spec: RouteSpec): RouteEntry {
    const entry: RouteEntry = {
      ...spec,
      id: prefixedId('route'),
      createdAt: Date.now(),
      predicate: routePredicateFor(spec.urlContains),
      handler: routeHandlerFor(spec),
    }
    this.routes.set(entry.id, entry)
    return entry
  }

  get(id: string): RouteEntry | null {
    return this.routes.get(id) ?? null
  }

  remove(id: string): RouteEntry | null {
    const entry = this.routes.get(id)
    if (!entry) return null
    this.routes.delete(id)
    return entry
  }

  /** Drop and return every entry (unroute('all')). */
  drain(): RouteEntry[] {
    const all = [...this.routes.values()]
    this.routes.clear()
    return all
  }

  list(): RouteEntry[] {
    return [...this.routes.values()]
  }

  get size(): number {
    return this.routes.size
  }
}
