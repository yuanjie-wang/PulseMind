// ── ElectronAPI bridge contract (moved from src/renderer/src/types/electron.d.ts) ──
// The single source of truth for the preload↔main↔renderer IPC surface: every
// method here must be exposed by src/preload/index.ts and handled by a
// registered ipcMain handler. Both processes and preload import this file, so
// it must stay import-free of DOM/window/node APIs (type-only imports only).
// src/renderer/src/types/electron.d.ts re-exports everything here and adds the
// ambient `Window.electronAPI` declaration.

import type { ImmersiveShortcutAction } from '../immersive-shortcuts'
import type { Conversation, ConversationForkResult, ConversationIndexEntry, ConversationPersistMeta, Message, SaveForkSeedRequest, TokenStats, ToolResultBatchEntry, UsageAnalytics } from './conversation'
import type { WorkMode } from '../work-mode'
import type { AppSettings } from './settings'
import type { ToolPreferences } from './tool-types'
import type { SkillPreferences, SkillPreferencesPatch, SkillDefinition } from './skill-types'
import type { PipelineRun, PipelineStageRun, WorkflowDefinition } from '../workflow/types'
import type { MemoryEntry, MemorySearchInput } from './memory'
import type { MemoryPageRecord, MemoryPageType, PageOp, PageOpResult } from '../memory-pages'
import type { KnowledgeFile, KnowledgeBase, KnowledgeStats, KnowledgeImportResult, KnowledgeListOptions, KnowledgeListResult } from './knowledge'
import type {
  BrowserPaneState,
  BrowserPaneUpdate,
  PaneDisplayInput,
  PaneGuestAttachedPayload,
  PaneGuestCreatedPayload,
  PaneGuestDestroyedPayload,
  PaneGuestRemovePayload,
  PaneGuestTab,
} from '../browser/pane'
import type { GitAction, GitResult } from './git'
import type { WindowControlsLayout } from '../window-chrome'
import type { Project, ProjectCreateInput, ProjectUpdateInput } from './project'
import type { SandboxApprovalMode } from '../sandbox/policy'
import type { Routine, RoutineParam, RoutineRun } from './routine'
import type { CsvPreviewResult } from '../routine/batch'
import type { UserTool } from './user-tool'
import type { AgentSessionCreateOptions, StatusSnapshot } from '../agent-protocol'
import type { ChatCommand } from '../chat-commands'
import type { AppNavigatePayload } from './app-navigation'

/** The donor window's side-window state handed to a popout at open time
 *  (2026-10-31 ruling: 弹出携带侧边窗口的打开状态). In-memory only — main
 *  keeps it in a registry that dies with the popout window; nothing here is
 *  ever persisted. */
export interface PopoutWorkbenchSeed {
  /** 本窗的主视图模式（2026-11-04 用户裁定「对话在主窗是什么视图模式，弹出独立
   *  弹窗后要保持一致」）：主窗的 `primaryByConversation` 自 2026-11-21 起
   *  落盘，但弹窗是独立渲染进程、读写独立的 `pulsemind-workbench:secondary`
   *  key，看不到主窗那份记忆，所以仍靠 seed 携带；不携带就恒 boot 成对话优先。
   *  缺省/缺席 = 'chat'（无条目即对话优先，与 store 的读法同一条）。 */
  primary?: 'chat' | 'files' | 'browser'
  /** The donor's frontmost workbench tab; present only when the pane was open.
   *  视图模式（PLAN-layout-modes）下 donor 可能停在 'chat' tab（对话降级到
   *  侧栏）——popout 强制对话优先，应用侧的 openTab reconcile 会把它落回
   *  'workspace'，这里按全集类型放宽。 */
  workbenchTab?: 'workspace' | 'browser' | 'plan' | 'chat'
  /** The donor's open preview file tabs (paths, verbatim order). Carried even
   *  when the pane was closed — opening the workbench later restores them. */
  previewPaths?: string[]
  /** The donor's active preview tab; applied only if it is one of previewPaths. */
  activePreviewPath?: string | null
}

// --- Platform Info ---

export interface PlatformInfo {
  platform: string
  platformName: string
  release: string
  arch: string
  ripgrepPath: string | null
}

export interface DataPaths {
  dataDir: string
  skillsDir: string
  workspaceDir: string
  settingsPath: string
  knowledgeDir: string
  /** User tools (tool studio), PLAN-0.4.0 M5. */
  toolsDir?: string
}

// --- Local agent service (PLAN-0.3.5 M2.4 / PLAN-browser-extension M1.5) ---

/** One connected protocol client. The browser extension shows up as
 *  `pulsemind-extension`. */
export interface ServiceClientInfo {
  clientId: string
  sessions: number
}

export interface ServiceStatus {
  enabled: boolean
  port: number
  running: boolean
  token: string
  clients: ServiceClientInfo[]
  /** Ready-to-paste endpoint for a client's manual configuration. */
  wsUrl: string
  /** Built extension bundle to load unpacked, when it exists on disk. */
  extensionDir: string | null
}

// --- Terminal Event Types ---

export interface TerminalOutputEvent {
  processId: string
  type: 'stdout' | 'stderr'
  data: string
}

export interface TerminalExitEvent {
  processId: string
  code: number | null
  signal: string | null
  /** Directory the shell is in after the command (PLAN-lazy-tool-call §13-A).
   *  Absent for callers that do not report it (background tasks, older hosts). */
  cwd?: string
}

// --- API Proxy Event Types ---

export interface ApiStreamChunkEvent {
  requestId: string
  data: string
}

export interface ApiStreamErrorEvent {
  requestId: string
  error: string
}

export interface ApiStreamDoneEvent {
  requestId: string
}

export interface ApiStreamRetryEvent {
  requestId: string
  attempt: number
  maxRetries: number
  delay: number
  message: string
}

// --- MCP Types ---

export interface MCPToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface MCPClientConfig {
  command: string
  args: string[]
  env?: Record<string, string>
  name: string
  /** Transport type: 'stdio' (local subprocess, default), 'sse' (remote HTTP server), or 'streamable-http' (streamable HTTP) */
  transportType?: 'stdio' | 'sse' | 'streamable-http'
  /** SSE/Streamable HTTP endpoint URL (required when transportType === 'sse' or 'streamable-http') */
  url?: string
  /** Custom HTTP headers for SSE transport (e.g. Authorization) */
  headers?: Record<string, string>
  /** When true, this server's tools wait for user approval unless the session's approval mode is 'auto'. */
  requireApproval?: boolean
  /** Per tool-call timeout in ms (default 180s). The generic 60s request budget
   *  is too tight for data-heavy servers; handshake/ping keep their own budgets. */
  toolCallTimeoutMs?: number
}

export interface MCPManagedServer {
  id: string
  name: string
  config: MCPClientConfig
  status: 'stopped' | 'connecting' | 'connected' | 'error'
  error?: string
  tools: MCPToolDefinition[]
  serverInfo: { name: string; version: string } | null
  summary?: string
}

export interface MCPToolCallResult {
  success: boolean
  result?: unknown
  error?: string
}

/** 一次性模板包导入结果（2026-11-05）。zip = 整份 settings.json + 可选
 *  skills/ + 可选 hooks/ + 可选 tools/（后两者 2026-11-10 补）；settingsApplied
 *  =false 表示包里没有（或没有有效的）settings.json，settings 原样未动。
 *  warnings 含 `enc:v1:` 密钥不可迁移提示等非致命项。skills.skipped = 重名被
 *  跳过的技能（幂等重复导入是预期行为，UI 不提示）。hooks = 模板 hooks/ 的
 *  落盘摘要：imported 新写入、replaced 已备份后覆盖、unchanged 字节相同跳过、
 *  errors 逐文件故障（包外已有文件永不删除）。tools = 模板 tools/ 的落盘摘要，
 *  条目是工具 id（= 目录名），replaced 前整个工具目录已备份为 `<id>.<yyyyMMdd>.bak`；
 *  error（2026-11-10）= 该次导入的真实失败原因（解压/解析/校验/写盘），与
 *  warnings 分开：旧实现把「没找到内容」也当警告，覆盖了「找到了但坏了」，
 *  提示与事实相反。可能同时有 error 与部分成功的载荷。
 *  appStartTriggered（2026-11-11）= hooks/ 这次真有落盘变化（imported /
 *  replaced 任一，辅助文件也算）且盘上存在 app-start.js，主进程已经在**当前
 *  进程**里就地重跑该钩子（不重启应用）；硬错误或全部 unchanged 时为 false。
 *  重跑是异步的（登录钩子可能开窗），结果是「已触发」而非「已完成」。 */
export interface TemplateImportResult {
  settingsApplied: boolean
  warnings: string[]
  skills: { imported: SkillDefinition[]; skipped: string[]; errors: string[]; warnings: string[] }
  hooks: { imported: string[]; replaced: string[]; unchanged: string[]; errors: string[] }
  tools: { imported: string[]; replaced: string[]; unchanged: string[]; errors: string[] }
  error?: string
  appStartTriggered?: boolean
}

export interface ElectronAPI {
  // Debug
  dbCheck: () => Promise<string>
  /** Fire-and-forget diagnostic line into main.log (renderer console is not
   *  captured there). Used by the per-request copyCalibration pairing log. */
  logDiagnostic: (source: string, message: string) => void

  // Conversations
  listConversations: () => Promise<ConversationIndexEntry[]>
  getConversation: (id: string) => Promise<Conversation | null>
  hydrateConversation: (id: string, maxContentLength?: number) => Promise<Conversation | null>
  saveConversation: (conv: Conversation) => Promise<void>
  saveConversationSync: (conv: Conversation) => void
  appendConversationMessages: (convId: string, title: string, messages: Message[], meta?: ConversationPersistMeta) => Promise<void>
  appendConversationMessagesSync: (convId: string, title: string, messages: Message[], meta?: ConversationPersistMeta) => void
  /** ForkSeed 指针存储（M2）：异步压缩落库并返回 seed id（同 prefixKey 复用）。 */
  saveForkSeed: (input: SaveForkSeedRequest) => Promise<string>
  updateMessageMetadata: (msgId: string, data: { liked?: boolean; favorited?: boolean }) => Promise<void>
  /** 软删除（2026-12-12 Nielsen 审查 P0-2）：用户面删除只打 deleted_at 标记，
   *  行与消息保留 30 天（SOFT_DELETE_RETENTION_DAYS），期间删除 toast 带
   *  「撤销」。返回 false = 行缺席或已在软删态。真删（含 minted 工作区目录）由
   *  purgeExpiredDeletedConversations 在保留期后收敛执行——用户面的
   *  `deleteWorkspace` 随撤销窗退役。
   *  `opts.hard` 仅限生命周期清理（表单助手丢弃槽位）：槽位 id 会被下一次保存
   *  复用，软删它会让复用后的行带着 deleted_at 隐身、随后被 purge 连活着的
   *  消息一起硬删。 */
  deleteConversation: (id: string, opts?: { hard?: boolean; deleteWorkspace?: boolean }) => Promise<boolean>
  /** 撤销软删除。false = 该行已被 purge（渲染端如实报「已超保留期」）。 */
  restoreConversation: (id: string) => Promise<boolean>
  /** 消息级分叉（2026-12-13）：把源会话 [0..upToMessageId]（含该消息）复制进
   *  一条全新会话，源会话不动。`title` 由渲染端按 locale 传入（主进程保持
   *  语言中立）。null = 源会话/消息不存在（渲染端提示失败，不假装成功）。
   *  `opts.newWorktree`（worktree parity，2026-12-16）：分叉落一棵新 worktree
   *  并把新会话改绑过去；git 失败时分叉照常成立、`worktreeNote` 带错误原文。 */
  forkConversation: (sourceId: string, upToMessageId: string, title?: string, opts?: { newWorktree?: boolean }) => Promise<ConversationForkResult | null>
  updateConversationTitle: (id: string, title: string) => Promise<void>
  updateConversationSummary: (id: string, summary: string) => Promise<void>
  updateConversationKeywords: (id: string, keywords: string) => Promise<void>
  toggleConversationPin: (id: string, pinned: boolean) => Promise<void>
  touchConversation: (id: string) => Promise<void>
  getConversationExtractedMsgCount: (id: string) => Promise<number>
  updateConversationExtractedMsgCount: (id: string, count: number) => Promise<void>
  getConversationExperienceExtractedCount: (id: string) => Promise<number>
  updateConversationExperienceExtractedCount: (id: string, count: number) => Promise<void>
  listConversationsForMemory: (opts: {
    afterTime?: string
    beforeTime?: string
    limit?: number
  }) => Promise<Array<{ id: string; title: string; summary: string | null; keywords: string | null; updatedAt: string }>>
  /** 会话未软删且存在（记忆整理器的冷热信号，2026-12-21）。 */
  conversationExists: (id: string) => Promise<boolean>
  searchConversationsByKeyword: (
    query: string,
    limit?: number,
  ) => Promise<Array<{ id: string; title: string; summary: string | null; keywords: string | null; updatedAt: string }>>
  searchMessagesByKeyword: (
    query: string,
    limit?: number,
  ) => Promise<Array<{ conversationId: string; conversationTitle: string; role: 'user' | 'assistant'; snippet: string; createdAt: string }>>
  getConversationLastUserMessage: (id: string) => Promise<string | null>
  saveConversationPlan: (id: string, planJson: string | null) => Promise<void>
  getConversationPlan: (id: string) => Promise<string | null>
  getToolResult: (
    ids: string[],
  ) => Promise<
    Array<{ ref_id: string; conversation_id: string; message_id: string; block_index: number; tool_use_id: string; content: string; is_error: number }>
  >
  searchToolResults: (
    conversationId: string,
    filters: { query?: string; path?: string; tool?: string; limit?: number },
  ) => Promise<Array<{ ref_id: string; tool_name: string | null; is_error: number; content: string }>>
  persistToolResults: (convId: string, results: ToolResultBatchEntry[]) => Promise<void>

  // Token Statistics
  getTokenStats: () => Promise<TokenStats>
  /** 回检面板聚合报表（统计页升级 2026-12-16）：windowDays = 7/30，null = 全部。 */
  getUsageAnalytics: (windowDays: number | null) => Promise<UsageAnalytics>

  // Settings
  getSettings: () => Promise<AppSettings>
  setSettings: (settings: AppSettings) => Promise<void>
  /** Fires in every window after any window saves settings (cross-window
   *  consistency: the popout follows the main window's theme/locale switch). */
  onSettingsChanged: (callback: (settings: AppSettings) => void) => () => void

  // Tools
  getToolPreferences: () => Promise<ToolPreferences>
  setToolPreferences: (prefs: ToolPreferences) => Promise<void>

  // Skills
  getSkillPreferences: () => Promise<SkillPreferences>
  setSkillPreferences: (prefs: SkillPreferences) => Promise<void>
  updateSkillPreferences: (patch: SkillPreferencesPatch) => Promise<void>

  // Skills - Import
  importSkill: () => Promise<{ imported: SkillDefinition[]; errors: string[]; warnings: string[] } | null>
  /** 一次性模板包导入（2026-11-05，无密钥 welcome 引导卡入口）：主进程开
   *  zip 文件对话框；null = 用户取消。settings.json 整份替换 + skills/ 与
   *  hooks/ 落盘。 */
  importTemplate: () => Promise<TemplateImportResult | null>
  listImportedSkills: () => Promise<SkillDefinition[]>
  /** Chat slash commands for a workspace/project: built-ins plus user
   *  (~/.pulsemind/commands) and project (<workspace>/.pulsemind/commands)
   *  Markdown command files. */
  listChatCommands: (input?: { workspaceDir?: string; projectId?: string }) => Promise<ChatCommand[]>
  deleteImportedSkill: (name: string) => Promise<void>
  ensureBuiltInSkills: (skills: SkillDefinition[]) => Promise<void>
  installSkill: (name: string) => Promise<SkillDefinition | null>
  readSkillRaw: (name: string) => Promise<string | null>
  writeSkill: (skill: SkillDefinition) => Promise<void>
  /**
   * Write a raw SKILL.md verbatim (the agent install tool's `content`). The
   * frontmatter `name` names the directory; refuses to overwrite an existing
   * skill. This is the sanctioned door into the deny-rooted skills dir — it
   * must never route through the fs guard. Resolves { ok:false, error } on
   * any refusal.
   */
  writeSkillSource: (content: string, expectedName?: string) => Promise<{ ok: true; skill: SkillDefinition } | { ok: false; error: string }>
  /** Relative file paths of a skill directory (recursive), e.g. ['SKILL.md', 'scripts/run.py']. */
  listSkillFiles: (name: string) => Promise<string[]>
  /** Read one file inside the skill directory by its skill-relative path. */
  readSkillFile: (name: string, relPath: string) => Promise<string | null>
  /** 技能使用计数（2026-10-27）：pick_skill 选中已注册技能时 +1（经验页走 touchMemoryPage）。 */
  recordSkillUse: (name: string) => Promise<void>
  /** 技能中心卡片的「使用 N 次 · 安装于 …」数据：按技能名键控；installedAt = 技能目录
   *  创建时间（内置技能由 UI 显示 `--`，不看这个值）。 */
  listSkillUses: () => Promise<Record<string, { useCount: number; lastUsedAt: string | null; installedAt: string | null }>>

  // Terminal. `shellKey` (the calling engine's conversationId) selects the
  // engine's persistent shell on the main-process host (review P0-1): a parent
  // and its parallel sub-agents share one session context but must not share
  // a shell. The preload/IPC bridge ignores it — the renderer terminal is not
  // an agent and never gets a persistent shell.
  executeCommand: (command: string, cwd?: string, timeoutMs?: number, shellKey?: string) => Promise<string>
  execCommandSync: (command: string, cwd?: string, timeoutMs?: number) => Promise<{ output: string; code: number | null }>
  killCommand: (processId: string) => Promise<void>
  // Background process mode (PLAN-coding-contract P0-3) + session exec
  // allowlist (P0-2 #5). The agent graph reaches these only through the
  // main-process host; the bridge implementations satisfy the PulseHost shape.
  // A cwd-less background command inherits the engine shell's current cwd.
  // timeoutMs (optional) is a wall-clock kill limit; omitted = no limit.
  executeBackground: (command: string, cwd?: string, shellKey?: string, name?: string, timeoutMs?: number) => Promise<{ pid: number }>
  execLogs: (pid: number, tailBytes?: number) => Promise<string | null>
  /** Enumerate this conversation's background tasks (exec_list,
   *  PLAN-background-tasks E #3) — the ownership table's answer to
   *  「刚才跑了几个、pid 是多少」 after compaction or restart. */
  execList: () => Promise<{ pid: number; name: string; command: string; startedAt: number; alive: boolean; exitCode: number | null | undefined }[]>
  /** Liveness of one background pid (the state block's running-tasks section
   *  reads it per turn). */
  execAlive: (pid: number) => Promise<boolean>
  execKill: (pid: number) => Promise<boolean>
  /** Foreground → background promotion (PLAN-background-tasks A): move a
   *  running foreground command (per-command spawn or persistent-shell
   *  command) onto the pid-keyed background channels. Resolves { pid } (the
   *  OS pid the background channels now answer for) or null when nothing
   *  runs under the processId any more. */
  promoteToBackground: (processId: string) => Promise<{ pid: number } | null>
  getExecAllowlist: () => Promise<string[]>
  addExecAllowlist: (prefix: string) => Promise<void>
  onTerminalOutput: (callback: (data: TerminalOutputEvent) => void) => () => void
  onTerminalExit: (callback: (data: TerminalExitEvent) => void) => () => void
  onTerminalError: (callback: (data: { processId: string; message: string }) => void) => () => void

  // Git
  gitInvoke: (action: GitAction) => Promise<GitResult>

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
  ) => Promise<void>
  apiAbortStream: (requestId: string) => Promise<void>
  onApiStreamChunk: (callback: (data: ApiStreamChunkEvent) => void) => () => void
  onApiStreamError: (callback: (data: ApiStreamErrorEvent) => void) => () => void
  onApiStreamDone: (callback: (data: ApiStreamDoneEvent) => void) => () => void
  onApiStreamRetry: (callback: (data: ApiStreamRetryEvent) => void) => () => void
  onSystemResumed: (callback: () => void) => () => void
  systemResumedAck: () => void
  /** Track the active conversation in main so a renderer crash/reload can
   *  re-attach the user to the same running session instead of landing on welcome. */
  setActiveConversation: (conversationId: string | null) => void
  /** One-shot read of the conversation id armed on `render-process-gone` reload;
   *  normal launches always return null. */
  consumeCrashRecoveryConversation: () => Promise<string | null>
  onHooksCompleted: (callback: () => void) => () => void
  onMcpServersChanged: (callback: () => void) => () => void
  onSkillsChanged: (callback: () => void) => () => void
  /** 原生菜单 / 加速键动作（src/main/menu.ts 的 MenuActionId，以字符串过线）。 */
  onMenuAction: (callback: (action: string) => void) => () => void

  // Non-streaming fetch (avoids CORS)
  apiFetch: (
    url: string,
    options?: { method?: string; headers?: Record<string, string>; body?: string; withProfileHeaders?: boolean; profileId?: string },
  ) => Promise<string | null>

  // App / Platform Info
  getPlatformInfo: () => Promise<PlatformInfo>
  getWindowControls: () => WindowControlsLayout
  /** Combined alpha of the full-window masks currently open (0 = none), fed by
   *  the renderer's mask watcher (utils/title-bar-mask.ts). The OS draws the
   *  caption buttons above the web content, so main repaints them pre-dimmed —
   *  otherwise they stay at full brightness over a modal's dimmed header. */
  setTitleBarMaskAlpha: (alpha: number) => void

  // ── Projects / conversation bindings (PLAN-0.4.0 M3) ──
  projectList: () => Promise<Project[]>
  projectGet: (id: string) => Promise<Project | null>
  projectCreate: (input: ProjectCreateInput) => Promise<Project>
  projectUpdate: (id: string, patch: ProjectUpdateInput) => Promise<Project | null>
  projectDelete: (id: string) => Promise<{ removedConversations: number }>
  projectValidateDir: (workspaceDir: string) => Promise<{ ok: boolean; error?: string }>
  /** Persist the sidebar's drag order: the full id list, display order. */
  projectReorder: (orderedIds: string[]) => Promise<void>
  setConversationProject: (id: string, projectId: string) => Promise<void>
  /** Worktree capability: pin the conversation's own workspace_dir (first
   *  priority in resolveConversationWorkspace). Issued right after the row is
   *  materialized and BEFORE startLoop, so the session's very first ask
   *  resolves its workspace to the tree. */
  /** 会话当前解析的工作区目录（DB `workspace_dir`；尚未建会话/未解析 = null）。
   *  侧栏「打开工作区」点击时现查——新建会话的列表条目可能还没带上字段。 */
  getConversationWorkspaceDir: (id: string) => Promise<string | null>
  setConversationWorkspaceDir: (id: string, workspaceDir: string) => Promise<void>
  /** `source` marks a write that is NOT the user's choice — the tool studio's
   *  first-create seed passes 'derived' so the sticky last-used value
   *  (「新建会话沿用上次选择」) is not polluted by it. Default 'user'. */
  setConversationApprovalMode: (id: string, mode: SandboxApprovalMode, source?: 'user' | 'derived') => Promise<void>
  /** Pin (profileId) or unpin (null → follow the global default) the
   *  conversation's own model. The session re-resolves it on refreshOptions.
   *  Same `source` contract as setConversationApprovalMode. */
  setConversationProfile: (id: string, profileId: string | null, source?: 'user' | 'derived') => Promise<void>
  /** 计划模式（只读规划，2026-12-31）：写会话的 plan_mode 列。活会话随后经
   *  agentSessionRefreshOptions 刷新引擎选项；新会话由 session-manager 建
   *  会话时读取该列。 */
  setConversationPlanMode: (id: string, enabled: boolean) => Promise<void>
  /** 工作模式（2027-01-01）：写会话的 work_mode 列（auto/quality/speed）。
   *  活会话随后经 agentSessionRefreshOptions 刷新引擎选项；新会话由
   *  session-manager 建会话时读取该列。 */
  setConversationWorkMode: (id: string, mode: WorkMode) => Promise<void>
  // ── PLAN-workflow-engine：工作流 + 流水线 ──
  pipelineWorkflows: (op: 'list' | 'get' | 'save' | 'delete' | 'toggle', arg?: unknown) => Promise<WorkflowDefinition[] | WorkflowDefinition | boolean>
  pipelineRun: (params: { workflowId: string; objective?: string; plans: string[]; workspaceDir: string; vars?: Record<string, string>; approvalMode?: string; profileId?: string }) => Promise<{ runIds: string[] }>
  pipelineStop: (runId: string) => Promise<boolean>
  pipelineRuns: (runId?: string, limit?: number) => Promise<{ runs?: PipelineRun[]; stages?: PipelineStageRun[]; run?: PipelineRun }>
  /** 重跑/续跑一个失败实例（2026-11-18）：fresh = 同一输入整条重跑；
   *  resume = 复用前序已结算阶段，从失败节点接着跑。返回新实例 id。 */
  pipelineRerun: (runId: string, mode: 'fresh' | 'resume') => Promise<{ runId: string }>
  pipelineBatchRun: (params: { workflowId: string; csvPath?: string }) => Promise<{ batchId: string; csvName: string; totalRows: number; enqueued: number; failedRows: number }>
  pipelineBatchStop: (batchId: string) => Promise<number>
  // ── PLAN-share-import-export：分享（消毒 payload 只在主进程，提交只回 token）──
  shareExport: (items: Array<{ kind: 'routine' | 'workflow'; id: string }>) => Promise<{ canceled: boolean; path?: string; count: number }>
  shareImportPreview: () => Promise<{ canceled: boolean; error?: string; importToken?: string; items?: Array<{ index: number; kind: 'routine' | 'workflow'; name: string; summary: string; warnings: string[]; blocked: boolean; nameConflict: boolean; conflictId?: string }> }>
  shareImportCommit: (params: { importToken: string; resolutions: Array<{ index: number; mode: 'create' | 'overwrite' | 'skip'; targetId?: string }> }) => Promise<{ imported: number; overwritten: number; skipped: number; failed: number; errors: string[] }>
  routineList: () => Promise<Routine[]>
  routineGet: (id: string) => Promise<Routine | null>
  routineCreate: (input: Partial<Routine>) => Promise<Routine>
  routineUpdate: (id: string, patch: Partial<Routine>) => Promise<Routine | null>
  routineDelete: (id: string) => Promise<void>
  routineToggle: (id: string, enabled: boolean) => Promise<Routine | null>
  routineRun: (id: string, params?: Record<string, string>) => Promise<RoutineRun>
  /** 停止一次进行中的单笔运行：中断引擎，记录落为失败（用户停止）。批量运行
   *  不走这里（routineBatchStop）。无 live 句柄（已结束/重启前的旧行/批量行）
   *  抛错给调用方展示。 */
  routineRunStop: (runId: string) => Promise<void>
  routineRuns: (routineId?: string, limit?: number) => Promise<RoutineRun[]>
  /** 删除一条运行记录（连同它的对话）。返回删除条数。 */
  routineRunDelete: (runId: string) => Promise<number>
  /** 清空一个任务的运行记录（正在运行的那条保留）。返回删除条数。 */
  routineRunsClear: (routineId: string) => Promise<number>
  /** 按保留策略清理已结束的运行记录；days 省略时用设置里的策略。返回删除条数。 */
  routineRunsPrune: (days?: number) => Promise<number>
  // ── Batch mode (PLAN-routine-batch) ──
  /** 手动启动一次批量运行，返回 parent 运行记录。concurrency / timeoutMinutes
   *  为本次运行的并发（1–5 整数）与单次超时（1–120 整数分钟）覆盖；缺省用任务
   *  配置，只影响这一批、不回写配置。拒绝情形（已有批量进行中、文件不可读、
   *  缺必填列、超行数上限、非法并发数/超时）抛错给调用方展示。 */
  routineBatchRun: (id: string, concurrency?: number, timeoutMinutes?: number) => Promise<RoutineRun>
  /** 停止一次批量运行（未知/已结束的 parent 是 no-op）。 */
  routineBatchStop: (parentRunId: string) => Promise<void>
  /** 继续一次被中断的批量运行（用户停止或应用退出）：同一 parent 下只重跑未
   *  成功的行。拒绝情形（记录不存在、仍在进行、任务已有批量在跑、任务已删、
   *  全部行已成功、CSV 行数已变）抛错给调用方展示。 */
  routineBatchResume: (parentRunId: string) => Promise<RoutineRun>
  /** 一次批量运行的行记录：按 CSV 行折叠到最新一次尝试（续跑会为同一行追加
   *  attempt 行），attempts>1 时携带该行的总尝试次数。 */
  routineBatchItems: (parentRunId: string) => Promise<RoutineRun[]>
  /** PLAN-routine-triggers M1: the resolved loopback port of the webhook
   *  endpoint (0 = dormant this session). */
  routineTriggersInfo: () => Promise<{ port: number }>
  /** CSV/Excel 映射预览（.csv/.txt 走 GBK 回退解析，.xlsx 走首张工作表）。
   *  解析失败不抛错，返回 { ok: false, error } 由界面就地展示。 */
  routineCsvPreview: (filePath: string, params?: RoutineParam[]) => Promise<CsvPreviewResult>
  toolList: () => Promise<UserTool[]>
  toolGet: (id: string) => Promise<UserTool | null>
  toolCreate: (input: { name: string; description?: string; category?: string; capabilities?: string[] }) => Promise<UserTool>
  toolUpdate: (id: string, patch: Record<string, unknown>) => Promise<UserTool | null>
  toolDelete: (id: string) => Promise<void>
  toolDuplicate: (id: string) => Promise<UserTool | null>
  toolReadHtml: (id: string) => Promise<string | null>
  toolWriteHtml: (id: string, html: string) => Promise<void>
  toolGetDeletedPresets: () => Promise<string[]>
  toolRestorePresets: () => Promise<UserTool[]>
  /** Browser Use (A-M1): run a JS snippet against the host browser runtime. */
  browserRunCode: (
    code: string,
    opts?: { timeoutMs?: number; conversationId?: string },
  ) => Promise<{ result: string; truncated: boolean; images: Array<{ mime: string; base64: string }>; console: string[]; error?: string }>
  /** 通用脚本执行模式（PLAN-code-mode）：模型写 JS 编排 agent.* facade，
   *  主进程 node:vm 沙盒执行；writes 供引擎折入会话改动台账。 */
  scriptRunCode: (
    code: string,
    opts?: { timeoutMs?: number; conversationId?: string; denyInstructionWrites?: boolean },
  ) => Promise<{
    result: string
    truncated: boolean
    images: Array<{ mime: string; base64: string }>
    console: string[]
    writes: Array<{ path: string; kind: 'created' | 'modified'; delta?: { added: number; removed: number } }>
    reads: string[]
    error?: string
  }>
  /** Hosted (reverse-RPC) page tool: forwarded over the local agent service to
   *  the browser extension that is driving the session (PLAN-browser-extension
   *  M0.2). Only sessions with a connected hosted client can execute. */
  hostedToolCall: (tool: string, args: Record<string, unknown>, opts: { sessionId: string; timeoutMs?: number }) => Promise<unknown>
  /** Browser pane (A-M5). `browserActive`: PLAN-workbench W3 — false hides the
   *  guest host while the workbench shows a non-browser tab. */
  browserPaneSetState: (state: BrowserPaneState) => Promise<void>
  browserPaneSetWidth: (width: number) => Promise<void>
  /** 窗口大小与缩放（2026-11-28）：虚拟视口 + 缩放档的全局显示设置；main
   *  合并持久化后经 BrowserPaneUpdate 回显。 */
  browserPaneSetDisplay: (display: PaneDisplayInput) => Promise<void>
  browserPaneAction: (action: Record<string, unknown>) => Promise<void>
  /** `<webview>` guest mirror (PLAN-webview-pivot wave 2). */
  browserPaneGuestManifest: () => Promise<PaneGuestTab[]>
  browserPaneGuestCreated: (payload: PaneGuestCreatedPayload) => Promise<boolean>
  browserPaneGuestAttached: (payload: PaneGuestAttachedPayload) => Promise<void>
  browserPaneGuestDestroyed: (payload: PaneGuestDestroyedPayload) => void
  onBrowserPaneGuestEnsure: (cb: (tab: PaneGuestTab) => void) => () => void
  onBrowserPaneGuestRemove: (cb: (payload: PaneGuestRemovePayload) => void) => () => void
  /** Address-bar history (PLAN-browser-pane-ux T3): manual navigation only. */
  browserHistoryQuery: (text: string) => Promise<Array<{ url: string; title: string | null; visitCount: number; lastVisitAt: number }>>
  browserHistoryClear: () => Promise<void>
  browserFavoriteAdd: (url: string, title?: string) => Promise<{ ok: boolean; url: string; created: boolean; error?: string }>
  browserFavoriteRemove: (url: string) => Promise<boolean>
  browserFavoriteList: () => Promise<Array<{ url: string; title: string | null; createdAt: number; updatedAt: number }>>
  browserFavoriteQuery: (text: string, limit?: number) => Promise<Array<{ url: string; title: string | null; createdAt: number; updatedAt: number }>>
  browserFavoriteHas: (url: string) => Promise<boolean>
  onBrowserPaneUpdate: (cb: (update: BrowserPaneUpdate) => void) => () => void
  toolBridgeInvoke: (toolId: string, method: string, params: Record<string, unknown>) => Promise<unknown>
  getDataPaths: () => Promise<DataPaths>
  openFolder: (folderPath: string) => Promise<void>
  /** Reveal an item in the file manager (`shell.showItemInFolder` — opens the
   *  parent folder and selects the item); the preview ⋯ menu's 「打开所在
   *  文件夹」. Throws when the item is gone (main stat-gates). */
  revealItem: (itemPath: string) => Promise<void>
  /** 输入框右键：请主进程在光标处弹原生编辑菜单（剪切/复制/粘贴/全选）。
   *  fire-and-forget；唯一调度者是渲染端 installEditableContextMenu。
   *  工作区编辑器里有选区时带 `askText`（「提问」项，标签由调用方按当前
   *  locale 传入），主进程点击后经 `onContextMenuEditAsk` 回送原文。 */
  showContextMenuEdit: (options?: { askText?: string; askLabel?: string }) => void
  /** 原生编辑菜单点「提问」的回执：回传当初选中的代码原文。返回解绑函数。 */
  onContextMenuEditAsk: (cb: (text: string) => void) => () => void
  openExternal: (url: string) => Promise<void>
  getFileStat: (filePath: string) => Promise<{ size: number; birthtime: string; mtime: string; isDirectory: boolean } | null>
  /** Disk path behind a pasted/dropped `File` — sync, no IPC. Electron 33
   *  removed the runtime `File.path` (the ambient d.ts still declares it, so
   *  that read typechecks and evaluates undefined); the preload's
   *  `webUtils.getPathForFile` is the only remaining source. `''` for
   *  pathless blobs (clipboard screenshots, JS-built Files) — the caller
   *  routes those to its image branch. */
  getPathForFile: (file: File) => string

  // Dialog (cross-platform ask_user)
  showDialog: (options: {
    type: 'choice' | 'prompt'
    title: string
    message: string
    choices?: string[]
  }) => Promise<{ value: string | null; cancelled: boolean }>
  showSaveDialog: (options: {
    defaultName?: string
    filters?: Array<{ name: string; extensions: string[] }>
  }) => Promise<{ filePath: string | null; canceled: boolean }>
  showOpenDialog: (options?: {
    properties?: Array<'openFile' | 'openDirectory' | 'multiSelections'>
    filters?: Array<{ name: string; extensions: string[] }>
  }) => Promise<{ filePaths: string[]; canceled: boolean }>

  readFile: (filePath: string) => Promise<string | null>
  /** Fixed per-conversation task-start baseline for the preview review diff. */
  getTaskBaseline: (conversationId: string, filePath: string) => Promise<import('../preview/task-baseline').TaskBaseline | null>
  readFileBinary: (filePath: string) => Promise<string | null>
  listDir: (dirPath: string) => Promise<{ entries: Array<{ name: string; path: string; isDir: boolean }> } | null>
  deletePath: (target: string) => Promise<{ success: boolean; error?: string }>
  /** 工作区文件操作（PLAN-project-ide 刀三）：树的新建/重命名悬停动作。 */
  createDir: (dirPath: string) => Promise<{ success: boolean; error?: string }>
  renamePath: (oldPath: string, newName: string) => Promise<{ success: boolean; error?: string }>
  /** 工作区内容搜索（PLAN-project-ide 刀二）：只读，随包 rg 固定串检索，
   *  行格式 `path:line:text`，帽截断由 truncated 标记。2026-11-29 起 regex/
   *  include/exclude/context/outputMode 为 agent search 的参数真读通道
   *  （缺省仍是 UI 搜索框的固定串语义）。 */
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
  }) => Promise<{ ok: boolean; lines?: string[]; truncated?: boolean; error?: string }>
  // ── 代码符号索引（2026-12-31 第一刀）：outline / 跳转定义 / 查找引用。
  // 坐标 line 1-based、col 0-based UTF-16（CodeMirror/Lezer 同源）。 ──
  codeIndexEnsure: (root: string, waitMs?: number) => Promise<import('./code-index').CodeIndexStatus>
  codeIndexStatus: (root: string) => Promise<import('./code-index').CodeIndexStatus>
  codeIndexOutline: (root: string, path: string) => Promise<import('./code-index').OutlineResult>
  codeIndexDefinition: (root: string, path: string, line: number, col: number) => Promise<import('./code-index').DefinitionResult>
  codeIndexReferences: (root: string, path: string, line: number, col: number) => Promise<import('./code-index').ReferencesResult>
  /** 符号图查询（2026-12-31 第二刀）：callers / callees / hierarchy；2027-01-01
   *  第七刀加 references 与 container / include / exclude / unique 范围参数。 */
  codeIndexGraph: (root: string, input: import('./code-graph').CodeGraphInput) => Promise<import('./code-graph').CodeGraphResult>
  /** 悬浮签名（2026-12-31 第三刀，UI-only 不走 agent host 缝）。 */
  codeIndexHover: (root: string, path: string, line: number, col: number) => Promise<import('./code-index').HoverResult>
  /** 语义补全（2026-12-31 第六刀，UI-only；text = 编辑器未落盘文本 overlay）。 */
  codeIndexComplete: (root: string, path: string, line: number, col: number, text?: string) => Promise<import('./code-index').CompletionsResult>
  /** 补全项详情（2026-12-31 手感刀，UI-only；选中项取 TS 签名/JSDoc）。 */
  codeIndexCompletionInfo: (root: string, path: string, line: number, col: number, name: string, text?: string, source?: string, data?: unknown) => Promise<import('./code-index').CompletionInfoResult>
  /** 诊断（2027-01-02 刀一，UI-only；TS 语法/语义诊断，text = 未落盘 overlay）。 */
  codeIndexDiagnostics: (root: string, path: string, text?: string) => Promise<import('./code-index').DiagnosticsResult>
  /** 格式化 / 重命名 / 快速修复 / 跨文件落盘（2027-01-02 刀二，UI-only）。 */
  codeIndexFormat: (root: string, path: string, text?: string, formatOpts?: import('./code-index').CodeFormatOptions) => Promise<import('./code-index').FormatResult>
  codeIndexRename: (root: string, path: string, line: number, col: number, newName: string, text?: string) => Promise<import('./code-index').RenameResult>
  codeIndexCodeActions: (root: string, path: string, line: number, col: number, text?: string) => Promise<import('./code-index').CodeActionsResult>
  codeIndexApplyEdits: (root: string, files: import('./code-index').TextEditFile[]) => Promise<import('./code-index').ApplyEditsResult>
  /** 分页文本读（2026-11-29 agent read 去 shell 化）：窗口模式回 content +
   *  交付行数真相 totalLines；pattern 模式（固定串跳读）回合并区间 segments。 */
  readFilePage: (input: {
    filePath: string
    offset?: number
    limit?: number
    pattern?: string
    context?: number
  }) => Promise<{
    ok: boolean
    content?: string
    totalLines?: number
    size?: number
    /** 文件 mtime（ISO）：read 台账用，省掉调用前单独的 getFileStat 往返。 */
    mtime?: string
    segments?: Array<{ start: number; lines: string[] }>
    matchCount?: number
    truncated?: boolean
    error?: string
  }>
  /** 文件名搜索（2026-11-29 agent find 去 shell 化）：纯 Node walk，
   *  basename glob 大小写不敏感，帽截断由 truncated 标记。 */
  findFiles: (input: { dir: string; pattern?: string; maxDepth?: number; type?: 'f' | 'd'; maxResults?: number }) => Promise<{
    ok: boolean
    paths?: string[]
    truncated?: boolean
    error?: string
  }>
  /** 原生目录列举（2026-12-01 agent list_dir 去 shell 化）：非递归回带
   *  mode/size/mtime 的条目窗口，递归回全路径（恰两层、隐藏名跳过）；
   *  offset/limit 分页（缺省 100），窗口外有内容时 truncated 为 true。 */
  listDirectory: (input: { dirPath: string; recursive?: boolean; offset?: number; limit?: number }) => Promise<{
    ok: boolean
    entries?: Array<{ name: string; path: string; isDir: boolean; size: number; mtime: string; mode: string }>
    paths?: string[]
    truncated?: boolean
    error?: string
  }>
  editFile: (input: { filePath: string; oldStr: string; newStr: string; multi: boolean }) => Promise<{
    success: boolean
    replacements: number
    error?: string
    /** 首个替换点的落点上下文（≤5 行新正文 + 1-based 起始行）。 */
    contextAfter?: { startLine: number; text: string }
  }>
  writeFile: (input: { filePath: string; content: string; append?: boolean; expectContent?: string }) => Promise<{ success: boolean; error?: string }>
  editDocx: (input: {
    filePath: string
    ops: import('../office/ops').DocxToolOp[]
    workspaceDir?: string
    dryRun?: boolean
  }) => Promise<import('../office/ops').DocxEditOutcome & { success: boolean; error?: string; backup?: string }>
  editPptx: (input: {
    filePath: string
    ops: import('../office/ops').PptxToolOp[]
    workspaceDir?: string
    dryRun?: boolean
  }) => Promise<import('../office/ops').PptxEditOutcome & { success: boolean; error?: string; backup?: string }>
  editXlsx: (input: {
    filePath: string
    ops: import('../office/ops').XlsxToolOp[]
    workspaceDir?: string
    dryRun?: boolean
  }) => Promise<import('../office/ops').XlsxEditOutcome & { success: boolean; error?: string; backup?: string }>
  inspectOffice: (input: { filePath: string }) => Promise<import('../office/ops').OfficeInspectResult>
  readOffice: (input: import('../office/ops').OfficeReadInput) => Promise<import('../office/ops').OfficeReadResult>
  searchOffice: (input: import('../office/ops').OfficeSearchInput) => Promise<import('../office/ops').OfficeSearchResult>
  exportDocument: (input: {
    format: 'docx' | 'xlsx' | 'csv' | 'pptx' | 'pdf'
    content?: string
    sourcePath?: string
    htmlPath?: string
    blocks?: unknown
    design?: unknown
    fontSize?: number
    filePath: string
  }) => Promise<{ success: boolean; error?: string; path?: string; bytes?: number; report?: string }>
  convertFileToMarkdown: (filePath: string) => Promise<{ content: string; cachePath: string; hit: boolean } | null>
  /** 图片文字识别（PP-OCRv4 本地模型，无网络）：按行返回文本、置信度与检测框
   *  （box 恒为原图像素坐标，crop 不改变坐标系），外加解码/原始/det 三层尺寸、
   *  生效裁剪区、tile 分带回声、耗时、被当作界面碎片丢弃的行。非图片或模型
   *  缺失一律 reject。opts.crop：识别前裁剪（原图坐标，钳制进界）；
   *  opts.detLimit：det 长边上限（默认 960，≤2000）；opts.tile：竖长截图分带
   *  1:1 检测（与 crop 互斥）。 */
  ocrImage: (filePath: string, opts?: { crop?: { x0: number; y0: number; x1: number; y1: number }; detLimit?: number; tile?: boolean }) => Promise<{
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
  }>
  /** M10: register the per-mount element-edit nonce in the main process —
   *  the served picker copy reads it there, never the frame URL. */
  registerPreviewNonce: (input: { filePath: string; nonce: string }) => Promise<void>

  // ── 语音输入（PLAN-voice-input §3.6）：本地离线 ASR ──
  /** 引擎状态 + 已装模型 + 随包支持清单（设置页渲染与首按引导卡的数据源） */
  asrGetState: () => Promise<{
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
  }>
  /** 转写一段 16k 单声道 Float32 PCM（下混/重采样在渲染端 audio-decode 完成）。
   *  空结果（没听清）text 为空串；无模型/引擎失败 reject 可读文案。 */
  asrTranscribe: (samples: Float32Array, sampleRate: number, opts?: { language?: string }) => Promise<{ text: string; ms: number }>
  /** 预热：起推理子进程并加载引擎/模型，但**不转写**。快捷键按下时与录音
   *  并行调用，把 1s+ 的冷启动藏进用户说话的时间里；失败静默（下次转写自己
   *  会给出可读错误），resolve 只代表「已排入预热」，不等待模型就绪。 */
  asrWarmup: (opts?: { language?: string }) => Promise<void>
  /** 导入模型 zip。失败带可读文案（hash/版本/家族三道门），hash-mismatch 含期望 vs 实际前缀对照。 */
  asrImportModel: (zipPath: string) => Promise<
    | { ok: true; status: 'imported'; modelId: string; warning?: string }
    | { ok: false; status: 'hash-mismatch' | 'version-mismatch' | 'wrong-family' | 'invalid-zip' | 'io-error'; message: string }
  >
  asrRemoveModel: (modelId: string) => Promise<boolean>
  /** 模型安装/删除广播（主进程多窗口推送；设置页与引导卡据此刷新） */
  onAsrModelsChanged: (callback: () => void) => () => void
  /** Measure a named sandboxed preview iframe from the main process — the
   *  frame's DOM is unreachable from the renderer (opaque origin). `centerX`
   *  also parks the frame's own horizontal scroll at the middle of its
   *  overflow. Null = frame not found or the in-frame read failed. */
  measurePreviewFrame: (frameName: string, centerX?: boolean) => Promise<{ width: number; height: number } | null>
  /** HTML artifact card → JPEG export: the card iframe is opaque-origin, so
   *  main re-renders the card's tmp html copy in a hidden window, captures
   *  the composited page and encodes it (white-flattened, 4:4:4). */
  exportHtmlCardImage: (input: { htmlPath: string; destination: string; width?: number }) => Promise<{ success: boolean; path?: string; width?: number; height?: number; error?: string }>
  saveBase64Image: (data: string) => Promise<{ success: boolean; path: string }>
  /** 超长文本粘贴 → 附件化（OpenCode 2.7 同语义）：正文落
   *  ~/.pulsemind/tmp/paste/，回路径进附件 chips，内容由模型 read 自取。 */
  saveTextPaste: (text: string) => Promise<{ success: boolean; path: string }>
  /** 粘贴图片原字节落盘（WYSIWYG md 编辑器）：base64 + 后缀 → tmp/paste-image/ 路径。 */
  savePasteImage: (data: string, ext: string) => Promise<{ success: boolean; path: string }>
  /** 图片 → 模型输入（PLAN-0.5.3 二）：base64 + mediaType，超线（长边
   *  >1568px 或 >5MB）时 resize/重编码，命中 tmp/img-out 内容哈希缓存。 */
  prepareImageForModel: (sourcePath: string) => Promise<{ success: boolean; mediaType?: string; base64?: string; error?: string }>
  copyFileToTmp: (sourcePath: string) => Promise<{ success: boolean; path: string }>
  copyFile: (input: { source?: string; sourceUrl?: string; destination: string }) => Promise<{ success: boolean; error?: string }>

  // Memory
  listMemories: (category?: string) => Promise<MemoryEntry[]>
  saveMemory: (data: { id: string; content: string; type: string; category: string; source?: string | null }) => Promise<MemoryEntry>
  deleteMemory: (id: string) => Promise<void>
  countMemories: (types: string[]) => Promise<number>
  searchMemories: (data: MemorySearchInput) => Promise<MemoryEntry[]>
  getMemoryMd: () => Promise<string>
  saveMemoryMd: (content: string) => Promise<void>
  appendMemoryMd: (data: { sectionHeading: string; entry: string }) => Promise<void>
  updateMemory: (id: string, data: { content?: string; type?: string; category?: string }) => Promise<void>

  // Memory pages（PLAN-memory-wiki，2026-10-25）—— 记忆 wiki 化的统一读写面
  listMemoryPages: (type?: MemoryPageType) => Promise<MemoryPageRecord[]>
  /** 经验的真源是磁盘（`~/.pulsemind/experience/<id>/EXPERIENCE.md`）。返回与
   *  MemoryPageRecord 同形的记录，让上层消费面不必分辨真源。 */
  listExperienceFiles: () => Promise<MemoryPageRecord[]>
  getMemoryPage: (id: string) => Promise<MemoryPageRecord | null>
  searchMemoryPages: (data: { query: string; type?: MemoryPageType; limit?: number; touch?: boolean }) => Promise<(MemoryPageRecord & { viaFts: boolean })[]>
  applyMemoryPageOps: (ops: PageOp[]) => Promise<PageOpResult[]>
  touchMemoryPage: (pageId: string) => Promise<void>
  /** 经验卡开关（2026-10-27）：停用 = 不进候选表/提示/自动固化。 */
  setMemoryPageEnabled: (pageId: string, enabled: boolean) => Promise<void>
  distillSop: (pageId: string) => Promise<{ conversationId?: string; error?: string }>
  deleteMemoryPage: (id: string) => Promise<void>
  /** 清空提取记忆（2026-11-12 用户裁定）：按类型整族删，含退役/被取代历史行；
   *  经验页刻意不在调用方传入的 types 里。返回实际删除行数。 */
  clearMemoryPages: (types: MemoryPageType[]) => Promise<number>
  countMemoryPages: (type?: MemoryPageType) => Promise<number>
  memoryPageCatalog: () => Promise<{ text: string; mode: 'full' | 'bucketed'; liveCount: number }>
  runMemorySweepNow: () => Promise<{ extracted: number; error?: string }>

  // MCP - Model Context Protocol
  mcpListServers: () => Promise<MCPManagedServer[]>
  mcpGetServer: (id: string) => Promise<MCPManagedServer | null>
  mcpStartServer: (id: string) => Promise<{ success: boolean; error?: string }>
  mcpStopServer: (id: string) => Promise<{ success: boolean; error?: string }>
  mcpRestartServer: (id: string) => Promise<{ success: boolean; error?: string }>
  mcpCallTool: (serverId: string, toolName: string, args: Record<string, unknown>) => Promise<MCPToolCallResult>
  mcpRegisterServer: (config: MCPClientConfig) => Promise<{ success: boolean; server?: MCPManagedServer; error?: string }>
  mcpUnregisterServer: (id: string) => Promise<{ success: boolean; error?: string }>
  mcpReloadServers: () => Promise<{ success: boolean; servers?: MCPManagedServer[]; error?: string }>
  mcpUpdateServer: (id: string, config: MCPClientConfig) => Promise<{ success: boolean; error?: string }>
  mcpUpdateServerSummary: (id: string, summary: string) => Promise<void>

  // Knowledge Base
  knowledgeListFiles: (status?: string) => Promise<KnowledgeFile[]>
  knowledgeListAdvanced: (opts?: KnowledgeListOptions) => Promise<KnowledgeListResult>
  knowledgeGetFile: (id: string) => Promise<KnowledgeFile | null>
  knowledgeAddFile: (filePaths: string[], baseId?: string) => Promise<KnowledgeImportResult[]>
  knowledgeScanFolder: (folderPath: string) => Promise<{ fileCount: number; filePaths: string[] }>
  knowledgePrepareImport: (filePaths: string[], baseId?: string) => Promise<{ existing: { id: string; filePath: string }[]; new: string[] }>
  knowledgeAddFolder: (folderPath: string, baseId?: string) => Promise<KnowledgeImportResult[]>
  knowledgeAddUrl: (url: string, baseId?: string) => Promise<KnowledgeImportResult>
  knowledgeDelete: (id: string) => Promise<void>
  knowledgeGetRaw: (relativePath: string, baseId?: string) => Promise<string>
  knowledgeGetRawPath: (relativePath: string, baseId?: string) => Promise<string>
  knowledgeReadWiki: (relativePath?: string, baseId?: string) => Promise<{ content: string | null; files: string[] | null }>
  knowledgeWriteExperience: (data: { content: string; convId: string; title?: string }) => Promise<KnowledgeFile>
  knowledgeWriteFavorite: (data: { content: string; messageId: string; conversationId: string; title?: string }) => Promise<KnowledgeFile>
  knowledgeGetStats: (baseId?: string) => Promise<KnowledgeStats>
  knowledgeApplyWikiChanges: (data: {
    actions: { filePath: string; content: string }[]
    logEntry?: string
    compiledIds?: string[]
    baseId?: string
  }) => Promise<{ written: number; logAppended: boolean; markedCompiled: number }>
  knowledgeUpdateStatus: (data: { id: string; status: 'compiled' }) => Promise<void>
  knowledgeClearAll: () => Promise<{ deletedRaw: number; deletedWiki: number }>
  knowledgeSearchContent: (
    query: string,
    baseId?: string,
  ) => Promise<Array<{ id: string; filePath: string; title: string; sourceType: string; excerpts: string[] }>>
  knowledgeSearchWiki: (query: string, baseId?: string) => Promise<Array<{ wikiPath: string; title: string; type: string; lineNum: number; content: string }>>
  knowledgeRebuildIndex: (baseId?: string) => Promise<void>
  knowledgeGetSchema: () => Promise<string>
  knowledgeGetWikiDir: (baseId?: string) => Promise<string>
  knowledgeRebuildWiki: (baseId?: string) => Promise<{ clearedPages: number; resetSources: number }>
  knowledgeListBases: () => Promise<KnowledgeBase[]>
  knowledgeCreateBase: (name: string) => Promise<KnowledgeBase>
  knowledgeRenameBase: (id: string, name: string) => Promise<KnowledgeBase>
  knowledgeDeleteBase: (id: string) => Promise<void>
  knowledgeSetFileBase: (id: string, baseId: string) => Promise<KnowledgeFile>
  knowledgeSetFilesBase: (ids: string[], baseId: string) => Promise<number>
  knowledgeReextract: (id: string) => Promise<{ success: boolean; error?: string }>
  knowledgeAbortImport: () => void

  // ── Agent sessions (engines hosted in main, PLAN-0.3.5 M1.4) ──
  /** `workspaceDangling` rides the worktree-recovery face (2026-12-16): the
   *  resolved workspace_dir is a missing `<repo>.worktrees/` path — the
   *  renderer shows the recovery banner instead of silently recreating a
   *  plain folder on first write. */
  agentSessionCreate: (sessionId: string, opts?: AgentSessionCreateOptions) => Promise<{ sessionId: string; agentId: string; workspaceDir?: string; workspaceDangling?: { repoRoot: string | null } }>
  /** spawn 软隔离（worktree parity，2026-12-16）：把 agent 建的树注册进会话
   *  sandbox ctx 的 worktreeDirs（词法+realpath 双拼写），jail 可写根与 git
   *  写门从下一次判定起放行。会话缺席 = no-op。 */
  registerSessionWorktree: (sessionId: string, treePath: string) => Promise<void>
  /** `forcedSkills` is the turn's $-pinned skill names ($-mention in the
   *  composer) — the state block's Forced Skills section orders the model to
   *  pick_skill them first. Absent/empty = unpinned. */
  agentSessionAsk: (sessionId: string, content: string, knowledgeBase?: { id: string; name: string } | null, forcedSkills?: string[] | null) => Promise<void>
  agentSessionCancel: (sessionId: string) => Promise<void>
  agentSessionHistory: (sessionId: string) => Promise<{ messages: unknown[]; agentId: string }>
  /** 增量 hydrate（2026-12-18）：`resume` 在场 = 只送 `[fromCount..]` 尾段，
   *  主侧拿自己的镜像前缀合并（大会话切回免整份 structured clone）；锚点对
   *  不上（LRU 逐出/主侧重启/压缩重写）回 `{ accepted: 0, needFull: true }`
   *  ——尾段整存会截断引擎请求史，渲染端须补发全量。 */
  agentSessionHydrate: (sessionId: string, messages: unknown[], historySummary?: { text: string; firstKeptId: string } | null, resume?: { fromCount: number; lastId: string }) => Promise<{ accepted: number; needFull?: boolean }>
  agentSessionSnapshot: (
    sessionId: string,
  ) => Promise<{ messages: unknown[]; status: StatusSnapshot; streamingBlocks: unknown[]; plan: unknown; fileChanges: unknown[]; fileTurnStart?: unknown[] } | null>
  agentSessionEngineCall: (sessionId: string, method: string, args?: unknown[]) => Promise<unknown>
  agentSessionRefreshOptions: (sessionId: string) => Promise<void>
  /** PLAN-background-tasks B: fire the background-complete OS notification.
   *  Title/body are pre-composed in the renderer (its i18n); main gates on
   *  settings.notifications.backgroundComplete (default on). */
  agentSessionNotifyBackgroundComplete: (title: string, body: string) => Promise<void>
  /** Fire the ordinary-turn-completion OS notification. Title/body are
   *  pre-composed renderer-side (i18n/focus there); main gates on
   *  settings.notifications.turnComplete (default on). */
  agentSessionNotifyTurnComplete: (title: string, body: string) => Promise<void>
  /** PLAN-background-tasks C: idempotent delivery of the session's pending
   *  background-exit notices. 'delivered' = a synthetic turn was fired;
   *  'busy' = engine active / slots full / already delivering (retry later);
   *  'nothing' = no pending notice. */
  agentSessionDeliverBackground: (sessionId: string) => Promise<'delivered' | 'busy' | 'nothing'>
  serviceGetStatus: () => Promise<ServiceStatus>
  serviceSetEnabled: (enabled: boolean) => Promise<{ running: boolean; port: number | null }>
  serviceSetPort: (port: number) => Promise<{ running: boolean; port: number | null }>
  serviceResetToken: () => Promise<{ token: string }>
  /** Zip the built browser extension and save it through a file dialog. */
  extensionExportZip: () => Promise<{ ok: boolean; path?: string; canceled?: boolean; message?: string }>
  onAgentSessionEvent: (callback: (event: { sessionId: string; data: unknown }) => void) => () => void

  // ── Conversation popout (PLAN-conversation-popout 2026-10-30) ──
  /** Pop a conversation into its own window (focus the existing popout when
   *  the conversation is already popped). Resolves once the request is
   *  handed to main — the window's appearance is not awaited. `seed` carries
   *  the side-window open state (see PopoutWorkbenchSeed). */
  popoutOpen: (convId: string, title?: string, seed?: PopoutWorkbenchSeed) => Promise<void>
  /** The donor seed for this popout conversation, or null. The popout renderer
   *  calls this once at boot, BEFORE rendering, so the workbench and the
   *  preview tab strip are restored on the first frame. */
  popoutSeed: (convId: string) => Promise<PopoutWorkbenchSeed | null>
  /** The conversations currently popped out — the main window re-syncs its
   *  registry from this on mount (a renderer reload rebuilds it empty). */
  popoutList: () => Promise<string[]>
  /** Popout lifecycle: a conversation was popped out ('opened') or its popout
   *  window closed ('closed'). The main window consumes both (adoption +
   *  read receipt + eviction/unread bookkeeping); popout windows ignore it. */
  onPopoutEvent: (callback: (event: { type: 'opened' | 'closed'; sessionId: string }) => void) => () => void
  /** A conversation's title changed in the DB (rename or title generation in
   *  another window): update this window's in-memory sidebar list. `projectId`
   *  rides along ('default' when unbound) — a conversation created in a
   *  secondary window is unknown to this window's list, and its first-sighting
   *  re-add must not mint the entry without the binding. */
  onConversationTitleChanged: (callback: (event: { id: string; title: string; projectId?: string }) => void) => () => void

  /** PLAN-extension-handoff：一个扩展会话移交到了桌面端（origin 已重戳、扩展
   *  侧已解绑）。主窗消费（收养 + 内置浏览器打开页面）；次级窗口忽略。 */
  onConversationHandoff: (callback: (event: { sessionId: string; title: string; url: string }) => void) => () => void

  /** 通知跳转（2026-12-22）：主进程的桌面通知被点击后请求主窗切到指定视图
   *  （目前只有任务中心的运行记录页）。返回取消订阅函数。 */
  onAppNavigate: (callback: (view: AppNavigatePayload) => void) => () => void

  // ── Project (immersive) window (2026-10-30) ──
  /** Open the immersive window for a project — a project-scoped secondary
   *  window carrying tree | preview | chat. Idempotent: an already-open window
   *  is focused (and switched to `convId` when given). Resolves once the
   *  request is handed to main. */
  projectWindowOpen: (projectId: string, name?: string, convId?: string) => Promise<void>
  /** A project window reports the conversation it is currently driving (null
   *  when it has none yet). Main rebroadcasts it on POPOUT_EVENT, so the main
   *  window adopts/saves it exactly as it does a popped-out conversation. */
  secondaryWatch: (sessionId: string | null) => Promise<void>
  /** Focus the project's immersive window and switch it onto a conversation
   *  (main-window click on one of the project's conversations). Resolves false
   *  when the project has no open window — the caller opens the conversation
   *  in-window as usual. */
  projectWindowFocusConversation: (projectId: string, convId: string) => Promise<boolean>
  /** Main → the holding project window only: switch the immersive window onto
   *  this conversation (the main window clicked it). Sent targeted, never
   *  broadcast — the main window's POPOUT_EVENT handler must not see it. */
  onPopoutSwitch: (callback: (event: { sessionId: string }) => void) => () => void
  /** Report how many unsaved file drafts this secondary window holds. Main
   *  intercepts the window close while the count is non-zero and asks the
   *  renderer (onSecondaryCloseRequest) to save/discard/cancel. */
  secondarySetDirty: (count: number) => void
  /** Force-close this secondary window after save-all or an explicit discard. */
  secondaryForceClose: () => void
  /** Main → this secondary window: the close was intercepted; resolve drafts. */
  onSecondaryCloseRequest: (callback: (event: { count: number }) => void) => () => void
  /** Main → a project (immersive) window: an intercepted editor shortcut. */
  onSecondaryShortcut: (callback: (event: { action: ImmersiveShortcutAction }) => void) => () => void

}
