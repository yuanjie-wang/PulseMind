// ── Provider probe (「测试连接」, 2026-12-22) ──
// A wrong key or URL used to save as "saved" and surface only on the first
// chat message. The probe sends ONE minimal request down the SAME transport a
// real turn uses (renderer-built URL/headers → main's stream proxy → env
// placeholders resolved there), so it answers the question the user actually
// has: "will a conversation with this provider and model work?"
//
// Cost: the request asks for a single output token and is ABORTED the moment
// the first SSE chunk lands (that chunk is the proof of connectivity), so a
// passing probe costs a few input tokens. A failing one costs nothing.
//
// The stream proxy retries retryable failures on its own (up to 20 rounds
// with backoff) — fine for a chat turn, unbearable for a button. The probe
// therefore races the transport against PROBE_TIMEOUT_MS and aborts the
// request when the clock wins.

import { getHost } from '../agent/host'
import { fetchStreamChunks } from './stream-utils'

/** The two API formats a provider can speak (the same union the settings
 *  draft uses); typed loosely so an unrecognised value simply falls to the
 *  OpenAI shape rather than refusing to compile. */
export type ProbeApiFormat = 'anthropic' | 'openai' | (string & {})

export interface ProbeInput {
  apiFormat: ProbeApiFormat
  baseURL: string
  apiKey: string
  /** The provider's custom headers (draft rows, as typed). */
  headers?: Record<string, string>
  model: string
}

/** How long the probe waits for the first byte before calling it a timeout. */
export const PROBE_TIMEOUT_MS = 20_000

/** The single user turn the probe sends. */
export const PROBE_PROMPT = 'ping'

export interface ProbeRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** Mirror of the adapters' URL + header construction (OpenAIAdapter /
 *  AnthropicAdapter `callNonStreaming`), kept in one pure function so the two
 *  formats cannot drift from what a real turn sends. */
export function buildProbeRequest(input: ProbeInput): ProbeRequest {
  const base = input.baseURL.trim().replace(/\/+$/, '')
  // Header rows are trimmed the way the save path trims them; an empty row
  // (a half-typed key) is dropped rather than sent.
  const custom = Object.fromEntries(
    Object.entries(input.headers ?? {})
      .filter(([, v]) => v.trim().length > 0)
      .map(([k, v]) => [k.trim(), v.trim()]),
  )
  const messages = [{ role: 'user', content: PROBE_PROMPT }]
  if (input.apiFormat === 'anthropic') {
    return {
      url: `${base}/v1/messages`,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': input.apiKey.trim(),
        'anthropic-version': '2023-06-01',
        ...custom,
      },
      body: { model: input.model.trim(), max_tokens: 1, stream: true, messages },
    }
  }
  return {
    url: `${base}/chat/completions`,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${input.apiKey.trim()}`,
      ...custom,
    },
    body: { model: input.model.trim(), max_tokens: 1, stream: true, messages },
  }
}

export type ProbeOutcome =
  | 'ok'
  /** Missing base URL, model or key — refused before any request leaves. */
  | 'invalid'
  | 'auth'
  | 'notFound'
  | 'rateLimit'
  | 'server'
  | 'http'
  | 'network'
  /** The main-process SSRF gate refused the URL (private address that no
   *  configured provider points at) — distinct from a network failure so the
   *  hint can say "save the provider first", not "check the address". */
  | 'blocked'
  | 'timeout'

export interface ProbeResult {
  ok: boolean
  outcome: ProbeOutcome
  /** Milliseconds until the first byte (ok) or until failure. */
  latencyMs: number
  /** HTTP status when one came back. */
  httpStatus?: number
  /** The raw transport message (provider body, network error) — the detail
   *  line under the human sentence. Empty on success. */
  detail: string
}

/** Human-facing classification of the transport's error text. The stream
 *  proxy reports HTTP failures as `HTTP <status>: <body>` and everything else
 *  as the underlying error message; the probe reads only that shape. */
export function classifyProbeError(message: string): { outcome: ProbeOutcome; httpStatus?: number } {
  const status = /^HTTP\s+(\d{3})\b/.exec(message)
  if (status) {
    const code = Number(status[1])
    if (code === 401 || code === 403) return { outcome: 'auth', httpStatus: code }
    if (code === 404) return { outcome: 'notFound', httpStatus: code }
    if (code === 429) return { outcome: 'rateLimit', httpStatus: code }
    if (code >= 500) return { outcome: 'server', httpStatus: code }
    return { outcome: 'http', httpStatus: code }
  }
  // The SSRF gate's rejection is a policy answer, not a connectivity answer —
  // collapsing it into 'network' told the user to re-type a correct URL.
  if (/SSRF 拦截/.test(message)) return { outcome: 'blocked' }
  return { outcome: 'network' }
}

/** An SSE `data:` line that carries an error object (some gateways answer 200
 *  and then report the failure inside the stream). Returns the provider's
 *  message when the line is one, else null. */
export function streamErrorOf(chunk: string): string | null {
  for (const raw of chunk.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const parsed = JSON.parse(payload) as { error?: unknown; type?: string; message?: string }
      if (parsed && typeof parsed === 'object' && 'error' in parsed) {
        const err = parsed.error
        if (typeof err === 'string') return err
        if (err && typeof err === 'object') {
          const e = err as { message?: string; type?: string }
          return e.message ?? e.type ?? JSON.stringify(err).slice(0, 300)
        }
        return JSON.stringify(parsed).slice(0, 300)
      }
      // Anthropic reports stream failures as a typed event, not an `error` field.
      if (parsed && parsed.type === 'error') {
        const e = parsed as { error?: { message?: string } }
        return e.error?.message ?? 'error event'
      }
    } catch {
      /* not JSON — a healthy chunk */
    }
  }
  return null
}

export interface ProbeDeps {
  fetchStream: typeof fetchStreamChunks
  abort: (requestId: string) => void
  now: () => number
  /** Timer pair; typed loosely so a fake clock in tests and the DOM's own
   *  setTimeout both satisfy it. */
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (id: unknown) => void
}

const defaultDeps: ProbeDeps = {
  fetchStream: fetchStreamChunks,
  abort: (requestId) => {
    void getHost().apiAbortStream(requestId)
  },
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as number),
}

function finish(failed: { outcome: ProbeOutcome; httpStatus?: number; detail: string }, startedAt: number, now: () => number): ProbeResult {
  return { ok: false, ...failed, latencyMs: Math.max(0, now() - startedAt) }
}

/**
 * Run the probe. Resolves with a ProbeResult — it never rejects: every way
 * the transport can fail is a classification, not an exception.
 */
export async function probeProvider(input: ProbeInput, deps: ProbeDeps = defaultDeps, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  const startedAt = deps.now()
  if (!input.baseURL.trim() || !input.model.trim() || !input.apiKey.trim()) {
    return finish({ outcome: 'invalid', detail: '' }, startedAt, deps.now)
  }
  const requestId = `probe_${deps.now()}_${Math.random().toString(36).slice(2, 8)}`
  const request = buildProbeRequest(input)

  return new Promise<ProbeResult>((resolve) => {
    let settled = false
    const settle = (result: ProbeResult): void => {
      if (settled) return
      settled = true
      deps.clearTimeout(timer)
      resolve(result)
    }
    const timer = deps.setTimeout(() => {
      deps.abort(requestId)
      settle(finish({ outcome: 'timeout', detail: '' }, startedAt, deps.now))
    }, timeoutMs)

    deps
      .fetchStream(requestId, request.url, request.headers, request.body, {
        onChunk: (chunk) => {
          if (settled) return
          const streamError = streamErrorOf(chunk)
          if (streamError) {
            deps.abort(requestId)
            settle(finish({ outcome: 'http', detail: streamError }, startedAt, deps.now))
            return
          }
          // The first healthy chunk is all the proof a connection needs — stop
          // paying for the answer.
          deps.abort(requestId)
          settle({ ok: true, outcome: 'ok', latencyMs: Math.max(0, deps.now() - startedAt), detail: '' })
        },
      })
      .then(
        () => settle(finish({ outcome: 'network', detail: 'empty response' }, startedAt, deps.now)),
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err ?? '')
          // The clock already ruled: an abort's own error is not a new finding.
          if (settled) return
          settle(finish({ ...classifyProbeError(message), detail: message }, startedAt, deps.now))
        },
      )
  })
}
