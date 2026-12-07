// ── Chunk coalescing for the IPC stream bridge ───────────────────────
// The proxy forwards every network read as one chunk. OpenAI-compatible
// endpoints commonly emit one SSE event per token, so a long answer used to
// cross the main↔renderer process boundary thousands of times — one
// `webContents.send` per chunk. The renderer already coalesces RENDERS (80ms
// notify + 150ms markdown snapshot), so the per-chunk IPC bought nothing a
// user could see; it only woke both event loops for every token.
//
// This buffers the raw text for a short window and sends the joined string
// once. Order is preserved, and the payload stays byte-identical: the
// renderer's SSE parser splits the joined text exactly as it split the
// individual reads.
//
// TERMINAL EVENTS MUST FLUSH FIRST. `onDone` / `onError` / `onRetry` call
// `flush()` before sending their own event so the wire stays
// chunks-then-terminal, exactly the order the uncoalesced bridge produced.
// `dispose()` drops anything still buffered (the request is gone; the renderer
// guards late events by requestId anyway).
//
// Clock injection keeps this unit-testable without timers (stream-throttle.ts
// precedent in the renderer).

export interface ChunkCoalescerClock {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const defaultClock: ChunkCoalescerClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/** One flush per window. 12ms ≈ 80 sends/s ceiling — well above the renderer's
 *  12.5fps notify cadence, far below a token-per-chunk burst. A slow stream
 *  loses at most one window of latency. */
export const CHUNK_COALESCE_MS = 12

export interface ChunkCoalescer {
  /** Append text; the send happens at the next flush point. */
  push(text: string): void
  /** Send whatever is buffered now (no-op when empty). */
  flush(): void
  /** Drop the timer and anything buffered; further pushes are ignored. */
  dispose(): void
}

export function createChunkCoalescer(
  send: (text: string) => void,
  opts: { intervalMs?: number; clock?: ChunkCoalescerClock } = {},
): ChunkCoalescer {
  const interval = opts.intervalMs ?? CHUNK_COALESCE_MS
  const clock = opts.clock ?? defaultClock
  let pending = ''
  let timer: unknown = null
  let disposed = false

  const flush = (): void => {
    if (timer !== null) {
      clock.clearTimeout(timer)
      timer = null
    }
    if (!pending || disposed) return
    const text = pending
    pending = ''
    send(text)
  }

  const push = (text: string): void => {
    if (disposed || !text) return
    pending += text
    if (timer === null) {
      timer = clock.setTimeout(() => {
        timer = null
        flush()
      }, interval)
    }
  }

  const dispose = (): void => {
    if (timer !== null) {
      clock.clearTimeout(timer)
      timer = null
    }
    disposed = true
    pending = ''
  }

  return { push, flush, dispose }
}
