// ── Network event tracking for the raw-CDP GuestPage ─────────────────────
// Maps CDP Network.* events onto Playwright-shaped request/response objects
// so network-log.ts and BrowserService.waitForResponse keep their existing
// listener contracts (request/response/requestfailed events, response.text()).

type Emit = (event: string, payload: unknown) => void
type Send = (method: string, params?: Record<string, unknown>, opts?: { sessionId?: string }) => Promise<unknown>

export class RawCdpRequest {
  failureText: string | null = null
  constructor(
    readonly requestId: string,
    private readonly requestMethod: string,
    private readonly requestUrl: string,
    private readonly requestType: string,
    readonly sessionId?: string,
  ) {}

  url(): string {
    return this.requestUrl
  }

  method(): string {
    return this.requestMethod
  }

  resourceType(): string {
    return this.requestType
  }

  failure(): { errorText: string } | null {
    return this.failureText ? { errorText: this.failureText } : null
  }
}

interface Entry {
  request: RawCdpRequest
  finished: Promise<void>
  resolveFinished: () => void
  response: RawCdpResponse | null
}

export class RawCdpResponse {
  private bodyPromise: Promise<string> | null = null
  private headersLower: Record<string, string>

  constructor(
    private readonly monitor: NetworkMonitor,
    readonly requestId: string,
    readonly sessionId: string | undefined,
    private readonly req: RawCdpRequest,
    private readonly statusCode: number,
    headers: Record<string, unknown>,
    private readonly bodyForWait: Entry['finished'],
  ) {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = String(v)
    this.headersLower = out
  }

  request(): RawCdpRequest {
    return this.req
  }

  url(): string {
    return this.req.url()
  }

  status(): number {
    return this.statusCode
  }

  ok(): boolean {
    return this.statusCode >= 200 && this.statusCode < 300
  }

  headers(): Record<string, string> {
    return this.headersLower
  }

  async text(): Promise<string> {
    if (!this.bodyPromise) {
      this.bodyPromise = (async () => {
        await this.bodyForWait
        return this.monitor.getResponseBody(this.requestId, this.sessionId)
      })()
    }
    return this.bodyPromise
  }
}

/** How long a finished response stays readable for response.text(). */
const RESPONSE_ENTRY_TTL_MS = 60_000

export class NetworkMonitor {
  private entries = new Map<string, Entry>()
  private expiryTimers = new Map<string, NodeJS.Timeout>()
  private inflight = new Set<string>()
  private waiters = new Set<{
    predicate: (res: RawCdpResponse) => boolean
    resolve: (res: RawCdpResponse) => void
    reject: (err: Error) => void
    timer: NodeJS.Timeout
  }>()
  lastActivity = Date.now()

  constructor(private readonly send: Send, private readonly emit: Emit) {}

  activeRequestCount(): number {
    return this.inflight.size
  }

  handleEvent(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'Network.requestWillBeSent':
        this.onRequestWillBeSent(params)
        break
      case 'Network.responseReceived':
        this.onResponseReceived(params)
        break
      case 'Network.loadingFinished':
      case 'Network.loadingFailed':
        this.onLoadingDone(method, params)
        break
      case 'Network.dataReceived':
        this.lastActivity = Date.now()
        break
      default:
        break
    }
  }

  private ensureEntry(requestId: string, sessionId?: string, url?: string): Entry {
    let entry = this.entries.get(requestId)
    if (entry) return entry
    const req = new RawCdpRequest(requestId, 'GET', url ?? '', '', sessionId)
    let resolveFinished!: () => void
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve
    })
    entry = { request: req, finished, resolveFinished, response: null }
    this.entries.set(requestId, entry)
    return entry
  }

  private createForRequest(
    requestId: string,
    sessionId: string | undefined,
    request: Record<string, unknown>,
    type: string,
  ): Entry {
    const req = new RawCdpRequest(
      requestId,
      typeof request.method === 'string' ? request.method : 'GET',
      typeof request.url === 'string' ? request.url : '',
      type || 'other',
      sessionId,
    )
    let resolveFinished!: () => void
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve
    })
    const entry: Entry = { request: req, finished, resolveFinished, response: null }
    this.entries.set(requestId, entry)
    return entry
  }

  private onRequestWillBeSent(params: Record<string, unknown>): void {
    const requestId = String(params.requestId ?? '')
    if (!requestId) return
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
    const request = (params.request ?? {}) as Record<string, unknown>
    const redirect = params.redirectResponse as Record<string, unknown> | undefined
    if (redirect) {
      const old = this.entries.get(requestId)
      if (old) {
        const status = Number(redirect.status ?? 0)
        const response = new RawCdpResponse(
          this,
          requestId,
          old.request.sessionId,
          old.request,
          status,
          (redirect.headers ?? {}) as Record<string, unknown>,
          old.finished,
        )
        old.response = response
        this.dispatchResponse(response)
        old.resolveFinished()
        this.inflight.delete(requestId)
        this.clearExpiry(requestId)
        this.entries.delete(requestId)
      }
    }
    const existing = this.entries.get(requestId)
    if (existing && !redirect) {
      // Same-document navigation / reused requestId: keep the object stable.
      return
    }
    const entry = this.createForRequest(
      requestId,
      sessionId,
      request,
      typeof params.type === 'string' ? params.type : 'other',
    )
    this.inflight.add(requestId)
    this.lastActivity = Date.now()
    this.emit('request', entry.request)
  }

  private onResponseReceived(params: Record<string, unknown>): void {
    const requestId = String(params.requestId ?? '')
    if (!requestId) return
    const responseRaw = (params.response ?? {}) as Record<string, unknown>
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
    let entry = this.entries.get(requestId)
    if (!entry) {
      entry = this.ensureEntry(requestId, sessionId, typeof responseRaw.url === 'string' ? responseRaw.url : '')
      this.emit('request', entry.request)
    }
    const response = new RawCdpResponse(
      this,
      requestId,
      sessionId ?? entry.request.sessionId,
      entry.request,
      Number(responseRaw.status ?? 0),
      (responseRaw.headers ?? {}) as Record<string, unknown>,
      entry.finished,
    )
    entry.response = response
    this.lastActivity = Date.now()
    this.dispatchResponse(response)
  }

  private dispatchResponse(response: RawCdpResponse): void {
    this.emit('response', response)
    for (const waiter of [...this.waiters]) {
      let matched = false
      try {
        matched = waiter.predicate(response)
      } catch {
        matched = false
      }
      if (!matched) continue
      clearTimeout(waiter.timer)
      this.waiters.delete(waiter)
      waiter.resolve(response)
    }
  }

  private onLoadingDone(method: string, params: Record<string, unknown>): void {
    const requestId = String(params.requestId ?? '')
    if (!requestId) return
    const entry = this.entries.get(requestId)
    this.inflight.delete(requestId)
    this.lastActivity = Date.now()
    if (!entry) return
    if (method === 'Network.loadingFailed') {
      const text = typeof params.errorText === 'string' ? params.errorText : 'net::ERR_FAILED'
      entry.request.failureText = text
      entry.resolveFinished()
      this.emit('requestfailed', entry.request)
      this.clearExpiry(requestId)
      this.entries.delete(requestId)
      return
    }
    entry.resolveFinished()
    // Keep the entry briefly so response.text() after loadingFinished can
    // still call Network.getResponseBody.
    if (entry.response) this.scheduleExpiry(requestId, entry)
    else this.entries.delete(requestId)
  }

  private scheduleExpiry(requestId: string, entry: Entry): void {
    this.clearExpiry(requestId)
    const timer = setTimeout(() => {
      this.expiryTimers.delete(requestId)
      if (this.entries.get(requestId) === entry) this.entries.delete(requestId)
    }, RESPONSE_ENTRY_TTL_MS)
    timer.unref?.()
    this.expiryTimers.set(requestId, timer)
  }

  private clearExpiry(requestId: string): void {
    const timer = this.expiryTimers.get(requestId)
    if (!timer) return
    clearTimeout(timer)
    this.expiryTimers.delete(requestId)
  }

  async waitForResponse(
    predicate: (res: RawCdpResponse) => boolean,
    options: { timeout?: number } = {},
  ): Promise<RawCdpResponse> {
    const timeout = Math.max(1, options.timeout ?? 30_000)
    return new Promise<RawCdpResponse>((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          reject(new Error(`page.waitForResponse: Timeout ${timeout}ms exceeded`))
        }, timeout),
      }
      waiter.timer.unref?.()
      this.waiters.add(waiter)
    })
  }

  async getResponseBody(requestId: string, sessionId?: string): Promise<string> {
    try {
      const res = (await this.send(
        'Network.getResponseBody',
        { requestId },
        sessionId ? { sessionId } : undefined,
      )) as { body?: string; base64Encoded?: boolean }
      const body = res.body ?? ''
      return res.base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body
    } catch {
      return ''
    } finally {
      this.clearExpiry(requestId)
      this.entries.delete(requestId)
    }
  }

  close(err: Error): void {
    for (const waiter of [...this.waiters]) {
      clearTimeout(waiter.timer)
      this.waiters.delete(waiter)
      waiter.reject(err)
    }
    for (const timer of this.expiryTimers.values()) clearTimeout(timer)
    this.expiryTimers.clear()
    this.entries.clear()
    this.inflight.clear()
  }
}
