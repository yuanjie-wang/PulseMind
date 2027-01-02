import { ipcMain, BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import { setPopoutTitle } from '../popout-window'
import { agentSessionManager } from '../agent/session-manager'
import { forkConversationIntoNewWorktree } from '../services/conversation-fork-service'
import type { Conversation, ConversationForkResult, Message, UsageAnalytics } from '../../shared/types/conversation'
import { toWorkMode } from '../../shared/work-mode'
import {
  listConversations,
  getConversation,
  hydrateConversation,
  saveConversation,
  appendConversationMessages,
  saveForkSeed,
  persistToolResults,
  updateMessageMetadata,
  deleteConversation,
  softDeleteConversation,
  restoreConversation,
  forkConversation,
  setConversationProject,
  setConversationApprovalMode,
  setConversationProfile,
  setConversationPlanMode,
  setConversationWorkMode,
  updateConversationTitle,
  updateConversationSummary,
  updateConversationKeywords,
  getConversationExtractedMsgCount,
  updateConversationExtractedMsgCount,
  getConversationExperienceExtractedCount,
  updateConversationExperienceExtractedCount,
  updateConversationPinned,
  touchConversation,
  listConversationsForMemory,
  conversationExists,
  getConversationWorkspaceDir,
  searchConversationsByKeyword,
  searchMessagesByKeyword,
  getConversationLastUserMessage,
  saveConversationPlan,
  getConversationPlan,
  getToolResultsByIds,
  searchToolResults,
  getConversationProjectId,
} from '../storage/conversation.db'
import {
  getHourlyTokenStats,
  getDailyTokenStats,
  getMonthlyTokenStats,
} from '../storage/stats.db'
import { getUsageAnalyticsReport, fillDailySlots, fillHourlySlots, fillMonthlySlots } from '../storage/usage-report'
import { getDb } from '../storage/database'
import { deleteConversationWorkspace } from '../storage/conversation-workspace'
import type { ToolResultBatchEntry } from '../../shared/types/conversation'
import type { SandboxApprovalMode } from '../../shared/sandbox/policy'
import { rememberLastUsedApprovalMode, rememberLastUsedProfileId } from '../agent/last-used-defaults'

// ── Handler wrappers (reduce try-catch boilerplate) ─────────────────────

function passThrough<T>(channel: string, fn: (...args: any[]) => T, defaultVal: T) {
  return async (_event: IpcMainInvokeEvent, ...args: any[]): Promise<T> => {
    try { return await fn(...args) }
    catch (e) { console.error(`[DB] error ${channel}:`, e); return defaultVal }
  }
}

function voidHandler(channel: string, fn: (...args: any[]) => void) {
  return async (_event: IpcMainInvokeEvent, ...args: any[]): Promise<void> => {
    try { fn(...args) }
    catch (e) { console.error(`[DB] error ${channel}:`, e) }
  }
}

// 出错兜底（usage-report 抛错时）：必须是「无样本」形态（hitRate null，板面
// 显示「—」），绝不能把故障画成 0% 命中率——回检面板最害人的撒谎方式。
const EMPTY_USAGE_ANALYTICS: UsageAnalytics = {
  volume: { hourly: [], daily: [], monthly: [] },
  cache: {
    overall: { inputTokens: 0, cachedTokens: 0, samples: 0, hitRate: null },
    daily: [],
    byProfile: [],
  },
  performance: {
    overall: { requests: 0, outputTokens: 0, avgTtftMs: null, avgDurationMs: null, tokensPerSecond: null },
    byProfile: [],
  },
  script: { knownCalls: 0, singleOpCalls: 0, batchedCalls: 0, opsPacked: 0, roundTripsSaved: 0, daily: [] },
  tools: { totalCalls: 0, totalErrors: 0, totalRejected: 0, top: [] },
}

export function registerConversationHandlers(): void {
  // Debug: test native module directly from renderer
  ipcMain.handle(IPC_CHANNELS.DB_CHECK, async () => {
    try {
      const db = getDb()
      const row = db.prepare('SELECT sqlite_version() as v').get() as { v: string }
      return `SQLite ${row.v}, tables: conversations=${!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations'").get()}`
    } catch (e) {
      return `DB error: ${e}`
    }
  })

  ipcMain.handle(IPC_CHANNELS.CONVERSATION_LIST, passThrough(IPC_CHANNELS.CONVERSATION_LIST, listConversations, []))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SET_PROJECT, (_event, id: string, projectId: string) => setConversationProject(id, projectId))
  // 工作区改绑（worktree parity，2026-12-16）：走 session-manager 的
  // rebindSessionWorkspace 而非裸列写——对活会话就地补丁 sandbox ctx，
  // 「退出绑树/恢复主检出」不再等重启。首消息绑定路径 ctx 未建，等价原行为。
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SET_WORKSPACE_DIR, (_event, id: string, workspaceDir: string) => agentSessionManager.rebindSessionWorkspace(id, workspaceDir))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_GET_WORKSPACE_DIR, passThrough(IPC_CHANNELS.CONVERSATION_GET_WORKSPACE_DIR, (id: string) => getConversationWorkspaceDir(id), null))
  // 这两扇门都带可选的 source：缺省 = 用户的选择，顺手更新「上次使用」
  // （新建会话沿用上次选择的那个全局变量）；工具工作室的首建种子
  // （useStudioSession 的 'auto'）走同一通道，但那不是用户的决定，必须带
  // 'derived' 进来，否则工作室一开就把 last-used 污染成自主模式。
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SET_APPROVAL_MODE, (_event, id: string, mode: SandboxApprovalMode, source?: 'user' | 'derived') => {
    try {
      setConversationApprovalMode(id, mode)
      if (source !== 'derived') rememberLastUsedApprovalMode(mode)
    } catch (e) { console.error(`[DB] error ${IPC_CHANNELS.CONVERSATION_SET_APPROVAL_MODE}:`, e) }
  })
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SET_PROFILE, (_event, id: string, profileId: string | null, source?: 'user' | 'derived') => {
    try {
      setConversationProfile(id, profileId)
      if (profileId && source !== 'derived') rememberLastUsedProfileId(profileId)
    } catch (e) { console.error(`[DB] error ${IPC_CHANNELS.CONVERSATION_SET_PROFILE}:`, e) }
  })
  // 计划模式（2026-12-31）：只写会话列，无「上次使用」全局记忆——新建会话
  // 一律默认执行模式；活会话的下一次请求由 agentSessionRefreshOptions 刷新。
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SET_PLAN_MODE, (_event, id: string, enabled: boolean) => {
    try {
      setConversationPlanMode(id, enabled)
    } catch (e) { console.error(`[DB] error ${IPC_CHANNELS.CONVERSATION_SET_PLAN_MODE}:`, e) }
  })
  // 工作模式（2027-01-01）：会话列写入（auto/quality/speed，非法值归 auto），
  // 无「上次使用」全局记忆；活会话随后经 agentSessionRefreshOptions 刷新。
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SET_WORK_MODE, (_event, id: string, mode: unknown) => {
    try {
      setConversationWorkMode(id, toWorkMode(mode))
    } catch (e) { console.error(`[DB] error ${IPC_CHANNELS.CONVERSATION_SET_WORK_MODE}:`, e) }
  })
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_GET, passThrough(IPC_CHANNELS.CONVERSATION_GET, getConversation, null))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_HYDRATE, passThrough(IPC_CHANNELS.CONVERSATION_HYDRATE, hydrateConversation, null))
  // 消息级分叉（2026-12-13）：新会话行由主进程单事务铸出；标题由渲染端按
  // locale 传进来（主进程保持语言中立）。标题广播复用 update-title 的 fan-out：
  // 其它窗口的侧栏在 miss 分支里凭这条推送补一条全新条目（projectId 随行），
  // 弹窗/沉浸窗因此无需重拉列表就能看见分叉。
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_FORK, async (_event, sourceId: string, upToMessageId: string, title?: string, opts?: { newWorktree?: boolean }): Promise<ConversationForkResult | null> => {
    try {
      // 落新树（worktree parity，2026-12-16）：可选第四参路由到 fork-service
      // ——分叉照旧先落库，git 建树成功才改绑 workspace_dir，失败带
      // worktreeNote 诚实降级（分叉本身不因 git 失败而失败）。
      const result = opts?.newWorktree
        ? await forkConversationIntoNewWorktree(sourceId, upToMessageId, title)
        : forkConversation(sourceId, upToMessageId, title)
      if (result) {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            try {
              win.webContents.send(IPC_CHANNELS.CONVERSATION_TITLE_CHANGED, { id: result.id, title: result.title, projectId: result.projectId ?? 'default' })
            } catch { /* window closing */ }
          }
        }
      }
      return result
    } catch (e) {
      console.error(`[DB] error ${IPC_CHANNELS.CONVERSATION_FORK}:`, e)
      return null
    }
  })
  // 软删除（2026-12-12 Nielsen 审查 P0-2）：用户面删除（聊天列表 / 自动清理逐出）
  // 只打 deleted_at 标记——行与消息原地保留 30 天（侧栏/搜索/清理候选全部按
  // IS NULL 过滤），删除 toast 带「撤销」；真删（含 minted 工作区目录）收敛到
  // purgeExpiredDeletedConversations（启动 + 系统唤醒各一次）。旧 deleteWorkspace
  // 旗标在用户面随撤销窗退役：逐出路径同样只标记，目录删除由 purge 在保留期后
  // 接管（磁盘回收从「逐出即删」退到「保留期后删」）。
  // 返回 false = 行缺席或已在软删态（重复删除不刷新撤销窗起点）。
  //
  // { hard: true } 只给生命周期清理（表单助手 discardAssistConversation）：那是
  // 「丢弃这个槽位」，槽位 id 会被下一次保存复用——软删它会让复用后的行带着
  // deleted_at 隐身、随后被 purge 连活着的消息一起硬删。deleteWorkspace 随之
  // 只在这个硬路径上有效（守卫照旧：项目绑定行 / 全局根 / 基址漂移过的目录
  // 永不触碰）。
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_DELETE, async (_event, id: string, opts?: { hard?: boolean; deleteWorkspace?: boolean }): Promise<boolean> => {
    try {
      if (opts?.hard) {
        if (opts.deleteWorkspace) await deleteConversationWorkspace(id)
        deleteConversation(id)
        return true
      }
      return softDeleteConversation(id)
    } catch (e) {
      console.error(`[DB] error ${IPC_CHANNELS.CONVERSATION_DELETE}:`, e)
      return false
    }
  })
  // 撤销窗内的恢复：只有仍处软删态的行能恢复（purge 过的行返回 false，
  // 渲染端据此如实报「已超保留期」，绝不假装恢复成功）。
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_RESTORE, (_event, id: string): boolean => restoreConversation(id))
  // Title writes fan out: the OS title of a popped-out window follows the DB
  // rename/generation, and every window's in-memory sidebar list gets a push
  // (title generation happens in whichever window drove the turn — without
  // the broadcast the other window's sidebar stays stale until a full reload).
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_UPDATE_TITLE, (_event, id: string, title: string) => {
    updateConversationTitle(id, title)
    setPopoutTitle(id, title)
    // The project binding RIDES the push: a conversation created in a secondary
    // window (immersive project window / popout) is unknown to the OTHER
    // windows' in-memory lists, whose miss-branch re-add used to mint the entry
    // without projectId — the conversation grouped under 对话 while the DB
    // binding (written by the creating window) stayed correct (2026-11-01
    // 用户报「沉浸模式新建的会话归到了普通对话」). 'default' stays literal; the
    // renderer normalizes it to absent.
    const projectId = getConversationProjectId(id)
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        try { win.webContents.send(IPC_CHANNELS.CONVERSATION_TITLE_CHANGED, { id, title, projectId }) } catch { /* window closing */ }
      }
    }
  })
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_UPDATE_SUMMARY, voidHandler(IPC_CHANNELS.CONVERSATION_UPDATE_SUMMARY, updateConversationSummary))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_UPDATE_KEYWORDS, voidHandler(IPC_CHANNELS.CONVERSATION_UPDATE_KEYWORDS, updateConversationKeywords))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_GET_EXTRACTED_MSG_COUNT, passThrough(IPC_CHANNELS.CONVERSATION_GET_EXTRACTED_MSG_COUNT, getConversationExtractedMsgCount, 0))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_UPDATE_EXTRACTED_MSG_COUNT, voidHandler(IPC_CHANNELS.CONVERSATION_UPDATE_EXTRACTED_MSG_COUNT, updateConversationExtractedMsgCount))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_GET_EXPERIENCE_EXTRACTED_COUNT, passThrough(IPC_CHANNELS.CONVERSATION_GET_EXPERIENCE_EXTRACTED_COUNT, getConversationExperienceExtractedCount, 0))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_UPDATE_EXPERIENCE_EXTRACTED_COUNT, voidHandler(IPC_CHANNELS.CONVERSATION_UPDATE_EXPERIENCE_EXTRACTED_COUNT, updateConversationExperienceExtractedCount))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_LIST_FOR_MEMORY, passThrough(IPC_CHANNELS.CONVERSATION_LIST_FOR_MEMORY, listConversationsForMemory, []))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_EXISTS, passThrough(IPC_CHANNELS.CONVERSATION_EXISTS, conversationExists, true))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SEARCH_KEYWORD, passThrough(IPC_CHANNELS.CONVERSATION_SEARCH_KEYWORD, (query: string, limit?: number, dateFilter?: Record<string, string>) => searchConversationsByKeyword(query, limit, dateFilter), []))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SEARCH_MESSAGES, passThrough(IPC_CHANNELS.CONVERSATION_SEARCH_MESSAGES, (query: string, limit?: number) => searchMessagesByKeyword(query, limit), []))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_LAST_USER_MESSAGE, passThrough(IPC_CHANNELS.CONVERSATION_LAST_USER_MESSAGE, (id: string) => getConversationLastUserMessage(id), null))

  ipcMain.handle(IPC_CHANNELS.CONVERSATION_TOGGLE_PIN, voidHandler(IPC_CHANNELS.CONVERSATION_TOGGLE_PIN, (id: string, pinned: boolean) => updateConversationPinned(id, pinned)))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_TOUCH, voidHandler(IPC_CHANNELS.CONVERSATION_TOUCH, (id: string) => touchConversation(id)))

  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SAVE, async (_event, conversation: Conversation) => {
    console.log(`[DB] save: ${conversation.id} "${conversation.title}" (${conversation.messages?.length || 0} msgs)`)
    try {
      saveConversation(conversation)
    } catch (e) {
      console.error('[DB] save error:', e)
    }
  })

  // Synchronous save for beforeunload — blocks until written
  ipcMain.on(IPC_CHANNELS.CONVERSATION_SAVE_SYNC, (_event, conversation: Conversation) => {
    try {
      saveConversation(conversation)
    } catch (e) {
      console.error('[DB] save-sync error:', e)
    }
  })

  // Incremental append (only new messages)
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_APPEND_MESSAGES, voidHandler(
    IPC_CHANNELS.CONVERSATION_APPEND_MESSAGES,
    (convId: string, title: string, messages: Message[], meta?: import('../../shared/types/conversation').ConversationPersistMeta) => appendConversationMessages(convId, title, messages, meta)
  ))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SAVE_FORK_SEED, async (_event, input: import('../../shared/types/conversation').SaveForkSeedRequest) => saveForkSeed(input))

  // Synchronous incremental append for beforeunload — blocks only for the
  // dirty message rows instead of rewriting the whole conversation.
  ipcMain.on(IPC_CHANNELS.CONVERSATION_APPEND_MESSAGES_SYNC, (_event, convId: string, title: string, messages: Message[], meta?: import('../../shared/types/conversation').ConversationPersistMeta) => {
    try {
      appendConversationMessages(convId, title, messages, meta)
    } catch (e) {
      console.error('[DB] append-sync error:', e)
    }
  })

  // Targeted metadata update (liked/favorited)
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_UPDATE_MESSAGE_METADATA, voidHandler(
    IPC_CHANNELS.CONVERSATION_UPDATE_MESSAGE_METADATA,
    (msgId: string, data: { liked?: boolean; favorited?: boolean }) => updateMessageMetadata(msgId, data)
  ))

  // Plan persistence
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SAVE_PLAN, voidHandler(IPC_CHANNELS.CONVERSATION_SAVE_PLAN, (id: string, planJson: string | null) => saveConversationPlan(id, planJson)))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_GET_PLAN, passThrough(IPC_CHANNELS.CONVERSATION_GET_PLAN, (id: string) => getConversationPlan(id), null))

  // Tool result lookup (for tool_result_search)
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_GET_TOOL_RESULT, passThrough(
    IPC_CHANNELS.CONVERSATION_GET_TOOL_RESULT,
    (ids: string[]) => getToolResultsByIds(ids),
    []
  ))
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_SEARCH_TOOL_RESULTS, passThrough(
    IPC_CHANNELS.CONVERSATION_SEARCH_TOOL_RESULTS,
    (convId: string, filters: Parameters<typeof searchToolResults>[1]) => searchToolResults(convId, filters),
    []
  ))

  // Batch persist tool_results (called before nanoCompact to prevent data loss)
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_PERSIST_TOOL_RESULTS, async (_event, convId: string, results: ToolResultBatchEntry[]) => {
    try {
      persistToolResults(convId, results as never)
    } catch (e) {
      console.error('[DB] error persist-tool-results:', e)
    }
  })

  // Token Statistics
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_TOKEN_STATS, async () => {
    try {
      const hourlyRows = getHourlyTokenStats()
      const dailyRows = getDailyTokenStats()
      const monthlyRows = getMonthlyTokenStats()
      return {
        hourly: fillHourlySlots(hourlyRows),
        daily: fillDailySlots(dailyRows),
        monthly: fillMonthlySlots(monthlyRows)
      }
    } catch (e) {
      console.error('[DB] token-stats error:', e)
      return { hourly: [], daily: [], monthly: [] }
    }
  })

  // 回检面板聚合报表（2026-12-16 统计页升级；同日性能刀改为委托
  // usage-report：组装逻辑 + 60s TTL 缓存 + 写失效都住在那里，handler 只留
  // 出错兜底——「无样本」形态（hitRate null），绝不能把故障画成 0% 命中率）。
  ipcMain.handle(IPC_CHANNELS.CONVERSATION_USAGE_ANALYTICS, async (_event, windowDays: number | null): Promise<UsageAnalytics> => {
    try {
      return await getUsageAnalyticsReport(windowDays)
    } catch (e) {
      console.error('[DB] usage-analytics error:', e)
      return EMPTY_USAGE_ANALYTICS
    }
  })
}
