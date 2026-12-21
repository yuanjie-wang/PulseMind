// @vitest-environment jsdom
// Mounts the REAL useChatController with its three heavy collaborators
// (managers / engine / persistence) mocked at the hook boundary. The point is
// the orchestration layer itself: slash commands, bail reasons, mention
// resolution, conversation materialization, popout adoption, staging, steering
// and fork — the paths the 0–3% coverage report called out.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentMessage } from '../src/renderer/src/types/agent'

const H = vi.hoisted(() => ({
  message: {
    warning: vi.fn(), error: vi.fn(), success: vi.fn(), info: vi.fn(),
  },
  managers: {} as any,
  engine: null as any,
  persistence: null as any,
  titleExecute: vi.fn(async () => null as any),
  extractRoutine: vi.fn(async () => null as any),
}))

vi.mock('antd', () => ({ App: { useApp: () => ({ message: H.message }) } }))
vi.mock('../src/renderer/src/i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (k: string) => k, locale: 'zh' }),
}))
vi.mock('../src/renderer/src/hooks/useChatManagers', () => ({
  useChatManagers: () => H.managers,
}))
vi.mock('../src/renderer/src/hooks/useConversationEngine', () => ({
  useConversationEngine: (opts: any) => {
    ;(H as any).engineOptions = opts
    return H.engine
  },
}))
vi.mock('../src/renderer/src/hooks/useConversationPersistence', () => ({
  useConversationPersistence: () => H.persistence,
}))
vi.mock('../src/renderer/src/agent/one-shot-agent', () => ({
  TitleAgent: class { execute = H.titleExecute },
}))
vi.mock('../src/renderer/src/components/routine/routine-extract', () => ({
  extractRoutineFromConversation: H.extractRoutine,
}))

import { useChatController } from '../src/renderer/src/hooks/useChatController'
import { useNewTaskStore } from '../src/renderer/src/stores/newTaskStore'
import { usePendingApprovalStore } from '../src/renderer/src/stores/pendingApprovalStore'
import { usePendingProfileStore } from '../src/renderer/src/stores/pendingProfileStore'
import { useWorkbenchStore } from '../src/renderer/src/stores/workbenchStore'

const flush = async (n = 20): Promise<void> => { for (let i = 0; i < n; i += 1) await Promise.resolve() }

const msg = (id: string, role: AgentMessage['role'], text: string): AgentMessage => ({
  id, role, createdAt: '2026-12-01T00:00:00.000Z', contentBlocks: [{ type: 'text', text }],
} as AgentMessage)

interface Harness {
  controller: any
  engine: any
  handle: any
  persistence: any
  render: () => Promise<void>
  close: () => Promise<void>
}

let hostRef: any = null
let optionsRef: any = null

function Host(): React.ReactElement {
  hostRef = useChatController(optionsRef)
  return React.createElement('div')
}

function makeHarness(overrides: { apiKey?: string | null; savesEnabled?: boolean; maxConversations?: number; lastUsedApprovalMode?: string; lastUsedProfileId?: string } = {}): {
  engine: any
  handle: any
  persistence: any
  options: any
  api: Record<string, any>
} {
  const handle: any = {
    messages: [] as AgentMessage[],
    compactNow: vi.fn(async () => null),
    setTurnImages: vi.fn(),
    setTurnAllowsOverInputCap: vi.fn(),
    setTurnCommandInvocation: vi.fn(),
    startSummonedLoop: vi.fn(),
    startLoop: vi.fn(),
  }
  const conversations: any[] = []
  const engines = new Map<string, any>()
  const engine: any = {
    messages: handle.messages,
    agentStatus: { status: 'idle' },
    lastCompaction: null,
    epochTarget: undefined,
    turnMs: undefined,
    pendingAsks: {},
    streamingBlocks: [],
    plan: null,
    enginesRef: { current: engines },
    activeEngineIdRef: { current: '' },
    getOrCreateEngine: vi.fn((id: string) => { engines.set(id, handle); return handle }),
    activateEngine: vi.fn((id: string) => { engine.activeEngineIdRef.current = id }),
    getWorkspaceDir: vi.fn(() => '/ws'),
    getWorkspaceDangling: vi.fn(() => null),
    applyWorkspaceChange: vi.fn(),
    cancelLoop: vi.fn(),
    approveTool: vi.fn(),
    rejectTool: vi.fn(),
    killTool: vi.fn(),
    promoteToolToBackground: vi.fn(),
    respondToTool: vi.fn(),
    clearError: vi.fn(),
    retryLast: vi.fn(),
    extendLoop: vi.fn(),
    seedSessionSnapshot: vi.fn(),
    seedSessionHistory: vi.fn(),
    stopExecution: vi.fn(),
    resumeExecution: vi.fn(),
    markConversationRead: vi.fn(),
    steer: vi.fn(async () => ({ ok: true, buffered: false })),
  }
  const persistence: any = {
    conversations,
    activeConversationKey: '',
    isLoadingConversation: false,
    convIdRef: { current: '' },
    createNewConversation: vi.fn(async () => {
      persistence.activeConversationKey = ''
      persistence.convIdRef.current = ''
    }),
    reloadConversations: vi.fn(async () => {}),
    deleteConversation: vi.fn(async () => {}),
    clearAllConversations: vi.fn(async () => {}),
    renameConversation: vi.fn(),
    handleSelectConversation: vi.fn(async () => {}),
    saveCurrentConversation: vi.fn(async () => {}),
    saveConversationSync: vi.fn(),
    saveAllConversationsSync: vi.fn(),
    adoptConversation: vi.fn(async () => {}),
    activateConversation: vi.fn((id: string) => {
      persistence.activeConversationKey = id
      persistence.convIdRef.current = id
    }),
    togglePin: vi.fn(),
    bumpConversation: vi.fn(),
    updateConversationExpert: vi.fn(),
    updateConversationApproval: vi.fn(),
    updateConversationProfile: vi.fn(),
    addConversation: vi.fn((item: any) => { persistence.conversations.push(item) }),
    takePendingProjectId: vi.fn(() => undefined),
    updateConversationTitleInList: vi.fn(),
    setActiveConversationKey: vi.fn(),
  }
  const api: Record<string, any> = {
    expertList: vi.fn(async () => []),
    knowledgeListBases: vi.fn(async () => []),
    touchConversation: vi.fn(async () => true),
    setConversationProject: vi.fn(async () => {}),
    setConversationWorkspaceDir: vi.fn(async () => {}),
    listChatCommands: vi.fn(async () => []),
    updateConversationTitle: vi.fn(),
    forkConversation: vi.fn(async () => null),
    agentSessionDeliverBackground: vi.fn(async () => 'delivered'),
    agentSessionNotifyBackgroundComplete: vi.fn(async () => {}),
    agentSessionEngineCall: vi.fn(async () => {}),
  }
  vi.stubGlobal('electronAPI', api)
  const options: any = {
    apiKey: overrides.apiKey === undefined ? 'sk-test' : overrides.apiKey,
    baseURL: 'https://api.example.test',
    model: 'test-model',
    maxTokens: 4096,
    adapter: {} as any,
    myName: 'me',
    soul: '',
    yourName: 'assistant',
    savesEnabled: overrides.savesEnabled,
    maxConversations: overrides.maxConversations,
    lastUsedApprovalMode: overrides.lastUsedApprovalMode,
    lastUsedProfileId: overrides.lastUsedProfileId,
  }
  H.managers = {
    skills: [],
    tools: [],
    toggleTool: vi.fn(), toggleSkill: vi.fn(), importSkill: vi.fn(),
    deleteImportedSkill: vi.fn(), refreshSkillsFromDisk: vi.fn(), refreshSkills: vi.fn(),
    importError: null, memoryManager: {}, knowledgeManager: {},
    platformInfo: null,
  }
  H.engine = engine
  H.persistence = persistence
  H.titleExecute.mockResolvedValue(null)
  return { engine, handle, persistence, options, api }
}

async function mount(overrides: Parameters<typeof makeHarness>[0] = {}): Promise<Harness> {
  const made = makeHarness(overrides)
  optionsRef = made.options
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => { root.render(React.createElement(Host)); await flush() })
  return {
    get controller() { return hostRef },
    ...made,
    render: async () => { await act(async () => { root.render(React.createElement(Host)); await flush() }) },
    close: async () => { await act(async () => { root.unmount(); await flush() }); container.remove() },
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  for (const fn of Object.values(H.message)) (fn as any).mockClear()
  H.titleExecute.mockClear()
  H.extractRoutine.mockReset()
  useNewTaskStore.setState({ mode: 'chat', projectId: null, worktreeDir: null, worktreeStartSeq: 0, shake: { target: null, seq: 0, at: 0 } })
  usePendingApprovalStore.getState().clearMode()
  usePendingProfileStore.getState().clearProfileId()
  useWorkbenchStore.setState({ primaryByConversation: {}, openByConversation: {}, activeTabByConversation: {} } as any)
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('useChatController — send gating & slash commands', () => {
  it('bails with no_api_key before touching commands or the engine', async () => {
    const m = await mount({ apiKey: null })
    try {
      const res = await m.controller.handleRequest('hello')
      expect(res).toEqual({ ok: false, reasonCode: 'no_api_key' })
      expect(m.handle.startLoop).not.toHaveBeenCalled()
      expect(window.electronAPI.expertList).not.toHaveBeenCalled()
    } finally { await m.close() }
  })
})


describe('useChatController — /compact', () => {
  it('refuses /compact without an open conversation and while a turn is busy', async () => {
    const m = await mount()
    try {
      const none = await m.controller.handleRequest('/compact')
      expect(none).toEqual({ ok: false, reasonCode: 'no_conversation' })
      expect(H.message.warning).toHaveBeenCalledWith('chatView.compaction.noConversation')

      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.engine.agentStatus = { status: 'streaming' }
      const busy = await m.controller.handleRequest('/compact focus')
      expect(busy).toEqual({ ok: false, reasonCode: 'busy' })
      expect(H.message.warning).toHaveBeenCalledWith('chatView.compaction.busy')
      expect(m.handle.compactNow).not.toHaveBeenCalled()
    } finally { await m.close() }
  })

  it('runs /compact, reports the freed tokens, and keeps failures honest', async () => {
    const m = await mount()
    try {
      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.handle.compactNow.mockResolvedValueOnce({ tokensBefore: 5000, tokensAfter: 1200, droppedMessages: 4 })
      expect(await m.controller.handleRequest('/compact keep decisions')).toEqual({ ok: true })
      expect(m.handle.compactNow).toHaveBeenCalledWith('keep decisions')
      expect(H.message.success).toHaveBeenCalledWith('chatView.compaction.done')
      expect(m.handle.startLoop).not.toHaveBeenCalled()

      m.handle.compactNow.mockResolvedValueOnce(null)
      expect(await m.controller.handleRequest('/compact')).toEqual({ ok: true })
      expect(H.message.info).toHaveBeenCalledWith('chatView.compaction.nothing')

      m.handle.compactNow.mockRejectedValueOnce(new Error('engine down'))
      expect(await m.controller.handleRequest('/compact')).toEqual({ ok: true })
      expect(H.message.error).toHaveBeenCalledWith('chatView.compaction.failed')
      expect(m.handle.startLoop).not.toHaveBeenCalled()
    } finally { await m.close() }
  })
})

describe('useChatController — /new', () => {
  it('refuses /new in secondary windows but never blocks it at the cleanup limit (eviction always runs)', async () => {
    const secondary = await mount({ savesEnabled: false })
    try {
      const res = await secondary.controller.handleRequest('/new')
      expect(res).toEqual({ ok: true })
      expect(H.message.warning).toHaveBeenCalledWith('chatView.command.newUnavailable')
      expect(secondary.persistence.createNewConversation).not.toHaveBeenCalled()
    } finally { await secondary.close() }

    H.message.warning.mockClear()
    const m = await mount()
    try {
      m.persistence.conversations = Array.from({ length: 500 }, (_, i) => ({ key: `c${i}`, label: `C${i}` }))
      const res = await m.controller.handleRequest('/new')
      expect(res).toEqual({ ok: true })
      expect(H.message.warning).not.toHaveBeenCalled()
      expect(m.persistence.createNewConversation).toHaveBeenCalled()
    } finally { await m.close() }
  })

  it('opens a new task of the same kind and sends trailing text as its first message', async () => {
    const m = await mount()
    try {
      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.persistence.conversations = [{ key: 'c1', label: 'Browser task', projectId: undefined }]
      useWorkbenchStore.getState().setConversationPrimary('c1', 'browser')

      const bare = await m.controller.handleRequest('/new')
      expect(bare).toEqual({ ok: true })
      expect(m.persistence.createNewConversation).toHaveBeenCalled()
      expect(useNewTaskStore.getState().mode).toBe('browser')
      expect(useNewTaskStore.getState().projectId).toBeNull()
      expect(m.handle.startLoop).not.toHaveBeenCalled()

      // trailing text: createNewConversation clears active; the /new turn
      // materializes a fresh conversation and starts the loop.
      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.persistence.createNewConversation.mockClear()
      const withText = await m.controller.handleRequest('/new hello world')
      expect(withText).toEqual({ ok: true })
      expect(m.persistence.createNewConversation).toHaveBeenCalled()
      expect(m.persistence.addConversation).toHaveBeenCalled()
      expect(m.handle.startLoop).toHaveBeenCalledWith('hello world', null, [])
    } finally { await m.close() }
  })
})

describe('useChatController — commands, mentions and materialization', () => {
  it('rewrites /init into the init turn and expands custom prompt commands', async () => {
    const m = await mount()
    try {
      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.persistence.conversations = [{ key: 'c1', label: 'Existing' }]
      m.engine.activeEngineIdRef.current = 'c1'

      expect(await m.controller.handleRequest('/init focus tests')).toEqual({ ok: true })
      expect(m.handle.startLoop).toHaveBeenCalledWith(expect.stringContaining('focus tests'), null, [])
      expect(m.handle.setTurnAllowsOverInputCap).not.toHaveBeenCalled()
      expect(m.handle.setTurnCommandInvocation).toHaveBeenLastCalledWith('/init focus tests')

      m.api.listChatCommands.mockResolvedValueOnce([
        { name: 'tpl', scope: 'user', kind: 'prompt', template: 'Do $ARGUMENTS now' },
      ])
      m.handle.startLoop.mockClear()
      m.handle.setTurnCommandInvocation.mockClear()
      expect(await m.controller.handleRequest('/tpl alpha beta')).toEqual({ ok: true })
      expect(m.handle.startLoop).toHaveBeenCalledWith('Do alpha beta now', null, [])
      expect(m.handle.setTurnAllowsOverInputCap).toHaveBeenCalledWith(true)
      expect(m.handle.setTurnCommandInvocation).toHaveBeenCalledWith('/tpl alpha beta')
    } finally { await m.close() }
  })

  it('resolves @experts and $skills, refusing bare mentions without a task', async () => {
    const m = await mount()
    try {
      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.persistence.conversations = [{ key: 'c1', label: 'Existing' }]
      m.engine.activeEngineIdRef.current = 'c1'
      m.api.expertList.mockResolvedValue([{ id: 'e1', name: 'Writer', enabled: true }])
      H.managers.skills = [{ enabled: true, definition: { name: 'office' } }]

      expect(await m.controller.handleRequest('@Writer')).toEqual({ ok: false, reasonCode: 'summon_without_task' })
      expect(H.message.warning).toHaveBeenCalledWith('chatView.expert.needTaskWithSummon')

      expect(await m.controller.handleRequest('@Writer write it')).toEqual({ ok: true })
      expect(m.handle.startSummonedLoop).toHaveBeenCalledWith(
        '@Writer write it', [{ id: 'e1', name: 'Writer' }], null, [],
      )
      expect(m.handle.startLoop).not.toHaveBeenCalled()

      expect(await m.controller.handleRequest('$office')).toEqual({ ok: false, reasonCode: 'skill_without_task' })
      expect(H.message.warning).toHaveBeenCalledWith('chatView.skill.needTask')

      m.handle.startLoop.mockClear()
      expect(await m.controller.handleRequest('$office build slides')).toEqual({ ok: true })
      expect(m.handle.startLoop).toHaveBeenCalledWith('$office build slides', null, ['office'])
    } finally { await m.close() }
  })

  it('scopes an @knowledge-base mention and strips its token from the turn text', async () => {
    const m = await mount()
    try {
      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.persistence.conversations = [{ key: 'c1', label: 'Existing' }]
      m.engine.activeEngineIdRef.current = 'c1'
      m.api.knowledgeListBases.mockResolvedValueOnce([{ id: 'kb1', name: 'Docs' }])

      expect(await m.controller.handleRequest('read @Docs summary')).toEqual({ ok: true })
      expect(m.handle.startLoop).toHaveBeenCalledWith('read summary', { id: 'kb1', name: 'Docs' }, [])
    } finally { await m.close() }
  })

  it('refuses a project-mode first send with no project picked', async () => {
    const m = await mount()
    try {
      useNewTaskStore.getState().setMode('project')
      useNewTaskStore.getState().setProjectId(null)
      expect(await m.controller.handleRequest('hello world')).toEqual({ ok: false, reasonCode: 'no_project_selected' })
      expect(H.message.warning).toHaveBeenCalledWith('welcome.selectProjectFirst')
      expect(m.persistence.addConversation).not.toHaveBeenCalled()
    } finally { await m.close() }
  })

  it('materializes a chat conversation, applies pending approval/profile/worktree pins, and starts the loop', async () => {
    const m = await mount()
    try {
      usePendingApprovalStore.getState().setMode('auto')
      usePendingProfileStore.getState().setProfileId('p1')
      useNewTaskStore.getState().setWorktreeDir('/repo/.worktrees/w1')

      expect(await m.controller.handleRequest('hello world')).toEqual({ ok: true })
      const added = m.persistence.addConversation.mock.calls[0]
      expect(added[0]).toMatchObject({ label: '新对话', projectId: undefined })
      const convId = added[0].key
      expect(convId).toMatch(/^conv_\d{14}$/)
      expect(m.api.setConversationWorkspaceDir).toHaveBeenCalledWith(convId, '/repo/.worktrees/w1')
      expect(useNewTaskStore.getState().worktreeDir).toBeNull()
      expect(m.persistence.updateConversationApproval).toHaveBeenCalledWith(convId, 'auto')
      expect(m.persistence.updateConversationProfile).toHaveBeenCalledWith(convId, 'p1')
      expect(m.engine.activateEngine).toHaveBeenCalledWith(convId)
      expect(m.persistence.activateConversation).toHaveBeenCalledWith(convId)
      expect(m.persistence.updateConversationTitleInList).toHaveBeenCalledWith(convId, 'hello world')
      expect(m.api.updateConversationTitle).toHaveBeenCalledWith(convId, 'hello world')
      expect(m.handle.startLoop).toHaveBeenCalledWith('hello world', null, [])
    } finally { await m.close() }
  })

  it('materializes project and browser tasks with the right bindings', async () => {
    const project = await mount()
    try {
      useNewTaskStore.getState().setMode('project')
      useNewTaskStore.getState().setProjectId('p1')
      project.persistence.takePendingProjectId.mockReturnValueOnce('p-pending')
      expect(await project.controller.handleRequest('hello world')).toEqual({ ok: true })
      const convId = project.persistence.addConversation.mock.calls[0][0].key
      expect(project.persistence.addConversation.mock.calls[0][0].projectId).toBe('p-pending')
      expect(project.api.setConversationProject).toHaveBeenCalledWith(convId, 'p-pending')
    } finally { await project.close() }

    const browser = await mount()
    try {
      useNewTaskStore.getState().setMode('browser')
      expect(await browser.controller.handleRequest('hello world')).toEqual({ ok: true })
      const convId = browser.persistence.addConversation.mock.calls[0][0].key
      const wb = useWorkbenchStore.getState()
      expect(wb.primaryByConversation[convId]).toBe('browser')
      expect(wb.openByConversation[convId]).toBe(true)
      expect(wb.activeTabByConversation[convId]).toBe('chat')
      expect(browser.handle.startLoop).toHaveBeenCalledWith('hello world', null, [])
    } finally { await browser.close() }
  })

  it('sends into an existing conversation, bumps it, and refines the title once on completion', async () => {
    const m = await mount()
    try {
      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.persistence.conversations = [{ key: 'c1', label: 'Existing' }]
      m.engine.activeEngineIdRef.current = 'c1'
      m.handle.messages = [msg('u1', 'user', 'one'), msg('u2', 'user', 'two')]
      m.engine.messages = m.handle.messages

      expect(await m.controller.handleRequest('third message')).toEqual({ ok: true })
      expect(m.api.touchConversation).toHaveBeenCalledWith('c1')
      expect(m.persistence.bumpConversation).toHaveBeenCalledWith('c1')
      expect(m.persistence.addConversation).not.toHaveBeenCalled()
      expect(m.handle.startLoop).toHaveBeenCalledWith('third message', null, [])

      // completion edge — the 3rd-user-message latch triggers a refine
      H.titleExecute.mockResolvedValueOnce('Refined title')
      m.engine.messages = [...m.handle.messages, msg('u3', 'user', 'third message'), msg('a1', 'assistant', 'done')]
      m.handle.messages = m.engine.messages
      m.engine.agentStatus = { status: 'completed' }
      await m.render()
      await flush()
      expect(H.titleExecute).toHaveBeenCalled()
      expect(m.persistence.updateConversationTitleInList).toHaveBeenCalledWith('c1', 'Refined title')
    } finally { await m.close() }
  })

  it('passes image attachments to the engine on send and steer', async () => {
    const m = await mount()
    try {
      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.persistence.conversations = [{ key: 'c1', label: 'Existing' }]
      m.engine.activeEngineIdRef.current = 'c1'
      expect(await m.controller.handleRequest('look', ['/tmp/a.png', '/tmp/b.jpg'])).toEqual({ ok: true })
      expect(m.handle.setTurnImages).toHaveBeenCalledWith([
        { type: 'image', path: '/tmp/a.png', mediaType: 'image/png' },
        { type: 'image', path: '/tmp/b.jpg', mediaType: 'image/jpeg' },
      ])

      m.engine.steer.mockResolvedValueOnce({ ok: true, buffered: true })
      expect(await m.controller.steer('change course', ['/tmp/a.png'])).toEqual({ ok: true, buffered: true })
      expect(m.engine.steer).toHaveBeenCalledWith('change course', [
        { type: 'image', path: '/tmp/a.png', mediaType: 'image/png' },
      ])
      expect(H.message.info).toHaveBeenCalledWith('chatView.sender.steerQueued')

      H.message.info.mockClear()
      m.engine.steer.mockResolvedValueOnce({ ok: true, buffered: false })
      expect(await m.controller.steer('now')).toEqual({ ok: true, buffered: false })
      expect(H.message.info).not.toHaveBeenCalled()
    } finally { await m.close() }
  })
})

describe('useChatController — containers, adoption, staging and fork', () => {
  it('creates a browser task container and activates both engine and persistence halves', async () => {
    const m = await mount()
    try {
      const convId = m.controller.createBrowserTask('https://example.com')
      expect(convId).toMatch(/^conv_\d{14}$/)
      expect(m.persistence.addConversation).toHaveBeenCalledWith(
        expect.objectContaining({ key: convId, label: 'example.com' }), 'prepend',
      )
      const wb = useWorkbenchStore.getState()
      expect(wb.primaryByConversation[convId]).toBe('browser')
      expect(wb.openByConversation[convId]).toBe(true)
      expect(wb.activeTabByConversation[convId]).toBe('chat')
      expect(m.engine.activateEngine).toHaveBeenCalledWith(convId)
      expect(m.persistence.activateConversation).toHaveBeenCalledWith(convId)
    } finally { await m.close() }
  })

  it('adopts a handoff only after the mirror is seeded (adoption before activation)', async () => {
    const m = await mount()
    try {
      const order: string[] = []
      m.persistence.adoptConversation.mockImplementation(async () => { order.push('adopt') })
      m.engine.activateEngine.mockImplementation((id: string) => { order.push('engine'); m.engine.activeEngineIdRef.current = id })
      m.persistence.activateConversation.mockImplementation((id: string) => { order.push('persist'); m.persistence.activeConversationKey = id })
      m.controller.adoptHandoffTask('h1', 'Handoff task')
      expect(m.persistence.addConversation).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'h1', label: 'Handoff task' }), 'prepend',
      )
      await flush()
      expect(order).toEqual(['adopt', 'engine', 'persist'])
      expect(m.api.agentSessionEngineCall).toHaveBeenCalledWith('h1', 'markExtensionHandoff', [])
    } finally { await m.close() }
  })

  it('sendStagedNow stops the running loop first and reports whether the turn left', async () => {
    const m = await mount()
    try {
      m.persistence.activeConversationKey = 'c1'
      m.persistence.convIdRef.current = 'c1'
      m.persistence.conversations = [{ key: 'c1', label: 'Existing' }]
      m.engine.activeEngineIdRef.current = 'c1'
      const order: string[] = []
      m.engine.stopExecution.mockImplementation(() => order.push('stop'))
      m.handle.startLoop.mockImplementation(() => order.push('start'))
      expect(await m.controller.sendStagedNow('go')).toBe(true)
      expect(order).toEqual(['stop', 'start'])

      const noKey = await mount({ apiKey: null })
      try {
        noKey.engine.stopExecution.mockClear()
        expect(await noKey.controller.sendStagedNow('go')).toBe(false)
        expect(noKey.engine.stopExecution).toHaveBeenCalled()
      } finally { await noKey.close() }
    } finally { await m.close() }
  })

  it('forks from a message with worktree/flat receipts and refuses honestly on failure', async () => {
    const m = await mount()
    try {
      expect(await m.controller.forkFromMessage('m1')).toBeUndefined()
      expect(m.persistence.saveCurrentConversation).not.toHaveBeenCalled()

      m.persistence.activeConversationKey = 'c1'
      m.persistence.conversations = [{ key: 'c1', label: 'Source' }]
      m.api.forkConversation.mockResolvedValueOnce({
        id: 'new1', title: 'Forked', updatedAt: '2026-12-20T00:00:00Z', projectId: 'p1',
        worktree: { branch: 'fork/src', path: '/repo/.worktrees/src' },
      })
      await m.controller.forkFromMessage('m1', { newWorktree: true })
      expect(m.persistence.saveCurrentConversation).toHaveBeenCalled()
      expect(m.api.forkConversation).toHaveBeenCalledWith('c1', 'm1', 'chatView.forkedTitle', { newWorktree: true })
      expect(H.message.success).toHaveBeenCalledWith('chatView.forkWorktreeOk')
      expect(m.persistence.addConversation).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'new1', label: 'Forked', projectId: 'p1' }), 'prepend',
      )
      expect(m.persistence.handleSelectConversation).toHaveBeenCalledWith('new1')

      m.api.forkConversation.mockResolvedValueOnce({
        id: 'new2', title: 'Forked 2', updatedAt: '2026-12-20T00:00:00Z', projectId: undefined,
        worktreeNote: 'not a git repo',
      })
      await m.controller.forkFromMessage('m2')
      expect(H.message.warning).toHaveBeenCalledWith('chatView.forkWorktreeFallback')
      expect(m.persistence.handleSelectConversation).toHaveBeenCalledWith('new2')

      m.api.forkConversation.mockResolvedValueOnce(null)
      await m.controller.forkFromMessage('m3')
      expect(H.message.warning).toHaveBeenCalledWith('chatView.forkFailed')
    } finally { await m.close() }
  })

  it('wraps delete/clearConversation with staged-queue cleanup and forwards persistence calls', async () => {
    const m = await mount()
    try {
      await m.controller.deleteConversation('c1')
      expect(m.persistence.deleteConversation).toHaveBeenCalledWith('c1')
      await m.controller.clearAllConversations()
      expect(m.persistence.clearAllConversations).toHaveBeenCalled()
      expect(m.controller.isRequesting).toBe(false)
      m.engine.pendingAsks = { c1: true }
      m.persistence.activeConversationKey = 'c1'
      await m.render()
      expect(m.controller.isRequesting).toBe(true)
      m.engine.pendingAsks = {}
      m.engine.agentStatus = { status: 'completed' }
      await m.render()
      expect(m.controller.isRequesting).toBe(false)
      m.engine.agentStatus = { status: 'streaming' }
      await m.render()
      expect(m.controller.isRequesting).toBe(true)
      expect(m.controller.turnElapsedMs).toBeNull()
      m.engine.turnMs = 5500
      await m.render()
      expect(m.controller.turnElapsedMs).toBe(5500)
    } finally { await m.close() }
  })
})

describe('useChatController — routine extraction and background callbacks', () => {
  it('extractRoutine gates on an open conversation, API key, empty draft and failures', async () => {
    const noConv = await mount()
    try {
      await noConv.controller.extractRoutine()
      expect(H.extractRoutine).not.toHaveBeenCalled()
    } finally { await noConv.close() }

    const noKey = await mount({ apiKey: null })
    try {
      noKey.persistence.activeConversationKey = 'c1'
      await noKey.controller.extractRoutine()
      expect(H.message.warning).toHaveBeenCalledWith('chatView.routineExtractNoKey')
      expect(H.extractRoutine).not.toHaveBeenCalled()
    } finally { await noKey.close() }

    const m = await mount()
    try {
      m.persistence.activeConversationKey = 'c1'
      H.extractRoutine.mockResolvedValueOnce(null)
      await m.controller.extractRoutine()
      expect(H.extractRoutine).toHaveBeenCalledWith('c1', expect.objectContaining({ apiKey: 'sk-test', model: 'test-model' }), 'zh')
      expect(H.message.warning).toHaveBeenCalledWith('chatView.routineExtractEmpty')

      H.extractRoutine.mockRejectedValueOnce(new Error('boom'))
      await m.controller.extractRoutine()
      expect(H.message.error).toHaveBeenCalledWith('chatView.routineExtractFailed')

      H.extractRoutine.mockResolvedValueOnce({ name: 'Daily', prompt: 'x', schedule: '0 9 * * *' })
      await m.controller.extractRoutine()
      expect((await import('../src/renderer/src/stores/navigationStore')).useNavigationStore.getState().view)
        .toMatchObject({ kind: 'routines', routineEditing: true })
    } finally { await m.close() }
  })

  it('background exit delivers when watching+focused, queues otherwise, and notifies for non-watched conversations', async () => {
    const m = await mount()
    try {
      const cb = (H as any).engineOptions.onBackgroundTaskExit as (convId: string, pid: number, code: number | null) => void
      expect(typeof cb).toBe('function')
      m.engine.activeEngineIdRef.current = 'c1'
      const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
      cb('c1', 42, 0)
      await flush()
      expect(m.api.agentSessionDeliverBackground).toHaveBeenCalledWith('c1')

      focusSpy.mockReturnValue(false)
      m.persistence.conversations = [{ key: 'c2', label: 'Other' }]
      cb('c2', 43, null)
      expect(m.api.agentSessionNotifyBackgroundComplete).toHaveBeenCalledWith('background.notifyTitle', 'background.notifyBody')
      focusSpy.mockRestore()

      // secondary window (savesEnabled=false): no delivery, no notification
      const secondary = await mount({ savesEnabled: false })
      try {
        const cb2 = (H as any).engineOptions.onBackgroundTaskExit as any
        cb2('c1', 1, 0)
        expect(secondary.api.agentSessionDeliverBackground).not.toHaveBeenCalled()
        expect(secondary.api.agentSessionNotifyBackgroundComplete).not.toHaveBeenCalled()
      } finally { await secondary.close() }
    } finally { await m.close() }
  })
})
