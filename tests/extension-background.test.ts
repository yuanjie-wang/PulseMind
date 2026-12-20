// Behavioural coverage for the extension service worker entry. The module
// registers chrome listeners and starts a connection on import, so each case
// installs a stub chrome API, resets module state, and drives the captured
// listeners / mocked WsClient boundary.
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Listener = (...args: any[]) => unknown

const h = vi.hoisted(() => {
  const events = {
    installed: { listeners: [] as Listener[] },
    startup: { listeners: [] as Listener[] },
    message: { listeners: [] as Listener[] },
    alarm: { listeners: [] as Listener[] },
    tabRemoved: { listeners: [] as Listener[] },
    tabUpdated: { listeners: [] as Listener[] },
  }
  const state = {
    events,
    config: { serviceUrl: '', token: '' } as { serviceUrl?: string; token?: string },
    saved: [] as any[],
    discovery: null as null | { wsUrl: string; port: number; token?: string },
    clients: [] as any[],
    bridge: null as any,
    broadcasts: [] as any[],
    openOptionsRejects: false,
    connectError: null as null | Error,
    routeImpl: async () => ({}),
    routeCalls: [] as any[],
    resetCsp: [] as number[],
    handedOff: [] as any[],
    alarms: [] as any[],
  }
  return state
})

const chromeStub = () => {
  const add = (e: { listeners: Listener[] }) => ({ addListener: (fn: Listener) => { e.listeners.push(fn) } })
  return {
    runtime: {
      onInstalled: add(h.events.installed),
      onStartup: add(h.events.startup),
      onMessage: add(h.events.message),
      sendMessage: async (msg: any) => { h.broadcasts.push(msg) },
      getManifest: () => ({ version: '9.9.9' }),
      openOptionsPage: () => (h.openOptionsRejects ? Promise.reject(new Error('nope')) : Promise.resolve()),
    },
    alarms: {
      create: (name: string, info: any) => { h.alarms.push({ name, info }) },
      onAlarm: add(h.events.alarm),
    },
    tabs: {
      onRemoved: add(h.events.tabRemoved),
      onUpdated: add(h.events.tabUpdated),
    },
  }
}

vi.mock('../src/extension/background/config', () => ({
  loadConfig: async () => h.config,
  saveConfig: async (patch: any) => { h.saved.push(patch); Object.assign(h.config, patch) },
}))
vi.mock('../src/extension/background/discovery', () => ({
  discoverService: async () => h.discovery,
}))
vi.mock('../src/extension/background/instance', () => ({
  getInstanceId: async () => 'inst-1',
}))
vi.mock('../src/extension/background/panel-bridge', () => ({
  PanelBridge: class {
    onAgentEvent = vi.fn()
    onConnectionChange = vi.fn()
    handleRequest = vi.fn(async (msg: any) => ({ ok: true, echoed: msg }))
    onTabClosed = vi.fn(async () => undefined)
    constructor(public deps: any) { h.bridge = this }
  },
}))
vi.mock('../src/extension/background/tool-router', () => ({
  routeToolCall: (params: any, deps: any) => { h.routeCalls.push({ params, deps }); return h.routeImpl() },
}))
vi.mock('../src/extension/background/state', () => ({
  setTabHandedOff: async (tabId: number, value: boolean) => { h.handedOff.push({ tabId, value }) },
}))
vi.mock('../src/extension/background/cdp', () => ({
  resetCspVerdict: (tabId: number) => { h.resetCsp.push(tabId) },
}))
vi.mock('../src/extension/bridge', () => ({
  isPanelRequest: (msg: any) => typeof msg?.type === 'string' && msg.type.startsWith('panel/'),
  OPEN_OPTIONS_MESSAGE_TYPE: 'pulsemind/open-options',
}))
vi.mock('../src/extension/background/ws-client', () => ({
  WsClient: class {
    state = 'closed'
    connected = false
    fatal = false
    lastError = ''
    lastCloseCode: number | undefined
    notifications: any[] = []
    closed = false
    constructor(public opts: any, public handlers: any) { h.clients.push(this) }
    async connect() {
      if (h.connectError) throw h.connectError
      this.state = 'open'
      this.connected = true
      this.handlers.onStateChange?.()
    }
    close() { this.closed = true; this.connected = false; this.state = 'closed' }
    notify(method: string, params: any) { this.notifications.push({ method, params }) }
  },
}))

const flush = async (n = 10): Promise<void> => { for (let i = 0; i < n; i += 1) await Promise.resolve() }
const loadModule = async (): Promise<void> => {
  vi.resetModules()
  await import('../src/extension/background/index')
  await flush()
}

beforeEach(() => {
  for (const ev of Object.values(h.events)) ev.listeners.length = 0
  ;(globalThis as any).chrome = chromeStub()
  h.config = { serviceUrl: '', token: '' }
  h.saved.length = 0
  h.discovery = null
  h.clients.length = 0
  h.bridge = null
  h.broadcasts.length = 0
  h.openOptionsRejects = false
  h.connectError = null
  h.routeImpl = async () => ({ ok: true })
  h.routeCalls.length = 0
  h.resetCsp.length = 0
  h.handedOff.length = 0
  h.alarms.length = 0
})

describe('extension background service worker', () => {
  it('discovers, persists only missing endpoint fields, and connects with protocol metadata', async () => {
    h.discovery = { wsUrl: 'ws://127.0.0.1:8765', port: 8765, token: 'tok-1' }
    await loadModule()
    expect(h.clients).toHaveLength(1)
    const client = h.clients[0]
    expect(client.opts).toMatchObject({
      wsUrl: 'ws://127.0.0.1:8765', token: 'tok-1', clientId: 'pulsemind-extension',
      instanceId: 'inst-1', clientVersion: '9.9.9',
    })
    expect(client.connected).toBe(true)
    expect(h.saved).toContainEqual({ serviceUrl: 'ws://127.0.0.1:8765', token: 'tok-1' })
    expect(h.broadcasts.at(-1)).toMatchObject({
      type: 'pulsemind/get-state',
      payload: { connected: true, state: 'open', serviceUrl: 'ws://127.0.0.1:8765', port: 8765, reason: '' },
    })
    // State request answers synchronously without keeping the port open.
    const sendResponse = vi.fn()
    const keep = h.events.message.listeners[0]({ type: 'pulsemind/get-state' }, {}, sendResponse)
    expect(keep).toBe(false)
    expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ connected: true, port: 8765 }))
  })

  it('manual serviceUrl is not overwritten by discovery; missing discovery reports the right reason', async () => {
    h.config = { serviceUrl: 'ws://localhost:9999', token: 'manual-token' }
    h.discovery = { wsUrl: 'ws://127.0.0.1:8770', port: 8770, token: 'found-token' }
    await loadModule()
    expect(h.saved).toHaveLength(0)
    expect(h.clients[0].opts.wsUrl).toBe('ws://127.0.0.1:8770')
    // Second import gets a fresh module; now discovery finds nothing.
    h.broadcasts.length = 0
    h.discovery = null
    await loadModule()
    expect(h.broadcasts.at(-1).payload.reason).toContain('未连接到手动指定的服务（ws://localhost:9999')
    h.config = {}
    h.broadcasts.length = 0
    await loadModule()
    expect(h.broadcasts.at(-1).payload.reason).toContain('未发现桌面端服务')
  })

  it('connect failure is recorded as the reason without throwing', async () => {
    h.discovery = { wsUrl: 'ws://127.0.0.1:8765', port: 8765, token: 't' }
    h.connectError = new Error('offline')
    await loadModule()
    expect(h.clients[0].connected).toBe(false)
    const sendResponse = vi.fn()
    h.events.message.listeners[0]({ type: 'pulsemind/get-state' }, {}, sendResponse)
    expect(sendResponse.mock.calls[0][0].reason).toContain('offline')
  })

  it('routes runtime messages: open options success/failure, reconnect, panel request, unknown', async () => {
    h.discovery = { wsUrl: 'ws://127.0.0.1:8765', port: 8765, token: 't' }
    await loadModule()
    const listener = h.events.message.listeners[0]
    const resp = vi.fn()
    expect(listener({ type: 'pulsemind/open-options' }, {}, resp)).toBe(true)
    await flush()
    expect(resp).toHaveBeenCalledWith({ ok: true })

    h.openOptionsRejects = true
    resp.mockClear()
    listener({ type: 'pulsemind/open-options' }, {}, resp)
    await flush()
    expect(resp).toHaveBeenCalledWith({ ok: false })

    resp.mockClear()
    expect(listener({ type: 'pulsemind/reconnect' }, {}, resp)).toBe(true)
    await flush(20)
    expect(resp).toHaveBeenCalledWith(expect.objectContaining({ connected: true }))
    // forced rediscover closed the old client and rebuilt it
    expect(h.clients.length).toBeGreaterThanOrEqual(2)

    resp.mockClear()
    expect(listener({ type: 'panel/ask', content: 'hi' }, { tab: { id: 7 } }, resp)).toBe(true)
    await flush()
    expect(h.bridge.handleRequest).toHaveBeenCalledWith({ type: 'panel/ask', content: 'hi' }, 7)
    expect(resp).toHaveBeenCalledWith({ ok: true, echoed: { type: 'panel/ask', content: 'hi' } })
    expect(listener({ type: 'unknown' }, {}, vi.fn())).toBe(false)
  })

  it('lifecycle listeners install keepalive, clear stale tab state, and clean up removed tabs', async () => {
    h.discovery = { wsUrl: 'ws://127.0.0.1:8765', port: 8765, token: 't' }
    await loadModule()
    for (const fn of h.events.installed.listeners) fn()
    for (const fn of h.events.startup.listeners) fn()
    await flush(20)
    expect(h.alarms.filter((a) => a.name === 'pulsemind-keepalive')).toHaveLength(2)
    expect(h.alarms[0].info).toEqual({ periodInMinutes: 0.5 })
    // unrelated alarm is ignored; keepalive triggers ensure
    const before = h.clients.length
    h.events.alarm.listeners.forEach((fn) => fn({ name: 'other' }))
    await flush()
    expect(h.clients.length).toBe(before)
    h.events.alarm.listeners.forEach((fn) => fn({ name: 'pulsemind-keepalive' }))
    await flush(20)

    h.events.tabRemoved.listeners.forEach((fn) => fn(12))
    await flush()
    expect(h.resetCsp).toContain(12)
    expect(h.bridge.onTabClosed).toHaveBeenCalledWith(12)
    h.events.tabUpdated.listeners.forEach((fn) => fn(5, { status: 'loading' }))
    h.events.tabUpdated.listeners.forEach((fn) => fn(5, { url: 'https://example.com' }))
    await flush()
    expect(h.resetCsp).toContain(5)
    expect(h.handedOff).toContainEqual({ tabId: 5, value: false })
  })

  it('client state changes broadcast and handle token rejection, notifications route tool calls', async () => {
    h.discovery = { wsUrl: 'ws://127.0.0.1:8765', port: 8765, token: 'stale' }
    await loadModule()
    const client = h.clients[0]
    // unauthorized close clears the token and re-pairs once
    client.connected = false
    client.lastCloseCode = 4401
    const beforeClients = h.clients.length
    client.handlers.onStateChange()
    await flush(20)
    expect(h.saved).toContainEqual({ token: '' })
    expect(h.clients.length).toBeGreaterThan(beforeClients)
    expect(h.bridge.onConnectionChange).toHaveBeenCalled()

    // notification: tool.call success and failure both answer tool.result on
    // the CURRENT client (the rejected token rebuilt it above)
    const active = h.clients.at(-1)
    active.handlers.onNotification('tool.call', { callId: 'c1', tool: 'page_snapshot', args: {} })
    await flush()
    expect(h.routeCalls.at(-1).params).toMatchObject({ callId: 'c1', tool: 'page_snapshot' })
    expect(h.routeCalls.at(-1).deps.sendResult).toBeTypeOf('function')
    h.routeImpl = async () => { throw new Error('boom') }
    active.handlers.onNotification('tool.call', { callId: 'c2', tool: 'page_snapshot', args: {} })
    await flush()
    expect(active.notifications.at(-1)).toMatchObject({
      method: 'tool.result',
      params: { callId: 'c2', ok: false, error: expect.stringContaining('boom') },
    })
    // unknown notification just logs
    active.handlers.onNotification('other', {})
    // error state is copied to reason and broadcast
    active.connected = false
    active.lastError = 'socket dropped'
    active.handlers.onStateChange()
    expect(h.broadcasts.at(-1).payload.reason).toBe('socket dropped')
  })

  it('reuses a connected client with the same endpoint/token but rebuilds a fatal one', async () => {
    h.discovery = { wsUrl: 'ws://127.0.0.1:8765', port: 8765, token: 't' }
    await loadModule()
    expect(h.clients).toHaveLength(1)
    // ensureClient from keepalive: already connected -> reuse
    h.events.alarm.listeners.forEach((fn) => fn({ name: 'pulsemind-keepalive' }))
    await flush(20)
    expect(h.clients).toHaveLength(1)
    // fatal client is rebuilt on the next pass
    h.clients[0].connected = false
    h.clients[0].fatal = true
    h.events.alarm.listeners.forEach((fn) => fn({ name: 'pulsemind-keepalive' }))
    await flush(20)
    expect(h.clients).toHaveLength(2)
  })
})
