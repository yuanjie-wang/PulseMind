// ── 工作模式（2027-01-01）──
//
// 靠提示词引导的三档行为档位：'auto'（缺省，不注入任何指令） / 'quality' /
// 'speed'（各在 per-turn stateBlock 及 spawn 分支注入一句口号式引导）。
//
// 本文件覆盖四块：
//  1. 纯逻辑：workModePromptSection / toWorkMode / 两段文案互异非空；
//  2. 提示组装：auto 状态块逐字节一致、quality/speed 只进 stateBlock 与 spawn、
//     绝不进 cached core prompt；
//  3. 接线：DB 列迁移与读写/列表/分叉、IPC 四跳、session-manager 三处物化；
//  4. UI 链路（App → ChatView → ChatBody → InputArea 菜单）与 i18n 双语。

import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zh from '../src/renderer/src/i18n/locales/zh'
import en from '../src/renderer/src/i18n/locales/en'
import { workModePromptSection, WORK_MODE_SECTIONS } from '../src/renderer/src/agent/engine/work-mode'
import { toWorkMode, WORK_MODES } from '../src/shared/work-mode'
import { usePendingWorkModeStore, takePendingWorkMode } from '../src/renderer/src/stores/pendingWorkModeStore'

// Keep the prompt builder off the user's ~/.pulsemind while it reads host state.
process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-work-mode-'))

const { buildSystemPrompt } = await import('../src/renderer/src/agent/system-prompt-builder')
const { setHost } = await import('../src/renderer/src/agent/host')
import type { AgentEngineOptions } from '../src/renderer/src/agent/AgentEngine'
import type { AgentMessage, ContentBlock } from '../src/renderer/src/types/agent'

function makeMockHost(): typeof import('../src/renderer/src/agent/host/types').PulseHost {
  const noop = () => Promise.resolve([] as unknown[])
  return {
    onApiStreamChunk: () => () => {},
    onApiStreamError: () => () => {},
    onApiStreamDone: () => () => {},
    onApiStreamRetry: () => () => {},
    onTerminalOutput: () => () => {},
    onTerminalExit: () => () => {},
    onTerminalError: () => () => {},
    onMcpServersChanged: () => () => {},
    onSkillsChanged: () => () => {},
    mcpListServers: noop,
    expertList: noop,
    getSkillPreferences: () => Promise.resolve({}),
    getSettings: () => Promise.resolve({ locale: 'zh' }),
    saveConversation: noop,
    appendConversationMessages: noop,
    saveConversationPlan: noop,
    getConversationPlan: noop,
  } as unknown as typeof import('../src/renderer/src/agent/host/types').PulseHost
}

beforeEach(() => {
  setHost(makeMockHost())
  usePendingWorkModeStore.setState({ mode: null })
})

const NOW = '2027-01-01T10:00:00.000Z'
const userMsg = (text: string): AgentMessage => ({
  id: `u_${text}`,
  role: 'user',
  contentBlocks: [{ type: 'text', text } as ContentBlock],
  createdAt: NOW,
})

const promptOpts = (patch: Partial<AgentEngineOptions> = {}): AgentEngineOptions =>
  ({
    apiKey: null,
    baseURL: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    maxTokens: 4096,
    myName: 'Yuanjie',
    soul: 'terse, technical',
    yourName: 'Pulse',
    locale: 'en',
    adapter: {} as never,
    toolManager: undefined as never,
    skillManager: undefined as never,
    ...patch,
  }) as unknown as AgentEngineOptions

describe('work mode prompt sections (pure)', () => {
  it('auto / absent yields no section — default wire bytes unchanged', () => {
    expect(workModePromptSection('auto')).toBeNull()
    expect(workModePromptSection(undefined)).toBeNull()
  })

  it('quality and speed sections are non-empty, distinct slogans with mode headings', () => {
    const q = workModePromptSection('quality')
    const s = workModePromptSection('speed')
    expect(q).toBe(WORK_MODE_SECTIONS.quality)
    expect(s).toBe(WORK_MODE_SECTIONS.speed)
    expect(q).toBeTruthy()
    expect(s).toBeTruthy()
    expect(q).not.toBe(s)
    expect(q).toContain('## Work Mode: Quality First')
    expect(q).toContain('Prioritize correctness and completeness')
    expect(s).toContain('## Work Mode: Speed First')
    expect(s).toContain('Prioritize speed and economy')
  })

  it('toWorkMode coerces missing or foreign values to auto and keeps valid tiers', () => {
    expect(WORK_MODES).toEqual(['auto', 'quality', 'speed'])
    expect(toWorkMode('quality')).toBe('quality')
    expect(toWorkMode('speed')).toBe('speed')
    expect(toWorkMode('auto')).toBe('auto')
    expect(toWorkMode(null)).toBe('auto')
    expect(toWorkMode(undefined)).toBe('auto')
    expect(toWorkMode('turbo')).toBe('auto')
    expect(toWorkMode(42)).toBe('auto')
  })
})

describe('work mode prompt injection keeps the cached core byte-stable', () => {
  it('injects only into the per-turn state block, before the clock; systemPrompt is byte-identical across modes', async () => {
    const auto = await buildSystemPrompt({ opts: promptOpts({ workMode: 'auto' }), messages: [userMsg('hello')], plan: null })
    const absent = await buildSystemPrompt({ opts: promptOpts(), messages: [userMsg('hello')], plan: null })
    const quality = await buildSystemPrompt({ opts: promptOpts({ workMode: 'quality' }), messages: [userMsg('hello')], plan: null })
    const speed = await buildSystemPrompt({ opts: promptOpts({ workMode: 'speed' }), messages: [userMsg('hello')], plan: null })

    // auto/absent state block is byte-identical to each other
    expect(absent.stateBlock).toBe(auto.stateBlock)
    // core system prompt never carries the mode section
    expect(quality.systemPrompt).toBe(auto.systemPrompt)
    expect(speed.systemPrompt).toBe(auto.systemPrompt)
    expect(auto.systemPrompt).not.toContain('## Work Mode')

    expect(auto.stateBlock).not.toContain('## Work Mode')
    expect(quality.stateBlock).toContain(WORK_MODE_SECTIONS.quality)
    expect(quality.stateBlock).not.toContain(WORK_MODE_SECTIONS.speed)
    expect(speed.stateBlock).toContain(WORK_MODE_SECTIONS.speed)
    expect(speed.stateBlock).not.toContain(WORK_MODE_SECTIONS.quality)
    // section sits before the clock (clock stays last)
    expect(quality.stateBlock!.indexOf('## Work Mode')).toBeLessThan(quality.stateBlock!.indexOf('## Current Date'))
  })

  it('spawned sub-agents inherit the mode through their minimal state block', async () => {
    const auto = await buildSystemPrompt({
      opts: promptOpts({ workMode: 'auto' }),
      spawnSystemPrompt: 'SPAWN PROMPT',
      messages: [],
      plan: null,
    })
    const quality = await buildSystemPrompt({
      opts: promptOpts({ workMode: 'quality' }),
      spawnSystemPrompt: 'SPAWN PROMPT',
      messages: [],
      plan: null,
    })
    expect(auto.stateBlock).toBeNull()
    expect(quality.systemPrompt).toBe('SPAWN PROMPT')
    expect(quality.stateBlock).toContain(WORK_MODE_SECTIONS.quality)
    expect(quality.stateBlock).toContain('<session-state>')
  })
})

describe('pendingWorkModeStore (runtime)', () => {
  it('starts empty → fresh conversations default to auto', () => {
    expect(usePendingWorkModeStore.getState().mode).toBeNull()
    expect(takePendingWorkMode()).toBeNull()
  })

  it('holds the welcome-page pick and the materialization path takes it exactly once', () => {
    usePendingWorkModeStore.getState().setMode('quality')
    expect(takePendingWorkMode()).toBe('quality')
    expect(takePendingWorkMode()).toBeNull()
    expect(usePendingWorkModeStore.getState().mode).toBeNull()
  })

  it('keeps the latest choice when switched repeatedly', () => {
    usePendingWorkModeStore.getState().setMode('quality')
    usePendingWorkModeStore.getState().setMode('speed')
    expect(takePendingWorkMode()).toBe('speed')
  })
})

// ── source-wiring scans ──
const REPO = process.cwd()
const src = (rel: string): string => readFileSync(join(REPO, rel), 'utf-8')

const APP = 'src/renderer/src/App.tsx'
const CHAT_VIEW = 'src/renderer/src/components/layout/ChatView.tsx'
const CHAT_BODY = 'src/renderer/src/components/chat/ChatBody.tsx'
const INPUT_AREA = 'src/renderer/src/components/chat/InputArea.tsx'
const PERSISTENCE = 'src/renderer/src/hooks/useConversationPersistence.ts'
const CONTROLLER = 'src/renderer/src/hooks/useChatController.ts'
const SESSION_MANAGER = 'src/main/agent/session-manager.ts'
const SPAWN_MANAGER = 'src/renderer/src/agent/engine/spawn-manager.ts'
const PROMPT_BUILDER = 'src/renderer/src/agent/system-prompt-builder.ts'
const DB = 'src/main/storage/conversation.db.ts'

describe('data layer: conversations.work_mode column', () => {
  it('database.ts migrates conversations with work_mode TEXT', () => {
    expect(src('src/main/storage/database.ts')).toContain('ALTER TABLE conversations ADD COLUMN work_mode TEXT')
  })

  it('conversation.db carries getter/setter with stub-insert fallback', () => {
    const db = src(DB)
    expect(db).toContain('export function setConversationWorkMode(id: string, mode: WorkMode): void')
    expect(db).toContain('export function getConversationWorkMode(id: string): WorkMode')
    expect(db).toContain("UPDATE conversations SET work_mode = ? WHERE id = ?")
    expect(db).toContain('stubInsertConversation(id, { work_mode: value })')
    expect(db).toContain('SELECT work_mode FROM conversations WHERE id = ?')
    expect(db).toContain('return toWorkMode(row?.work_mode)')
  })

  it('list/get/fork carry work_mode through', () => {
    const db = src(DB)
    expect(db).toContain('c.work_mode')
    expect(db).toMatch(/workMode:\s*toWorkMode\(r\.work_mode\)/)
    expect(db).toMatch(/workMode:\s*toWorkMode\(conv\.work_mode\)/)
    expect(db).toContain('toWorkMode(source.work_mode)')
    expect(db).toContain('work_mode,')
  })

  it('shared conversation types carry workMode (renderer re-exports the shared Conversation)', () => {
    const shared = src('src/shared/types/conversation.ts')
    expect(shared).toContain('workMode?: WorkMode')
    expect(shared).toContain("import type { WorkMode } from '../work-mode'")
    const renderer = src('src/renderer/src/types/conversation.ts')
    expect(renderer).toContain('Conversation,')
    expect(renderer).toContain('../../../shared/types/conversation')
  })
})

describe('IPC chain', () => {
  it('channel, handler, preload and bridge type are all present and named consistently', () => {
    expect(src('src/shared/ipc-channels.ts')).toContain("CONVERSATION_SET_WORK_MODE: 'conversation:set-work-mode'")
    const handler = src('src/main/ipc/conversation.handler.ts')
    expect(handler).toContain('CONVERSATION_SET_WORK_MODE')
    expect(handler).toContain('setConversationWorkMode(id, toWorkMode(mode))')
    const preload = src('src/preload/index.ts')
    expect(preload).toContain('setConversationWorkMode: (id: string, mode: WorkMode)')
    expect(preload).toContain('IPC_CHANNELS.CONVERSATION_SET_WORK_MODE, id, mode')
    const bridge = src('src/shared/types/electron-bridge.ts')
    expect(bridge).toContain('setConversationWorkMode: (id: string, mode: WorkMode) => Promise<void>')
  })
})

describe('session resolution', () => {
  it('doCreateSession seeds workMode from the conversation column', () => {
    const sm = src(SESSION_MANAGER)
    const create = sm.indexOf('doCreateSession')
    expect(create).toBeGreaterThan(-1)
    const opts = sm.indexOf('workMode: getConversationWorkMode(sessionId)', create)
    expect(opts).toBeGreaterThan(create)
  })

  it('refreshOptions rebuilds workMode alongside approvalMode and planMode', () => {
    const sm = src(SESSION_MANAGER)
    const from = sm.indexOf('async refreshOptions')
    expect(from).toBeGreaterThan(-1)
    const body = sm.slice(from, from + 6000)
    expect(body).toContain('planMode: getConversationPlanMode(sessionId)')
    expect(body).toContain('workMode: getConversationWorkMode(sessionId)')
  })

  it('ask() refreshes workMode before the turn can read a stale bag', () => {
    const sm = src(SESSION_MANAGER)
    expect(sm).toContain('private refreshConversationWorkMode(sessionId: string, entry: SessionEntry)')
    expect(sm).toContain('entry.engine.opts.workMode = getConversationWorkMode(sessionId)')
    const planRefresh = sm.indexOf('this.refreshConversationPlanMode(sessionId, entry)', sm.indexOf('this.refreshConversationApproval(sessionId, entry)'))
    const after = sm.indexOf('this.refreshConversationWorkMode(sessionId, entry)', planRefresh)
    expect(planRefresh).toBeGreaterThan(-1)
    expect(after).toBeGreaterThan(planRefresh)
  })

  it('spawned sub-agents inherit workMode through the opts spread', () => {
    expect(src(SPAWN_MANAGER)).toContain('...this.engine.opts')
  })

  it('AgentEngineOptions declares workMode', () => {
    expect(src('src/renderer/src/agent/AgentEngine.ts')).toMatch(/workMode\?: WorkMode/)
  })
})

describe('prompt builder wiring', () => {
  it('injects workModePromptSection in the state block and spawn branch only', () => {
    const p = src(PROMPT_BUILDER)
    expect(p).toContain("import { workModePromptSection } from './engine/work-mode'")
    expect(p).toContain('const spawnWorkModeSection = workModePromptSection(opts.workMode)')
    expect(p).toContain('if (spawnWorkModeSection) spawnStateSections.push(spawnWorkModeSection)')
    expect(p).toContain('const workModeSection = workModePromptSection(opts.workMode)')
    expect(p).toContain('if (workModeSection) sections.push(workModeSection)')
    // cached core prompt must never mention the mode (prefix cache invariant)
    const coreStart = p.indexOf('async function buildCorePrompt')
    const coreEnd = p.indexOf('return parts.join', coreStart)
    expect(coreStart).toBeGreaterThan(-1)
    expect(coreEnd).toBeGreaterThan(coreStart)
    expect(p.slice(coreStart, coreEnd)).not.toContain('workMode')
    expect(p.slice(coreStart, coreEnd)).not.toContain('Work Mode')
  })
})

describe('UI wiring: App → ChatView → ChatBody → InputArea', () => {
  it('App resolves workMode from the conversation column / pending store and passes the change handler', () => {
    const app = src(APP)
    expect(app).toContain("import { usePendingWorkModeStore } from './stores/pendingWorkModeStore'")
    expect(app).toContain('const pendingWorkMode = usePendingWorkModeStore((s) => s.mode)')
    expect(app).toContain("?? 'auto'")
    expect(app).toContain('if (activeConvKey) updateConversationWorkMode(activeConvKey, mode)')
    expect(app).toContain('usePendingWorkModeStore.getState().setMode(mode)')
    const chatView = app.indexOf('<ChatView')
    expect(chatView).toBeGreaterThan(-1)
    const call = app.slice(chatView, chatView + 8000)
    expect(call).toContain('workMode={workMode}')
    expect(call).toContain('onChangeWorkMode={changeWorkMode}')
  })

  it('persistence maps workMode, updates optimistically and persists through IPC + refresh', () => {
    const p = src(PERSISTENCE)
    expect(p).toContain('workMode: c.workMode,')
    expect(p).toContain('const updateConversationWorkMode = useCallback((convId: string, mode: WorkMode): void')
    expect(p).toContain('setConversation(id, partialOf(id, { workMode: mode }))')
    expect(p).toContain('await window.electronAPI.setConversationWorkMode?.(id, mode)')
    expect(p).toContain('await window.electronAPI.agentSessionRefreshOptions?.(id)')
    const update = p.indexOf('const updateConversationWorkMode = useCallback')
    expect(update).toBeGreaterThan(-1)
    const body = p.slice(update, p.indexOf('── Model binding', update))
    const writeAt = body.indexOf('setConversationWorkMode?.(id, mode)')
    const refreshAt = body.indexOf('agentSessionRefreshOptions?.(id)')
    expect(writeAt).toBeGreaterThan(-1)
    expect(refreshAt).toBeGreaterThan(writeAt)
    expect(p).toContain('usePendingWorkModeStore.getState().clearMode()')
    expect(p).toContain('updateConversationWorkMode,')
  })

  it('controller consumes the pending pick before startLoop and exposes updateConversationWorkMode', () => {
    const c = src(CONTROLLER)
    const take = c.indexOf('const workModeSeed = takePendingWorkMode()')
    const write = c.indexOf('persistence.updateConversationWorkMode(convId, workModeSeed)')
    const start = c.indexOf('.startLoop(content')
    expect(take).toBeGreaterThan(-1)
    expect(write).toBeGreaterThan(take)
    expect(start).toBeGreaterThan(write)
    expect(c).toContain('updateConversationWorkMode: persistence.updateConversationWorkMode')
  })

  it('ChatView threads workMode/onChangeWorkMode into both composer hosts', () => {
    const cv = src(CHAT_VIEW)
    expect(cv).toContain('workMode?: WorkMode')
    expect(cv).toContain('onChangeWorkMode?: (mode: WorkMode) => void')
    const inputMounts = cv.split('<InputArea').slice(1)
    expect(inputMounts.length).toBeGreaterThan(0)
    for (const mount of inputMounts) {
      const head = mount.slice(0, mount.indexOf('/>'))
      if (!head.includes('approvalMode={approvalMode}')) continue // unrelated InputArea mounts, if any
      expect(head).toContain('workMode={workMode}')
      expect(head).toContain('onChangeWorkMode={onChangeWorkMode}')
    }
    const chatBody = cv.indexOf('<ChatBody')
    expect(chatBody).toBeGreaterThan(-1)
    expect(cv.slice(chatBody, chatBody + 5000)).toContain('workMode={workMode}')
    expect(cv.slice(chatBody, chatBody + 5000)).toContain('onChangeWorkMode={onChangeWorkMode}')
  })

  it('ChatBody forwards workMode/onChangeWorkMode to both InputArea mounts', () => {
    const cb = src(CHAT_BODY)
    const mounts = cb.split(/<InputArea\s/).slice(1)
    expect(mounts.length).toBe(2)
    for (const mount of mounts) {
      const head = mount.slice(0, mount.indexOf('/>'))
      expect(head).toContain('workMode={workMode}')
      expect(head).toContain('onChangeWorkMode={onChangeWorkMode}')
    }
    expect(cb).toContain('workMode?: WorkMode')
    expect(cb).toContain('onChangeWorkMode?: (mode: WorkMode) => void')
  })

  it('PopoutApp (immersive / popout windows) threads workMode into ChatView', () => {
    const pop = src('src/renderer/src/popout/PopoutApp.tsx')
    expect(pop).toContain("import { usePendingWorkModeStore } from '../stores/pendingWorkModeStore'")
    expect(pop).toContain('updateConversationWorkMode,')
    expect(pop).toContain('const workMode: WorkMode = activeConvKey')
    expect(pop).toContain('usePendingWorkModeStore.getState().setMode(mode)')
    expect(pop).toContain('updateConversationWorkMode(activeConvKey, mode)')
    expect(pop).toContain('workMode={workMode}')
    expect(pop).toContain('onChangeWorkMode={changeWorkMode}')
  })

  it('InputArea renders the three-way mode picker as its own toolbar dropdown', () => {
    const ia = src(INPUT_AREA)
    expect(ia).toContain('const WORK_MODE_ICONS')
    expect(ia).toContain('const showWorkMode = onChangeWorkMode !== undefined')
    expect(ia).toContain('workMode?: WorkMode')
    expect(ia).toContain('onChangeWorkMode?: (mode: WorkMode) => void')
    expect(ia).toContain("t('chatView.workMode.label')")
    expect(ia).toContain('data-work-mode-option={m}')
    expect(ia).toContain('data-work-mode-check={m}')
    expect(ia).toContain('workModeValue === m && (')
    expect(ia).toContain('<CheckOutlined data-work-mode-check={m}')
    expect(ia).toContain('icon: WORK_MODE_ICONS[m]')
    expect(ia).not.toContain('chatView.workMode.desc')
    expect(ia).toContain('open={workModeMenuOpen}')
    expect(ia).toContain('keepWorkModeMenuOpenRef.current = true')
    expect(ia).toContain('setWorkModeMenuOpen(false)')
    expect(ia).toContain('workModeCloseTimerRef')
    expect(ia).toContain('WORK_MODES.map((m) => ({')
    expect(ia).toContain('{showWorkMode && (')
    expect(ia).toContain('className="pm-chat-work-mode"')
    expect(ia).toContain('selectable: true')
    expect(ia).toContain('selectedKeys: [workModeValue]')
    // 工作模式是独立浮层——授权菜单里不再混入第三组行。
    const approvalStart = ia.indexOf('{showAuthorization && (')
    const approvalEnd = ia.indexOf('{showWorkMode && (', approvalStart)
    expect(approvalStart).toBeGreaterThan(-1)
    expect(approvalEnd).toBeGreaterThan(approvalStart)
    const approvalBlock = ia.slice(approvalStart, approvalEnd)
    expect(approvalBlock).not.toContain('data-work-mode-option')
    expect(approvalBlock).not.toContain('WORK_MODE_ICONS')
  })
})

describe('i18n parity', () => {
  const keysOf = (obj: unknown, prefix = ''): string[] => {
    if (!obj || typeof obj !== 'object') return [prefix]
    return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) => keysOf(v, prefix ? `${prefix}.${k}` : k))
  }

  it('zh and en both carry the same chatView.workMode keys', () => {
    const zhMode = (zh as { chatView: { workMode: Record<string, unknown> } }).chatView.workMode
    const enMode = (en as { chatView: { workMode: Record<string, unknown> } }).chatView.workMode
    expect(zhMode).toBeDefined()
    expect(enMode).toBeDefined()
    expect(keysOf(enMode).sort()).toEqual(keysOf(zhMode).sort())
    expect(keysOf(zhMode).sort()).toEqual(['auto', 'label', 'quality', 'speed'])
  })
})
