// ── JSON-safe serialization for the vm return channel (A-M1) ──
// Kernels are stateless and the protocol only carries pure data — element
// handles, functions and circulars never cross the boundary (硬约束 §10).

import { BROWSER_MAX_RETURN_BYTES } from './protocol'

const MAX_DEPTH = 8

/** Per-serialize accounting of jsonSafe's one SILENT slice: arrays over the
 *  500-item cap. Object keys over 500 and MAX_DEPTH already carry in-band
 *  markers (`…: '[truncated]'` / `[max depth reached]`) — arrays were the only
 *  cut the reader gets no signal about. serializeResult turns the count into
 *  an honest trailing note. */
export interface JsonSafeStats {
  droppedArrayItems: number
}

export function jsonSafe(value: unknown, depth = 0, seen: Set<object> = new Set(), stats?: JsonSafeStats): unknown {
  if (value === null || value === undefined) return value
  const t = typeof value
  if (t === 'string' || t === 'boolean') return value
  if (t === 'number') return Number.isFinite(value) ? value : String(value)
  if (t === 'bigint') return `${value}n`
  if (t === 'function' || t === 'symbol') return `[${t} ${String(value).slice(0, 60)}]`
  if (t === 'object') {
    if (seen.has(value)) return '[circular]'
    if (depth >= MAX_DEPTH) return '[max depth reached]'
    const nextSeen = new Set(seen)
    nextSeen.add(value)
    if (Array.isArray(value)) {
      const kept = value.slice(0, 500)
      if (stats && value.length > kept.length) stats.droppedArrayItems += value.length - kept.length
      return kept.map((v) => jsonSafe(v, depth + 1, nextSeen, stats))
    }
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count++ >= 500) { out['…'] = '[truncated]'; break }
      out[k] = jsonSafe(v, depth + 1, nextSeen, stats)
    }
    return out
  }
  return String(value)
}

export interface SerializeOutcome {
  text: string
  truncated: boolean
}

/** The honest trailing line for the dropped-array-items accounting. */
const ARRAY_SLICE_NOTE = '\n…[序列化截断：数组只保留前 500 项]'

/** Serialize a return value for the kernel's `Result:` channel, capping at maxBytes.
 *
 *  Shape follows the extension's `page_js.serializeResult` — the same idea on the
 *  other side of the boundary: strings verbatim, `undefined` named, everything
 *  else pretty JSON. A string return is the common case and it IS text: wrapping
 *  `domSnapshot()` in `JSON.stringify` turned every newline into a literal `\n`
 *  and every quote into `\"`, so a 5.6KB snapshot arrived as one unreadable line —
 *  the model had to unescape it and the chat's output box showed 13 of its 90
 *  lines (the user's 「返回的snapshot还是没有标序号」). Objects keep `jsonSafe`
 *  first, so handles/functions/circulars still cannot cross. */
export function serializeResult(value: unknown, maxBytes = BROWSER_MAX_RETURN_BYTES): SerializeOutcome {
  const stats: JsonSafeStats = { droppedArrayItems: 0 }
  const safe = jsonSafe(value, 0, new Set(), stats)
  const text = safe === undefined ? 'undefined' : typeof safe === 'string' ? safe : JSON.stringify(safe, null, 2) ?? 'null'
  if (text.length <= maxBytes) {
    // Within the cap the ONLY dishonesty left is the array slice — say it.
    if (stats.droppedArrayItems > 0) return { text: text + ARRAY_SLICE_NOTE, truncated: false }
    return { text, truncated: false }
  }
  // Hard cap: keep the head, drop the tail, mark the cut. The head is what every
  // caller's own contract needs kept — a snapshot leads with its numbered index.
  const cut = `${text.slice(0, maxBytes)}…[返回值超限被截断——把大输出写到文件,或用 screenshot/emitImage 传图]${stats.droppedArrayItems > 0 ? ARRAY_SLICE_NOTE : ''}`
  return { text: cut, truncated: true }
}
