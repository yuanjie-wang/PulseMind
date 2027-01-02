/**
 * Main-process PulseHost (PLAN-0.3.5 M1.4④): implements the same capability
 * seam the renderer bridge implements, but with direct in-process calls —
 * the agent engine runs HERE, next to SQLite/MCP/terminal services, instead
 * of making an IPC round-trip per operation from the renderer.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { logMain } from '../main-log'
import { settingsStore } from '../storage/settings-store'
import {
  getConversation,
  saveConversation,
  appendConversationMessages,
  saveForkSeed,
  searchConversationsByKeyword,
  getToolResultsByIds,
  searchToolResults,
  persistToolResults,
  saveConversationPlan,
  getConversationPlan,
  listConversationsForMemory,
  conversationExists,
  updateConversationSummary,
  updateConversationKeywords,
  updateConversationExtractedMsgCount,
  getConversationExtractedMsgCount,
  updateConversationExperienceExtractedCount,
  getConversationExperienceExtractedCount,
  upsertBackgroundTask,
  listBackgroundTasks,
} from '../storage/conversation.db'
import { skillStore } from '../storage/skill-store'
import { saveMemory, listMemories, deleteMemory, searchMemories, updateMemory, countMemoriesByType, type MemoryRow } from '../storage/memory.db'
import { applyPageOps, listMemoryPages, searchMemoryPages, touchMemoryPage } from '../storage/memory-pages-store'
import { listExperienceRecords } from '../storage/experience-records'
import { recordSkillUse } from '../storage/skill-use-store'
import { MEMORY_MD_PATH } from '../storage'
import { invokeGitAction } from '../git/git.service'
import { agentSessionManager } from './session-manager'
import { serverManager } from '../mcp/MCPServerManager'
import { persistCustomServers, validateMcpConfig } from '../ipc/mcp.handler'
import { performLlmStream, performSimpleFetch, abortLlmStream } from '../ipc/api-proxy.handler'
import { svcExecuteCommand, svcKillCommand, svcExecSync, svcExecuteBackground, svcExecLogs, svcListBackground, svcIsBackgroundPidAlive, svcExecKill, svcPromoteToBackground } from '../services/terminal'
import { currentSessionSandbox } from '../sandbox/session-context'
import * as fileOps from '../services/file-ops'
import { queryCodeGraph } from '../code-index/service'
import * as kq from '../services/knowledge-queries'
import type { ElectronAPI } from '../../shared/types/electron-bridge'
import type { PulseHost } from '../../renderer/src/agent/host/types'
import type { BackgroundTaskHostApi } from '../../shared/types/background-tasks'
import type { MemoryEntry } from '../../shared/types/memory'
import type { KnowledgeImportResult, KnowledgeFile, KnowledgeStats, KnowledgeListResult } from '../../shared/types/knowledge'
import { browserService } from '../browser/BrowserService'
import { runScript } from '../script/service'
import { agentClientRegistry } from './client-registry'
import { hostedToolProxy } from './hosted/proxy'
import { notifyMainSkillsChanged, subscribeMainSkillsChanged } from './skill-change-bus'

// ── API stream event bus ─────────────────────────────────────────────
// The renderer bridge delivers stream events over IPC channels; in-process the
// engine registers the same-shaped callbacks against this bus instead.

type ApiStreamEvent =
  | { channel: 'chunk'; requestId: string; data: string }
  | { channel: 'retry'; requestId: string; attempt: number; maxRetries: number; delay: number; message: string }
  | { channel: 'error'; requestId: string; error: string }
  | { channel: 'done'; requestId: string }

const apiStreamListeners = new Set<(event: ApiStreamEvent) => void>()

function emitApiStream(event: ApiStreamEvent): void {
  for (const listener of apiStreamListeners) listener(event)
}

function onApiStreamEvent<T extends ApiStreamEvent['channel']>(channel: T, callback: (event: Extract<ApiStreamEvent, { channel: T }>) => void): () => void {
  const listener = (event: ApiStreamEvent): void => {
    if (event.channel === channel) callback(event as Extract<ApiStreamEvent, { channel: T }>)
  }
  apiStreamListeners.add(listener)
  return () => apiStreamListeners.delete(listener)
}

// ── Terminal event fan-out ───────────────────────────────────────────

type TerminalEvent =
  | { channel: 'output'; processId: string; type: 'stdout' | 'stderr'; data: string }
  | { channel: 'exit'; processId: string; code: number | null; signal: string | null; cwd?: string }
  | { channel: 'error'; processId: string; message: string }

const terminalListeners = new Set<(event: TerminalEvent) => void>()

function emitTerminal(event: TerminalEvent): void {
  for (const listener of terminalListeners) listener(event)
}

// ── Memory row → API entry mapping (mirrors memory.handler.toMemoryEntry) ──

function toMemoryEntry(row: MemoryRow): MemoryEntry {
  return {
    id: row.id,
    content: row.content,
    type: row.type,
    category: row.category,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } as MemoryEntry
}

// ── MEMORY.md read cache ─────────────────────────────────────────────
// The manual-memories body rides the system prompt and its reader is called on
// EVERY tool-loop iteration. An mtime+size key skips the re-read when the file
// did not move; saveMemoryMd updates it eagerly so a write through the panel is
// visible immediately even when the filesystem timestamp granularity is coarse.
let memoryMdCache: { mtimeMs: number; size: number; content: string } | null = null

function readMemoryMdCached(): string {
  try {
    const st = statSync(MEMORY_MD_PATH)
    if (memoryMdCache && memoryMdCache.mtimeMs === st.mtimeMs && memoryMdCache.size === st.size) {
      return memoryMdCache.content
    }
    const content = readFileSync(MEMORY_MD_PATH, 'utf-8')
    memoryMdCache = { mtimeMs: st.mtimeMs, size: st.size, content }
    return content
  } catch {
    memoryMdCache = null
    return ''
  }
}

// ── The host ─────────────────────────────────────────────────────────

export const mainHost: PulseHost & BackgroundTaskHostApi = {
  // Engine runs here, so the diagnostic line lands in main.log directly — the
  // renderer variant of this method sends the same line over IPC instead.
  logDiagnostic: (source: string, message: string): void => logMain('INFO', source, message),

  // ── LLM transport ──
  apiFetchStream: (requestId, url, options) => {
    const controller = new AbortController()
    return performLlmStream(
      requestId,
      url,
      options ?? {},
      {
        onError: (error) => emitApiStream({ channel: 'error', requestId, error }),
        onRetry: (attempt, maxRetries, delay, message) => emitApiStream({ channel: 'retry', requestId, attempt, maxRetries, delay, message }),
        onChunk: (data) => emitApiStream({ channel: 'chunk', requestId, data }),
        onDone: () => emitApiStream({ channel: 'done', requestId }),
      },
      controller,
    )
  },
  apiAbortStream: async (requestId) => {
    abortLlmStream(requestId)
  },
  apiFetch: async (url, options) => performSimpleFetch(url, options ?? {}),
  onApiStreamChunk: (callback) => onApiStreamEvent('chunk', callback),
  onApiStreamError: (callback) => onApiStreamEvent('error', callback),
  onApiStreamDone: (callback) => onApiStreamEvent('done', callback),
  onApiStreamRetry: (callback) => onApiStreamEvent('retry', callback),

  // ── Terminal ──
  // shellKey = the calling engine's conversationId → its persistent shell
  // (review P0-1); the service falls back to the per-command spawn on Windows
  // and outside a session.
  executeCommand: async (command, cwd, timeoutMs, shellKey) =>
    svcExecuteCommand(command, cwd, timeoutMs, {
      output: (processId, type, data) => emitTerminal({ channel: 'output', processId, type, data }),
      exit: (processId, code, signal, cwd) => emitTerminal({ channel: 'exit', processId, code, signal, cwd }),
      error: (processId, message) => emitTerminal({ channel: 'error', processId, message }),
    }, shellKey),
  execCommandSync: (command, cwd, timeoutMs) => svcExecSync(command, cwd, timeoutMs),
  killCommand: async (processId) => {
    svcKillCommand(processId)
  },
  // Background process mode (P0-3) + session exec allowlist (P0-2). Both read
  // the ALS session context wrapped around engine entry points, so they only
  // answer inside one — outside a session the allowlist reads empty and pid
  // channels refuse (no session → nothing is ours).
  executeBackground: async (command, cwd, shellKey, name, timeoutMs) => svcExecuteBackground(command, cwd, shellKey, name, timeoutMs),
  execLogs: async (pid, tailBytes) => svcExecLogs(pid, tailBytes),
  execList: async () => svcListBackground(),
  execAlive: async (pid) => svcIsBackgroundPidAlive(pid),
  execKill: async (pid) => svcExecKill(pid),
  // Foreground promotion (PLAN-background-tasks A): the engineCall path wraps
  // the dispatch in the session's ALS scope, so the promoted pid lands in the
  // session's backgroundPids and exec_logs/exec_kill answer for it.
  promoteToBackground: async (processId) => svcPromoteToBackground(processId),
  getExecAllowlist: async () => {
    const ctx = currentSessionSandbox()
    return ctx ? [...ctx.execAllowlist] : []
  },
  addExecAllowlist: async (prefix) => {
    currentSessionSandbox()?.execAllowlist.add(prefix)
  },
  onTerminalOutput: (callback) => {
    const listener = (e: TerminalEvent) => {
      if (e.channel === 'output') callback({ processId: e.processId, type: e.type, data: e.data })
    }
    terminalListeners.add(listener)
    return () => terminalListeners.delete(listener)
  },
  onTerminalExit: (callback) => {
    const listener = (e: TerminalEvent) => {
      if (e.channel === 'exit') callback({ processId: e.processId, code: e.code, signal: e.signal, cwd: e.cwd })
    }
    terminalListeners.add(listener)
    return () => terminalListeners.delete(listener)
  },
  onTerminalError: (callback) => {
    const listener = (e: TerminalEvent) => {
      if (e.channel === 'error') callback({ processId: e.processId, message: e.message })
    }
    terminalListeners.add(listener)
    return () => terminalListeners.delete(listener)
  },

  // ── Filesystem ──
  readFile: (filePath) => fileOps.svcReadFile(filePath),
  // 分页文本读 / 工作区搜索 / 文件名搜索 / 目录列举（2026-11-29 read/search/find
  // 与 2026-12-01 list_dir 去 shell 化）：与 IPC handler 同一 svc 入口，执行器
  // 不再经 shell 拼命令。
  readFilePage: (input) => fileOps.svcReadFilePage(input),
  searchWorkspace: (input) => fileOps.svcSearchWorkspace(input),
  // 符号图三查询（2026-12-31 第二刀 code_index 工具的面）：直连 code-index 服务
  // （查询同步，包一层 Promise 对齐 IPC 侧签名）
  codeIndexGraph: async (root, input) => queryCodeGraph(root, input),
  findFiles: (input) => fileOps.svcFindFiles(input),
  listDirectory: (input) => fileOps.svcListDirectory(input),
  writeFile: (input) => fileOps.svcWriteFile(input),
  editFile: (input) => fileOps.svcEditFile(input),
  getFileStat: (filePath) => fileOps.svcFileStat(filePath),
  convertFileToMarkdown: (filePath) => fileOps.svcConvertToMarkdown(filePath),
  ocrImage: (filePath, opts) => fileOps.svcOcrImage(filePath, opts),
  copyFileToTmp: (sourcePath) => fileOps.svcCopyFileToTmp(sourcePath),
  saveBase64Image: (data) => fileOps.svcSaveBase64Image(data),
  prepareImageForModel: (sourcePath) => fileOps.svcPrepareImageForModel(sourcePath),

  // ── Git ──
  gitInvoke: (action) => invokeGitAction(action),
  // spawn 软隔离（worktree parity，2026-12-16；2026-12-17 起走 rebind 单源）：
  // rebindSessionWorkspace 就是那条列写路径（stub-insert 同款），活 ctx / engine
  // opts 缺席时补丁臂天然 no-op——渲染宿主 IPC 与主进程 host 同一扇门。
  setConversationWorkspaceDir: async (id, workspaceDir) => {
    agentSessionManager.rebindSessionWorkspace(id, workspaceDir)
  },
  registerSessionWorktree: (sessionId, treePath) => agentSessionManager.registerSessionWorktree(sessionId, treePath),

  // ── MCP ──
  mcpListServers: async () => serverManager.listServers().map((s) => ({ ...s })),
  mcpStartServer: async (id) => {
    try {
      await serverManager.start(id)
      serverManager.markAutoStart(id, true)
      await persistCustomServers()
      return { success: true }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  },
  mcpRegisterServer: async (config) => {
    try {
      validateMcpConfig(config)
      const server = serverManager.register(config)
      await persistCustomServers()
      const { client: _client, ...info } = server
      return { success: true, server: info }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  },
  mcpUpdateServerSummary: (id, summary) => {
    serverManager.setSummary(id, summary)
    return persistCustomServers()
  },
  mcpCallTool: (serverId, toolName, args) => serverManager.callTool(serverId, toolName, args),
  onMcpServersChanged: () => {
    // v1: in-process consumers re-list on demand; no cross-window broadcast here.
    return () => {}
  },
  onSkillsChanged: (callback) => subscribeMainSkillsChanged(callback),

  // ── Skills / experience / sub-agents ──
  getSkillPreferences: () => Promise.resolve(skillStore.get()),
  setSkillPreferences: async (prefs) => {
    skillStore.set(prefs)
    notifyMainSkillsChanged()
  },
  updateSkillPreferences: async (patch) => {
    skillStore.update(patch)
    notifyMainSkillsChanged()
  },
  readSkillRaw: (name) => Promise.resolve(skillStore.readRawContent(name)),
  installSkill: (name) => Promise.resolve(skillStore.install(name)),
  writeSkillSource: (content, expectedName) => Promise.resolve(skillStore.writeRawSkill(content, expectedName)),

  // ── Memory / knowledge / conversation store ──
  saveMemory: async (data) => {
    saveMemory(data.id, data.content, data.type, data.category, data.source ?? null)
    const row = listMemories().find((m) => m.id === data.id)
    return (
      row
        ? toMemoryEntry(row)
        : {
            id: data.id,
            content: data.content,
            type: data.type,
            category: data.category,
            source: data.source ?? null,
            createdAt: '',
            updatedAt: '',
          }
    ) as MemoryEntry
  },
  searchConversationsByKeyword: async (query, limit) => searchConversationsByKeyword(query, limit),
  getToolResult: async (ids) => getToolResultsByIds(ids),
  searchToolResults: async (conversationId, filters) => searchToolResults(conversationId, filters),
  getConversation: async (id) => getConversation(id),

  // ── Persistence ──
  saveConversation: async (conversation) => {
    saveConversation(conversation)
  },
  appendConversationMessages: async (convId, title, messages, meta) => {
    appendConversationMessages(convId, title, messages, meta)
  },
  saveForkSeed: async (input) => saveForkSeed(input),
  persistToolResults: async (convId, results) => {
    persistToolResults(convId, results as never)
  },
  saveConversationPlan: async (id, planJson) => {
    saveConversationPlan(id, planJson)
  },
  getConversationPlan: async (id) => getConversationPlan(id),

  // ── Background task ledger (M3) ──
  backgroundTaskUpsert: async (task) => {
    upsertBackgroundTask(task)
    agentSessionManager.notifyBackgroundTaskChanged(task.rootConversationId)
  },
  backgroundTaskList: async (rootConversationId) => listBackgroundTasks(rootConversationId),
  notifyBackgroundEvent: (rootConversationId) => agentSessionManager.notifyBackgroundTaskChanged(rootConversationId),

  // ── Misc ──
  getSettings: () => settingsStore.get(),

  // ── Knowledge ──
  knowledgeAddFile: (filePaths, baseId) => kq.svcAddFile(filePaths, baseId) as Promise<KnowledgeImportResult[]>,
  knowledgeAddFolder: async (folderPath, baseId) => (await kq.svcAddFolder(folderPath, baseId)) as KnowledgeImportResult[],
  knowledgeAddUrl: async (url, baseId) => await kq.svcAddUrl(url, baseId),
  knowledgeApplyWikiChanges: async (data) => kq.svcApplyWikiChanges(data) as { written: number; logAppended: boolean; markedCompiled: number },
  knowledgeClearAll: async () => kq.svcClearAll() as { deletedRaw: number; deletedWiki: number },
  knowledgeDelete: async (id) => {
    kq.svcDelete(id)
  },
  knowledgeGetFile: async (id) => kq.svcGetFile(id) as KnowledgeFile | null,
  knowledgeGetRaw: async (relativePath) => kq.svcGetRaw(relativePath) as string,
  knowledgeGetRawPath: async (relativePath) => kq.svcGetRawPath(relativePath),
  knowledgeGetStats: async (baseId?: string) => kq.svcGetStats(baseId) as KnowledgeStats,
  knowledgeListAdvanced: async (opts) => kq.svcListAdvanced(opts) as KnowledgeListResult,
  knowledgeListFiles: async (status) => kq.svcListFiles(status) as KnowledgeFile[],
  knowledgePrepareImport: async (filePaths) => kq.svcPrepareImport(filePaths) as { existing: { id: string; filePath: string }[]; new: string[] },
  knowledgeReadWiki: async (relativePath) => kq.svcReadWiki(relativePath) as { content: string | null; files: string[] | null },
  knowledgeRebuildIndex: async () => {
    kq.svcRebuildIndex()
  },
  // svcScanFolder owns the { fileCount, filePaths } shape the bridge declares —
  // wrapping it here while the IPC handler passed the bare array through is
  // what let the desktop folder import break unnoticed.
  knowledgeScanFolder: async (folderPath) => kq.svcScanFolder(folderPath),
  knowledgeSearchContent: async (query, baseId) => kq.svcSearchContent(query, baseId),
  knowledgeSearchWiki: (query, baseId) =>
    kq.svcSearchWiki(query, baseId) as Promise<Array<{ wikiPath: string; title: string; type: string; lineNum: number; content: string }>>,
  knowledgeGetSchema: async () => kq.svcGetSchema(),
  knowledgeGetWikiDir: async () => kq.svcGetWikiDir(),
  knowledgeRebuildWiki: async () => kq.svcRebuildWiki(),
  knowledgeListBases: async () => kq.svcListBases(),
  knowledgeCreateBase: async (name: string) => kq.svcCreateBase(name),
  knowledgeRenameBase: async (id: string, name: string) => kq.svcRenameBase(id, name),
  knowledgeDeleteBase: async (id: string) => kq.svcDeleteBase(id),
  knowledgeSetFileBase: async (id: string, baseId: string) => kq.svcSetFileBase(id, baseId),
  knowledgeSetFilesBase: async (ids: string[], baseId: string) => kq.svcSetFilesBase(ids, baseId),
  knowledgeReextract: (id: string) => kq.svcReextract(id),
  editDocx: async (input: { filePath: string; ops: any[]; workspaceDir?: string; dryRun?: boolean }) =>
    (await import('../services/docx-ops')).svcEditDocx(input as { filePath: string; ops: never[]; workspaceDir?: string; dryRun?: boolean }) as Promise<
      import('../../shared/office/ops').DocxEditOutcome & { success: boolean; error?: string; backup?: string; diff?: string; changeSummary?: string }
    >,
  editPptx: async (input: { filePath: string; ops: any[]; workspaceDir?: string; dryRun?: boolean }) =>
    (await import('../services/pptx-ops')).svcEditPptx(input as { filePath: string; ops: never[]; workspaceDir?: string; dryRun?: boolean }) as Promise<
      import('../../shared/office/ops').PptxEditOutcome & { success: boolean; error?: string; backup?: string; diff?: string; changeSummary?: string }
    >,
  editXlsx: async (input: { filePath: string; ops: any[]; workspaceDir?: string; dryRun?: boolean }) =>
    (await import('../services/xlsx-ops')).svcEditXlsx(input as { filePath: string; ops: never[]; workspaceDir?: string; dryRun?: boolean }) as Promise<
      import('../../shared/office/ops').XlsxEditOutcome & { success: boolean; error?: string; backup?: string; diff?: string; changeSummary?: string }
    >,
  inspectOffice: async (input: { filePath: string }) => (await import('../services/office-inspect')).svcInspectOffice(input),
  readOffice: async (input: import('../../shared/office/ops').OfficeReadInput) => (await import('../services/office-read')).svcReadOffice(input),
  searchOffice: async (input: import('../../shared/office/ops').OfficeSearchInput) => (await import('../services/office-search')).svcSearchOffice(input),
  exportDocument: async (input: {
    format: 'docx' | 'xlsx' | 'csv' | 'pptx' | 'pdf'
    content?: string
    sourcePath?: string
    htmlPath?: string
    blocks?: unknown
    design?: unknown
    fontSize?: number
    filePath: string
  }) => (await import('../services/office-export')).svcExportDocument(input),
  knowledgeWriteExperience: (data) => Promise.resolve(kq.svcWriteExperience(data)),

  // ── Memory store + conversation counters ──
  countMemories: (types) => Promise.resolve(countMemoriesByType(types)),
  deleteMemory: async (id) => {
    deleteMemory(id)
  },
  getMemoryMd: () => Promise.resolve(readMemoryMdCached()),
  saveMemoryMd: (content) => {
    writeFileSync(MEMORY_MD_PATH, content, 'utf-8')
    // Eager cache update: same-tick reads must see the write even when the
    // filesystem timestamp resolution (1s on some FS) would not move mtime.
    try {
      const st = statSync(MEMORY_MD_PATH)
      memoryMdCache = { mtimeMs: st.mtimeMs, size: st.size, content }
    } catch {
      memoryMdCache = null
    }
    return Promise.resolve()
  },
  listMemories: (category) => Promise.resolve(listMemories(category).map(toMemoryEntry)),
  searchMemories: async (data) => searchMemories(data.query, data.limit, data.category).map(toMemoryEntry),
  // memory pages（PLAN-memory-wiki，2026-10-25）
  listMemoryPages: (type) => Promise.resolve(listMemoryPages(type)),
  // 经验的真源在磁盘，这条与 listMemoryPages 同形不同源（2026-11-12）。
  listExperienceFiles: () => listExperienceRecords(),
  searchMemoryPages: (data) => Promise.resolve(searchMemoryPages(data).map((h) => ({ ...h.record, viaFts: h.viaFts }))),
  applyMemoryPageOps: async (ops) => applyPageOps(ops),
  touchMemoryPage: async (pageId) => touchMemoryPage(pageId),
  recordSkillUse: async (name) => recordSkillUse(name),
  updateMemory: async (id, data) => {
    updateMemory(id, data)
  },
  listConversationsForMemory: async (opts) => listConversationsForMemory(opts),
  conversationExists: async (id) => conversationExists(id),
  getConversationExperienceExtractedCount: (id) => Promise.resolve(getConversationExperienceExtractedCount(id)),
  getConversationExtractedMsgCount: (id) => Promise.resolve(getConversationExtractedMsgCount(id)),
  updateConversationExperienceExtractedCount: async (id, count) => {
    updateConversationExperienceExtractedCount(id, count)
  },
  updateConversationExtractedMsgCount: async (id, count) => {
    updateConversationExtractedMsgCount(id, count)
  },
  updateConversationKeywords: async (id, keywords) => {
    updateConversationKeywords(id, keywords)
  },
  updateConversationSummary: async (id, summary) => {
    updateConversationSummary(id, summary)
  },
  // Browser Use (A-M1): in the main-process host the kernel is a direct call.
  browserRunCode: (code, opts) => {
    const scopeId = opts?.conversationId || 'unscoped'
    return browserService.runCode(code, opts?.timeoutMs, scopeId)
  },
  // 通用脚本执行模式（PLAN-code-mode）：主进程宿主同进程直调。
  scriptRunCode: (code, opts) =>
    runScript({ code, timeoutMs: opts?.timeoutMs, scopeId: opts?.conversationId || 'unscoped', denyInstructionWrites: opts?.denyInstructionWrites }),
  // Hosted page tools (PLAN-browser-extension M0.2): forwarded to the browser
  // extension currently bound to this session; rejects when none is.
  hostedToolCall: (tool, args, opts) => hostedToolProxy.call(agentClientRegistry.get(opts.sessionId), opts.sessionId, tool, args, opts.timeoutMs),
} satisfies PulseHost & BackgroundTaskHostApi

// ElectronAPI import kept out of runtime: PulseHost is a structural Pick of it.
export type { ElectronAPI }
