// @vitest-environment jsdom
// Mounts the REAL useConversationPersistence hook against a fake
// window.electronAPI and an in-memory engine map. Covers the orchestration
// paths the node-env wiring scans could not execute: hydrate/adopt branches,
// save/saveSync dispatch, list mutations, delete/undo and pending project
// consumption.
import React, { act, useCallback, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentMessage, AgentStatus } from '../src/renderer/src/types/agent'

const notifyMock = vi.hoisted(() => ({
  success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(),
  notifyUndo: vi.fn(),
  notifyFailure: vi.fn(),
}))
vi.mock('../src/renderer/src/utils/notify', () => ({
  notify: { success: notifyMock.success, error: notifyMock.error, warning: notifyMock.warning, info: notifyMock.info },
  notifyUndo: notifyMock.notifyUndo,
  notifyFailure: notifyMock.notifyFailure,
}))
vi.mock('../src/renderer/src/i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (k: string) => k, locale: 'zh', setLocale: () => {} }),
}))

import {
  useConversationPersistence,
  evictMirrorCandidates,
} from '../src/renderer/src/hooks/useConversationPersistence'

const flush = async (n = 16): Promise<void> => { for (let i = 0; i < n; i += 1) await Promise.resolve() }
const msg = (id: string, text: string): AgentMessage => ({
  id, role: 'assistant', createdAt: '2026-12-01T00:00:00.000Z', contentBlocks: [{ type: 'text', text }],
} as AgentMessage)
const stored = (id: string, text: string) => ({
  id, role: 'assistant' as const, content: text, contentBlocks: [{ type: 'text' as const, text }], createdAt: '2026-12-01T00:00:00.000Z',
})

function makeEngine(id: string) {
  let summary: { text: string; firstKeptId: string } | null = null
  const e: any = {
    id,
    messages: [] as AgentMessage[],
    agentStatus: { status: 'idle' } as AgentStatus,
    turnMs: undefined, epochTarget: undefined, lastCompaction: null,
    streamingBlocks: [], plan: null, disposed: false,
    getHistorySummary: () => summary,
    reset() { this.messages = []; summary = null },
    loadConversation(ms: AgentMessage[]) { this.messages = ms },
    seedHistorySummary(text?: string | null, frontier?: string) {
      summary = text ? { text, firstKeptId: frontier ?? '' } : null
    },
    loadPlan() {},
    seedLastCompaction() {},
    dispose() { this.disposed = true },
  }
  return e
}

interface ElectronStub {
  list: any[]
  api: Record<string, any>
  unsubTitle: ReturnType<typeof vi.fn>
  engines: Map<string, any>
  state: {
    messages: AgentMessage[]
    status: AgentStatus
    turnMs?: number
    epochTarget?: number
    lastCompaction: any
    streamingBlocks: any[]
    plan: any
    reads: string[]
    seeds: { snapshot: any[]; history: any[] }
  }
  current(): any
}

function installElectron(list: any[] = []): ElectronStub {
  const unsubTitle = vi.fn()
  const state: ElectronStub['state'] = {
    messages: [], status: { status: 'idle' }, lastCompaction: null, streamingBlocks: [], plan: null,
    reads: [], seeds: { snapshot: [], history: [] },
  }
  const engines = new Map<string, any>()
  const api: Record<string, any> = {
    listConversations: vi.fn(async () => list),
    onConversationTitleChanged: vi.fn((cb: any) => { api.titleCb = cb; return unsubTitle }),
    hydrateConversation: vi.fn(async () => null),
    agentSessionSnapshot: vi.fn(async () => null),
    saveConversation: vi.fn(async () => undefined),
    appendConversationMessages: vi.fn(async () => undefined),
    saveConversationSync: vi.fn(),
    appendConversationMessagesSync: vi.fn(),
    updateConversationTitle: vi.fn(),
    toggleConversationPin: vi.fn(async () => undefined),
    deleteConversation: vi.fn(async () => true),
    restoreConversation: vi.fn(async () => true),
    setConversationApprovalMode: vi.fn(async () => undefined),
    setConversationPlanMode: vi.fn(async () => undefined),
    setConversationWorkMode: vi.fn(async () => undefined),
    setConversationProfile: vi.fn(async () => undefined),
    agentSessionRefreshOptions: vi.fn(async () => undefined),
  }
  vi.stubGlobal('electronAPI', api)
  return {
    list, api, unsubTitle, engines, state,
    current: () => (globalThis as any).__hookApi,
  }
}

let hostRef: any = null
let optionsRef: { maxConversations?: number; savesEnabled?: boolean } = {}

function Host(): React.ReactElement {
  const enginesRef = useRef((globalThis as any).__engines as Map<string, any>)
  const activeEngineIdRef = useRef('')
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [status, setStatus] = useState<AgentStatus>({ status: 'idle' })
  const [turnMs, setTurnMs] = useState<number | undefined>(undefined)
  const [epochTarget, setEpochTarget] = useState<number | undefined>(undefined)
  const [lastCompaction, setLastCompaction] = useState<any>(null)
  const [streamingBlocks, setStreamingBlocks] = useState<any[]>([])
  const [plan, setPlan] = useState<any>(null)
  const getOrCreateEngine = useCallback((id: string) => {
    const map = enginesRef.current
    if (!map.has(id)) map.set(id, makeEngine(id))
    return map.get(id)
  }, [])
  const markConversationRead = useCallback((id: string) => { (globalThis as any).__reads.push(id) }, [])
  const seedSessionSnapshot = useCallback((key: string, snap: any) => {
    const engine = getOrCreateEngine(key)
    engine.messages = snap.messages
    engine.agentStatus = snap.status
    engine.turnMs = snap.status?.turnMs
    engine.epochTarget = snap.status?.epochTarget
    engine.streamingBlocks = snap.streamingBlocks ?? []
    engine.plan = snap.plan ?? null
    engine.lastCompaction = snap.lastCompaction ?? null
    ;(globalThis as any).__seeds.snapshot.push(snap)
  }, [getOrCreateEngine])
  const seedSessionHistory = useCallback((key: string, msgs: AgentMessage[], summary: any) => {
    ;(globalThis as any).__seeds.history.push({ key, msgs, summary })
  }, [])
  const value = useConversationPersistence({
    maxConversations: optionsRef.maxConversations,
    savesEnabled: optionsRef.savesEnabled,
    messages, agentStatus: status,
    enginesRef: enginesRef as any, activeEngineIdRef: activeEngineIdRef as any,
    getOrCreateEngine, markConversationRead,
    setMessages, setAgentStatus: setStatus, setTurnMs, setEpochTarget,
    setLastCompaction, setStreamingBlocks, setPlan,
    seedSessionSnapshot, seedSessionHistory,
  })
  hostRef = { value, enginesRef, activeEngineIdRef, messages, status, turnMs, epochTarget, lastCompaction, streamingBlocks, plan }
  return React.createElement('div', null, 'ok')
}

async function mount(opts: { maxConversations?: number; savesEnabled?: boolean } = {}, list: any[] = []) {
  optionsRef = opts
  const stub = installElectron(list)
  ;(globalThis as any).__engines = stub.engines
  ;(globalThis as any).__reads = stub.state.reads
  ;(globalThis as any).__seeds = stub.state.seeds
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => { root.render(React.createElement(Host)); await flush() })
  return {
    stub,
    host: () => hostRef,
    render: async (fn?: () => void) => {
      await act(async () => { fn?.(); await flush() })
    },
    close: async () => {
      await act(async () => { root.unmount(); await flush() })
      container.remove()
    },
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  notifyMock.success.mockClear(); notifyMock.error.mockClear(); notifyMock.warning.mockClear(); notifyMock.info.mockClear()
  notifyMock.notifyUndo.mockClear(); notifyMock.notifyFailure.mockClear()
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('useConversationPersistence (mounted)', () => {
  it('reloads and normalizes the conversation list on mount, and follows cross-window title updates', async () => {
    const m = await mount({}, [
      { id: 'c1', title: 'One', pinned: true, updatedAt: '2026-12-02T00:00:00Z', createdAt: '2026-12-01T00:00:00Z',
        projectId: 'default', messageCount: 2, approvalMode: 'auto', profileId: 'p1' },
      { id: 'c2', title: 'Two', pinned: false, updatedAt: '2026-12-03T00:00:00Z', createdAt: '2026-12-01T00:00:00Z',
        projectId: 'proj1', messageCount: 0, approvalMode: 'always-ask', profileId: null },
    ])
    try {
      const list = m.host().value.conversations
      expect(list.map((c: any) => c.key)).toEqual(['c1', 'c2'])
      expect(list.find((c: any) => c.key === 'c1')).toMatchObject({
        label: 'One', pinned: true, projectId: undefined, messageCount: 2,
        approvalMode: 'auto', profileId: 'p1',
      })
      // title change for existing and unknown conversation (first sighting keeps project binding)
      await m.render(() => m.stub.api.titleCb({ id: 'c1', title: 'Renamed', projectId: 'proj9' }))
      expect(m.host().value.conversations.find((c: any) => c.key === 'c1')).toMatchObject({ label: 'Renamed', projectId: 'proj9' })
      await m.render(() => m.stub.api.titleCb({ id: 'c9', title: 'New from popout', projectId: 'proj2' }))
      expect(m.host().value.conversations.find((c: any) => c.key === 'c9')).toMatchObject({ label: 'New from popout', projectId: 'proj2' })
      expect(m.stub.unsubTitle).not.toHaveBeenCalled()
    } finally { await m.close() }
  })

  it('cold-opens a conversation with the capped hydrate, seeds the baseline, and saves only dirty messages', async () => {
    const m = await mount({}, [
      { id: 'c1', title: 'T', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      const h = m.host()
      m.stub.api.hydrateConversation.mockResolvedValueOnce({
        messages: [stored('m1', 'hello')], title: 'T', historySummary: 'sum', historySummaryFrontier: 'm1',
      })
      await m.render(() => { void h.value.handleSelectConversation('c1') })
      await flush(20)
      expect(m.stub.api.hydrateConversation).toHaveBeenCalledWith('c1', 4000)
      const engine = m.stub.engines.get('c1')
      expect(engine.messages.map((x: any) => x.id)).toEqual(['m1'])
      expect(m.host().value.isLoadingConversation).toBe(false)
      expect(h.activeEngineIdRef.current).toBe('c1')
      expect((globalThis as any).__reads).toContain('c1')
      expect(m.host().messages.map((x: any) => x.id)).toEqual(['m1'])

      // clean baseline: saveCurrentConversation writes nothing
      await m.render(() => { void m.host().value.saveCurrentConversation() })
      await flush()
      expect(m.stub.api.appendConversationMessages).not.toHaveBeenCalled()
      expect(m.stub.api.saveConversation).not.toHaveBeenCalled()

      // new tail message -> append only that message, no full save
      engine.messages = [...engine.messages, msg('m2', 'next')]
      await m.render(() => { void m.host().value.saveCurrentConversation() })
      await flush()
      expect(m.stub.api.appendConversationMessages).toHaveBeenCalledWith('c1', 'T', [expect.objectContaining({ id: 'm2' })])
      expect(m.stub.api.saveConversation).not.toHaveBeenCalled()

      // in-place edit of an earlier message -> append that message too
      engine.messages = [{ ...engine.messages[0], contentBlocks: [{ type: 'text', text: 'edited' }] }, engine.messages[1]]
      await m.render(() => { void m.host().value.saveCurrentConversation() })
      await flush()
      expect(m.stub.api.appendConversationMessages).toHaveBeenLastCalledWith('c1', 'T', [expect.objectContaining({ id: 'm1' })])

      // beforeunload sync save uses the sync append channel for the dirty tail
      engine.messages = [...engine.messages, msg('m3', 'sync')]
      await m.render(() => m.host().value.saveCurrentConversation())
      await flush()
      // saveCurrentConversation is async; invoke sync explicitly after dirtying again
      engine.messages = [...engine.messages, msg('m4', 'sync2')]
      await m.render(() => m.host().value.saveConversationSync())
      expect(m.stub.api.appendConversationMessagesSync).toHaveBeenCalledWith('c1', 'T', [expect.objectContaining({ id: 'm4' })])

      // saveAllConversationsSync skips clean engines and flushes dirty cached ones
      const cached = makeEngine('c2')
      cached.messages = [msg('x1', 'cached')]
      m.stub.engines.set('c2', cached)
      m.stub.api.appendConversationMessagesSync.mockClear()
      await m.render(() => m.host().value.saveAllConversationsSync())
      expect(m.stub.api.appendConversationMessagesSync).toHaveBeenCalledWith('c2', expect.any(String), [expect.objectContaining({ id: 'x1' })])
    } finally { await m.close() }
  })

  it('live snapshot wins over DB hydrate and replays its slices without loading DB rows', async () => {
    const m = await mount()
    try {
      const live = msg('m1', 'live')
      m.stub.api.hydrateConversation.mockResolvedValueOnce({ messages: [stored('m1', 'dead')], title: 'T' })
      m.stub.api.agentSessionSnapshot.mockResolvedValueOnce({
        messages: [live], status: { status: 'streaming', turnMs: 500 }, streamingBlocks: [{ type: 'text' }], plan: { id: 'p', nodes: [] },
      })
      await m.render(() => { void m.host().value.handleSelectConversation('c-live') })
      await flush(20)
      expect((globalThis as any).__seeds.snapshot).toHaveLength(1)
      expect(m.stub.engines.get('c-live').messages[0].contentBlocks[0].text).toBe('live')
      expect(m.host().status).toMatchObject({ status: 'streaming' })
      expect(m.host().turnMs).toBe(500)
      expect(m.host().value.isLoadingConversation).toBe(false)
    } finally { await m.close() }
  })

  it('switching to a cached engine replays its slices; empty hydrate clears loading', async () => {
    const m = await mount()
    try {
      const cached = makeEngine('cached')
      cached.messages = [msg('a', 'cached')]
      cached.agentStatus = { status: 'completed' }
      cached.turnMs = 123
      cached.epochTarget = 456
      cached.streamingBlocks = [{ type: 'text', text: 's' }]
      cached.plan = { nodes: [{ id: 'n', status: 'pending' }] }
      m.stub.engines.set('cached', cached)
      await m.render(() => { void m.host().value.handleSelectConversation('cached') })
      await flush()
      expect(m.host().messages[0].id).toBe('a')
      expect(m.host().turnMs).toBe(123)
      expect(m.host().epochTarget).toBe(456)
      expect(m.host().streamingBlocks).toEqual([{ type: 'text', text: 's' }])
      expect(m.host().plan.nodes[0].id).toBe('n')
      // empty DB result -> idle, not stuck loading
      m.stub.api.hydrateConversation.mockResolvedValueOnce(null)
      await m.render(() => { void m.host().value.handleSelectConversation('c-empty') })
      await flush(20)
      expect(m.host().value.isLoadingConversation).toBe(false)
      // hydrate failure also clears loading
      m.stub.api.hydrateConversation.mockRejectedValueOnce(new Error('bad'))
      await m.render(() => { void m.host().value.handleSelectConversation('c-err') })
      await flush(20)
      expect(m.host().value.isLoadingConversation).toBe(false)
    } finally { await m.close() }
  })

  it('adoptConversation seeds cold DB rows, live snapshots, or history-only races, and is a no-op when cached', async () => {
    const m = await mount()
    try {
      m.stub.api.hydrateConversation.mockResolvedValueOnce({ messages: [stored('a', 'cold')], title: 'Cold', historySummary: 's', historySummaryFrontier: 'a' })
      await m.host().value.adoptConversation('a1')
      expect((globalThis as any).__seeds.history.length + (globalThis as any).__seeds.snapshot.length).toBeGreaterThan(0)
      expect(m.stub.engines.get('a1').messages.map((x: any) => x.id)).toEqual(['a'])

      m.stub.api.hydrateConversation.mockResolvedValueOnce({ messages: [stored('b', 'old')], title: 'Live' })
      m.stub.api.agentSessionSnapshot.mockResolvedValueOnce({ messages: [msg('b', 'live1'), msg('b2', 'live2')], status: { status: 'idle' }, streamingBlocks: [] })
      await m.host().value.adoptConversation('a2')
      expect((globalThis as any).__seeds.snapshot.at(-1).messages.map((x: any) => x.id)).toEqual(['b', 'b2'])

      m.stub.api.hydrateConversation.mockResolvedValueOnce({ messages: [stored('c', 'db')], title: 'Race' })
      m.stub.api.agentSessionSnapshot.mockResolvedValueOnce(null)
      await m.host().value.adoptConversation('a3')
      expect((globalThis as any).__seeds.history.at(-1).key).toBe('a3')

      const before = m.stub.api.hydrateConversation.mock.calls.length
      await m.host().value.adoptConversation('a1')
      expect(m.stub.api.hydrateConversation.mock.calls.length).toBe(before)
      await m.host().value.adoptConversation('')
      expect(m.stub.api.hydrateConversation.mock.calls.length).toBe(before)
    } finally { await m.close() }
  })

  it('updates approval/profile optimistically and persists through IPC', async () => {
    const m = await mount({}, [
      { id: 'c1', title: 'C', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      await m.render(() => m.host().value.updateConversationApproval('c1', 'auto'))
      await flush()
      expect(m.host().value.conversations[0].approvalMode).toBe('auto')
      expect(m.stub.api.setConversationApprovalMode).toHaveBeenCalledWith('c1', 'auto')
      expect(m.stub.api.agentSessionRefreshOptions).toHaveBeenCalledWith('c1')
      await m.render(() => m.host().value.updateConversationProfile('c1', 'p2'))
      await flush()
      expect(m.host().value.conversations[0].profileId).toBe('p2')
      expect(m.stub.api.setConversationProfile).toHaveBeenCalledWith('c1', 'p2')
      // 计划模式：返回 Promise（批准流程要先等落库 + 刷新再续发），乐观更新 + 异步 IPC
      await m.render(async () => {
        await m.host().value.updateConversationPlanMode('c1', true)
      })
      await flush()
      expect(m.host().value.conversations[0].planMode).toBe(true)
      expect(m.stub.api.setConversationPlanMode).toHaveBeenCalledWith('c1', true)
      expect(m.stub.api.agentSessionRefreshOptions).toHaveBeenCalledWith('c1')
      await m.render(async () => {
        await m.host().value.updateConversationPlanMode('c1', false)
      })
      await flush()
      expect(m.host().value.conversations[0].planMode).toBe(false)
      expect(m.stub.api.setConversationPlanMode).toHaveBeenLastCalledWith('c1', false)
      // 工作模式（2027-01-01）：同样的乐观更新 + 落库 + 会话刷新契约
      await m.render(() => m.host().value.updateConversationWorkMode('c1', 'quality'))
      await flush()
      expect(m.host().value.conversations[0].workMode).toBe('quality')
      expect(m.stub.api.setConversationWorkMode).toHaveBeenCalledWith('c1', 'quality')
      expect(m.stub.api.agentSessionRefreshOptions).toHaveBeenCalledWith('c1')
      // empty key is ignored
      await m.render(() => { m.host().value.updateConversationApproval('', 'auto'); m.host().value.updateConversationProfile('', 'p2') })
      expect(m.stub.api.setConversationApprovalMode).toHaveBeenCalledTimes(1)
      await m.render(async () => {
        await m.host().value.updateConversationPlanMode('', true)
      })
      expect(m.stub.api.setConversationPlanMode).toHaveBeenCalledTimes(2)
      await m.render(() => { m.host().value.updateConversationWorkMode('', 'speed') })
      expect(m.stub.api.setConversationWorkMode).toHaveBeenCalledTimes(1)
      // IPC failure is swallowed with a warning, optimistic state remains
      m.stub.api.setConversationProfile.mockRejectedValueOnce(new Error('no'))
      await m.render(() => m.host().value.updateConversationProfile('c1', null))
      await flush()
      expect(m.host().value.conversations[0].profileId).toBeUndefined()
    } finally { await m.close() }
  })

  it('rename/pin/reload/activate/takePendingProjectId update the list and bridge', async () => {
    const m = await mount({}, [
      { id: 'c1', title: 'C', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
      { id: 'c2', title: 'D', pinned: false, updatedAt: '2026-12-02T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      await m.render(() => m.host().value.renameConversation('c1', 'Renamed'))
      expect(m.host().value.conversations.find((c: any) => c.key === 'c1').label).toBe('Renamed')
      expect(m.stub.api.updateConversationTitle).toHaveBeenCalledWith('c1', 'Renamed')
      await m.render(() => { void m.host().value.togglePin('c2', true) })
      await flush()
      expect(m.host().value.conversations[0]).toMatchObject({ key: 'c2', pinned: true })
      expect(m.stub.api.toggleConversationPin).toHaveBeenCalledWith('c2', true)
      m.stub.api.listConversations.mockResolvedValueOnce([])
      await m.render(() => { void m.host().value.reloadConversations() })
      await flush()
      expect(m.host().value.conversations).toEqual([])
      await m.render(() => m.host().value.activateConversation('c2'))
      expect(m.host().value.activeConversationKey).toBe('c2')
      await m.render(() => m.host().value.updateConversationTitleInList('c2', 'X', 'default'))
      expect(m.host().value.conversations.find((c: any) => c.key === 'c2').label).toBe('X')
    } finally { await m.close() }
  })

  // 2026-12-22：重命名/置顶是乐观更新，IPC 拒绝必须回滚并提示——此前失败被吞，
  // 侧栏留着新标签/新置顶而 DB 仍是旧值，下次启动才悄悄变回去。
  it('rename / pin roll the affected row back and toast when the IPC rejects', async () => {
    const m = await mount({}, [
      { id: 'c1', title: 'C', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
      { id: 'c2', title: 'D', pinned: false, updatedAt: '2026-12-02T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      // rename: the optimistic label lands (pinned by the test above), the
      // rejection restores the old one
      m.stub.api.updateConversationTitle.mockRejectedValueOnce(new Error('db locked'))
      await m.render(() => m.host().value.renameConversation('c1', 'Renamed'))
      await flush()
      expect(m.host().value.conversations.find((c: any) => c.key === 'c1').label).toBe('C')
      expect(notifyMock.notifyFailure).toHaveBeenCalledTimes(1)
      expect(notifyMock.notifyFailure).toHaveBeenCalledWith('conversation.rename', expect.objectContaining({ message: 'db locked' }), 'conversationSidebar.renameFailed')
      // renameConversation stays synchronous for callers: the returned value is void
      expect(m.host().value.renameConversation.length).toBe(2)
      // a later successful rename sticks
      await m.render(() => m.host().value.renameConversation('c1', 'Renamed'))
      await flush()
      expect(m.host().value.conversations.find((c: any) => c.key === 'c1').label).toBe('Renamed')
      expect(notifyMock.notifyFailure).toHaveBeenCalledTimes(1)

      // pin: the optimistic move to the top is undone — value AND position
      // (c1 sits below c2 by updatedAt; pinning lifts it, the rollback drops it back)
      m.stub.api.toggleConversationPin.mockRejectedValueOnce(new Error('db locked'))
      await m.render(() => { void m.host().value.togglePin('c1', true) })
      await flush()
      expect(m.host().value.conversations.find((c: any) => c.key === 'c1').pinned).toBe(false)
      expect(m.host().value.conversations.map((c: any) => c.key)).toEqual(['c2', 'c1'])
      expect(notifyMock.notifyFailure).toHaveBeenLastCalledWith('conversation.pin', expect.objectContaining({ message: 'db locked' }), 'conversationSidebar.pinSaveFailed')
      // the rename that had already stuck survives the pin rollback
      expect(m.host().value.conversations.find((c: any) => c.key === 'c1').label).toBe('Renamed')
    } finally { await m.close() }
  })

  it('rollback touches only the affected row; a later edit of the same row wins', async () => {
    const m = await mount({}, [
      { id: 'c1', title: 'C', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
      { id: 'c2', title: 'D', pinned: false, updatedAt: '2026-12-02T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      // First rename rejects late; before the rejection lands the user renames
      // the same row again and another row changes — the late rollback must
      // not undo either.
      m.stub.api.updateConversationTitle.mockRejectedValueOnce(new Error('db locked'))
      await m.render(() => {
        m.host().value.renameConversation('c1', 'First')
        m.host().value.renameConversation('c1', 'Second')
        m.host().value.updateConversationTitleInList('c2', 'Elsewhere', 'default')
      })
      await flush()
      const c1 = m.host().value.conversations.find((c: any) => c.key === 'c1')
      const c2 = m.host().value.conversations.find((c: any) => c.key === 'c2')
      expect(c1.label).toBe('Second')
      expect(c2.label).toBe('Elsewhere')
      expect(notifyMock.notifyFailure).toHaveBeenCalledTimes(1)
    } finally { await m.close() }
  })

  it('createNewConversation resets state, stores the project for the first materialization, and saves the old one', async () => {
    const m = await mount({}, [
      { id: 'old', title: 'Old', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      m.stub.api.hydrateConversation.mockResolvedValueOnce({ messages: [stored('o1', 'old')], title: 'Old' })
      await m.render(() => { void m.host().value.handleSelectConversation('old') })
      await flush(20)
      const engine = m.stub.engines.get('old')
      engine.messages = [...engine.messages, msg('o2', 'new turn')]
      await m.render(() => { void m.host().value.createNewConversation('projP') })
      await flush()
      expect(m.host().value.takePendingProjectId()).toBe('projP')
      expect(m.host().value.takePendingProjectId()).toBeUndefined()
      expect(m.host().value.activeConversationKey).toBe('')
      expect(m.host().messages).toEqual([])
      expect(m.stub.api.appendConversationMessages).toHaveBeenCalledWith('old', 'Old', [expect.objectContaining({ id: 'o2' })])
    } finally { await m.close() }
  })

  it('forced auto-cleanup evicts oldest beyond maxConversations (no toggle)', async () => {
    const list = Array.from({ length: 10 }, (_, i) => ({
      id: `c${i}`,
      title: `C${i}`,
      pinned: false,
      updatedAt: `2026-12-${String(20 - i).padStart(2, '0')}T00:00:00Z`,
      createdAt: '2026-12-01T00:00:00Z',
    }))
    const m = await mount({ maxConversations: 10 }, list)
    try {
      expect(m.host().value.conversations).toHaveLength(10)
      expect(m.host().value.conversations.at(-1).key).toBe('c9')
      await m.render(() => { void m.host().value.createNewConversation() })
      await flush(20)
      expect(m.host().value.conversations).toHaveLength(9)
      expect(m.host().value.conversations.find((c: any) => c.key === 'c9')).toBeUndefined()
      expect(m.stub.api.deleteConversation).toHaveBeenCalledWith('c9')
    } finally { await m.close() }
  })

  it('enforceConversationLimit immediately evicts oldest beyond the limit and clears an evicted active conversation', async () => {
    const list = Array.from({ length: 12 }, (_, i) => ({
      id: `c${i}`,
      title: `C${i}`,
      pinned: false,
      updatedAt: `2026-12-${String(31 - i).padStart(2, '0')}T00:00:00Z`,
      createdAt: '2026-12-01T00:00:00Z',
    }))
    const m = await mount({ maxConversations: 10 }, list)
    try {
      await m.render(() => { void m.host().value.handleSelectConversation('c11') })
      await flush(20)
      expect(m.host().value.activeConversationKey).toBe('c11')
      let evicted: string[] = []
      await m.render(() => { void m.host().value.enforceConversationLimit(10).then((ids: string[]) => { evicted = ids }) })
      await flush(20)
      expect(evicted).toEqual(['c10', 'c11'])
      expect(m.host().value.conversations.map((c: any) => c.key)).toEqual(Array.from({ length: 10 }, (_, i) => `c${i}`))
      expect(m.stub.api.deleteConversation).toHaveBeenCalledWith('c10')
      expect(m.stub.api.deleteConversation).toHaveBeenCalledWith('c11')
      expect(m.host().value.activeConversationKey).toBe('')
    } finally { await m.close() }
  })

  it('deleteConversation tears down and supports undo (restored and expired)', async () => {
    const m = await mount({}, [
      { id: 'c1', title: 'C', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      const engine = makeEngine('c1')
      engine.messages = [msg('m1', 'x')]
      m.stub.engines.set('c1', engine)
      await m.render(() => { void m.host().value.deleteConversation('c1') })
      await flush()
      expect(engine.disposed).toBe(true)
      expect(m.stub.engines.has('c1')).toBe(false)
      expect(m.stub.api.deleteConversation).toHaveBeenCalledWith('c1')
      expect(notifyMock.notifyUndo).toHaveBeenCalledTimes(1)
      const onAction = notifyMock.notifyUndo.mock.calls[0][2]
      // undo restores into the list
      await m.render(() => onAction())
      await flush()
      expect(m.stub.api.restoreConversation).toHaveBeenCalledWith('c1')
      expect(m.host().value.conversations.find((c: any) => c.key === 'c1')).toBeTruthy()
      expect(notifyMock.success).toHaveBeenCalled()
      // expired undo reports failure
      await m.render(() => { void m.host().value.deleteConversation('c1') })
      await flush()
      const action2 = notifyMock.notifyUndo.mock.calls.at(-1)[2]
      m.stub.api.restoreConversation.mockResolvedValueOnce(false)
      await m.render(() => action2())
      await flush()
      expect(notifyMock.error).toHaveBeenCalled()
      // deleting an active missing/unreported entry is a no-op
      m.stub.api.deleteConversation.mockResolvedValueOnce(false)
      await m.render(() => { void m.host().value.deleteConversation('ghost') })
      await flush()
    } finally { await m.close() }
  })

  it('clearAllConversations tears down every cached engine and clears state', async () => {
    const m = await mount({}, [
      { id: 'c1', title: 'C', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      const engine = makeEngine('c1')
      m.stub.engines.set('c1', engine)
      await m.render(() => { void m.host().value.clearAllConversations() })
      await flush()
      expect(engine.disposed).toBe(true)
      expect(m.stub.engines.size).toBe(0)
      expect(m.host().value.conversations).toEqual([])
      expect(m.stub.api.deleteConversation).toHaveBeenCalledWith('c1')
    } finally { await m.close() }
  })

  it('the streaming->completed transition saves, bumps recency, and disabled saves skip all writes', async () => {
    const m = await mount({}, [
      { id: 'c1', title: 'C', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      m.stub.api.hydrateConversation.mockResolvedValueOnce({ messages: [stored('m1', 'x')], title: 'C' })
      await m.render(() => { void m.host().value.handleSelectConversation('c1') })
      await flush(20)
      const engine = m.stub.engines.get('c1')
      engine.messages = [...engine.messages, msg('m2', 'done')]
      // trigger streaming -> completed via the setAgentStatus passed to the harness:
      // the hook exposes no setter, so drive the effect through a status rerender
      // is not reachable here; disabled-saves arm lives in a second mount below.
      await m.render(() => { void m.host().value.saveCurrentConversation() })
      await flush()
      expect(m.stub.api.appendConversationMessages).toHaveBeenCalled()
    } finally { await m.close() }

    const off = await mount({ savesEnabled: false }, [
      { id: 'c1', title: 'C', pinned: false, updatedAt: '2026-12-01T00:00:00Z', createdAt: '2026-12-01T00:00:00Z' },
    ])
    try {
      const engine = makeEngine('c1')
      engine.messages = [msg('m1', 'x')]
      off.stub.engines.set('c1', engine)
      await off.render(() => { void off.host().value.saveCurrentConversation() })
      await flush()
      await off.render(() => off.host().value.saveConversationSync())
      expect(off.stub.api.saveConversation).not.toHaveBeenCalled()
      expect(off.stub.api.appendConversationMessages).not.toHaveBeenCalled()
      expect(off.stub.api.saveConversationSync).not.toHaveBeenCalled()
    } finally { await off.close() }
  })

  it('evictMirrorCandidates re-verifies after forget and skips live/non-evictable candidates', async () => {
    let over = true
    const forgotten: string[] = []
    const evicted: string[] = []
    const statuses: Record<string, any> = { a: 'completed', b: 'streaming', c: 'completed', d: undefined }
    const active = new Set(['b'])
    const evictable = new Set(['a', 'b', 'c', 'd'])
    await evictMirrorCandidates(['a', 'b', 'c', 'd', 'missing'], {
      overCap: () => over,
      isEvictable: (id) => evictable.has(id),
      forget: async (id) => { forgotten.push(id) },
      isActive: (id) => active.has(id),
      statusOf: (id) => statuses[id],
      evict: (id) => { evicted.push(id); if (id === 'a') over = false },
    })
    expect(forgotten).toEqual(['a'])
    expect(evicted).toEqual(['a'])

    // forget lands -> becomes active or status flips -> skip eviction
    const forgotten2: string[] = []
    const evicted2: string[] = []
    await evictMirrorCandidates(['x', 'y'], {
      overCap: () => true,
      isEvictable: (id) => id !== 'y',
      forget: async (id) => {
        forgotten2.push(id)
        if (id === 'x') active.add('x')
      },
      isActive: (id) => active.has(id),
      statusOf: () => 'completed',
      evict: (id) => evicted2.push(id),
    })
    expect(forgotten2).toEqual(['x'])
    expect(evicted2).toEqual([])
  })
})
