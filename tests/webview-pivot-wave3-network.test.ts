// PLAN-webview-pivot wave 3: Network.* event mapping for raw-CDP GuestPage.
import { describe, expect, it, vi } from 'vitest'
import {
  NetworkMonitor,
  RawCdpResponse,
} from '../src/main/browser/backends/cdp-network'

type Handler = (method: string, params?: Record<string, unknown>, opts?: { sessionId?: string }) => Promise<unknown>

function setup(handler?: Handler) {
  const events: Array<{ name: string; payload: unknown }> = []
  const send = vi.fn(async (method: string, params?: Record<string, unknown>, opts?: { sessionId?: string }) => {
    if (handler) return handler(method, params, opts)
    return {}
  })
  const monitor = new NetworkMonitor(send, (name, payload) => events.push({ name, payload }))
  return { monitor, events, send }
}

const reqSent = (requestId: string, url: string, opts: Record<string, unknown> = {}) => ({
  requestId,
  type: opts.type ?? 'Fetch',
  request: { url, method: opts.method ?? 'GET' },
  ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  ...(opts.redirectResponse ? { redirectResponse: opts.redirectResponse } : {}),
})

describe('NetworkMonitor', () => {
  it('maps requestWillBeSent and responseReceived to Playwright-shaped objects', async () => {
    const { monitor, events, send } = setup(async () => ({
      body: Buffer.from('hello body').toString('base64'),
      base64Encoded: true,
    }))
    monitor.handleEvent('Network.requestWillBeSent', reqSent('r1', 'https://a.test/x', { method: 'POST', sessionId: 's1' }))
    expect(monitor.activeRequestCount()).toBe(1)
    expect(events.map((e) => e.name)).toEqual(['request'])
    const req = events[0].payload as { url(): string; method(): string; resourceType(): string; failure(): unknown }
    expect(req.url()).toBe('https://a.test/x')
    expect(req.method()).toBe('POST')
    expect(req.resourceType()).toBe('Fetch')
    expect(req.failure()).toBeNull()
    monitor.handleEvent('Network.responseReceived', {
      requestId: 'r1',
      sessionId: 's1',
      response: { url: 'https://a.test/x', status: 201, headers: { 'Content-Type': 'Text/Plain', 'X-A': 1 } },
    })
    const res = events[1].payload as RawCdpResponse
    expect(events.map((e) => e.name)).toEqual(['request', 'response'])
    expect(res.request()).toBe(req)
    expect(res.url()).toBe('https://a.test/x')
    expect(res.status()).toBe(201)
    expect(res.ok()).toBe(true)
    expect(res.headers()).toEqual({ 'content-type': 'Text/Plain', 'x-a': '1' })
    monitor.handleEvent('Network.loadingFinished', { requestId: 'r1' })
    expect(monitor.activeRequestCount()).toBe(0)
    await expect(res.text()).resolves.toBe('hello body')
    expect(send).toHaveBeenCalledWith('Network.getResponseBody', { requestId: 'r1' }, { sessionId: 's1' })
    // Response text is cached on the response object.
    await expect(res.text()).resolves.toBe('hello body')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('decodes plain bodies and tolerates getResponseBody errors', async () => {
    const plain = setup(async () => ({ body: 'plain' }))
    plain.monitor.handleEvent('Network.requestWillBeSent', reqSent('p1', 'https://a.test/p'))
    plain.monitor.handleEvent('Network.responseReceived', {
      requestId: 'p1',
      response: { status: 404, headers: {} },
    })
    const res = plain.events[1].payload as RawCdpResponse
    expect(res.ok()).toBe(false)
    plain.monitor.handleEvent('Network.loadingFinished', { requestId: 'p1' })
    await expect(res.text()).resolves.toBe('plain')

    const broken = setup(async () => {
      throw new Error('no resource with given identifier')
    })
    broken.monitor.handleEvent('Network.requestWillBeSent', reqSent('b1', 'https://a.test/b'))
    broken.monitor.handleEvent('Network.responseReceived', { requestId: 'b1', response: { status: 200 } })
    const br = broken.events[1].payload as RawCdpResponse
    broken.monitor.handleEvent('Network.loadingFinished', { requestId: 'b1' })
    await expect(br.text()).resolves.toBe('')
  })

  it('emits the redirect response and starts a new request for the redirected URL', async () => {
    const { monitor, events } = setup()
    monitor.handleEvent('Network.requestWillBeSent', reqSent('r1', 'https://a.test/old'))
    monitor.handleEvent('Network.requestWillBeSent', {
      ...reqSent('r1', 'https://a.test/new', {
        redirectResponse: { status: 302, headers: { Location: '/new' } },
      }),
      sessionId: 'sess',
    })
    const names = events.map((e) => e.name)
    expect(names).toEqual(['request', 'response', 'request'])
    const redirect = events[1].payload as RawCdpResponse
    expect(redirect.url()).toBe('https://a.test/old')
    expect(redirect.status()).toBe(302)
    expect((events[2].payload as { url(): string }).url()).toBe('https://a.test/new')
    monitor.handleEvent('Network.responseReceived', {
      requestId: 'r1',
      sessionId: 'sess',
      response: { status: 200, headers: {} },
    })
    monitor.handleEvent('Network.loadingFinished', { requestId: 'r1' })
    expect(monitor.activeRequestCount()).toBe(0)
  })

  it('keeps the same RawCdpRequest on duplicate requestWillBeSent without a redirect', () => {
    const { monitor, events } = setup()
    monitor.handleEvent('Network.requestWillBeSent', reqSent('dup', 'https://a.test/'))
    monitor.handleEvent('Network.requestWillBeSent', reqSent('dup', 'https://a.test/'))
    expect(events.filter((e) => e.name === 'request')).toHaveLength(1)
  })

  it('emits requestfailed with error text and removes the inflight entry', () => {
    const { monitor, events } = setup()
    monitor.handleEvent('Network.requestWillBeSent', reqSent('f1', 'https://a.test/fail'))
    monitor.handleEvent('Network.loadingFailed', { requestId: 'f1', errorText: 'net::ERR_ABORTED' })
    expect(monitor.activeRequestCount()).toBe(0)
    const failed = events.find((e) => e.name === 'requestfailed')?.payload as {
      failure(): { errorText: string } | null
    }
    expect(failed.failure()).toEqual({ errorText: 'net::ERR_ABORTED' })
    // Orphan loadingFailed is a no-op.
    monitor.handleEvent('Network.loadingFailed', { requestId: 'missing' })
  })

  it('synthesizes a request when responseReceived arrives without requestWillBeSent', () => {
    const { monitor, events } = setup()
    monitor.handleEvent('Network.responseReceived', {
      requestId: 'orphan',
      sessionId: 's2',
      response: { url: 'https://a.test/orphan', status: 200, headers: {} },
    })
    expect(events.map((e) => e.name)).toEqual(['request', 'response'])
    expect((events[0].payload as { url(): string }).url()).toBe('https://a.test/orphan')
    monitor.handleEvent('Network.dataReceived', { requestId: 'orphan' })
    monitor.handleEvent('Network.loadingFinished', { requestId: 'orphan' })
  })

  it('resolves waitForResponse on a matching response and survives throwing predicates', async () => {
    const { monitor, events } = setup()
    const pending = monitor.waitForResponse((res) => {
      if (res.url().includes('bad')) throw new Error('predicate boom')
      return res.url().endsWith('/ok')
    }, { timeout: 500 })
    monitor.handleEvent('Network.requestWillBeSent', reqSent('w1', 'https://a.test/bad'))
    monitor.handleEvent('Network.responseReceived', { requestId: 'w1', response: { status: 500, headers: {} } })
    monitor.handleEvent('Network.requestWillBeSent', reqSent('w2', 'https://a.test/ok'))
    monitor.handleEvent('Network.responseReceived', { requestId: 'w2', response: { status: 200, headers: {} } })
    const res = await pending
    expect(res.url()).toBe('https://a.test/ok')
    expect(events.filter((e) => e.name === 'response')).toHaveLength(2)
  })

  it('times out waitForResponse and rejects pending waiters on close', async () => {
    const { monitor } = setup()
    await expect(monitor.waitForResponse(() => false, { timeout: 10 })).rejects.toThrow(/waitForResponse: Timeout 10ms/)
    const waiting = monitor.waitForResponse(() => true, { timeout: 5_000 })
    monitor.close(new Error('closed now'))
    await expect(waiting).rejects.toThrow('closed now')
  })

  it('ignores malformed events with missing requestIds', () => {
    const { monitor, events } = setup()
    monitor.handleEvent('Network.requestWillBeSent', {})
    monitor.handleEvent('Network.responseReceived', {})
    monitor.handleEvent('Network.loadingFinished', {})
    monitor.handleEvent('Network.unknownEvent', { requestId: 'x' })
    expect(events).toEqual([])
  })
})
