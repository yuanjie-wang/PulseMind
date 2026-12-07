// ── Nano block-price memo (2026-12-05) ───────────────────────────────────
// scripts/probe-chat-stream-perf.mjs scenario ② (five parallel experts,
// 600 tool_status patches) measured `estimateTextTokens` at ~49% of renderer
// self-samples: ContextRing re-prices the WHOLE transcript through
// estimateAfterNanoTokens on every mirrored patch. The fix is an identity
// memo (WeakMap per block), sound because applySessionEvent replaces touched
// blocks instead of mutating them (mirror.ts tool_status) — untouched blocks
// keep identity across patches, so only the one that changed re-tokenizes.
//
// These tests count actual estimateTextTokens invocations by wrapping the
// real implementation (vi.mock + importOriginal), so a future "optimization"
// that silently reintroduces the full walk goes red.
import { describe, expect, it, vi } from 'vitest'

const stats = vi.hoisted(() => ({ calls: 0 }))

vi.mock('../src/renderer/src/agent/engine/context-estimate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/renderer/src/agent/engine/context-estimate')>()
  return {
    ...actual,
    estimateTextTokens: (text: string) => {
      stats.calls++
      return actual.estimateTextTokens(text)
    },
  }
})

import { estimateAfterNanoTokens } from '../src/renderer/src/agent/engine/context-compactor'
import type { AgentMessage } from '../src/renderer/src/types/agent'

/** A mirrored conversation: stable block objects, exactly the shape the ring
 *  prices on every render. */
function fixture(): { messages: AgentMessage[]; targets: { toolResult: object; text: object } } {
  const toolResult = { type: 'tool_result' as const, tool_use_id: 't1', content: 'x'.repeat(8_000) }
  const text = { type: 'text' as const, text: '性能测量填充词句，'.repeat(200) }
  const messages: AgentMessage[] = [
    {
      id: 'u1',
      role: 'user',
      contentBlocks: [toolResult],
      createdAt: '2026-12-05T10:00:00.000Z',
    },
    {
      id: 'a1',
      role: 'assistant',
      contentBlocks: [
        { type: 'tool_use', id: 't1', name: 'read', input: { path: '/tmp/a.ts' }, status: 'completed' },
        { type: 'thinking', thinking: 'weighing the evidence '.repeat(100) },
        text,
      ],
      createdAt: '2026-12-05T10:00:01.000Z',
    },
  ]
  return { messages, targets: { toolResult, text } }
}

describe('nano block-price memo', () => {
  it('a second pricing of the SAME message list tokenizes nothing again', () => {
    const { messages } = fixture()
    stats.calls = 0
    const first = estimateAfterNanoTokens(messages, 200_000, 0)
    const priced = stats.calls
    expect(priced).toBeGreaterThan(0)
    const second = estimateAfterNanoTokens(messages, 200_000, 0)
    expect(second).toBe(first) // arithmetic unchanged
    expect(stats.calls).toBe(priced) // every block served from the WeakMap
  })

  it('a patch that replaces ONE block re-prices only that block (the mirror contract)', () => {
    const { messages, targets } = fixture()
    const first = estimateAfterNanoTokens(messages, 200_000, 0)
    stats.calls = 0
    // applySessionEvent's tool_status arm: new message object, new block for
    // the touched id, every other block reused as-is.
    const patched = messages.map((m) =>
      m.id === 'u1'
        ? {
            ...m,
            contentBlocks: m.contentBlocks.map((b) =>
              b === targets.toolResult ? { ...b, content: 'y'.repeat(12_000) } : b,
            ),
          }
        : m,
    )
    const second = estimateAfterNanoTokens(patched, 200_000, 0)
    // One miss for the raw price + one for the reclaimable saving walk; the
    // other blocks are still hits. Far below the full-transcript count above.
    expect(stats.calls).toBeLessThanOrEqual(2)
    expect(second).toBeGreaterThan(first) // longer tool_result prices higher
  })

  it('a fresh object with identical bytes prices identically (no drift from the memo)', () => {
    const a = fixture()
    const b = fixture()
    const fromA = estimateAfterNanoTokens(a.messages, 200_000, 0)
    const fromB = estimateAfterNanoTokens(b.messages, 200_000, 0)
    expect(fromB).toBe(fromA)
  })
})
