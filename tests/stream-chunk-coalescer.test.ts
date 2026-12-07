// The main→renderer chunk bridge's coalescer (src/main/llm/stream-chunk-coalescer.ts).
// Pure logic with an injected clock, so vitest drives the window directly.
// What is pinned:
//   - one send per window, carrying the JOINED text in arrival order
//   - terminal events flush first (the handler calls flush before
//     done/error/retry; this suite pins the builder's flush semantics)
//   - an empty flush is a no-op, dispose drops pending and stops the timer
import { describe, expect, it } from 'vitest'
import { createChunkCoalescer, CHUNK_COALESCE_MS, type ChunkCoalescerClock } from '../src/main/llm/stream-chunk-coalescer'

function fakeClock(): { clock: ChunkCoalescerClock; tick: (ms: number) => void; pending: () => number } {
  const callbacks = new Map<number, () => void>()
  let next = 1
  return {
    clock: {
      setTimeout: (fn) => {
        const id = next++
        callbacks.set(id, fn)
        return id
      },
      clearTimeout: (handle) => {
        callbacks.delete(handle as number)
      },
    },
    tick: () => {
      for (const [id, fn] of callbacks) {
        callbacks.delete(id)
        fn()
      }
    },
    pending: () => callbacks.size,
  }
}

describe('createChunkCoalescer', () => {
  it('holds pushes until the window elapses, then sends the joined text once', () => {
    const { clock, tick, pending } = fakeClock()
    const sent: string[] = []
    const c = createChunkCoalescer((t) => sent.push(t), { clock })
    c.push('Hel')
    c.push('lo')
    expect(sent).toEqual([]) // coalesced, not streamed eagerly
    expect(pending()).toBe(1) // one timer for the window
    tick()
    expect(sent).toEqual(['Hello'])
    expect(pending()).toBe(0)
  })

  it('opts for a non-default window without touching the exported constant', () => {
    const { clock, tick } = fakeClock()
    const sent: string[] = []
    const c = createChunkCoalescer((t) => sent.push(t), { clock, intervalMs: 50 })
    c.push('a')
    tick()
    expect(sent).toEqual(['a'])
    expect(CHUNK_COALESCE_MS).toBeGreaterThan(0)
  })

  it('flush() sends immediately and cancels the pending window (the terminal-event path)', () => {
    const { clock, tick, pending } = fakeClock()
    const sent: string[] = []
    const c = createChunkCoalescer((t) => sent.push(t), { clock })
    c.push('tail')
    c.flush()
    expect(sent).toEqual(['tail'])
    expect(pending()).toBe(0)
    tick() // nothing left to fire
    expect(sent).toEqual(['tail'])
  })

  it('an empty flush is a no-op', () => {
    const { clock } = fakeClock()
    const sent: string[] = []
    const c = createChunkCoalescer((t) => sent.push(t), { clock })
    c.flush()
    expect(sent).toEqual([])
  })

  it('starts a fresh window after a flush', () => {
    const { clock, tick } = fakeClock()
    const sent: string[] = []
    const c = createChunkCoalescer((t) => sent.push(t), { clock })
    c.push('one')
    c.flush()
    c.push('two')
    tick()
    expect(sent).toEqual(['one', 'two'])
  })

  it('dispose drops buffered text, cancels the timer and ignores later pushes', () => {
    const { clock, tick, pending } = fakeClock()
    const sent: string[] = []
    const c = createChunkCoalescer((t) => sent.push(t), { clock })
    c.push('never sent')
    c.dispose()
    expect(pending()).toBe(0)
    tick()
    c.push('after dispose')
    expect(sent).toEqual([])
  })

  it('empty pushes do not arm the window', () => {
    const { clock, pending } = fakeClock()
    const c = createChunkCoalescer(() => undefined, { clock })
    c.push('')
    expect(pending()).toBe(0)
  })
})
