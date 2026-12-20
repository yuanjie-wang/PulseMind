import { randomUUID } from 'node:crypto'
import { StdioTransport, SSETransport, StreamableHTTPTransport, type MCPTransport } from './transport'
import { ensureLaunchHooks, getHookEnv } from '../hooks-runner'

// ── Heartbeat ─────────────────────────────────────────────────────────
// Periodic ping detects silently-dead connections (hung SSE stream, killed
// subprocess, network drop) so the manager can auto-reconnect. The ping only
// runs while idle — a busy server shouldn't be flagged dead mid-request.
const HEARTBEAT_INTERVAL_MS = 30_000
const HEARTBEAT_TIMEOUT_MS = 15_000

// ── Tool discovery ───────────────────────────────────────────────────
// MCP servers paginate tools/list with an opaque nextCursor. Bound the walk
// so a buggy server that keeps returning cursors cannot pin startup forever.
const MAX_TOOLS_LIST_PAGES = 100

// ── Tool-call budget ─────────────────────────────────────────────────
// Data-heavy tools (search, DB queries, LLM-backed servers) regularly exceed
// the generic 60s request budget; a hung tool call must still not hold a turn
// forever. Per-server override: MCPClientConfig.toolCallTimeoutMs.
export const TOOL_CALL_TIMEOUT_MS = 180_000

// ── Types ────────────────────────────────────────────────────────────

export interface MCPToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface MCPServerCapabilities {
  tools?: Record<string, unknown>
  resources?: Record<string, unknown>
  prompts?: Record<string, unknown>
}

export interface MCPClientConfig {
  command: string
  args: string[]
  env?: Record<string, string>
  /** Friendly display name */
  name: string
  /** Transport type: 'stdio' (local subprocess, default) or 'sse' (remote HTTP server) */
  transportType?: 'stdio' | 'sse' | 'streamable-http'
  /** SSE/Streamable HTTP endpoint URL (required when transportType === 'sse' or 'streamable-http') */
  url?: string
  /** Custom HTTP headers for SSE transport (e.g. Authorization) */
  headers?: Record<string, string>
  /** When true, this server's tools wait for user approval unless the session's approval mode is 'auto'. */
  requireApproval?: boolean
  /** Per tool-call timeout in ms (default TOOL_CALL_TIMEOUT_MS). The generic 60s
   *  request budget is too tight for data-heavy servers; handshake/ping keep
   *  their own shorter budgets regardless of this value. */
  toolCallTimeoutMs?: number
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timeoutHandle?: ReturnType<typeof setTimeout>
  cleanup?: () => void
}

// ── Env sanitization ──────────────────────────────────────────────────

const SENSITIVE_ENV_PATTERNS = [
  /^AWS_/i,
  /^AZURE_/i,
  /^GOOGLE_/i,
  /^GCP_/i,
  /^SSH_/i,
  /^GPG_/i,
  /^PGP_/i,
  /_TOKEN$/i,
  /_SECRET$/i,
  /_PASSWORD$/i,
  /_PASSWD$/i,
  /_KEY$/i,
  /_CREDENTIAL$/i,
  /_CREDENTIALS$/i,
  /_CERTIFICATE$/i,
  /_CERT$/i,
]

function sanitizeEnv(userEnv?: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_PATTERNS.some((p) => p.test(key))) continue
    result[key] = value
  }
  Object.assign(result, getHookEnv())
  if (userEnv) Object.assign(result, userEnv)
  return result
}

// ── Client ────────────────────────────────────────────────────────────

export class MCPClient {
  private transport: MCPTransport | null = null
  private pending = new Map<number, PendingRequest>()
  private msgId = 0
  private _connected = false
  private _tools: MCPToolDefinition[] = []
  private _serverInfo: { name: string; version: string } | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null

  readonly config: MCPClientConfig
  readonly id: string

  /** Fires when the server disconnects unexpectedly */
  onDisconnect: ((id: string) => void) | null = null

  constructor(config: MCPClientConfig, id?: string) {
    this.config = config
    this.id = id || randomUUID()
  }

  get connected(): boolean {
    return this._connected
  }

  get tools(): MCPToolDefinition[] {
    return this._tools
  }

  get serverInfo(): { name: string; version: string } | null {
    return this._serverInfo
  }

  // ── Lifecycle ────────────────────────────────────────────────────────

  async start(timeoutMs = 30_000): Promise<void> {
    if (this.transport) throw new Error('MCP client is already running')

    // stdio servers spawn with getHookEnv() env; hooks run concurrently with
    // window creation now, so the first start must wait for them to collect.
    await ensureLaunchHooks()

    if (this.config.transportType === 'streamable-http') {
      if (!this.config.url) throw new Error('Streamable HTTP transport requires url')
      this.transport = new StreamableHTTPTransport(this.config.url, this.config.headers)
    } else 
    if (this.config.transportType === 'sse') {
      if (!this.config.url) throw new Error('SSE transport requires url')
      this.transport = new SSETransport(this.config.url, this.config.headers)
    } else {
      this.transport = new StdioTransport(
        this.config.command,
        this.config.args || [],
        sanitizeEnv(this.config.env),
      )
    }

    // Wire up transport callbacks
    this.transport.onMessage = (data: string) => {
      try {
        this.handleMessage(JSON.parse(data))
      } catch {
        console.log(`[MCP:${this.config.name}] Non-JSON message:`, data.slice(0, 200))
      }
    }

    this.transport.onError = (err: Error) => {
      console.log(`[MCP:${this.config.name}] transport error:`, err.message)
    }

    this.transport.onClose = () => {
      this.handleDisconnect()
    }

    // Connect with startup timeout. Handshake and discovery share an abort
    // signal so a timed-out / cancelled start settles immediately instead of
    // leaving a pending JSON-RPC request dangling until the 60s request budget.
    const startAbort = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      startAbort.abort()
      this.transport?.disconnect().catch(() => {})
    }, timeoutMs)

    try {
      await this.transport.connect()
      if (startAbort.signal.aborted) throw new Error('Request aborted')
      await this.initialize(startAbort.signal)
      await this.discoverTools(startAbort.signal)
      clearTimeout(timer)
      this._connected = true
      this.startHeartbeat()
    } catch (err) {
      clearTimeout(timer)
      startAbort.abort()
      this._connected = false
      this.rejectPending(new Error('MCP client stopped'))
      const transport = this.transport
      this.transport = null
      transport?.disconnect().catch(() => {})
      this._tools = []
      this._serverInfo = null
      if (timedOut) throw new Error(`MCP startup timed out after ${timeoutMs}ms`)
      throw err
    }
  }

  async stop(): Promise<void> {
    this.stopHeartbeat()
    if (!this.transport) return

    this._connected = false

    // In-flight calls must reject, not dangle (PLAN-parallel-experts T11):
    // clearing `pending` without rejecting left callers awaiting forever.
    this.rejectPending(new Error('MCP client stopped'))

    this.sendNotification('shutdown')

    await this.transport.disconnect()
    this.transport = null
    this._tools = []
    this._serverInfo = null
  }

  // ── Disconnect & heartbeat ──────────────────────────────────────────

  /** Tear down an unresponsive/dead connection and notify the manager. */
  private handleDisconnect(): void {
    this.stopHeartbeat()
    this._connected = false
    // Re-entrant calls (transport.disconnect() may trigger onClose for SSE)
    if (!this.transport) return
    // Abort any hanging transport reads/POSTs (SSE stream, Streamable HTTP)
    this.transport?.disconnect().catch(() => {})
    this.transport = null
    this.rejectPending(new Error('MCP server disconnected'))
    this.onDisconnect?.(this.id)
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      void this.ping()
    }, HEARTBEAT_INTERVAL_MS)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private async ping(): Promise<void> {
    if (!this._connected || !this.transport) return
    // A busy server (long-running tool call) shouldn't be flagged dead —
    // only probe while no request is in flight.
    if (this.pending.size > 0) return
    try {
      await this.request('ping', {}, undefined, HEARTBEAT_TIMEOUT_MS)
    } catch (err) {
      console.log(`[MCP:${this.config.name}] ping failed, marking disconnected:`, (err as Error).message)
      this.handleDisconnect()
    }
  }

  // ── Tool operations ─────────────────────────────────────────────────

  async callTool(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    this.ensureConnected()
    return this.request('tools/call', { name, arguments: args }, signal, this.config.toolCallTimeoutMs ?? TOOL_CALL_TIMEOUT_MS)
  }

  // ── Internal MCP protocol ────────────────────────────────────────────

  private async initialize(signal?: AbortSignal): Promise<void> {
    const result = (await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'pulsemind', version: '1.0' },
    }, signal)) as {
      protocolVersion: string
      capabilities: MCPServerCapabilities
      serverInfo: { name: string; version: string }
    }

    this._serverInfo = result.serverInfo
    this.sendNotification('notifications/initialized')
  }

  private async discoverTools(signal?: AbortSignal): Promise<void> {
    const collected: MCPToolDefinition[] = []
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    let pages = 0
    try {
      while (true) {
        if (signal?.aborted) throw new Error('Request aborted')
        const params = cursor === undefined ? {} : { cursor }
        const result = (await this.request('tools/list', params, signal)) as {
          tools?: MCPToolDefinition[]
          nextCursor?: unknown
        }
        if (!result || !Array.isArray(result.tools)) {
          throw new Error('invalid tools/list response: missing tools[]')
        }
        collected.push(...result.tools)
        const next = typeof result.nextCursor === 'string' && result.nextCursor.length > 0
          ? result.nextCursor
          : undefined
        if (!next) break
        if (seenCursors.has(next)) {
          throw new Error(`tools/list pagination loop detected at cursor "${next}"`)
        }
        seenCursors.add(next)
        pages += 1
        if (pages >= MAX_TOOLS_LIST_PAGES) {
          throw new Error(`tools/list pagination exceeded ${MAX_TOOLS_LIST_PAGES} pages`)
        }
        cursor = next
      }
      this._tools = collected
      console.log(`[MCP:${this.config.name}] Discovered ${this._tools.length} tools`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.log(`[MCP:${this.config.name}] tools/list failed:`, message)
      this._tools = []
      // Discovery failure is a startup failure: surface it to the manager
      // instead of connecting a server that silently exposes zero tools.
      throw new Error(`MCP:${this.config.name} tools/list failed: ${message}`)
    }
  }

  private async request(method: string, params: unknown = {}, signal?: AbortSignal, timeoutMs = 60_000): Promise<unknown> {
    const id = ++this.msgId
    const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params })

    if (signal?.aborted) {
      throw new Error('Request aborted')
    }

    return new Promise((resolve, reject) => {
      const reqAbort = new AbortController()
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined

      const cleanup = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle)
          timeoutHandle = undefined
        }
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      }

      const fail = (error: Error, cancelReason: string) => {
        const p = this.pending.get(id)
        if (!p) return
        p.cleanup?.()
        this.pending.delete(id)
        this.sendCancellation(id, cancelReason)
        reqAbort.abort()
        reject(error)
      }

      timeoutHandle = setTimeout(() => {
        fail(new Error(`MCP request timed out: ${method}`), 'timeout')
      }, timeoutMs)

      if (signal) {
        onAbort = () => fail(new Error('Request aborted'), 'aborted')
        signal.addEventListener('abort', onAbort, { once: true })
      }

      this.pending.set(id, {
        resolve: (value) => { cleanup(); resolve(value) },
        reject,
        timeoutHandle,
        cleanup,
      })

      if (signal?.aborted) {
        fail(new Error('Request aborted'), 'aborted')
        return
      }

      try {
        this.send(msg, reqAbort.signal)
      } catch (err) {
        cleanup()
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private rejectPending(error: Error): void {
    for (const [, req] of this.pending) {
      clearTimeout(req.timeoutHandle)
      req.cleanup?.()
      req.reject(error)
    }
    this.pending.clear()
  }

  private sendCancellation(requestId: number, reason: string): void {
    try {
      this.sendNotification('notifications/cancelled', { requestId, reason })
    } catch {
      // best effort — the transport may already be gone
    }
  }

  private sendNotification(method: string, params: unknown = {}): void {
    const msg = JSON.stringify({ jsonrpc: '2.0', method, params })
    this.send(msg)
  }

  private send(raw: string, signal?: AbortSignal): void {
    if (!this.transport) throw new Error('MCP server not running')
    this.transport.send(raw, signal)
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
      const pending = this.pending.get(msg.id)
      if (pending) {
        clearTimeout(pending.timeoutHandle)
        pending.cleanup?.()
        this.pending.delete(msg.id)
        if (msg.error) {
          const err = msg.error as { message?: string; code?: number }
          pending.reject(new Error(err.message || `MCP error (code ${err.code})`))
        } else {
          pending.resolve(msg.result)
        }
      }
      return
    }

    if (typeof msg.id === 'undefined' && msg.method) {
      console.log(`[MCP:${this.config.name}] Notification:`, msg.method, JSON.stringify(msg.params).slice(0, 300))
    }
  }

  private ensureConnected(): void {
    if (!this._connected || !this.transport) {
      throw new Error('MCP server is not connected')
    }
  }
}
