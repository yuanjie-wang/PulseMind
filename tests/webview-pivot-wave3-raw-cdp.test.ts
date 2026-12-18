// PLAN-webview-pivot wave 3: raw CDP WebSocket transport, target discovery and
// the per-guest connection pool.
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import type { WebContents } from 'electron'
import {
  RawCdpBrowser,
  RawCdpConnection,
  findRawCdpConnectionByToken,
  initRawCdpRoot,
  waitForRawCdpTarget,
} from '../src/main/browser/backends/raw-cdp'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

interface MockTargetOptions {
  onCommand?: (
    msg: Record<string, unknown>,
    ctx: { ws: WebSocket; send: (payload: unknown) => void; url: string },
  ) => unknown | Promise<unknown>
  marker?: unknown
}

async function startWsServer(options: MockTargetOptions | ((url: string) => MockTargetOptions) = {}) {
  const connections: Array<{ ws: WebSocket; url: string; messages: Array<Record<string, unknown>> }> = []
  const wss = new WebSocketServer({ port: 0 })
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
  const port = (wss.address() as AddressInfo).port
  wss.on('connection', (ws, req) => {
    const url = req.url ?? ''
    const opts = typeof options === 'function' ? options(url) : options
    const record = { ws, url, messages: [] as Array<Record<string, unknown>> }
    connections.push(record)
    const send = (payload: unknown): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload))
    }
    ws.on('message', async (raw) => {
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>
      } catch {
        return
      }
      record.messages.push(msg)
      const method = String(msg.method ?? '')
      try {
        let result: unknown = {}
        if (opts?.onCommand) {
          const custom = await opts.onCommand(msg, { ws, send, url })
          if (custom !== undefined) result = custom
          else if (method === 'Runtime.evaluate' && 'marker' in opts) {
            result = { result: { value: opts.marker } }
          }
        } else if (method === 'Runtime.evaluate' && opts && 'marker' in opts) {
          result = { result: { value: opts.marker } }
        }
        if ('id' in msg) send({ id: msg.id, result })
      } catch (err) {
        if ('id' in msg) {
          send({
            id: msg.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          })
        }
      }
    })
  })
  cleanups.push(async () => {
    for (const c of connections) {
      try {
        c.ws.terminate()
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  })
  return { port, connections, wss }
}

async function startListServer(handler: (reqUrl: string) => { status?: number; body: unknown }) {
  const requests: string[] = []
  const server: HttpServer = createHttpServer((req, res) => {
    requests.push(req.url ?? '')
    const out = handler(req.url ?? '')
    res.statusCode = out.status ?? 200
    res.setHeader('content-type', 'application/json')
    res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { port, requests }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('RawCdpConnection', () => {
  it('correlates command ids, passes sessionId, resolves results and rejects errors/timeouts', async () => {
    const server = await startWsServer({
      onCommand: async (msg) => {
        if (msg.method === 'Slow.method') await wait(30)
        if (msg.method === 'Fail.method') throw new Error('boom-command')
        if (msg.method === 'Echo.method') return { echo: msg.params, session: msg.sessionId ?? null }
        return { ok: true }
      },
    })
    const conn = await RawCdpConnection.connect(`ws://127.0.0.1:${server.port}/devtools/page/t1`)
    cleanups.push(() => conn.close())
    expect(conn.isOpen()).toBe(true)
    expect(conn.webSocketUrl).toContain('/devtools/page/t1')
    await expect(conn.send('Echo.method', { a: 1 }, { sessionId: 'sid-9' })).resolves.toEqual({
      echo: { a: 1 },
      session: 'sid-9',
    })
    await expect(conn.send('Fail.method')).rejects.toThrow('boom-command')
    await expect(conn.send('Slow.method', {}, { timeoutMs: 5 })).rejects.toThrow('CDP command timeout: Slow.method')
    await expect(conn.send('Noop.method')).resolves.toEqual({ ok: true })
  })

  it('fans out events, tracks attached child sessions, and survives bad listeners', async () => {
    const server = await startWsServer()
    const conn = await RawCdpConnection.connect(`ws://127.0.0.1:${server.port}/devtools/page/t1`)
    cleanups.push(() => conn.close())
    const events: Array<{ method: string; url: string; sessionId?: string }> = []
    const offAll = conn.onEvent((ev) => {
      events.push({ method: ev.method, url: String(ev.params.url ?? ''), sessionId: ev.sessionId })
    })
    const seen: string[] = []
    const thrower = vi.spyOn(console, 'warn').mockImplementation(() => {})
    conn.on('Page.frameNavigated', () => {
      throw new Error('listener boom')
    })
    const off = conn.on('Page.frameNavigated', (params, sid) => {
      seen.push(`${String(params.url)}:${sid ?? 'root'}`)
    })
    server.connections[0].ws.send(JSON.stringify({ method: 'Page.frameNavigated', params: { url: 'one' } }))
    server.connections[0].ws.send(
      JSON.stringify({
        method: 'Page.frameNavigated',
        params: { url: 'two' },
        sessionId: 'child-1',
      }),
    )
    server.connections[0].ws.send('not-json')
    server.connections[0].ws.send(JSON.stringify({ params: {} }))
    server.connections[0].ws.send(JSON.stringify({ id: 99999, result: {} }))
    await wait(25)
    expect(seen).toEqual(['one:root', 'two:child-1'])
    expect(events).toEqual([
      { method: 'Page.frameNavigated', url: 'one', sessionId: undefined },
      { method: 'Page.frameNavigated', url: 'two', sessionId: 'child-1' },
    ])
    off()
    server.connections[0].ws.send(JSON.stringify({ method: 'Page.frameNavigated', params: { url: 'three' } }))
    await wait(15)
    expect(seen).toHaveLength(2)
    offAll()
    thrower.mockRestore()

    // Target attach events register child sessions and send nested auto-attach.
    server.connections[0].ws.send(
      JSON.stringify({
        method: 'Target.attachedToTarget',
        params: { sessionId: 'sid-1', targetInfo: { targetId: 'tid-1', type: 'iframe', url: 'https://f', title: 'F' } },
      }),
    )
    await wait(25)
    expect(conn.childTargets.get('sid-1')).toEqual({
      sessionId: 'sid-1',
      targetId: 'tid-1',
      type: 'iframe',
      url: 'https://f',
      title: 'F',
    })
    expect(conn.sessionByTargetId.get('tid-1')).toBe('sid-1')
    const nested = server.connections[0].messages.find(
      (m) => m.method === 'Target.setAutoAttach' && m.sessionId === 'sid-1',
    )
    expect(nested).toBeTruthy()
    server.connections[0].ws.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: '' } }))
    server.connections[0].ws.send(JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId: 'sid-1' } }))
    await wait(15)
    expect(conn.childTargets.size).toBe(0)
    expect(conn.sessionByTargetId.size).toBe(0)
  })

  it('rejects pending calls and notifies close listeners when the socket closes, once', async () => {
    const server = await startWsServer({ onCommand: () => new Promise(() => {}) })
    const conn = await RawCdpConnection.connect(`ws://127.0.0.1:${server.port}/devtools/page/t1`)
    const closed = vi.fn()
    conn.onClose(closed)
    const pending = conn.send('Never.responds', {}, { timeoutMs: 5_000 })
    server.connections[0].ws.close()
    await expect(pending).rejects.toThrow('raw CDP connection closed')
    await wait(20)
    expect(closed).toHaveBeenCalledTimes(1)
    expect(conn.isOpen()).toBe(false)
    await expect(conn.send('After.close')).rejects.toThrow()
    const late = vi.fn()
    conn.onClose(late)
    expect(late).toHaveBeenCalledTimes(1)
    conn.close()
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('fails connect on a refused port and on a handshake timeout', async () => {
    // Port with nothing listening.
    const tmp = createNetServer()
    await new Promise<void>((resolve) => tmp.listen(0, '127.0.0.1', () => resolve()))
    const deadPort = (tmp.address() as AddressInfo).port
    await new Promise<void>((resolve) => tmp.close(() => resolve()))
    await expect(RawCdpConnection.connect(`ws://127.0.0.1:${deadPort}/x`, 500)).rejects.toThrow(
      /raw-CDP WebSocket 连接(失败|超时)/,
    )

    // TCP server that accepts but never completes the WS upgrade.
    const sockets = new Set<import('node:net').Socket>()
    const silent = createNetServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()))
    const silentPort = (silent.address() as AddressInfo).port
    cleanups.push(async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => silent.close(() => resolve()))
    })
    await expect(RawCdpConnection.connect(`ws://127.0.0.1:${silentPort}/x`, 30)).rejects.toThrow(
      'raw-CDP WebSocket 连接超时（30ms）',
    )
  })
})

describe('target list + initRawCdpRoot', () => {
  it('polls /json/list until a predicate matches and reports last fetch failures on timeout', async () => {
    let calls = 0
    const { port } = await startListServer(() => {
      calls++
      if (calls === 1) return { status: 500, body: { error: 'not ready' } }
      if (calls === 2) return { status: 200, body: 'not-an-array' }
      return {
        status: 200,
        body: [
          { id: 'a', type: 'page', title: 'Page', url: 'https://p' },
          { id: 'b', type: 'webview', title: 'Guest', url: 'https://g', webSocketDebuggerUrl: 'ws://x/b' },
        ],
      }
    })
    const hit = await waitForRawCdpTarget(port, (t) => t.type === 'webview', 1_000)
    expect(hit.id).toBe('b')
    expect(calls).toBeGreaterThanOrEqual(3)

    let n = 0
    const failing = await startListServer(() => {
      n++
      if (n === 1) return { status: 503, body: { e: 1 } }
      return { status: 200, body: [] }
    })
    await expect(waitForRawCdpTarget(failing.port, () => true, 60)).rejects.toThrow(
      '未能在 CDP target 列表中找到应用内嵌浏览器目标',
    )
  })

  it('initializes the CDP domains and tolerates optional domain failures', async () => {
    const server = await startWsServer({
      onCommand: async (msg) => {
        if (msg.method === 'Network.enable' || msg.method === 'Accessibility.enable') {
          throw new Error('unsupported')
        }
        return {}
      },
    })
    const conn = await RawCdpConnection.connect(`ws://127.0.0.1:${server.port}/x`)
    cleanups.push(() => conn.close())
    await initRawCdpRoot(conn)
    const methods = server.connections[0].messages.map((m) => m.method)
    expect(methods).toEqual(
      expect.arrayContaining([
        'Page.enable',
        'Runtime.enable',
        'Page.setLifecycleEventsEnabled',
        'Network.enable',
        'DOM.enable',
        'Accessibility.enable',
        'Target.setAutoAttach',
      ]),
    )
    const auto = server.connections[0].messages.find((m) => m.method === 'Target.setAutoAttach')
    expect(auto?.params).toEqual({ autoAttach: true, waitForDebuggerOnStart: false, flatten: true })

    const broken = await startWsServer({
      onCommand: async (msg) => {
        if (msg.method === 'Runtime.enable') throw new Error('fatal')
        return {}
      },
    })
    const c2 = await RawCdpConnection.connect(`ws://127.0.0.1:${broken.port}/x`)
    cleanups.push(() => c2.close())
    await expect(initRawCdpRoot(c2)).rejects.toThrow('fatal')
  })
})

describe('RawCdpBrowser discovery pool', () => {
  it('finds the webview target matching the marker token, closes trials, and caches by guest id', async () => {
    const ws = await startWsServer((url) => {
      if (url.endsWith('/t1')) return { marker: 'wrong-token' }
      return { marker: 'want-token' }
    })
    const list = await startListServer(() => ({
      body: [
        { id: 't0', type: 'page', title: 'not-webview', url: 'x', webSocketDebuggerUrl: `ws://127.0.0.1:${ws.port}/t0` },
        { id: 't1', type: 'webview', title: 'wrong', url: 'a', webSocketDebuggerUrl: `ws://127.0.0.1:${ws.port}/t1` },
        { id: 't2', type: 'webview', title: 'right', url: 'b', webSocketDebuggerUrl: `ws://127.0.0.1:${ws.port}/t2` },
        { id: 't3', type: 'webview', title: 'no-ws-url', url: 'c' },
      ],
    }))
    const pool = new RawCdpBrowser(list.port)
    cleanups.push(() => pool.close())
    expect(pool.isConnected()).toBe(true)
    const guest = { id: 42 } as WebContents
    const conn = await pool.connectionForGuest(guest, 'want-token', MARKER_KEY)
    expect(conn.isOpen()).toBe(true)
    // t0 was skipped entirely (not a webview), t1 was probed and closed, t2 kept.
    expect(ws.connections.some((c) => c.url.endsWith('/t0'))).toBe(false)
    const t1 = ws.connections.find((c) => c.url.endsWith('/t1'))
    expect(t1).toBeTruthy()
    expect(t1?.ws.readyState).toBe(t1?.ws.CLOSED)
    const t2 = ws.connections.find((c) => c.url.endsWith('/t2'))
    expect(t2?.ws.readyState).toBe(t2?.ws.OPEN)

    // Cached connection is returned without opening a new socket.
    const again = await pool.connectionForGuest(guest, 'want-token', MARKER_KEY)
    expect(again).toBe(conn)
    expect(ws.connections.filter((c) => c.url.endsWith('/t2'))).toHaveLength(1)

    // Concurrent acquires share one in-flight promise.
    const guest2 = { id: 43 } as WebContents
    const [a, b] = await Promise.all([
      pool.connectionForGuest(guest2, 'want-token', MARKER_KEY),
      pool.connectionForGuest(guest2, 'want-token', MARKER_KEY),
    ])
    expect(a).toBe(b)
    expect(ws.connections.filter((c) => c.url.endsWith('/t2'))).toHaveLength(2)
  })

  it('reconnects after the cached connection closes and rejects after pool.close', async () => {
    const ws = await startWsServer({ marker: 'tok' })
    const list = await startListServer(() => ({
      body: [{ id: 'a', type: 'webview', title: '', url: '', webSocketDebuggerUrl: `ws://127.0.0.1:${ws.port}/a` }],
    }))
    const pool = new RawCdpBrowser(list.port)
    cleanups.push(() => pool.close())
    const guest = { id: 7 } as WebContents
    const first = await pool.connectionForGuest(guest, 'tok', MARKER_KEY)
    for (const c of ws.connections) c.ws.close()
    await wait(20)
    const second = await pool.connectionForGuest(guest, 'tok', MARKER_KEY)
    expect(second).not.toBe(first)
    expect(second.isOpen()).toBe(true)
    pool.close()
    expect(pool.isConnected()).toBe(false)
    await expect(pool.connectionForGuest(guest, 'tok', MARKER_KEY)).rejects.toThrow('raw-CDP 连接已断开')
    pool.close()
  })

  it('cancels an in-flight discovery when the pool closes', async () => {
    const ws = await startWsServer({ marker: 'never' })
    const list = await startListServer(() => ({
      body: [{ id: 'a', type: 'webview', title: '', url: '', webSocketDebuggerUrl: `ws://127.0.0.1:${ws.port}/a` }],
    }))
    const pool = new RawCdpBrowser(list.port)
    const guest = { id: 8 } as WebContents
    const pending = pool.connectionForGuest(guest, 'want', MARKER_KEY)
    await wait(20)
    pool.close()
    await expect(pending).rejects.toThrow('raw-CDP 连接已断开')
  })

  it('findRawCdpConnectionByToken ends with a timeout when no target matches', async () => {
    const ws = await startWsServer({ marker: 'nope' })
    const list = await startListServer(() => ({
      body: [
        { id: 'a', type: 'webview', title: '', url: '', webSocketDebuggerUrl: `ws://127.0.0.1:${ws.port}/a` },
      ],
    }))
    await expect(findRawCdpConnectionByToken(list.port, MARKER_KEY, 'target', 80)).rejects.toThrow(
      '未能通过 CDP 定位到新标签页',
    )
  })

  it('findRawCdpConnectionByToken returns a matching connection', async () => {
    const ws = await startWsServer((url) => ({ marker: url.endsWith('/match') ? 'token' : 'other' }))
    const list = await startListServer(() => ({
      body: [
        { id: 'a', type: 'webview', title: '', url: '', webSocketDebuggerUrl: `ws://127.0.0.1:${ws.port}/other` },
        { id: 'b', type: 'webview', title: '', url: '', webSocketDebuggerUrl: `ws://127.0.0.1:${ws.port}/match` },
      ],
    }))
    const conn = await findRawCdpConnectionByToken(list.port, MARKER_KEY, 'token', 500)
    expect(conn.isOpen()).toBe(true)
    conn.close()
  })
})

const MARKER_KEY = '__pmTestMarker'
