// ── Raw CDP transport for app-view `<webview>` guests (webview pivot wave 3) ──
// Electron 33 exposes each `<webview>` guest as `type:"webview"` in the
// loopback DevTools target list, but Playwright's connectOverCDP ignores that
// target type. This module speaks the wire protocol directly with `ws`:
// one loopback WebSocket per matching guest target, request/response ids,
// event fan-out, and flat `Target.setAutoAttach` child sessions for OOPIFs.
// Child-target events carry `sessionId`; commands routed to a child pass the
// same `sessionId` back. No Electron `webContents.debugger` is involved so the
// transport is independent of the guest's owning WebContents lifecycle.

import type WebSocket from 'ws'
import type { WebContents } from 'electron'

type WebSocketCtor = typeof WebSocket
let wsCtor: WebSocketCtor | null = null
/** Lazy: `ws` is only needed once a raw-CDP guest connection is opened, not
 *  when the browser stack is imported at main-bundle evaluation. */
function getWebSocketCtor(): WebSocketCtor {
  if (!wsCtor) {
    const mod = require('ws') as unknown
    const loaded = typeof mod === 'function' ? mod : (mod as { default?: WebSocketCtor } | undefined)?.default
    wsCtor = loaded as WebSocketCtor
  }
  return wsCtor
}
const WS_OPEN = 1

export interface CdpAttachedTarget {
  sessionId: string
  targetId: string
  type: string
  url: string
  title: string
}

export interface CdpEventMessage {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export class RawCdpConnection {
  private nextId = 1
  private pending = new Map<number, PendingCall>()
  private methodListeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>()
  private eventListeners = new Set<(event: CdpEventMessage) => void>()
  private closeListeners = new Set<() => void>()
  private closed = false
  private closeReason = 'raw CDP connection closed'
  /** child sessionId → attached target info (Target.setAutoAttach flatten). */
  readonly childTargets = new Map<string, CdpAttachedTarget>()
  /** child targetId → child sessionId. */
  readonly sessionByTargetId = new Map<string, string>()

  private constructor(
    private readonly socket: WebSocket,
    readonly webSocketUrl: string,
  ) {
    socket.on('message', (data) => this.handleMessage(data))
    socket.on('close', () => this.handleClose())
    socket.on('error', (err) => this.handleError(err))
  }

  static connect(webSocketUrl: string, timeoutMs = 8_000): Promise<RawCdpConnection> {
    return new Promise<RawCdpConnection>((resolve, reject) => {
      let settled = false
      const WebSocketImpl = getWebSocketCtor()
      const ws = new WebSocketImpl(webSocketUrl, { perMessageDeflate: false })
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          ws.terminate()
        } catch {
          /* ignore */
        }
        reject(new Error(`raw-CDP WebSocket 连接超时（${timeoutMs}ms）`))
      }, timeoutMs)
      timer.unref?.()
      ws.once('open', () => {
        if (settled) {
          ws.close()
          return
        }
        settled = true
        clearTimeout(timer)
        resolve(new RawCdpConnection(ws, webSocketUrl))
      })
      ws.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(`raw-CDP WebSocket 连接失败：${err instanceof Error ? err.message : String(err)}`))
      })
    })
  }

  isOpen(): boolean {
    return !this.closed && this.socket.readyState === WS_OPEN
  }

  close(): void {
    if (this.closed) return
    this.handleClose()
    try {
      this.socket.close()
    } catch {
      /* ignore */
    }
  }

  on(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    let set = this.methodListeners.get(method)
    if (!set) {
      set = new Set()
      this.methodListeners.set(method, set)
    }
    set.add(handler)
    return () => set?.delete(handler)
  }

  onEvent(handler: (event: CdpEventMessage) => void): () => void {
    this.eventListeners.add(handler)
    return () => this.eventListeners.delete(handler)
  }

  onClose(handler: () => void): () => void {
    if (this.closed) {
      handler()
      return () => {}
    }
    this.closeListeners.add(handler)
    return () => this.closeListeners.delete(handler)
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    options: { sessionId?: string; timeoutMs?: number } = {},
  ): Promise<unknown> {
    if (this.closed || this.socket.readyState !== WS_OPEN) {
      return Promise.reject(new Error(this.closeReason))
    }
    const id = this.nextId++
    const timeoutMs = Math.max(1, options.timeoutMs ?? 15_000)
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command timeout: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      const payload: Record<string, unknown> = { id, method, params }
      if (options.sessionId) payload.sessionId = options.sessionId
      try {
        this.socket.send(JSON.stringify(payload))
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`CDP send failed: ${err instanceof Error ? err.message : String(err)}`))
      }
    })
  }

  private handleMessage(data: WebSocket.RawData): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(data.toString()) as Record<string, unknown>
    } catch {
      return
    }
    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as { message?: string; code?: number }
        pending.reject(new Error(err.message || `CDP error ${err.code ?? ''}`.trim()))
      } else {
        pending.resolve((msg.result ?? {}) as unknown)
      }
      return
    }
    const method = typeof msg.method === 'string' ? msg.method : ''
    if (!method) return
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined
    if (method === 'Target.attachedToTarget') {
      const info = (params.targetInfo ?? {}) as Record<string, unknown>
      const sid = typeof params.sessionId === 'string' ? params.sessionId : ''
      const targetId = typeof info.targetId === 'string' ? info.targetId : ''
      if (sid && targetId) {
        const attached: CdpAttachedTarget = {
          sessionId: sid,
          targetId,
          type: typeof info.type === 'string' ? info.type : '',
          url: typeof info.url === 'string' ? info.url : '',
          title: typeof info.title === 'string' ? info.title : '',
        }
        this.childTargets.set(sid, attached)
        this.sessionByTargetId.set(targetId, sid)
        // Child sessions need their own auto-attach for nested OOPIFs. Best
        // effort: never await inside the event pump.
        void this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, { sessionId: sid }).catch(() => {})
      }
    } else if (method === 'Target.detachedFromTarget') {
      const sid = typeof params.sessionId === 'string' ? params.sessionId : ''
      if (sid) {
        const attached = this.childTargets.get(sid)
        if (attached) this.sessionByTargetId.delete(attached.targetId)
        this.childTargets.delete(sid)
      }
    }
    const event: CdpEventMessage = { method, params, ...(sessionId ? { sessionId } : {}) }
    const handlers = this.methodListeners.get(method)
    if (handlers) {
      for (const handler of [...handlers]) {
        try {
          handler(params, sessionId)
        } catch (err) {
          console.warn('[raw-cdp] event handler failed:', method, err instanceof Error ? err.message : err)
        }
      }
    }
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event)
      } catch (err) {
        console.warn('[raw-cdp] event listener failed:', method, err instanceof Error ? err.message : err)
      }
    }
  }

  private handleError(err: Error): void {
    if (!this.closed) this.closeReason = `raw-CDP WebSocket error: ${err.message}`
  }

  private handleClose(): void {
    if (this.closed) return
    this.closed = true
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error(this.closeReason))
      this.pending.delete(id)
    }
    this.childTargets.clear()
    this.sessionByTargetId.clear()
    const listeners = [...this.closeListeners]
    this.closeListeners.clear()
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        /* close observers must not break teardown */
      }
    }
  }
}

export interface RawCdpTargetSummary {
  id: string
  type: string
  title: string
  url: string
  webSocketDebuggerUrl?: string
}

/** Query the loopback DevTools endpoint's target list. Retries until deadline
 *  because a freshly created `<webview>` appears slightly after bindGuest(). */
export async function waitForRawCdpTarget(
  port: number,
  predicate: (target: RawCdpTargetSummary) => boolean,
  deadlineMs = 10_000,
): Promise<RawCdpTargetSummary> {
  const deadline = Date.now() + deadlineMs
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2_000),
      })
      if (res.ok) {
        const list = (await res.json()) as RawCdpTargetSummary[]
        const hit = list.find(predicate)
        if (hit) return hit
      }
    } catch (err) {
      lastError = err
    }
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error(
    `未能在 CDP target 列表中找到应用内嵌浏览器目标${lastError ? `：${lastError instanceof Error ? lastError.message : String(lastError)}` : ''}`,
  )
}

/** Initialize the session surface the Page adapter consumes. */
export async function initRawCdpRoot(conn: RawCdpConnection): Promise<void> {
  await conn.send('Page.enable')
  await conn.send('Runtime.enable')
  await conn.send('Page.setLifecycleEventsEnabled', { enabled: true }).catch(() => {})
  await conn.send('Network.enable').catch(() => {})
  await conn.send('DOM.enable').catch(() => {})
  await conn.send('Accessibility.enable').catch(() => {})
  await conn.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {})
  // The auto-attach replay for pre-existing OOPIFs arrives during/just after
  // the command response; give the event pump one turn to record sessions.
  await new Promise((r) => setTimeout(r, 30))
}

/** Pool of raw-CDP connections owned by the app-view backend. `close()`
 *  models the old Playwright Browser.close() for the idle-disconnect contract. */
export class RawCdpBrowser {
  private connections = new Map<number, RawCdpConnection>()
  private connecting = new Map<number, Promise<RawCdpConnection>>()
  private closed = false

  constructor(readonly port: number) {}

  isConnected(): boolean {
    return !this.closed
  }

  async connectionForGuest(
    guest: WebContents,
    token: string,
    markerKey: string,
  ): Promise<RawCdpConnection> {
    if (this.closed) throw new Error('raw-CDP 连接已断开')
    const key = guest.id
    const existing = this.connections.get(key)
    if (existing?.isOpen()) return existing
    if (existing) this.connections.delete(key)
    const inFlight = this.connecting.get(key)
    if (inFlight) return inFlight
    const promise = this.openForGuest(token, markerKey)
      .then((conn) => {
        if (this.closed) {
          conn.close()
          throw new Error('raw-CDP 连接已断开')
        }
        this.connections.set(key, conn)
        return conn
      })
      .finally(() => {
        this.connecting.delete(key)
      })
    this.connecting.set(key, promise)
    return promise
  }

  private openForGuest(token: string, markerKey: string): Promise<RawCdpConnection> {
    return discoverRawCdpConnection(this.port, markerKey, token, 10_000, () => this.closed)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const conn of this.connections.values()) conn.close()
    this.connections.clear()
  }
}

async function listRawCdpTargets(port: number): Promise<RawCdpTargetSummary[] | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(2_000),
    })
    if (!res.ok) return null
    const parsed = (await res.json()) as unknown
    return Array.isArray(parsed) ? (parsed as RawCdpTargetSummary[]) : null
  } catch {
    return null
  }
}

/** Poll the loopback target list until a `type:"webview"` target answers the
 *  marker probe with `token`. Non-matching webview targets are probed at most
 *  once per 250ms and their trial connections are always closed. */
async function discoverRawCdpConnection(
  port: number,
  markerKey: string,
  token: string,
  deadlineMs: number,
  aborted?: () => boolean,
): Promise<RawCdpConnection> {
  const deadline = Date.now() + deadlineMs
  const attempts = new Map<string, number>()
  let lastError: unknown = null
  while (Date.now() < deadline) {
    if (aborted?.()) throw new Error('raw-CDP 连接已断开')
    const list = await listRawCdpTargets(port)
    if (list) {
      const now = Date.now()
      for (const t of list) {
        if (t.type !== 'webview' || !t.webSocketDebuggerUrl) continue
        const last = attempts.get(t.id) ?? 0
        if (now - last < 250) continue
        attempts.set(t.id, now)
        const conn = await RawCdpConnection.connect(t.webSocketDebuggerUrl).catch((err) => {
          lastError = err
          return null
        })
        if (!conn) continue
        try {
          if (aborted?.()) throw new Error('raw-CDP 连接已断开')
          await initRawCdpRoot(conn)
          const marker = await evaluateMarker(conn, markerKey)
          if (marker === token) return conn
        } catch (err) {
          lastError = err
        }
        conn.close()
        if (aborted?.()) throw new Error('raw-CDP 连接已断开')
      }
    }
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error(
    `未能通过 CDP 定位到新标签页${lastError ? `：${lastError instanceof Error ? lastError.message : String(lastError)}` : ''}`,
  )
}

async function evaluateMarker(conn: RawCdpConnection, markerKey: string): Promise<unknown> {
  const res = (await conn.send('Runtime.evaluate', {
    expression: `window[${JSON.stringify(markerKey)}]`,
    returnByValue: true,
    awaitPromise: true,
  })) as { result?: { value?: unknown } }
  return res.result?.value
}

/** Marker lookup across every webview target (used by findPageByToken wiring). */
export async function findRawCdpConnectionByToken(
  port: number,
  markerKey: string,
  token: string,
  deadlineMs = 10_000,
): Promise<RawCdpConnection> {
  return discoverRawCdpConnection(port, markerKey, token, deadlineMs)
}
