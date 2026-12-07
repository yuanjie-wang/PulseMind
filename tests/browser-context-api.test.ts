import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page, Route } from 'playwright-core'
import { NetworkLog, watchNetworkPage, MAX_NETWORK_NOTES } from '../src/main/browser/network-log'
import {
  summarizeCookies,
  capStorageState,
  parseStorageState,
  MAX_COOKIE_SUMMARIES,
  MAX_STORAGE_COOKIES,
  MAX_STORAGE_ORIGINS,
  type CookieLike,
} from '../src/main/browser/context-state'
import { RouteRegistry } from '../src/main/browser/network-routes'
import { buildTracePath } from '../src/main/browser/trace-artifacts'
import { createBrowserFacade } from '../src/shared/browser-client/facade'
import type { BrowserCommand } from '../src/shared/browser-client/protocol'

// ── NetworkLog ───────────────────────────────────────────────────────────

function request(url: string, method = 'GET', type = 'fetch') {
  return { url: () => url, method: () => method, resourceType: () => type, failure: () => null }
}
function response(req: ReturnType<typeof request>, status = 200, contentType = 'application/json') {
  return {
    request: () => req,
    status: () => status,
    ok: () => status >= 200 && status < 300,
    headers: () => ({ 'content-type': contentType }),
  }
}

describe('NetworkLog', () => {
  it('records a request and completes it on the response', () => {
    const log = new NetworkLog()
    const req = request('https://a.com/api/search?q=1')
    const note = log.request('t1', req, 1_000)
    log.response(req, response(req, 200), 1_120)
    expect(note).toMatchObject({
      seq: 1,
      ts: 1_000,
      tabId: 't1',
      method: 'GET',
      url: 'https://a.com/api/search?q=1',
      resourceType: 'fetch',
      status: 200,
      ok: true,
      durationMs: 120,
      contentType: 'application/json',
    })
  })

  it('marks a failed request with its error text', () => {
    const log = new NetworkLog()
    const req = { ...request('https://a.com/x'), failure: () => ({ errorText: 'net::ERR_FAILED' }) }
    log.request('t1', req)
    log.failed(req)
    const [note] = log.query()
    expect(note.failure).toBe('net::ERR_FAILED')
    expect(note.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('caps the ring and keeps seq monotonic', () => {
    const log = new NetworkLog()
    for (let i = 0; i < MAX_NETWORK_NOTES + 5; i++) log.request('t1', request(`https://a.com/${i}`))
    const all = log.query({ limit: MAX_NETWORK_NOTES })
    expect(all).toHaveLength(MAX_NETWORK_NOTES)
    expect(all[0].seq).toBe(6)
    expect(log.cursor).toBe(MAX_NETWORK_NOTES + 5)
  })

  it('filters by since, limit, urlContains and tabId', () => {
    const log = new NetworkLog()
    log.request('t1', request('https://a.com/one'))
    log.request('t2', request('https://a.com/two'))
    log.request('t1', request('https://b.com/three'))
    expect(log.query({ since: 1 }).map((n) => n.seq)).toEqual([2, 3])
    expect(log.query({ limit: 1 }).map((n) => n.seq)).toEqual([3])
    expect(log.query({ urlContains: 'a.com' }).map((n) => n.seq)).toEqual([1, 2])
    expect(log.query({ tabId: 't1' }).map((n) => n.seq)).toEqual([1, 3])
  })

  it('exposes facts only — no headers, no bodies', () => {
    const log = new NetworkLog()
    const req = request('https://a.com/x')
    log.request('t1', req)
    log.response(req, response(req, 500))
    const [note] = log.query()
    expect(Object.keys(note).sort()).toEqual(
      ['contentType', 'durationMs', 'method', 'ok', 'resourceType', 'seq', 'status', 'tabId', 'ts', 'url'].sort(),
    )
  })

  it('attaches to a page once and correlates both events', () => {
    const log = new NetworkLog()
    const page = new EventEmitter()
    watchNetworkPage(log, page as unknown as Page, 't9')
    watchNetworkPage(log, page as unknown as Page, 't9') // idempotent
    const req = request('https://a.com/once')
    page.emit('request', req)
    page.emit('response', response(req, 204))
    expect(log.query()).toHaveLength(1)
    expect(log.query()[0]).toMatchObject({ tabId: 't9', status: 204, ok: true })
  })
})

// ── Cookie / storage summaries ───────────────────────────────────────────

function cookie(name: string, value = 'secret'): CookieLike {
  return {
    name,
    domain: 'example.com',
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    value,
  }
}

describe('summarizeCookies', () => {
  it('never returns the value — only hasValue', () => {
    const result = summarizeCookies([cookie('sid', 'topsecret')])
    expect(result.cookies[0]).toMatchObject({ name: 'sid', hasValue: true })
    expect(result.cookies[0]).not.toHaveProperty('value')
    expect(JSON.stringify(result)).not.toContain('topsecret')
  })

  it('caps the list and flags truncation', () => {
    const many = Array.from({ length: MAX_COOKIE_SUMMARIES + 3 }, (_, i) => cookie(`c${i}`))
    const result = summarizeCookies(many)
    expect(result.cookies).toHaveLength(MAX_COOKIE_SUMMARIES)
    expect(result.truncated).toBe(true)
  })

  it('hasValue is false for an empty value', () => {
    expect(summarizeCookies([cookie('empty', '')]).cookies[0].hasValue).toBe(false)
  })
})

describe('capStorageState', () => {
  it('passes a small state through as valid JSON', () => {
    const result = capStorageState({
      cookies: [{ name: 'a', value: 'b' }],
      origins: [{ origin: 'https://a.com', localStorage: [] }],
    })
    expect(result.truncated).toBe(false)
    expect(result.cookieCount).toBe(1)
    expect(result.originCount).toBe(1)
    expect(JSON.parse(result.state)).toEqual({
      cookies: [{ name: 'a', value: 'b' }],
      origins: [{ origin: 'https://a.com', localStorage: [] }],
    })
  })

  it('drops whole entries under the byte cap and stays parseable', () => {
    const cookies = Array.from({ length: MAX_STORAGE_COOKIES }, (_, i) => ({ name: `c${i}`, value: 'x'.repeat(2000) }))
    const origins = Array.from({ length: MAX_STORAGE_ORIGINS }, (_, i) => ({
      origin: `https://o${i}.com`,
      localStorage: [],
    }))
    const result = capStorageState({ cookies, origins }, 10_000)
    expect(result.bytes).toBeLessThanOrEqual(10_000)
    expect(result.truncated).toBe(true)
    expect(() => JSON.parse(result.state)).not.toThrow()
    expect(result.cookieCount + result.originCount).toBeLessThan(MAX_STORAGE_COOKIES + MAX_STORAGE_ORIGINS)
  })

  it('caps the arrays even when the byte budget is generous', () => {
    const result = capStorageState({
      cookies: Array.from({ length: MAX_STORAGE_COOKIES + 10 }, (_, i) => ({ name: `c${i}`, value: 'v' })),
      origins: Array.from({ length: MAX_STORAGE_ORIGINS + 10 }, (_, i) => ({ origin: `https://o${i}.com`, localStorage: [] })),
    })
    expect(result.cookieCount).toBe(MAX_STORAGE_COOKIES)
    expect(result.originCount).toBe(MAX_STORAGE_ORIGINS)
    expect(result.truncated).toBe(true)
  })
})

// ── Facade surface ───────────────────────────────────────────────────────

function facadeWith(handler: (cmd: BrowserCommand) => unknown) {
  const seen: BrowserCommand[] = []
  const facade = createBrowserFacade({
    execute: async (cmd) => {
      seen.push(cmd)
      return { ok: true, value: handler(cmd) }
    },
    emitImage: () => {},
  })
  return { facade, seen }
}

describe('context API facade', () => {
  it('network.requests forwards every option', async () => {
    const { facade, seen } = facadeWith(() => [])
    await facade.agent.browsers.network.requests({ since: 7, limit: 20, urlContains: '/api', tabId: 't1' })
    expect(seen[0]).toEqual({ method: 'networkRequests', since: 7, limit: 20, urlContains: '/api', tabId: 't1' })
  })

  it('network.waitForResponse requires urlContains and forwards includeBody', async () => {
    const { facade, seen } = facadeWith(() => ({ met: true, elapsedMs: 1 }))
    await facade.agent.browsers.network.waitForResponse({ urlContains: '/api', includeBody: true, timeoutMs: 2_000 })
    expect(seen[0]).toEqual({
      method: 'networkWaitForResponse',
      urlContains: '/api',
      includeBody: true,
      timeoutMs: 2_000,
    })
    await expect(facade.agent.browsers.network.waitForResponse({})).rejects.toThrow(/urlContains/)
  })

  it('cookies.list forwards urls and rejects a bare string', async () => {
    const { facade, seen } = facadeWith(() => ({ cookies: [], truncated: false }))
    await facade.agent.browsers.cookies.list({ urls: ['https://a.com'] })
    expect(seen[0]).toEqual({ method: 'cookiesList', urls: ['https://a.com'] })
    await expect(facade.agent.browsers.cookies.list({ urls: 'https://a.com' } as never)).rejects.toThrow(/字符串数组/)
  })

  it('storage.state hits the command', async () => {
    const { facade, seen } = facadeWith(() => ({ state: '{}', bytes: 2, truncated: false, cookieCount: 0, originCount: 0 }))
    await facade.agent.browsers.storage.state()
    expect(seen[0]).toEqual({ method: 'storageState' })
  })

  it('rejects a non-object options bag at the entry', async () => {
    const { facade } = facadeWith(() => [])
    await expect(facade.agent.browsers.network.requests('nope' as never)).rejects.toThrow(/对象参数/)
  })

  it('network.route forwards the spec and refuses a catch-all or bad action', async () => {
    const { facade, seen } = facadeWith(() => ({ id: 'route_1', urlContains: '/api', action: 'mock', note: 'ok' }))
    await facade.agent.browsers.network.route({
      urlContains: '/api',
      action: 'mock',
      status: 201,
      headers: { 'x-test': '1' },
      body: '{"ok":true}',
      contentType: 'application/json',
    })
    expect(seen[0]).toEqual({
      method: 'networkRoute',
      urlContains: '/api',
      action: 'mock',
      status: 201,
      headers: { 'x-test': '1' },
      body: '{"ok":true}',
      contentType: 'application/json',
    })
    await expect(facade.agent.browsers.network.route({ urlContains: '', action: 'block' } as never)).rejects.toThrow(/urlContains/)
    await expect(facade.agent.browsers.network.route({ urlContains: '/a', action: 'allow' } as never)).rejects.toThrow(/action/)
    await expect(
      facade.agent.browsers.network.route({ urlContains: '/a', action: 'mock', headers: { x: 1 } } as never),
    ).rejects.toThrow(/headers/)
  })

  it("network.unroute forwards an id or 'all' and rejects an empty value", async () => {
    const { facade, seen } = facadeWith(() => ({ removed: 1 }))
    await facade.agent.browsers.network.unroute('route_1')
    await facade.agent.browsers.network.unroute('all')
    expect(seen.map((c) => (c as { id: string }).id)).toEqual(['route_1', 'all'])
    await expect(facade.agent.browsers.network.unroute('')).rejects.toThrow(/route id/)
  })

  it('storage.restore forwards a string or object and rejects a number', async () => {
    const { facade, seen } = facadeWith(() => ({ cookies: 1, origins: 0, note: 'ok' }))
    await facade.agent.browsers.storage.restore('{"cookies":[],"origins":[]}')
    await facade.agent.browsers.storage.restore({ cookies: [], origins: [] })
    expect(seen.map((c) => c.method)).toEqual(['storageRestore', 'storageRestore'])
    await expect(facade.agent.browsers.storage.restore(3 as never)).rejects.toThrow(/storage.state/)
  })

  it('trace.start/stop hit their commands', async () => {
    const { facade, seen } = facadeWith(() => ({ tracing: true }))
    await facade.agent.browsers.trace.start()
    await facade.agent.browsers.trace.stop()
    expect(seen.map((c) => c.method)).toEqual(['traceStart', 'traceStop'])
  })
})

// ── Route registry ───────────────────────────────────────────────────────

function fakeRoute() {
  const calls: Array<{ kind: string; value?: unknown }> = []
  const route = {
    calls,
    request: () => ({ url: () => 'https://a.com/api/x' }),
    abort: async (reason?: string) => {
      calls.push({ kind: 'abort', value: reason })
    },
    fulfill: async (options: unknown) => {
      calls.push({ kind: 'fulfill', value: options })
    },
    continue: async () => {
      calls.push({ kind: 'continue' })
    },
  }
  return route
}

describe('RouteRegistry', () => {
  it('matches by URL substring', () => {
    const registry = new RouteRegistry()
    const entry = registry.add({ urlContains: '/api', action: 'block' })
    expect(entry.predicate(new URL('https://a.com/api/x'))).toBe(true)
    expect(entry.predicate(new URL('https://a.com/other'))).toBe(false)
  })

  it('blocks with abort(blockedbyclient)', async () => {
    const registry = new RouteRegistry()
    const entry = registry.add({ urlContains: '/api', action: 'block' })
    const route = fakeRoute()
    await entry.handler(route as unknown as Route)
    expect(route.calls).toEqual([{ kind: 'abort', value: 'blockedbyclient' }])
  })

  it('mocks with the given status/body/headers/contentType', async () => {
    const registry = new RouteRegistry()
    const entry = registry.add({
      urlContains: '/api',
      action: 'mock',
      status: 201,
      headers: { 'x-test': '1' },
      body: '{"ok":true}',
      contentType: 'application/json',
    })
    const route = fakeRoute()
    await entry.handler(route as unknown as Route)
    expect(route.calls).toEqual([
      {
        kind: 'fulfill',
        value: { status: 201, headers: { 'x-test': '1' }, body: '{"ok":true}', contentType: 'application/json' },
      },
    ])
  })

  it('defaults mock to 200 / empty body / text/plain', async () => {
    const registry = new RouteRegistry()
    const entry = registry.add({ urlContains: '/api', action: 'mock' })
    const route = fakeRoute()
    await entry.handler(route as unknown as Route)
    expect(route.calls[0].value).toEqual({ status: 200, headers: undefined, body: '', contentType: 'text/plain' })
  })

  it('falls back to continue when its own action throws', async () => {
    const registry = new RouteRegistry()
    const entry = registry.add({ urlContains: '/api', action: 'block' })
    const route = {
      ...fakeRoute(),
      abort: async () => {
        throw new Error('route gone')
      },
    }
    await entry.handler(route as unknown as Route)
    expect(route.calls).toEqual([{ kind: 'continue' }])
  })

  it('removes one entry or drains them all', () => {
    const registry = new RouteRegistry()
    const a = registry.add({ urlContains: '/a', action: 'block' })
    registry.add({ urlContains: '/b', action: 'block' })
    expect(registry.remove(a.id)).toBe(a)
    expect(registry.remove(a.id)).toBeNull()
    expect(registry.size).toBe(1)
    expect(registry.drain()).toHaveLength(1)
    expect(registry.size).toBe(0)
  })
})

// ── storage.restore parsing ──────────────────────────────────────────────

describe('parseStorageState', () => {
  it('round-trips a state JSON produced by capStorageState', () => {
    const original = {
      cookies: [{ name: 'sid', value: 'v', domain: 'a.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
      origins: [{ origin: 'https://a.com', localStorage: [{ name: 'k', value: 'v' }] }],
    }
    const parsed = parseStorageState(JSON.stringify(original))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.cookies[0]).toMatchObject({ name: 'sid', value: 'v', domain: 'a.com' })
    expect(parsed.value.origins[0]).toEqual({ origin: 'https://a.com', localStorage: [{ name: 'k', value: 'v' }] })
  })

  it('accepts an object and caps the arrays', () => {
    const cookies = Array.from({ length: 600 }, (_, i) => ({ name: `c${i}`, value: 'v', domain: 'a.com', path: '/' }))
    const origins = Array.from({ length: 120 }, (_, i) => ({ origin: `https://o${i}.com`, localStorage: [] }))
    const parsed = parseStorageState({ cookies, origins })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.cookies).toHaveLength(500)
    expect(parsed.value.origins).toHaveLength(100)
  })

  it('defaults a domain cookie path to / (Playwright needs the pair)', () => {
    const parsed = parseStorageState({ cookies: [{ name: 'a', value: 'b', domain: 'a.com' }] })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.cookies[0]).toMatchObject({ domain: 'a.com', path: '/' })
  })

  it('rejects malformed inputs with a reason', () => {
    for (const [input, reason] of [
      ['not json', /JSON/],
      [{ cookies: 'x' }, /cookies/],
      [{ cookies: [{}] }, /name/],
      [{ cookies: [{ name: 'a', value: 'b' }] }, /domain 或 url/],
      [{ origins: [{ origin: 1 }] }, /origin/],
    ] as const) {
      const parsed = parseStorageState(input)
      expect(parsed.ok, JSON.stringify(input)).toBe(false)
      if (!parsed.ok) expect(parsed.reason).toMatch(reason)
    }
  })
})

// ── Trace artifacts ──────────────────────────────────────────────────────

describe('buildTracePath', () => {
  it('writes a filesystem-safe stamp under the workspace traces dir', () => {
    const path = buildTracePath('/ws/conv_1', new Date('2026-12-05T03:04:05.678Z'))
    expect(path).toBe(join('/ws/conv_1', 'traces', 'pulsemind-trace-2026-12-05T03-04-05-678Z.zip'))
    expect(path.slice(path.lastIndexOf('/'))).not.toMatch(/[:]/)
  })
})

// ── Wiring scans ─────────────────────────────────────────────────────────

describe('BrowserService wiring', () => {
  const source = readFileSync(join(process.cwd(), 'src/main/browser/BrowserService.ts'), 'utf8')

  it('handles all nine commands', () => {
    for (const method of [
      'networkRequests',
      'networkWaitForResponse',
      'cookiesList',
      'storageState',
      'networkRoute',
      'networkUnroute',
      'storageRestore',
      'traceStart',
      'traceStop',
    ]) {
      expect(source).toContain(`case '${method}'`)
    }
  })

  it('arms the network ring from watchEntry', () => {
    expect(source).toMatch(/watchNetworkPage\(this\.networkLogFor\(entry\.scopeId\), entry\.tab\.page, entry\.id\)/)
  })

  it('audits every context-level write as a sensitive read', () => {
    expect(source).toMatch(
      /MUTATING_METHODS[\s\S]{0,1800}'storageState'[\s\S]{0,600}'networkRoute'[\s\S]{0,400}'networkUnroute'[\s\S]{0,400}'storageRestore'[\s\S]{0,400}'traceStart'[\s\S]{0,400}'traceStop'/,
    )
  })

  it('disarms routes and traces when the scope last tab closes', () => {
    expect(source).toMatch(/unrouteAll\(entry\.scopeId\)/)
    expect(source).toMatch(/stopTraceFor\(entry\.scopeId\)/)
  })

  it('drops the ring with the scope last tab', () => {
    expect(source).toMatch(/this\.networkLogs\.delete\(entry\.scopeId\)/)
  })
})
