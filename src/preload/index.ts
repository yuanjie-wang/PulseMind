import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'
import { resolveWindowControlsLayout } from '../shared/window-chrome'
import type { WindowControlsLayout } from '../shared/window-chrome'
import type {
  BrowserPaneState,
  PaneDisplayInput,
  PaneGuestAttachedPayload,
  PaneGuestCreatedPayload,
  PaneGuestDestroyedPayload,
  PaneGuestRemovePayload,
  PaneGuestTab,
} from '../shared/browser/pane'
import type { Conversation, ConversationIndexEntry, ConversationPersistMeta, Message, SaveForkSeedRequest, TokenStats, ToolResultBatchEntry, UsageAnalytics } from '../shared/types/conversation'
import type { WorkMode } from '../shared/work-mode'
import type { ProjectCreateInput, ProjectUpdateInput } from '../shared/types/project'
import type { AppSettings } from '../shared/types/settings'
import type { AppNavigatePayload } from '../shared/types/app-navigation'
import type {
  TerminalOutputEvent,
  TerminalExitEvent,
  ApiStreamChunkEvent,
  ApiStreamErrorEvent,
  ApiStreamDoneEvent,
  ApiStreamRetryEvent,
  PlatformInfo,
  DataPaths,
  ServiceStatus,
  PopoutWorkbenchSeed,
  TemplateImportResult,
} from '../shared/types/electron-bridge'
import type { ToolPreferences } from '../shared/types/tool-types'
import type { SkillPreferences, SkillPreferencesPatch, SkillDefinition } from '../shared/types/skill-types'
import type { MemoryEntry, MemorySearchInput } from '../shared/types/memory'
import type { MemoryPageType, PageOp } from '../shared/memory-pages'
import type { KnowledgeFile, KnowledgeBase, KnowledgeStats, KnowledgeImportResult, KnowledgeListOptions, KnowledgeListResult } from '../shared/types/knowledge'
import type { MCPManagedServer, MCPClientConfig, MCPToolCallResult } from '../shared/types/electron-bridge'
import type { GitAction, GitResult } from '../shared/types/git'
import type { AgentSessionCreateOptions, StatusSnapshot } from '../shared/agent-protocol'
import type { ChatCommand } from '../shared/chat-commands'
import type { ImmersiveShortcutAction } from '../shared/immersive-shortcuts'

const electronAPI = {
  // Window chrome. Static for the process lifetime, so the renderer can reserve room
  // for the native window controls synchronously on first paint.
  getWindowControls: (): WindowControlsLayout => resolveWindowControlsLayout(process.platform),
  // Mask watcher → native caption buttons pre-dimmed while a global modal is
  // open. Fire-and-forget: it is a visual state, not a request with a reply.
  setTitleBarMaskAlpha: (alpha: number): void => ipcRenderer.send(IPC_CHANNELS.WINDOW_SET_TITLE_BAR_MASK, alpha),

  // Debug
  // ── Projects (welcome page picker; management UI removed) ──
  projectList: () => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_LIST),
  projectGet: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_GET, id),
  // Project input/patch types are the shared ones (ProjectCreateInput /
  // ProjectUpdateInput) — inline copies here went stale the day overview was
  // added (2026-09-18): the payload passes through untouched at runtime, but
  // an inline shape silently drops new fields from the typed surface.
  projectCreate: (input: ProjectCreateInput) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_CREATE, input),
  projectUpdate: (id: string, patch: ProjectUpdateInput) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_UPDATE, id, patch),
  projectDelete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_DELETE, id),
  projectValidateDir: (workspaceDir: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_VALIDATE_DIR, workspaceDir),
  projectReorder: (orderedIds: string[]) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_REORDER, orderedIds),
  setConversationProject: (id: string, projectId: string) => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SET_PROJECT, id, projectId),
  getConversationWorkspaceDir: (id: string): Promise<string | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_WORKSPACE_DIR, id),
  setConversationWorkspaceDir: (id: string, workspaceDir: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SET_WORKSPACE_DIR, id, workspaceDir),
  setConversationApprovalMode: (id: string, mode: unknown, source?: 'user' | 'derived') =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SET_APPROVAL_MODE, id, mode, source),
  setConversationProfile: (id: string, profileId: string | null, source?: 'user' | 'derived') =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SET_PROFILE, id, profileId, source),
  setConversationPlanMode: (id: string, enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SET_PLAN_MODE, id, enabled),
  setConversationWorkMode: (id: string, mode: WorkMode) =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SET_WORK_MODE, id, mode),
  // ── PLAN-workflow-engine：工作流 + 流水线 ──
  pipelineWorkflows: (op: 'list' | 'get' | 'save' | 'delete' | 'toggle', arg?: unknown) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_WORKFLOWS, op, arg),
  pipelineRun: (params: { workflowId: string; objective?: string; plans: string[]; workspaceDir: string; vars?: Record<string, string>; approvalMode?: string; profileId?: string }) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_RUN, params),
  pipelineStop: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_STOP, runId),
  pipelineRerun: (runId: string, mode: 'fresh' | 'resume') => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_RERUN, runId, mode),
  pipelineRuns: (runId?: string, limit?: number) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_RUNS, runId, limit),
  pipelineBatchRun: (params: { workflowId: string; csvPath?: string }) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_BATCH_RUN, params),
  pipelineBatchStop: (batchId: string) => ipcRenderer.invoke(IPC_CHANNELS.PIPELINE_BATCH_STOP, batchId),
  // ── PLAN-share-import-export：分享 ──
  shareExport: (items: Array<{ kind: 'routine' | 'workflow'; id: string }>) => ipcRenderer.invoke(IPC_CHANNELS.SHARE_EXPORT, items),
  shareImportPreview: () => ipcRenderer.invoke(IPC_CHANNELS.SHARE_IMPORT_PREVIEW),
  shareImportCommit: (params: { importToken: string; resolutions: Array<{ index: number; mode: 'create' | 'overwrite' | 'skip'; targetId?: string }> }) =>
    ipcRenderer.invoke(IPC_CHANNELS.SHARE_IMPORT_COMMIT, params),
  routineList: () => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_LIST),
  routineGet: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_GET, id),
  routineCreate: (input: Record<string, unknown>) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_CREATE, input),
  routineUpdate: (id: string, patch: Record<string, unknown>) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_UPDATE, id, patch),
  routineDelete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_DELETE, id),
  routineToggle: (id: string, enabled: boolean) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_TOGGLE, id, enabled),
  routineRun: (id: string, params?: Record<string, string>) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_RUN, id, params),
  routineRunStop: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_RUN_STOP, runId),
  routineRuns: (routineId?: string, limit?: number) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_RUNS, routineId, limit),
  routineRunDelete: (runId: string) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_RUN_DELETE, runId),
  routineRunsClear: (routineId: string) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_RUNS_CLEAR, routineId),
  routineRunsPrune: (days?: number) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_RUNS_PRUNE, days),
  // Batch mode (PLAN-routine-batch)
  routineBatchRun: (id: string, concurrency?: number, timeoutMinutes?: number) =>
    ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_BATCH_RUN, id, concurrency, timeoutMinutes),
  routineBatchStop: (parentRunId: string) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_BATCH_STOP, parentRunId),
  routineBatchResume: (parentRunId: string) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_BATCH_RESUME, parentRunId),
  routineBatchItems: (parentRunId: string) => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_BATCH_ITEMS, parentRunId),
  routineTriggersInfo: (): Promise<{ port: number }> => ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_TRIGGERS_INFO),
  routineCsvPreview: (filePath: string, params?: Array<{ key: string; label: string; required?: boolean; default?: string }>) =>
    ipcRenderer.invoke(IPC_CHANNELS.ROUTINE_CSV_PREVIEW, filePath, params),
  toolList: () => ipcRenderer.invoke(IPC_CHANNELS.TOOL_LIST),
  toolGet: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.TOOL_GET, id),
  toolCreate: (input: { name: string; description?: string; category?: string; capabilities?: string[] }) =>
    ipcRenderer.invoke(IPC_CHANNELS.TOOL_CREATE, input),
  toolUpdate: (id: string, patch: Record<string, unknown>) => ipcRenderer.invoke(IPC_CHANNELS.TOOL_UPDATE, id, patch),
  toolDelete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.TOOL_DELETE, id),
  toolDuplicate: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.TOOL_DUPLICATE, id),
  toolReadHtml: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.TOOL_READ_HTML, id),
  toolWriteHtml: (id: string, html: string) => ipcRenderer.invoke(IPC_CHANNELS.TOOL_WRITE_HTML, id, html),
  toolGetDeletedPresets: () => ipcRenderer.invoke(IPC_CHANNELS.TOOL_DELETED_PRESETS),
  toolRestorePresets: () => ipcRenderer.invoke(IPC_CHANNELS.TOOL_RESTORE_PRESETS),
  browserRunCode: (code: string, opts?: { timeoutMs?: number; conversationId?: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_RUN_CODE, { code, timeoutMs: opts?.timeoutMs, scopeId: opts?.conversationId }),
  scriptRunCode: (code: string, opts?: { timeoutMs?: number; conversationId?: string; denyInstructionWrites?: boolean }) =>
    ipcRenderer.invoke(IPC_CHANNELS.SCRIPT_RUN_CODE, {
      code,
      timeoutMs: opts?.timeoutMs,
      scopeId: opts?.conversationId,
      denyInstructionWrites: opts?.denyInstructionWrites,
    }),
  hostedToolCall: (tool: string, args: Record<string, unknown>, opts: { sessionId: string; timeoutMs?: number }) =>
    ipcRenderer.invoke(IPC_CHANNELS.HOSTED_TOOL_CALL, tool, args, opts),
  // Browser pane (A-M5): chrome state / width / user tab actions + live updates.
  browserPaneSetState: (state: BrowserPaneState) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PANE_STATE, state),
  browserPaneSetWidth: (width: number) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PANE_WIDTH, width),
  // 窗口大小与缩放（2026-11-28）：虚拟视口 + 缩放档，全局显示设置。
  browserPaneSetDisplay: (display: PaneDisplayInput) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PANE_DISPLAY, display),
  browserPaneAction: (action: Record<string, unknown>) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PANE_ACTION, action),
  // `<webview>` guest mirror (PLAN-webview-pivot wave 2).
  browserPaneGuestManifest: (): Promise<PaneGuestTab[]> => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PANE_GUEST_MANIFEST),
  browserPaneGuestCreated: (payload: PaneGuestCreatedPayload): Promise<boolean> =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PANE_GUEST_CREATED, payload),
  browserPaneGuestAttached: (payload: PaneGuestAttachedPayload): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PANE_GUEST_ATTACHED, payload),
  browserPaneGuestDestroyed: (payload: PaneGuestDestroyedPayload): void =>
    ipcRenderer.send(IPC_CHANNELS.BROWSER_PANE_GUEST_DESTROYED, payload),
  onBrowserPaneGuestEnsure: (cb: (tab: PaneGuestTab) => void) => {
    const listener = (_event: unknown, tab: PaneGuestTab) => cb(tab)
    ipcRenderer.on(IPC_CHANNELS.BROWSER_PANE_GUEST_ENSURE, listener as never)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_PANE_GUEST_ENSURE, listener as never)
  },
  onBrowserPaneGuestRemove: (cb: (payload: PaneGuestRemovePayload) => void) => {
    const listener = (_event: unknown, payload: PaneGuestRemovePayload) => cb(payload)
    ipcRenderer.on(IPC_CHANNELS.BROWSER_PANE_GUEST_REMOVE, listener as never)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_PANE_GUEST_REMOVE, listener as never)
  },
  browserHistoryQuery: (text: string): Promise<Array<{ url: string; title: string | null; visitCount: number; lastVisitAt: number }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_QUERY, text),
  browserHistoryClear: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY_CLEAR),
  browserFavoriteAdd: (url: string, title?: string): Promise<{ ok: boolean; url: string; created: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_FAVORITE_ADD, url, title),
  browserFavoriteRemove: (url: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_FAVORITE_REMOVE, url),
  browserFavoriteList: (): Promise<Array<{ url: string; title: string | null; createdAt: number; updatedAt: number }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_FAVORITE_LIST),
  browserFavoriteQuery: (text: string, limit?: number): Promise<Array<{ url: string; title: string | null; createdAt: number; updatedAt: number }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_FAVORITE_QUERY, text, limit),
  browserFavoriteHas: (url: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_FAVORITE_HAS, url),
  onBrowserPaneUpdate: (cb: (update: unknown) => void) => {
    const listener = (_event: unknown, update: unknown) => cb(update)
    ipcRenderer.on(IPC_CHANNELS.BROWSER_PANE_UPDATE, listener as never)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_PANE_UPDATE, listener as never)
  },
  toolBridgeInvoke: (toolId: string, method: string, params: Record<string, unknown>) =>
    ipcRenderer.invoke(IPC_CHANNELS.TOOLBRIDGE_INVOKE, toolId, method, params),

  dbCheck: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.DB_CHECK),
  // Fire-and-forget diagnostic line → main.log (renderer console is not
  // captured there). No reply, so a slow/failed disk append cannot hold up a
  // request; the main-side handler bounds both strings.
  logDiagnostic: (source: string, message: string): void =>
    ipcRenderer.send(IPC_CHANNELS.APP_LOG_DIAGNOSTIC, source, message),

  // Conversations
  listConversations: (): Promise<ConversationIndexEntry[]> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_LIST),
  getConversation: (id: string): Promise<Conversation | null> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET, id),
  hydrateConversation: (id: string, maxContentLength?: number): Promise<Conversation | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_HYDRATE, id, maxContentLength),
  saveConversation: (conv: Conversation): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SAVE, conv),
  saveConversationSync: (conv: Conversation): void => {
    ipcRenderer.sendSync(IPC_CHANNELS.CONVERSATION_SAVE_SYNC, conv)
  },
  appendConversationMessages: (convId: string, title: string, messages: Message[], meta?: ConversationPersistMeta): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_APPEND_MESSAGES, convId, title, messages, meta),
  appendConversationMessagesSync: (convId: string, title: string, messages: Message[], meta?: ConversationPersistMeta): void => {
    ipcRenderer.sendSync(IPC_CHANNELS.CONVERSATION_APPEND_MESSAGES_SYNC, convId, title, messages, meta)
  },
  saveForkSeed: (input: SaveForkSeedRequest): Promise<string> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SAVE_FORK_SEED, input),
  updateMessageMetadata: (msgId: string, data: { liked?: boolean; favorited?: boolean }): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_UPDATE_MESSAGE_METADATA, msgId, data),
  deleteConversation: (id: string, opts?: { hard?: boolean; deleteWorkspace?: boolean }): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_DELETE, id, opts),
  restoreConversation: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_RESTORE, id),
  forkConversation: (sourceId: string, upToMessageId: string, title?: string, opts?: { newWorktree?: boolean }) =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_FORK, sourceId, upToMessageId, title, opts),
  updateConversationTitle: (id: string, title: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_UPDATE_TITLE, id, title),
  updateConversationSummary: (id: string, summary: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_UPDATE_SUMMARY, id, summary),
  updateConversationKeywords: (id: string, keywords: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_UPDATE_KEYWORDS, id, keywords),
  toggleConversationPin: (id: string, pinned: boolean): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_TOGGLE_PIN, id, pinned),
  touchConversation: (id: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_TOUCH, id),
  saveConversationPlan: (id: string, planJson: string | null): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SAVE_PLAN, id, planJson),
  getConversationPlan: (id: string): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_PLAN, id),
  getToolResult: (
    ids: string[],
  ): Promise<
    Array<{ ref_id: string; conversation_id: string; message_id: string; block_index: number; tool_use_id: string; content: string; is_error: number }>
  > => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_TOOL_RESULT, ids),
  searchToolResults: (
    conversationId: string,
    filters: { query?: string; path?: string; tool?: string; limit?: number },
  ): Promise<Array<{ ref_id: string; tool_name: string | null; is_error: number; content: string }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SEARCH_TOOL_RESULTS, conversationId, filters),
  persistToolResults: (convId: string, results: ToolResultBatchEntry[]): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_PERSIST_TOOL_RESULTS, convId, results),
  getConversationExtractedMsgCount: (id: string): Promise<number> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_EXTRACTED_MSG_COUNT, id),
  updateConversationExtractedMsgCount: (id: string, count: number): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_UPDATE_EXTRACTED_MSG_COUNT, id, count),
  getConversationExperienceExtractedCount: (id: string): Promise<number> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_EXPERIENCE_EXTRACTED_COUNT, id),
  updateConversationExperienceExtractedCount: (id: string, count: number): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_UPDATE_EXPERIENCE_EXTRACTED_COUNT, id, count),
  listConversationsForMemory: (opts: {
    afterTime?: string
    beforeTime?: string
    limit?: number
  }): Promise<Array<{ id: string; title: string; summary: string | null; keywords: string | null; updatedAt: string }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_LIST_FOR_MEMORY, opts),
  conversationExists: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_EXISTS, id),
  searchConversationsByKeyword: (
    query: string,
    limit?: number,
    dateFilter?: Record<string, string>,
  ): Promise<Array<{ id: string; title: string; summary: string | null; keywords: string | null; updatedAt: string }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SEARCH_KEYWORD, query, limit, dateFilter),
  searchMessagesByKeyword: (
    query: string,
    limit?: number,
  ): Promise<Array<{ conversationId: string; conversationTitle: string; role: 'user' | 'assistant'; snippet: string; createdAt: string }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_SEARCH_MESSAGES, query, limit),
  getConversationLastUserMessage: (id: string): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_LAST_USER_MESSAGE, id),

  // Token Statistics
  getTokenStats: (): Promise<TokenStats> => ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_TOKEN_STATS),
  /** 回检面板聚合报表（windowDays: 7/30，null = 全部）。 */
  getUsageAnalytics: (windowDays: number | null): Promise<UsageAnalytics> =>
    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_USAGE_ANALYTICS, windowDays),

  // Settings
  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET),
  setSettings: (settings: AppSettings): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SET, settings),
  onSettingsChanged: (callback: (settings: AppSettings) => void): (() => void) => {
    const listener = (_e: unknown, settings: AppSettings): void => callback(settings)
    ipcRenderer.on(IPC_CHANNELS.SETTINGS_CHANGED, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SETTINGS_CHANGED, listener)
    }
  },
  onAppNavigate: (callback: (view: AppNavigatePayload) => void): (() => void) => {
    const listener = (_e: unknown, view: AppNavigatePayload): void => callback(view)
    ipcRenderer.on(IPC_CHANNELS.APP_NAVIGATE, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.APP_NAVIGATE, listener)
    }
  },

  // Tools
  getToolPreferences: (): Promise<ToolPreferences> => ipcRenderer.invoke(IPC_CHANNELS.TOOLS_GET_PREFERENCES),
  setToolPreferences: (prefs: ToolPreferences): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TOOLS_SET_PREFERENCES, prefs),

  // Skills
  getSkillPreferences: (): Promise<SkillPreferences> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_GET_PREFERENCES),
  setSkillPreferences: (prefs: SkillPreferences): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_SET_PREFERENCES, prefs),
  updateSkillPreferences: (patch: SkillPreferencesPatch): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_UPDATE_PREFERENCES, patch),

  // Skills - Import
  importSkill: (): Promise<{ imported: SkillDefinition[]; errors: string[]; warnings: string[] } | null> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_IMPORT),
  importTemplate: (): Promise<TemplateImportResult | null> => ipcRenderer.invoke(IPC_CHANNELS.TEMPLATE_IMPORT),
  listImportedSkills: (): Promise<SkillDefinition[]> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_LIST_IMPORTED),
  listChatCommands: (input?: { workspaceDir?: string; projectId?: string }): Promise<ChatCommand[]> => ipcRenderer.invoke(IPC_CHANNELS.CHAT_COMMANDS_LIST, input),
  deleteImportedSkill: (name: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_DELETE_IMPORTED, name),
  ensureBuiltInSkills: (skills: SkillDefinition[]): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_ENSURE_BUILT_IN, skills),
  installSkill: (name: string): Promise<SkillDefinition | null> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_INSTALL, name),
  readSkillRaw: (name: string): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_READ_RAW, name),
  writeSkill: (skill: SkillDefinition): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_WRITE, skill),
  writeSkillSource: (content: string, expectedName?: string): Promise<{ ok: true; skill: SkillDefinition } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.SKILLS_WRITE_SOURCE, content, expectedName),
  listSkillFiles: (name: string): Promise<string[]> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_LIST_FILES, name),
  readSkillFile: (name: string, relPath: string): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.SKILLS_READ_FILE, name, relPath),
  // 技能使用计数（2026-10-27）
  recordSkillUse: (name: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SKILL_USE_RECORD, name),
  listSkillUses: (): Promise<Record<string, { useCount: number; lastUsedAt: string | null; installedAt: string | null }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.SKILL_USE_LIST),

  // Terminal
  executeCommand: (command: string, cwd?: string, timeoutMs?: number): Promise<string> =>
    ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_EXECUTE, command, cwd, timeoutMs),
  execCommandSync: (command: string, cwd?: string, timeoutMs?: number): Promise<{ output: string; code: number | null }> =>
    ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_EXEC_SYNC, command, cwd, timeoutMs),
  killCommand: (processId: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_KILL, processId),
  // Background process mode (P0-3) + session exec allowlist (P0-2) — see the
  // channel comments in ipc-channels.ts.
  executeBackground: (command: string, cwd?: string): Promise<{ pid: number }> => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_EXECUTE_BACKGROUND, command, cwd),
  execLogs: (pid: number, tailBytes?: number): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_EXEC_LOGS, pid, tailBytes),
  execKill: (pid: number): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_EXEC_KILL, pid),
  // Foreground → background promotion (PLAN-background-tasks A). The engine
  // reaches this through the main-process host; the bridge shape exists for
  // the PulseHost contract like execLogs/execKill above.
  promoteToBackground: (processId: string): Promise<{ pid: number } | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.TERMINAL_PROMOTE_BACKGROUND, processId),
  getExecAllowlist: (): Promise<string[]> => ipcRenderer.invoke(IPC_CHANNELS.EXEC_ALLOWLIST_GET),
  addExecAllowlist: (prefix: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.EXEC_ALLOWLIST_ADD, prefix),
  onTerminalOutput: (callback: (data: TerminalOutputEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: TerminalOutputEvent) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.TERMINAL_OUTPUT, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.TERMINAL_OUTPUT, handler)
  },
  onTerminalExit: (callback: (data: TerminalExitEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: TerminalExitEvent) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.TERMINAL_EXIT, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.TERMINAL_EXIT, handler)
  },
  onTerminalError: (callback: (data: { processId: string; message: string }) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: { processId: string; message: string }) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.TERMINAL_ERROR, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.TERMINAL_ERROR, handler)
  },

  // Git
  gitInvoke: (action: GitAction): Promise<GitResult> => ipcRenderer.invoke(IPC_CHANNELS.GIT_INVOKE, action),

  // API Proxy
  apiFetchStream: (
    requestId: string,
    url: string,
    options?: {
      method?: string
      headers?: Record<string, string>
      body?: string | object
      profileId?: string
      /** Session identity (2026-11-20) — llm-request hook context only. */
      sessionId?: string
      taskId?: string
      turnIndex?: number
      /** Non-wire dump policy metadata: subagent requests are sampled/capped. */
      agentRole?: 'main' | 'subagent'
    },
  ): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.API_FETCH_STREAM, requestId, url, options || {}),
  apiAbortStream: (requestId: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.API_ABORT_STREAM, requestId),
  onApiStreamChunk: (callback: (data: ApiStreamChunkEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: ApiStreamChunkEvent) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.API_STREAM_CHUNK, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.API_STREAM_CHUNK, handler)
  },
  onApiStreamError: (callback: (data: ApiStreamErrorEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: ApiStreamErrorEvent) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.API_STREAM_ERROR, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.API_STREAM_ERROR, handler)
  },
  onApiStreamDone: (callback: (data: ApiStreamDoneEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: ApiStreamDoneEvent) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.API_STREAM_DONE, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.API_STREAM_DONE, handler)
  },
  onApiStreamRetry: (callback: (data: ApiStreamRetryEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: ApiStreamRetryEvent) => callback(data)
    ipcRenderer.on(IPC_CHANNELS.API_STREAM_RETRY, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.API_STREAM_RETRY, handler)
  },
  onSystemResumed: (callback: () => void): (() => void) => {
    const handler = () => callback()
    ipcRenderer.on(IPC_CHANNELS.APP_SYSTEM_RESUMED, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.APP_SYSTEM_RESUMED, handler)
  },
  systemResumedAck: (): void => {
    ipcRenderer.send(IPC_CHANNELS.APP_SYSTEM_RESUMED_ACK)
  },
  setActiveConversation: (conversationId: string | null): void => {
    ipcRenderer.send(IPC_CHANNELS.APP_SET_ACTIVE_CONVERSATION, conversationId)
  },
  consumeCrashRecoveryConversation: (): Promise<string | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.APP_CONSUME_CRASH_RECOVERY),
  onHooksCompleted: (callback: () => void): (() => void) => {
    const handler = () => callback()
    ipcRenderer.on(IPC_CHANNELS.APP_HOOKS_COMPLETED, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.APP_HOOKS_COMPLETED, handler)
  },
  onMcpServersChanged: (callback: () => void): (() => void) => {
    const handler = () => callback()
    ipcRenderer.on(IPC_CHANNELS.MCP_SERVERS_CHANGED, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.MCP_SERVERS_CHANGED, handler)
  },
  onSkillsChanged: (callback: () => void): (() => void) => {
    const handler = () => callback()
    ipcRenderer.on(IPC_CHANNELS.SKILLS_CHANGED, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.SKILLS_CHANGED, handler)
  },
  // 原生菜单 / 加速键动作（AppLayout 消费；payload 是 MenuActionId 字符串）
  onMenuAction: (callback: (action: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, action: string) => callback(action)
    ipcRenderer.on(IPC_CHANNELS.MENU_ACTION, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.MENU_ACTION, handler)
  },

  // Non-streaming fetch via main process (avoids CORS)
  apiFetch: (
    url: string,
    options?: { method?: string; headers?: Record<string, string>; body?: string; withProfileHeaders?: boolean; profileId?: string },
  ): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.API_FETCH, url, options || {}),

  // App / Platform Info
  getPlatformInfo: (): Promise<PlatformInfo> => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_PLATFORM_INFO),
  getDataPaths: (): Promise<DataPaths> => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_DATA_PATHS),
  openFolder: (folderPath: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SHELL_OPEN_FOLDER, folderPath),
  // Reveal an item in the file manager (selects it in its parent folder) —
  // the preview ⋯ menu's 「打开所在文件夹」.
  revealItem: (itemPath: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SHELL_REVEAL_ITEM, itemPath),
  // 输入框右键：请主进程弹原生编辑菜单（剪切/复制/粘贴/全选 roles）。
  // fire-and-forget（popup 无结果可等）；调度纪律见 CONTEXT_MENU_EDIT 的注释。
  // 工作区编辑器有选区时带 askText，主进程菜单点「提问」经 EDIT_ASK 回送。
  showContextMenuEdit: (options?: { askText?: string; askLabel?: string }): void =>
    ipcRenderer.send(IPC_CHANNELS.CONTEXT_MENU_EDIT, options),
  onContextMenuEditAsk: (cb: (text: string) => void) => {
    const listener = (_event: unknown, text: string) => cb(text)
    ipcRenderer.on(IPC_CHANNELS.CONTEXT_MENU_EDIT_ASK, listener as never)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.CONTEXT_MENU_EDIT_ASK, listener as never)
  },
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SHELL_OPEN_EXTERNAL, url),
  getFileStat: (filePath: string): Promise<{ size: number; birthtime: string; mtime: string; isDirectory: boolean } | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.FILE_STAT, filePath),
  // Synchronous, no IPC: the disk path behind a pasted/dropped File. Electron
  // 33 removed the runtime `File.path` (the ambient `interface File { path }`
  // in electron.d.ts still declares it, so the renderer's read typechecks and
  // evaluates undefined — every pasted/dropped file was silently dropped
  // before this existed). webUtils is the only remaining source, and it lives
  // here in the preload, where contextBridge hands the File through intact
  // (measured, even under this app's `sandbox: true`). A non-File throws —
  // caught so the renderer sees '' and falls to the image-blob branch instead
  // of losing the whole batch to one exception.
  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },

  // Dialog
  showDialog: (options: {
    type: 'choice' | 'prompt'
    title: string
    message: string
    choices?: string[]
  }): Promise<{ value: string | null; cancelled: boolean }> => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SHOW, options),
  showSaveDialog: (options: {
    defaultName?: string
    filters?: Array<{ name: string; extensions: string[] }>
  }): Promise<{ filePath: string | null; canceled: boolean }> => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SHOW_SAVE, options),
  showOpenDialog: (options?: {
    properties?: Array<'openFile' | 'openDirectory' | 'multiSelections'>
    filters?: Array<{ name: string; extensions: string[] }>
  }): Promise<{ filePaths: string[]; canceled: boolean }> => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SHOW_OPEN, options ?? {}),

  // ── File operations ──
  readFile: (filePath: string): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_READ_FILE, filePath),
  getTaskBaseline: (
    conversationId: string,
    filePath: string,
  ): Promise<import('../shared/preview/task-baseline').TaskBaseline | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.PREVIEW_GET_TASK_BASELINE, conversationId, filePath),
  readFileBinary: (filePath: string): Promise<string | null> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_READ_FILE_BINARY, filePath),
  listDir: (dirPath: string): Promise<{ entries: Array<{ name: string; path: string; isDir: boolean }> } | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_LIST_DIR, dirPath),
  deletePath: (target: string): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_DELETE_PATH, target),
  createDir: (dirPath: string): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_CREATE_DIR, dirPath),
  renamePath: (oldPath: string, newName: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_RENAME_PATH, oldPath, newName),
  searchWorkspace: (input: {
    query: string
    dir: string
    caseSensitive?: boolean
    maxResults?: number
    regex?: boolean
    include?: string[]
    exclude?: string[]
    context?: number
    outputMode?: 'content' | 'files_with_matches' | 'count'
  }): Promise<{ ok: boolean; lines?: string[]; truncated?: boolean; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_SEARCH_WORKSPACE, input),
  readFilePage: (input: {
    filePath: string
    offset?: number
    limit?: number
    pattern?: string
    context?: number
  }): Promise<{
    ok: boolean
    content?: string
    totalLines?: number
    size?: number
    mtime?: string
    segments?: Array<{ start: number; lines: string[] }>
    matchCount?: number
    truncated?: boolean
    error?: string
  }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_READ_FILE_PAGE, input),
  findFiles: (input: { dir: string; pattern?: string; maxDepth?: number; type?: 'f' | 'd'; maxResults?: number }): Promise<{
    ok: boolean
    paths?: string[]
    truncated?: boolean
    error?: string
  }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_FIND_FILES, input),
  listDirectory: (input: { dirPath: string; recursive?: boolean; offset?: number; limit?: number }): Promise<{
    ok: boolean
    entries?: Array<{ name: string; path: string; isDir: boolean; size: number; mtime: string; mode: string }>
    paths?: string[]
    truncated?: boolean
    error?: string
  }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_LIST_DIRECTORY, input),
  editFile: (input: {
    filePath: string
    oldStr: string
    newStr: string
    multi: boolean
  }): Promise<{ success: boolean; replacements: number; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_EDIT_FILE, input),
  // ── 代码符号索引（2026-12-31 第一刀）──
  codeIndexEnsure: (root: string, waitMs?: number): Promise<import('../shared/types/code-index').CodeIndexStatus> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_ENSURE, root, waitMs),
  codeIndexStatus: (root: string): Promise<import('../shared/types/code-index').CodeIndexStatus> => ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_STATUS, root),
  codeIndexOutline: (root: string, path: string): Promise<import('../shared/types/code-index').OutlineResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_OUTLINE, root, path),
  codeIndexDefinition: (root: string, path: string, line: number, col: number): Promise<import('../shared/types/code-index').DefinitionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_DEFINITION, root, path, line, col),
  codeIndexReferences: (root: string, path: string, line: number, col: number): Promise<import('../shared/types/code-index').ReferencesResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_REFERENCES, root, path, line, col),
  codeIndexGraph: (root: string, input: import('../shared/types/code-graph').CodeGraphInput): Promise<import('../shared/types/code-graph').CodeGraphResult> => ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_GRAPH, root, input),
  codeIndexHover: (root: string, path: string, line: number, col: number): Promise<import('../shared/types/code-index').HoverResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_HOVER, root, path, line, col),
  codeIndexComplete: (root: string, path: string, line: number, col: number, text?: string): Promise<import('../shared/types/code-index').CompletionsResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_COMPLETE, root, path, line, col, text),
  codeIndexCompletionInfo: (root: string, path: string, line: number, col: number, name: string, text?: string, source?: string, data?: unknown): Promise<import('../shared/types/code-index').CompletionInfoResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_COMPLETION_INFO, root, path, line, col, name, text, source, data),
  codeIndexDiagnostics: (root: string, path: string, text?: string): Promise<import('../shared/types/code-index').DiagnosticsResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_DIAGNOSTICS, root, path, text),
  codeIndexFormat: (root: string, path: string, text?: string, formatOpts?: import('../shared/types/code-index').CodeFormatOptions): Promise<import('../shared/types/code-index').FormatResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_FORMAT, root, path, text, formatOpts),
  codeIndexRename: (root: string, path: string, line: number, col: number, newName: string, text?: string): Promise<import('../shared/types/code-index').RenameResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_RENAME, root, path, line, col, newName, text),
  codeIndexCodeActions: (root: string, path: string, line: number, col: number, text?: string): Promise<import('../shared/types/code-index').CodeActionsResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_CODE_ACTIONS, root, path, line, col, text),
  codeIndexApplyEdits: (root: string, files: import('../shared/types/code-index').TextEditFile[]): Promise<import('../shared/types/code-index').ApplyEditsResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.CODE_INDEX_APPLY_EDITS, root, files),
  writeFile: (input: { filePath: string; content: string; append?: boolean; expectContent?: string }): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_WRITE_FILE, input),
  editDocx: (input: { filePath: string; ops: unknown; workspaceDir?: string; dryRun?: boolean }): Promise<unknown> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_EDIT_DOCX, input),
  editPptx: (input: { filePath: string; ops: unknown; workspaceDir?: string; dryRun?: boolean }): Promise<unknown> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_EDIT_PPTX, input),
  editXlsx: (input: { filePath: string; ops: unknown; workspaceDir?: string; dryRun?: boolean }): Promise<unknown> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_EDIT_XLSX, input),
  inspectOffice: (input: { filePath: string }): Promise<unknown> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_INSPECT_OFFICE, input),
  readOffice: (input: {
    filePath: string
    offset?: number
    limit?: number
    tables?: boolean
    sheet?: string
    range?: string
    slide?: number
    outline?: boolean
  }): Promise<unknown> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_READ_OFFICE, input),
  searchOffice: (input: { filePath: string; query: string; regex?: boolean; caseSensitive?: boolean; sheet?: string; slide?: number }): Promise<unknown> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_SEARCH_OFFICE, input),
  // 钉子要求单行形状（office-export-service.test.ts 的 /exportDocument: \(input: \{ format: string…/ 正则逐字匹配，多行即红）
  // prettier-ignore
  exportDocument: (input: { format: string; content?: string; sourcePath?: string; htmlPath?: string; blocks?: unknown; design?: unknown; fontSize?: number; filePath: string }): Promise<unknown> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_EXPORT_DOCUMENT, input),
  convertFileToMarkdown: (filePath: string): Promise<{ content: string; cachePath: string; hit: boolean } | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_CONVERT_TO_MARKDOWN, filePath),
  ocrImage: (filePath: string, opts?: { crop?: { x0: number; y0: number; x1: number; y1: number }; detLimit?: number; tile?: boolean }): Promise<{
    text: string
    lines: Array<{ text: string; score: number; box: { x0: number; y0: number; x1: number; y1: number } }>
    dropped: Array<{ text: string; score: number; box: { x0: number; y0: number; x1: number; y1: number } }>
    width: number
    height: number
    originalWidth: number
    originalHeight: number
    detWidth: number
    detHeight: number
    crop?: { x0: number; y0: number; x1: number; y1: number }
    tile?: { bands: number }
    ms: number
  }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_OCR_IMAGE, filePath, opts),
  // ── 语音输入（PLAN-voice-input §3.6）──
  asrGetState: (): Promise<{
    engine: { dir: string; source: string; version: string; platform: string } | null
    engineError: string | null
    numThreads: number
    catalog: {
      family: string
      engineReq: string
      error: string | null
      models: Array<{
        modelId: string
        displayName: string
        version: string
        languages: string[]
        expectedZip: string
        zipSha256: string
        sizeText: string
        helpUrl: string
        installed: boolean
      }>
    }
  }> => ipcRenderer.invoke(IPC_CHANNELS.ASR_GET_STATE),
  // samples 必须是 16k 单声道 Float32Array（下混/重采样在渲染端 audio-decode 完成）；
  // structured clone 过 IPC 后主进程侧 transfer 给 worker，渲染端的副本不受影响。
  asrTranscribe: (samples: Float32Array, sampleRate: number, opts?: { language?: string }): Promise<{ text: string; ms: number }> =>
    ipcRenderer.invoke(IPC_CHANNELS.ASR_TRANSCRIBE, samples, sampleRate, opts),
  // 预热（不转写）：主进程后台起子进程 + 加载模型，invoke 立即 resolve。
  asrWarmup: (opts?: { language?: string }): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.ASR_WARMUP, opts),
  asrImportModel: (zipPath: string): Promise<
    | { ok: true; status: 'imported'; modelId: string; warning?: string }
    | { ok: false; status: 'hash-mismatch' | 'version-mismatch' | 'wrong-family' | 'invalid-zip' | 'io-error'; message: string }
  > => ipcRenderer.invoke(IPC_CHANNELS.ASR_IMPORT_MODEL, zipPath),
  asrRemoveModel: (modelId: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.ASR_REMOVE_MODEL, modelId),
  onAsrModelsChanged: (callback: () => void): (() => void) => {
    const handler = () => callback()
    ipcRenderer.on(IPC_CHANNELS.ASR_MODELS_CHANGED, handler)
    return () => ipcRenderer.removeListener(IPC_CHANNELS.ASR_MODELS_CHANGED, handler)
  },
  registerPreviewNonce: (input: { filePath: string; nonce: string }): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_REGISTER_PREVIEW_NONCE, input),
  measurePreviewFrame: (frameName: string, centerX?: boolean): Promise<{ width: number; height: number } | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_MEASURE_PREVIEW_FRAME, frameName, centerX === true),
  exportHtmlCardImage: (input: { htmlPath: string; destination: string; width?: number }): Promise<{ success: boolean; path?: string; width?: number; height?: number; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_EXPORT_HTML_CARD_IMAGE, input),
  saveBase64Image: (data: string): Promise<{ success: boolean; path: string }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_SAVE_BASE64_IMAGE, data),
  saveTextPaste: (text: string): Promise<{ success: boolean; path: string }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_SAVE_TEXT_PASTE, text),
  savePasteImage: (data: string, ext: string): Promise<{ success: boolean; path: string }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_SAVE_PASTE_IMAGE, data, ext),
  prepareImageForModel: (sourcePath: string): Promise<{ success: boolean; mediaType?: string; base64?: string; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_PREPARE_IMAGE_FOR_MODEL, sourcePath),
  copyFileToTmp: (sourcePath: string): Promise<{ success: boolean; path: string }> => ipcRenderer.invoke(IPC_CHANNELS.UTIL_COPY_FILE_TO_TMP, sourcePath),
  copyFile: (input: { sourceUrl?: string; destination: string }): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.UTIL_COPY_FILE, input),

  // Memory
  listMemories: (category?: string): Promise<MemoryEntry[]> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LIST, category),
  saveMemory: (data: { id: string; content: string; type: string; category: string; source?: string | null }): Promise<MemoryEntry> =>
    ipcRenderer.invoke(IPC_CHANNELS.MEMORY_SAVE, data),
  deleteMemory: (id: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_DELETE, id),
  countMemories: (types: string[]): Promise<number> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_COUNT, types),
  searchMemories: (data: MemorySearchInput): Promise<MemoryEntry[]> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_SEARCH, data),
  getMemoryMd: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_GET_MD),
  saveMemoryMd: (content: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_SAVE_MD, content),
  appendMemoryMd: (data: { sectionHeading: string; entry: string }): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_APPEND_MD, data),
  updateMemory: (id: string, data: { content?: string; type?: string; category?: string }): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.MEMORY_UPDATE, id, data),

  // Memory pages（PLAN-memory-wiki，2026-10-25）
  listMemoryPages: (type?: MemoryPageType) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_LIST, type),
  listExperienceFiles: () => ipcRenderer.invoke(IPC_CHANNELS.EXPERIENCE_FILE_LIST),
  getMemoryPage: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_GET, id),
  searchMemoryPages: (data: { query: string; type?: MemoryPageType; limit?: number; touch?: boolean }) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_SEARCH, data),
  applyMemoryPageOps: (ops: PageOp[]) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_APPLY_OPS, ops),
  touchMemoryPage: (pageId: string) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_TOUCH, pageId),
  setMemoryPageEnabled: (pageId: string, enabled: boolean) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_SET_ENABLED, pageId, enabled),
  distillSop: (pageId: string): Promise<{ conversationId?: string; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_DISTILL_SOP, pageId),
  deleteMemoryPage: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_DELETE, id),
  clearMemoryPages: (types: MemoryPageType[]) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_CLEAR, types),
  countMemoryPages: (type?: MemoryPageType) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_COUNT, type),
  memoryPageCatalog: () => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_PAGE_CATALOG),
  runMemorySweepNow: (): Promise<{ extracted: number; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_SWEEP_RUN),

  // MCP - Model Context Protocol
  mcpListServers: (): Promise<MCPManagedServer[]> => ipcRenderer.invoke(IPC_CHANNELS.MCP_LIST_SERVERS),
  mcpGetServer: (id: string): Promise<MCPManagedServer | null> => ipcRenderer.invoke(IPC_CHANNELS.MCP_GET_SERVER, id),
  mcpStartServer: (id: string): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.MCP_START_SERVER, id),
  mcpStopServer: (id: string): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.MCP_STOP_SERVER, id),
  mcpRestartServer: (id: string): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.MCP_RESTART_SERVER, id),
  mcpCallTool: (serverId: string, toolName: string, args: Record<string, unknown>): Promise<MCPToolCallResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.MCP_CALL_TOOL, serverId, toolName, args),
  mcpRegisterServer: (config: MCPClientConfig): Promise<{ success: boolean; server?: MCPManagedServer; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.MCP_REGISTER_SERVER, config),
  mcpUnregisterServer: (id: string): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.MCP_UNREGISTER_SERVER, id),
  mcpUpdateServer: (id: string, config: MCPClientConfig): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.MCP_UPDATE_SERVER, id, config),
  mcpReloadServers: (): Promise<{ success: boolean; servers?: MCPManagedServer[]; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.MCP_RELOAD_SERVERS),
  mcpUpdateServerSummary: (id: string, summary: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.MCP_UPDATE_SERVER_SUMMARY, id, summary),

  // Knowledge Base
  knowledgeListFiles: (status?: string): Promise<KnowledgeFile[]> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_LIST, status),
  knowledgeListAdvanced: (opts?: KnowledgeListOptions): Promise<KnowledgeListResult> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_LIST_ADVANCED, opts),
  knowledgeGetFile: (id: string): Promise<KnowledgeFile | null> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_GET, id),
  knowledgeAddFile: (filePaths: string[], baseId?: string): Promise<KnowledgeImportResult[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_ADD_FILE, filePaths, baseId),
  knowledgePrepareImport: (filePaths: string[], baseId?: string): Promise<{ existing: { id: string; filePath: string }[]; new: string[] }> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_PREPARE_IMPORT, filePaths, baseId),
  knowledgeScanFolder: (folderPath: string): Promise<{ fileCount: number; filePaths: string[] }> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_SCAN_FOLDER, folderPath),
  knowledgeAddFolder: (folderPath: string, baseId?: string): Promise<KnowledgeImportResult[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_ADD_FOLDER, folderPath, baseId),
  knowledgeAddUrl: (url: string, baseId?: string): Promise<KnowledgeImportResult> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_ADD_URL, url, baseId),
  knowledgeDelete: (id: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_DELETE, id),
  knowledgeGetRaw: (relativePath: string, baseId?: string): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_GET_RAW, relativePath, baseId),
  knowledgeGetRawPath: (relativePath: string, baseId?: string): Promise<string> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_GET_RAW_PATH, relativePath, baseId),
  knowledgeReadWiki: (relativePath?: string, baseId?: string): Promise<{ content: string | null; files: string[] | null }> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_READ_WIKI, relativePath, baseId),
  knowledgeWriteExperience: (data: { content: string; convId: string; title?: string }): Promise<KnowledgeFile> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_WRITE_EXPERIENCE, data),
  knowledgeWriteFavorite: (data: { content: string; messageId: string; conversationId: string; title?: string }): Promise<KnowledgeFile> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_WRITE_FAVORITE, data),
  knowledgeGetStats: (baseId?: string): Promise<KnowledgeStats> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_GET_STATS, baseId),
  knowledgeApplyWikiChanges: (data: {
    actions: { filePath: string; content: string }[]
    logEntry?: string
    compiledIds?: string[]
    baseId?: string
  }): Promise<{ written: number; logAppended: boolean; markedCompiled: number }> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_APPLY_WIKI_CHANGES, data),
  knowledgeUpdateStatus: (data: { id: string; status: 'compiled' }): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_UPDATE_STATUS, data),
  knowledgeClearAll: (): Promise<{ deletedRaw: number; deletedWiki: number }> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_CLEAR_ALL),
  knowledgeSearchContent: (
    query: string,
    baseId?: string,
  ): Promise<Array<{ id: string; filePath: string; title: string; sourceType: string; excerpts: string[] }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_SEARCH_CONTENT, query, baseId),
  knowledgeSearchWiki: (query: string, baseId?: string): Promise<Array<{ wikiPath: string; title: string; type: string; lineNum: number; content: string }>> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_SEARCH_WIKI, query, baseId),
  knowledgeRebuildIndex: (baseId?: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_REBUILD_INDEX, baseId),
  knowledgeGetSchema: (): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_GET_SCHEMA),
  knowledgeGetWikiDir: (baseId?: string): Promise<string> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_GET_WIKI_DIR, baseId),
  knowledgeRebuildWiki: (baseId?: string): Promise<{ clearedPages: number; resetSources: number }> =>
    ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_REBUILD_WIKI, baseId),
  knowledgeListBases: (): Promise<KnowledgeBase[]> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_BASE_LIST),
  knowledgeCreateBase: (name: string): Promise<KnowledgeBase> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_BASE_CREATE, name),
  knowledgeRenameBase: (id: string, name: string): Promise<KnowledgeBase> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_BASE_RENAME, id, name),
  knowledgeDeleteBase: (id: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_BASE_DELETE, id),
  knowledgeSetFileBase: (id: string, baseId: string): Promise<KnowledgeFile> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_SET_FILE_BASE, id, baseId),
  knowledgeSetFilesBase: (ids: string[], baseId: string): Promise<number> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_SET_FILES_BASE, ids, baseId),
  knowledgeReextract: (id: string): Promise<{ success: boolean; error?: string }> => ipcRenderer.invoke(IPC_CHANNELS.KNOWLEDGE_REEXTRACT, id),
  knowledgeAbortImport: (): void => ipcRenderer.send(IPC_CHANNELS.KNOWLEDGE_ABORT_IMPORT),

  // ── Agent sessions (engines hosted in main) ──
  agentSessionCreate: (sessionId: string, opts?: AgentSessionCreateOptions): Promise<{ sessionId: string; agentId: string; workspaceDir?: string; workspaceDangling?: { repoRoot: string | null } }> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_CREATE, sessionId, opts),
  registerSessionWorktree: (sessionId: string, treePath: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_REGISTER_WORKTREE, sessionId, treePath),
  agentSessionAsk: (sessionId: string, content: string, knowledgeBase?: { id: string; name: string } | null, forcedSkills?: string[] | null): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_ASK, sessionId, content, knowledgeBase, forcedSkills),
  agentSessionCancel: (sessionId: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_CANCEL, sessionId),
  agentSessionHistory: (sessionId: string): Promise<{ messages: unknown[]; agentId: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_HISTORY, sessionId),
  agentSessionHydrate: (sessionId: string, messages: unknown[], historySummary?: { text: string; firstKeptId: string } | null, resume?: { fromCount: number; lastId: string }): Promise<{ accepted: number; needFull?: boolean }> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_HYDRATE, sessionId, messages, historySummary, resume),
  agentSessionSnapshot: (
    sessionId: string,
  ): Promise<{ messages: unknown[]; status: StatusSnapshot; streamingBlocks: unknown[]; plan: unknown; fileChanges: unknown[]; fileTurnStart?: unknown[] } | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_SNAPSHOT, sessionId),
  agentSessionEngineCall: (sessionId: string, method: string, args?: unknown[]): Promise<unknown> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_ENGINE_CALL, sessionId, method, args ?? []),
  agentSessionRefreshOptions: (sessionId: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_REFRESH_OPTIONS, sessionId),
  // PLAN-background-tasks B/C: background-complete OS notification (title/body
  // pre-composed renderer-side, i18n lives there) and the idle-delivery entry.
  agentSessionNotifyBackgroundComplete: (title: string, body: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_NOTIFY_BACKGROUND, title, body),
  // Ordinary turn-completion OS notification (same renderer-composed shape).
  agentSessionNotifyTurnComplete: (title: string, body: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_NOTIFY_TURN_COMPLETE, title, body),
  agentSessionDeliverBackground: (sessionId: string): Promise<'delivered' | 'busy' | 'nothing'> =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_SESSION_DELIVER_BACKGROUND, sessionId),
  serviceGetStatus: (): Promise<ServiceStatus> => ipcRenderer.invoke(IPC_CHANNELS.SERVICE_GET_STATUS),
  serviceSetEnabled: (enabled: boolean): Promise<{ running: boolean; port: number | null }> => ipcRenderer.invoke(IPC_CHANNELS.SERVICE_SET_ENABLED, enabled),
  serviceSetPort: (port: number): Promise<{ running: boolean; port: number | null }> => ipcRenderer.invoke(IPC_CHANNELS.SERVICE_SET_PORT, port),
  serviceResetToken: (): Promise<{ token: string }> => ipcRenderer.invoke(IPC_CHANNELS.SERVICE_RESET_TOKEN),
  extensionExportZip: (): Promise<{ ok: boolean; path?: string; canceled?: boolean; message?: string }> =>
    ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_EXPORT_ZIP),
  onAgentSessionEvent: (callback: (event: { sessionId: string; data: unknown }) => void): (() => void) => {
    const listener = (_e: unknown, event: { sessionId: string; data: unknown }): void => callback(event)
    ipcRenderer.on(IPC_CHANNELS.AGENT_SESSION_EVENT, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.AGENT_SESSION_EVENT, listener)
    }
  },

  // ── Conversation popout ──
  popoutOpen: (convId: string, title?: string, seed?: PopoutWorkbenchSeed): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.POPOUT_OPEN, convId, title, seed),
  popoutSeed: (convId: string): Promise<PopoutWorkbenchSeed | null> => ipcRenderer.invoke(IPC_CHANNELS.POPOUT_SEED, convId),
  popoutList: (): Promise<string[]> => ipcRenderer.invoke(IPC_CHANNELS.POPOUT_LIST),
  onPopoutEvent: (callback: (event: { type: 'opened' | 'closed'; sessionId: string }) => void): (() => void) => {
    const listener = (_e: unknown, event: { type: 'opened' | 'closed'; sessionId: string }): void => callback(event)
    ipcRenderer.on(IPC_CHANNELS.POPOUT_EVENT, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.POPOUT_EVENT, listener)
    }
  },
  onConversationTitleChanged: (callback: (event: { id: string; title: string; projectId?: string }) => void): (() => void) => {
    const listener = (_e: unknown, event: { id: string; title: string; projectId?: string }): void => callback(event)
    ipcRenderer.on(IPC_CHANNELS.CONVERSATION_TITLE_CHANGED, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.CONVERSATION_TITLE_CHANGED, listener)
    }
  },
  onConversationHandoff: (callback: (event: { sessionId: string; title: string; url: string }) => void): (() => void) => {
    const listener = (_e: unknown, event: { sessionId: string; title: string; url: string }): void => callback(event)
    ipcRenderer.on(IPC_CHANNELS.CONVERSATION_HANDOFF, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.CONVERSATION_HANDOFF, listener)
    }
  },

  // ── Project (immersive) window ──
  projectWindowOpen: (projectId: string, name?: string, convId?: string): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.PROJECT_WINDOW_OPEN, projectId, name, convId),
  secondaryWatch: (sessionId: string | null): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.SECONDARY_WATCH, sessionId),
  projectWindowFocusConversation: (projectId: string, convId: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC_CHANNELS.PROJECT_WINDOW_FOCUS_CONV, projectId, convId),
  onPopoutSwitch: (callback: (event: { sessionId: string }) => void): (() => void) => {
    const listener = (_e: unknown, event: { sessionId: string }): void => callback(event)
    ipcRenderer.on(IPC_CHANNELS.POPOUT_SWITCH, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.POPOUT_SWITCH, listener)
    }
  },
  // ── Secondary-window dirty guard + immersive shortcuts (P0-4/P0-5) ──
  secondarySetDirty: (count: number): void => {
    ipcRenderer.send(IPC_CHANNELS.SECONDARY_SET_DIRTY, count)
  },
  secondaryForceClose: (): void => {
    ipcRenderer.send(IPC_CHANNELS.SECONDARY_FORCE_CLOSE)
  },
  onSecondaryCloseRequest: (callback: (event: { count: number }) => void): (() => void) => {
    const listener = (_e: unknown, event: { count: number }): void => callback(event)
    ipcRenderer.on(IPC_CHANNELS.SECONDARY_CLOSE_REQUEST, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SECONDARY_CLOSE_REQUEST, listener)
    }
  },
  onSecondaryShortcut: (callback: (event: { action: ImmersiveShortcutAction }) => void): (() => void) => {
    const listener = (_e: unknown, event: { action: ImmersiveShortcutAction }): void => callback(event)
    ipcRenderer.on(IPC_CHANNELS.SECONDARY_SHORTCUT, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.SECONDARY_SHORTCUT, listener)
    }
  },
}

contextBridge.exposeInMainWorld('electronAPI', electronAPI)

// ── Renderer health heartbeat answer ──────────────────────────────────────
// Answered from the preload, never through the api object: the reply has to
// prove that this document's JS thread and its IPC channel are alive, so it
// must not wait on React mounting. A missing answer is what makes main kill the
// process and replace it — see renderer-health.ts.
ipcRenderer.on(IPC_CHANNELS.APP_RENDERER_PING, () => {
  ipcRenderer.send(IPC_CHANNELS.APP_RENDERER_PONG)
})
