// ── 计划模式接线钉（2026-12-31）──
//
// Data → IPC → session → engine → prompt → UI 的跨文件契约没有单测能自然覆
// 盖（vitest 无法开 better-sqlite3，也不能挂整棵 App）。这里对着源码逐跳钉住
// 关键行与顺序不变量；运行时语义由 tests/plan-mode.test.ts 与 scripts/probe-plan-mode-db.mjs
// 分担。扫描一律做非空验证，防止改名后 vacuous 通过。

import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import zh from '../src/renderer/src/i18n/locales/zh'
import en from '../src/renderer/src/i18n/locales/en'
import { usePendingPlanModeStore, takePendingPlanMode } from '../src/renderer/src/stores/pendingPlanModeStore'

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
const DB = 'src/main/storage/conversation.db.ts'

describe('pendingPlanModeStore (runtime)', () => {
  beforeEach(() => {
    usePendingPlanModeStore.setState({ mode: null })
  })

  it('starts empty → fresh conversations default to execution mode', () => {
    expect(usePendingPlanModeStore.getState().mode).toBeNull()
    expect(takePendingPlanMode()).toBeNull()
  })

  it('holds the welcome-page pick and the materialization path takes it exactly once', () => {
    usePendingPlanModeStore.getState().setMode(true)
    expect(takePendingPlanMode()).toBe(true)
    expect(takePendingPlanMode()).toBeNull()
    expect(usePendingPlanModeStore.getState().mode).toBeNull()
  })

  it('keeps the latest choice when toggled repeatedly', () => {
    usePendingPlanModeStore.getState().setMode(true)
    usePendingPlanModeStore.getState().setMode(false)
    expect(takePendingPlanMode()).toBe(false)
  })
})

describe('data layer: conversations.plan_mode column', () => {
  it('database.ts migrates conversations with plan_mode INTEGER NOT NULL DEFAULT 0', () => {
    const db = src('src/main/storage/database.ts')
    expect(db).toContain('ALTER TABLE conversations ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0')
  })

  it('conversation.db carries getter/setter with stub-insert fallback and numeric binding support', () => {
    const db = src(DB)
    expect(db).toContain('stubInsertConversation(id: string, binding: Record<string, string | number>)')
    expect(db).toContain('export function setConversationPlanMode(id: string, enabled: boolean)')
    expect(db).toContain('export function getConversationPlanMode(id: string): boolean')
    expect(db).toContain("UPDATE conversations SET plan_mode = ? WHERE id = ?")
    expect(db).toContain('stubInsertConversation(id, { plan_mode: value })')
    expect(db).toContain('SELECT plan_mode FROM conversations WHERE id = ?')
    expect(db).toContain('row?.plan_mode === 1')
  })

  it('list/get/fork carry plan_mode through', () => {
    const db = src(DB)
    expect(db).toContain('c.plan_mode')
    expect(db).toMatch(/planMode:\s*r\.plan_mode === 1/)
    expect(db).toMatch(/planMode:\s*conv\.plan_mode === 1/)
    // fork copies the source column (same precedent as approval_mode)
    expect(db).toContain('source.plan_mode ?? 0')
    expect(db).toContain('plan_mode,')
  })

  it('shared and renderer conversation types carry planMode', () => {
    const shared = src('src/shared/types/conversation.ts')
    expect(shared).toContain('planMode?: boolean')
    const renderer = src('src/renderer/src/types/conversation.ts')
    expect(renderer).toContain('planMode?: boolean')
  })
})

describe('IPC chain', () => {
  it('channel, handler, preload and bridge type are all present and named consistently', () => {
    expect(src('src/shared/ipc-channels.ts')).toContain("CONVERSATION_SET_PLAN_MODE: 'conversation:set-plan-mode'")
    const handler = src('src/main/ipc/conversation.handler.ts')
    expect(handler).toContain('CONVERSATION_SET_PLAN_MODE')
    expect(handler).toContain('setConversationPlanMode(id, enabled)')
    const preload = src('src/preload/index.ts')
    expect(preload).toContain('setConversationPlanMode: (id: string, enabled: boolean)')
    expect(preload).toContain('IPC_CHANNELS.CONVERSATION_SET_PLAN_MODE, id, enabled')
    const bridge = src('src/shared/types/electron-bridge.ts')
    expect(bridge).toContain('setConversationPlanMode: (id: string, enabled: boolean) => Promise<void>')
  })
})

describe('session resolution', () => {
  it('doCreateSession seeds planMode from the conversation column', () => {
    const sm = src(SESSION_MANAGER)
    const create = sm.indexOf('doCreateSession')
    expect(create).toBeGreaterThan(-1)
    const opts = sm.indexOf('planMode: getConversationPlanMode(sessionId)', create)
    expect(opts).toBeGreaterThan(create)
  })

  it('refreshOptions rebuilds planMode alongside approvalMode (updateOptions replaces the whole bag)', () => {
    const sm = src(SESSION_MANAGER)
    const from = sm.indexOf('async refreshOptions')
    expect(from).toBeGreaterThan(-1)
    const body = sm.slice(from, from + 6000)
    expect(body).toContain('approvalMode: this.effectiveApprovalMode(sessionId, entry)')
    expect(body).toContain('planMode: getConversationPlanMode(sessionId)')
  })

  it('ask() refreshes planMode before the turn can read a stale bag', () => {
    const sm = src(SESSION_MANAGER)
    expect(sm).toContain('private refreshConversationPlanMode(sessionId: string, entry: SessionEntry)')
    expect(sm).toContain('entry.engine.opts.planMode = getConversationPlanMode(sessionId)')
    const ask = sm.indexOf('this.refreshConversationApproval(sessionId, entry)')
    expect(ask).toBeGreaterThan(-1)
    const after = sm.indexOf('this.refreshConversationPlanMode(sessionId, entry)', ask)
    expect(after).toBeGreaterThan(ask)
  })

  it('spawned sub-agents inherit planMode through the opts spread', () => {
    const spawn = src(SPAWN_MANAGER)
    expect(spawn).toContain('...this.engine.opts')
  })

  it('AgentEngineOptions declares planMode', () => {
    const engine = src('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toMatch(/planMode\?: boolean/)
  })
})

describe('engine gate and prompt', () => {
  it('system prompt injects the protocol only in the per-turn state block and the spawn branch', () => {
    const prompt = src('src/renderer/src/agent/system-prompt-builder.ts')
    expect(prompt).toContain("import { PLAN_MODE_PROMPT_SECTION } from './engine/plan-mode'")
    expect(prompt).toContain('if (opts.planMode) spawnStateSections.push(PLAN_MODE_PROMPT_SECTION)')
    expect(prompt).toContain('if (opts.planMode) sections.push(PLAN_MODE_PROMPT_SECTION)')
    // cached core prompt must not mention plan mode (prefix cache invariant)
    const coreStart = prompt.indexOf('async function buildCorePrompt')
    const coreEnd = prompt.indexOf('return parts.join', coreStart)
    expect(coreStart).toBeGreaterThan(-1)
    expect(coreEnd).toBeGreaterThan(coreStart)
    expect(prompt.slice(coreStart, coreEnd)).not.toContain('planMode')
  })

  it('execution flow gates the dispatch layer, not the tool schema list', () => {
    const flow = src('src/renderer/src/agent/engine/execution-flow.ts')
    expect(flow).toContain('private planBlockedIds(tools: ToolUseBlock[]): Set<string>')
    expect(flow).toContain('if (this.engine.opts.planMode && isPlanModeBlockedTool(targetBlock.name))')
    expect(flow).toContain('const planBlockedIds = this.planBlockedIds(toolUses)')
    expect(flow).toContain('const runnableToolUses = toolUses.filter(t => !planBlockedIds.has(t.id) && !capabilityRejectedIds.has(t.id))')
    expect(flow).toContain('const blocked = tools.filter(t => isPlanModeBlockedTool(t.name))')
    // watch for accidental schema filtering
    const collection = src('src/renderer/src/agent/engine/tool-collection.ts')
    expect(collection).not.toContain('planMode')
    expect(collection).not.toContain('PLAN_MODE')
  })
})

describe('UI wiring: App → ChatView → ChatBody → InputArea', () => {
  it('App resolves planMode from the conversation column / pending store and passes async change + approve handlers', () => {
    const app = src(APP)
    expect(app).toContain("import { usePendingPlanModeStore } from './stores/pendingPlanModeStore'")
    expect(app).toContain('const pendingPlanMode = usePendingPlanModeStore((s) => s.mode)')
    expect(app).toContain('?? false')
    expect(app).toContain('if (activeConvKey) return updateConversationPlanMode(activeConvKey, enabled)')
    expect(app).toContain('usePendingPlanModeStore.getState().setMode(enabled)')
    expect(app).toContain('await changePlanMode(false)')
    expect(app).toContain("await handleRequest(t('chatView.planMode.approvePrompt'))")
    const chatView = app.indexOf('<ChatView')
    expect(chatView).toBeGreaterThan(-1)
    const call = app.slice(chatView, chatView + 8000)
    expect(call).toContain('planMode={planMode}')
    expect(call).toContain('onChangePlanMode={changePlanMode}')
    expect(call).toContain('onApprovePlan={approvePlan}')
  })

  it('persistence update awaits the column write and session refresh; new conversation clears the pending pick', () => {
    const p = src(PERSISTENCE)
    expect(p).toContain('planMode: c.planMode,')
    expect(p).toContain('const updateConversationPlanMode = useCallback(async (convId: string, enabled: boolean): Promise<void>')
    expect(p).toContain('setConversation(id, partialOf(id, { planMode: enabled }))')
    expect(p).toContain('await window.electronAPI.setConversationPlanMode?.(id, enabled)')
    expect(p).toContain('await window.electronAPI.agentSessionRefreshOptions?.(id)')
    const update = p.indexOf('const updateConversationPlanMode = useCallback')
    expect(update).toBeGreaterThan(-1)
    const body = p.slice(update, p.indexOf('── Model binding', update))
    const writeAt = body.indexOf('setConversationPlanMode?.(id, enabled)')
    const refreshAt = body.indexOf('agentSessionRefreshOptions?.(id)')
    expect(writeAt).toBeGreaterThan(-1)
    expect(refreshAt).toBeGreaterThan(writeAt)
    expect(p).toContain('usePendingPlanModeStore.getState().clearMode()')
    expect(p).toContain('updateConversationPlanMode,')
  })

  it('controller consumes the pending pick before startLoop and exposes updateConversationPlanMode', () => {
    const c = src(CONTROLLER)
    const take = c.indexOf('const planModeSeed = takePendingPlanMode()')
    const write = c.indexOf('await persistence.updateConversationPlanMode(convId, true)')
    const start = c.indexOf('.startLoop(content')
    expect(take).toBeGreaterThan(-1)
    expect(write).toBeGreaterThan(take)
    expect(start).toBeGreaterThan(write)
    expect(c).toContain('updateConversationPlanMode: persistence.updateConversationPlanMode')
  })

  it('ChatView adds the plan bar and threads planMode/onChangePlanMode into both composer hosts', () => {
    const cv = src(CHAT_VIEW)
    expect(cv).toContain('data-plan-approval=')
    expect(cv).toContain('data-plan-approve=')
    expect(cv).toContain('data-plan-mode-badge=')
    expect(cv).toContain("t('chatView.planMode.badge')")
    expect(cv).toContain("t('chatView.planMode.approve')")
    expect(cv).toContain("lastMessage?.role === 'assistant'")
    expect(cv).toContain('onApprovePlan')
    // welcome InputArea + ChatBody both carry planMode
    expect(cv).toContain('planMode={planMode}')
    expect(cv).toContain('onChangePlanMode={onChangePlanMode}')
    // ChatView's direct welcome InputArea mount
    const inputMounts = cv.split('<InputArea').slice(1)
    expect(inputMounts.length).toBeGreaterThan(0)
    for (const mount of inputMounts) {
      const head = mount.slice(0, mount.indexOf('/>'))
      expect(head).toContain('planMode={planMode}')
      expect(head).toContain('onChangePlanMode={onChangePlanMode}')
    }
  })

  it('ChatBody forwards planMode/onChangePlanMode to both InputArea mounts', () => {
    const cb = src(CHAT_BODY)
    const mounts = cb.split(/<InputArea\s/).slice(1)
    expect(mounts.length).toBe(2)
    for (const mount of mounts) {
      const head = mount.slice(0, mount.indexOf('/>'))
      expect(head).toContain('planMode={planMode}')
      expect(head).toContain('onChangePlanMode={onChangePlanMode}')
    }
    expect(cb).toContain('planMode?: boolean')
    expect(cb).toContain('onChangePlanMode?: (enabled: boolean) => void')
  })

  it('InputArea hides the plan mode toggle inside the approval menu as a capsule switch', () => {
    const ia = src(INPUT_AREA)
    expect(ia).toContain('const PLAN_MODE_MENU_KEY')
    expect(ia).toContain('const showPlanMode = (features?.planMode ?? features === undefined) && onChangePlanMode !== undefined')
    // No standalone plan-mode trigger remains in the footer.
    expect(ia).not.toContain('data-plan-mode-toggle')
    expect(ia).not.toContain('pm-chat-plan-mode')
    expect(ia).not.toContain('PLAN_MODE_LEVELS')
    // The approval dropdown carries the capsule switch row and routes its key.
    expect(ia).toContain('data-plan-mode-switch=')
    expect(ia).toContain('role="switch"')
    expect(ia).toContain('aria-checked={planModeActive}')
    expect(ia).toContain("t('chatView.planMode.label')")
    expect(ia).toContain('PLAN_MODE_MENU_KEY')
    expect(ia).toContain('onChangePlanMode?.(!planModeActive)')
    expect(ia).toContain('...(showPlanMode')
    // The capsule row and its gates live inside the approval Dropdown block.
    const approvalStart = ia.indexOf('{showAuthorization && (')
    const approvalEnd = ia.indexOf('{showWorkspaceSwitch && composerProject', approvalStart)
    expect(approvalStart).toBeGreaterThan(-1)
    expect(approvalEnd).toBeGreaterThan(approvalStart)
    const approvalBlock = ia.slice(approvalStart, approvalEnd)
    expect(approvalBlock).toContain('data-plan-mode-switch=')
    expect(approvalBlock).toContain('onChangePlanMode?.(!planModeActive)')
    expect(approvalBlock).toContain('...(showPlanMode')
    expect(approvalBlock).toContain('onChangeApprovalMode?.(key as SandboxApprovalMode)')
    // Toggling the capsule must keep the permission popup open; other clicks close it.
    expect(approvalBlock).toContain('open={approvalMenuOpen}')
    expect(approvalBlock).toContain('keepApprovalMenuOpenRef.current = true')
    expect(approvalBlock).toContain('setApprovalMenuOpen(false)')
    // feature declaration & defaults
    expect(ia).toContain('planMode?: boolean')
    expect(ia).toContain('onChangePlanMode?: (enabled: boolean) => void')
  })
})

describe('i18n parity', () => {
  const keysOf = (obj: unknown, prefix = ''): string[] => {
    if (!obj || typeof obj !== 'object') return [prefix]
    return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) => keysOf(v, prefix ? `${prefix}.${k}` : k))
  }

  it('zh and en both carry the same chatView.planMode keys', () => {
    const zhPlan = (zh as { chatView: { planMode: Record<string, unknown> } }).chatView.planMode
    const enPlan = (en as { chatView: { planMode: Record<string, unknown> } }).chatView.planMode
    expect(zhPlan).toBeDefined()
    expect(enPlan).toBeDefined()
    expect(keysOf(enPlan).sort()).toEqual(keysOf(zhPlan).sort())
    expect(keysOf(zhPlan)).toEqual(expect.arrayContaining(['tooltip', 'plan', 'execute', 'desc.plan', 'desc.execute', 'badge', 'approve', 'approvePrompt']))
  })
})
