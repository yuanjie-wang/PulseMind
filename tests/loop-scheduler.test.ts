/** Loop-scheduler fairness + configurable concurrency + snapshot metadata. */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-loop-scheduler-'))

const { AgentSessionManagerImpl } = await import('../src/main/agent/session-manager')
const { AgentEngine } = await import('../src/renderer/src/agent/AgentEngine')
const { setHost } = await import('../src/renderer/src/agent/host')

import type { AgentEventData } from '../src/shared/agent-protocol'
import type { AgentStatus } from '../src/renderer/src/types/agent'

setHost(new Proxy({}, { get: () => () => Promise.resolve([] as unknown[]) }) as never)

type Entry = { engine: AgentEngine; agentId: string; pinned: Record<string, unknown> }

interface ManagerView {
  sessions: Map<string, Entry>
  runningLoops: number
  maxConcurrentLoops: number
  waitingLoops: Array<{ sessionId: string; parked: { stopped: boolean }; resolve: (granted: boolean) => void }>
  ask(sessionId: string, content: string): Promise<void>
  engineCall(sessionId: string, method: string, args: unknown[]): Promise<unknown>
  snapshot(sessionId: string): Promise<{
    status: { status: string; attempt?: number; queuePosition?: number; queueLength?: number; queueLimit?: number; tools?: unknown[] }
  } | null>
  syncRunLimits(settings: { maxLoopIterations: number; maxParallelSubAgents: number; maxConcurrentLoops: number }): void
  onEvent(sink: (sessionId: string, data: AgentEventData) => void): () => void
}

function makeGatedEngine(id: string) {
  const engine = new AgentEngine({ conversationId: id, hooks: {} })
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const startLoop = vi.fn(() => gate)
  ;(engine as unknown as { startLoop: unknown }).startLoop = startLoop
  return { engine, startLoop, release }
}

function makeTransport() {
  const transport = new AgentSessionManagerImpl() as unknown as ManagerView
  const sessions = new Map<string, Entry>()
  ;(transport as unknown as { sessions: Map<string, Entry> }).sessions = sessions
  ;(transport as unknown as Record<string, unknown>).refreshConversationApproval = () => {}
  ;(transport as unknown as Record<string, unknown>).refreshConversationPlanMode = () => {}
  ;(transport as unknown as Record<string, unknown>).refreshConversationWorkMode = () => {}
  ;(transport as unknown as Record<string, unknown>).refreshExpertContext = async () => {}
  ;(transport as unknown as Record<string, unknown>).ensureEntry = async (id: string) => {
    const entry = sessions.get(id)
    if (!entry) throw new Error(`session not found: ${id}`)
    return entry
  }
  const register = (id: string, engine: AgentEngine): void => {
    sessions.set(id, { engine, agentId: 'default', pinned: {} })
  }
  return { transport, register }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

describe('loop scheduler: per-session fairness', () => {
  it('prefers a session with no active loop over one that already owns a slot', async () => {
    const { transport, register } = makeTransport()
    const a = makeGatedEngine('s_a')
    const b = makeGatedEngine('s_b')
    const c = makeGatedEngine('s_c')
    register('s_a', a.engine)
    register('s_b', b.engine)
    register('s_c', c.engine)

    void transport.ask('s_a', 'a1')
    void transport.ask('s_b', 'b1')
    await flush()
    expect(transport.runningLoops).toBe(2)

    // A asks again (older arrival), then C asks — C's session has 0 active loops.
    void transport.ask('s_a', 'a2')
    void transport.ask('s_c', 'c1')
    await flush()
    expect(a.startLoop).toHaveBeenCalledTimes(1)
    expect(c.startLoop).not.toHaveBeenCalled()

    // B settles: the free slot goes to C (active 0), not A's older waiter (active 1).
    b.release()
    await flush()
    await flush()
    expect(c.startLoop).toHaveBeenCalledTimes(1)
    expect(a.startLoop).toHaveBeenCalledTimes(1)
    expect(transport.runningLoops).toBe(2)

    // C settles: now A's queued ask gets the slot.
    c.release()
    await flush()
    await flush()
    expect(a.startLoop).toHaveBeenCalledTimes(2)
    expect(transport.runningLoops).toBe(2)
  })

  it('maxConcurrentLoops comes from settings and live changes wake queued asks', async () => {
    const { transport, register } = makeTransport()
    const a = makeGatedEngine('cfg_a')
    const b = makeGatedEngine('cfg_b')
    const c = makeGatedEngine('cfg_c')
    register('cfg_a', a.engine)
    register('cfg_b', b.engine)
    register('cfg_c', c.engine)

    void transport.ask('cfg_a', 'a')
    void transport.ask('cfg_b', 'b')
    void transport.ask('cfg_c', 'c')
    await flush()
    expect(a.startLoop).toHaveBeenCalledTimes(1)
    expect(b.startLoop).toHaveBeenCalledTimes(1)
    expect(c.startLoop).not.toHaveBeenCalled()

    // Raising the cap immediately grants the queued slot.
    transport.syncRunLimits({ maxLoopIterations: 200, maxParallelSubAgents: 5, maxConcurrentLoops: 3 })
    await flush()
    expect(c.startLoop).toHaveBeenCalledTimes(1)
    expect(transport.runningLoops).toBe(3)
    expect(transport.maxConcurrentLoops).toBe(3)
  })

  it('declines queued asks immediately on stop (no slot consumed)', async () => {
    const { transport, register } = makeTransport()
    const a = makeGatedEngine('st_a')
    const b = makeGatedEngine('st_b')
    const v = makeGatedEngine('st_v')
    register('st_a', a.engine)
    register('st_b', b.engine)
    register('st_v', v.engine)

    const events: Array<{ sessionId: string; data: AgentEventData }> = []
    transport.onEvent((sessionId, data) => events.push({ sessionId, data }))

    void transport.ask('st_a', 'a')
    void transport.ask('st_b', 'b')
    const victimAsk = transport.ask('st_v', 'v')
    await flush()
    expect(transport.waitingLoops.length).toBe(1)

    await transport.engineCall('st_v', 'stopExecution', [])
    await victimAsk
    expect(v.startLoop).not.toHaveBeenCalled()
    expect(transport.waitingLoops.length).toBe(0)
    expect(transport.runningLoops).toBe(2)
    expect(events.some((e) => e.data.type === 'status' && e.data.status === 'queued'
      && e.data.queuePosition === 1 && e.data.queueLength === 1 && e.data.queueLimit === 2)).toBe(true)
  })
})

describe('loop scheduler: snapshot metadata', () => {
  it('reports queued position/length/limit while a session waits for a slot', async () => {
    const { transport, register } = makeTransport()
    const a = makeGatedEngine('q_a')
    const b = makeGatedEngine('q_b')
    const q = makeGatedEngine('q_wait')
    register('q_a', a.engine)
    register('q_b', b.engine)
    register('q_wait', q.engine)

    void transport.ask('q_a', 'a')
    void transport.ask('q_b', 'b')
    void transport.ask('q_wait', 'w')
    await flush()
    const snap = await transport.snapshot('q_wait')
    expect(snap?.status).toMatchObject({
      status: 'queued',
      attempt: 1,
      queuePosition: 1,
      queueLength: 1,
      queueLimit: 2,
    })
  })

  it('includes parked approval tools in the status snapshot', async () => {
    const { transport, register } = makeTransport()
    const e = makeGatedEngine('park_a')
    register('park_a', e.engine)
    const gateStatus: AgentStatus = {
      status: 'awaiting_approval',
      tools: [{ type: 'tool_use', id: 'tu_1', name: 'write', input: { file_path: 'a.txt' }, status: 'pending' }],
    }
    e.engine.agentStatus = gateStatus
    const snap = await transport.snapshot('park_a')
    expect(snap?.status.status).toBe('awaiting_approval')
    expect(snap?.status.tools).toEqual([
      { toolUseId: 'tu_1', name: 'write', detail: JSON.stringify({ file_path: 'a.txt' }).slice(0, 200) },
    ])
  })
})
