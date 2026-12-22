// ── Webhook request → run event context (shared, pure) ──
// The loopback trigger endpoint used to fire a task with no knowledge of WHAT
// arrived (the request body was never read). This module turns a captured
// POST into the `event-context` block the run sees, and decides what the
// runner saves to the workspace as the complete payload.
//
// Security posture, same as the endpoint's: the body is DATA from a local
// caller and is never executed or parsed beyond JSON/UTF-8; only a small
// header whitelist is surfaced (cookies and credentials a local bridge might
// forward never reach the transcript).

import type { TriggerRunContext } from '../types/trigger-context'

/** Bodies past this size are refused at the endpoint (413) — a local bridge
 *  that streams a whole upload to the trigger is a bug on its side. */
export const WEBHOOK_BODY_MAX_BYTES = 256 * 1024

/** Reading the body waits at most this long; a client that never finishes
 *  sending gets 408 and no fire. */
export const WEBHOOK_BODY_TIMEOUT_MS = 10_000

export interface WebhookPayload {
  /** The POST path the caller hit (no query — the token lives there). */
  path: string
  contentType: string
  headers: Record<string, string>
  body: Buffer
  receivedAt: string
}

/** Only these headers ride into the context: the content type, the caller's
 *  declared agent, and the caller's own `x-pulsemind-*` hints. Everything
 *  else (cookie, authorization, x-api-key …) is dropped by construction. */
export function pickWebhookHeaders(raw: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase()
    const wanted = lower === 'content-type' || lower === 'user-agent' || lower.startsWith('x-pulsemind-')
    if (!wanted || value == null) continue
    out[lower] = Array.isArray(value) ? value.join(', ') : value
  }
  return out
}

function extensionOf(contentType: string): string {
  if (/json/i.test(contentType)) return 'json'
  if (/xml/i.test(contentType)) return 'xml'
  if (/csv/i.test(contentType)) return 'csv'
  if (/^text\//i.test(contentType)) return 'txt'
  if (/pdf/i.test(contentType)) return 'pdf'
  if (/zip|octet-stream/i.test(contentType)) return 'bin'
  return 'bin'
}

/** Workspace file name for the complete body: `<yyyyMMdd-HHmmss-SSS>.<ext>`
 *  under `<workspace>/webhook/`. The stamp keeps two fires of one task in the
 *  same second from overwriting each other. */
export function webhookAttachmentName(contentType: string, receivedAt: string): string {
  const d = new Date(receivedAt)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  const stamp = Number.isNaN(d.getTime())
    ? String(Date.now())
    : `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
  return `${stamp}.${extensionOf(contentType)}`
}

/** Text shown inside the block. JSON is re-serialized compactly (pretty
 *  printing spends tokens on indentation); text bodies are shown as sent;
 *  binary bodies are named, not shown — the full bytes are the attachment. */
export function webhookBodyText(p: WebhookPayload): string {
  const ct = p.contentType.toLowerCase()
  if (/json/i.test(ct)) {
    try {
      return JSON.stringify(JSON.parse(p.body.toString('utf-8')))
    } catch {
      return p.body.toString('utf-8')
    }
  }
  if (/^text\//i.test(ct) || /x-www-form-urlencoded|xml|csv|javascript/.test(ct)) return p.body.toString('utf-8')
  return `（二进制内容，共 ${p.body.length} 字节；完整内容已保存为文件，请用相应工具读取）`
}

/** The run context for one POST. */
export function buildWebhookContext(p: WebhookPayload): TriggerRunContext {
  const headerLines = Object.entries(p.headers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}: ${v}`)
  const lines = [
    `收到一条 webhook 事件（POST ${p.path}）`,
    `时间：${p.receivedAt}`,
    ...headerLines,
    '',
    '<payload>',
    p.body.length === 0 ? '（请求体为空）' : webhookBodyText(p),
    '</payload>',
  ]
  return {
    source: 'webhook',
    title: `Webhook 事件 · ${p.path}`,
    body: lines.join('\n'),
    ...(p.body.length > 0 ? { attachment: { name: webhookAttachmentName(p.contentType, p.receivedAt), content: p.body } } : {}),
  }
}
