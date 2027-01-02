import type { ContentBlock } from './agent'
import type { SandboxApprovalMode } from '../sandbox/policy'
import type { CompactionEvent } from '../agent-protocol/payloads'
import type { WorkMode } from '../work-mode'

export interface ConversationIndexEntry {
  id: string
  title: string
  lastMessage: string | null
  messageCount: number
  createdAt: string
  updatedAt: string
  summary?: string
  keywords?: string
  pinned?: boolean
  /** Owning project (welcome page picker); 'default' = none. */
  projectId?: string
  /** Resolved working directory (PLAN-0.4.0 M8); absent until first session. */
  workspaceDir?: string
  /** How this conversation gates tool calls; absent = never chosen ('auto').
   *  Approval is per conversation — a project policy has no say in it. */
  approvalMode?: SandboxApprovalMode
  /** 计划模式：true = 只读规划（写/执行类工具被拦截，产出计划待用户批准）。
   *  按会话持久化；缺席/false = 执行模式。 */
  planMode?: boolean
  /** 工作模式（2027-01-01）：靠提示词引导的行为档位。缺席 = 'auto'（不注入
   *  任何模式提示）。只读字段——写入只走 setConversationWorkMode，upsert 不碰。 */
  workMode?: WorkMode
  /** The LLM profile this conversation pinned itself to (composer's 模型下拉);
   *  absent = never chosen — the conversation follows the global default
   *  (`settings.activeProfileId`) and moves when the default moves. */
  profileId?: string
}

/** Fork result (2026-12-13): the list entry of the brand-new conversation the
 *  prefix was copied into. Shaped like what the sidebar's optimistic add needs
 *  (key/label/updatedAt/projectId) plus the storage facts a caller may log. */
export interface ConversationForkResult {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  messageCount: number
  projectId?: string
  workspaceDir?: string
  /** 落新树成功（conversation-fork-service，worktree parity 2026-12-16）：
   *  分叉的 workspace_dir 已改指新建的 worktree，分支/路径供 toast 与后续
   *  审查入口定位。 */
  worktree?: { path: string; branch: string }
  /** 落新树失败的诚实降级：分叉照常成立（workspace_dir 原样共享源会话），
   *  git 错误原文随行给 UI toast——静默降级是 Nielsen 审查的红线。 */
  worktreeNote?: string
}

/** Optional metadata carried by an append (tail-only fork persistence M2). */
export interface ConversationPersistMeta {
  forkSeedId?: string
  inheritedMessageCount?: number
}

/** Request to persist a fork prefix snapshot as a shared seed. */
export interface SaveForkSeedRequest {
  rootConversationId: string
  prefixKey: string
  sessionContext: string | null
  finalMessages: unknown[]
}

export interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
  contentBlocks?: ContentBlock[]
  createdAt: string
  liked?: boolean
  favorited?: boolean
  processingMs?: number
  /** 首字延迟（ms，2027-01-02 性能统计）：请求发出 → 首个内容/思考/工具块。 */
  ttftMs?: number
  /** 单次请求耗时（ms）：请求发出 → 流结束。与 processingMs 的回合语义正交。 */
  requestMs?: number
  inputTokens?: number
  outputTokens?: number
  /** Provider-reported prefix cache hits inside inputTokens (OpenAI
   *  `prompt_cache_hit_tokens` / `prompt_tokens_details.cached_tokens`,
   *  Anthropic `cache_read_input_tokens`). Persisted as messages.cached_tokens
   *  so a finished task's true billable split stays auditable after the
   *  request dumps have been pruned. */
  promptCacheHitTokens?: number
  autoSummary?: boolean
  compressedIds?: string[]
}

export interface Conversation {
  id: string
  title: string
  messages: Message[]
  createdAt: string
  updatedAt: string
  summary?: string
  /** LLM-generated 、-joined keywords (memory extraction carries them forward so a
   *  delta run merges instead of overwriting the whole-conversation recap). */
  keywords?: string
  /** LLM-generated summary of the leading history dropped by hardTruncate (API-copy only, never shown). */
  historySummary?: string
  /** id of the first kept message at the time the summary was generated. */
  historySummaryFrontier?: string
  /** How this conversation gates tool calls; absent = never chosen (the
   *  shared default 全部确认). Read-only here — writes go through
   *  setConversationApprovalMode, and upserts never touch the column. */
  approvalMode?: SandboxApprovalMode
  /** 计划模式（只读规划，2026-12-31）：true = 本会话的工具执行层拦截写/执行
   *  类调用。Read-only here — 写入只走 setConversationPlanMode，upserts 不碰
   *  这一列。 */
  planMode?: boolean
  /** 工作模式（2027-01-01）：靠提示词引导的行为档位（auto/quality/speed）。
   *  缺席 = 'auto'。Read-only here — 写入只走 setConversationWorkMode，upserts
   *  不碰这一列。 */
  workMode?: WorkMode
  /** The LLM profile this conversation pinned itself to; absent = follows the
   *  global default. Read-only here — writes go through
   *  setConversationProfile, and upserts never touch the column. */
  profileId?: string
  /** 压缩事实（最近一次 pass + 会话级累计次数/释放量）。hydrateConversation
   *  带回，冷打开的环形浮窗据此恢复「压缩策略」行；写入只走
   *  setLastCompaction，保存路径不碰这一列。 */
  lastCompaction?: CompactionEvent
  /** ForkSeed 指针（M2）：fork 子会话继承的前缀以共享压缩快照存储，行内
   *  messages 只落自己的尾巴；读取时由组合 loader 拼回完整转录。 */
  forkSeedId?: string
  /** 尾巴起始下标（继承前缀的消息数）；普通会话缺席/0。 */
  inheritedMessageCount?: number
}

export interface ToolResultBatchEntry {
  ref_id: string
  message_id: string
  block_index: number
  tool_use_id: string
  content: string
  is_error: number
  /** 落库工具名（2026-12-16 性能刀）：渲染端从配对的 tool_use 块取；缺席 =
   *  NULL，由主进程启动回填兜底。统计侧免 json_each 全库解析的关键。 */
  tool_name?: string
}

export interface TokenStats {
  hourly: Array<{ time: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>
  daily: Array<{ date: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>
  monthly: Array<{ month: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>
}

// ── 回检面板（2026-12-16 统计页升级）：一次 IPC 拉全量的聚合报表。 ──
// 各分析板块共用渲染端的 Range 切换器（近 7 天 / 近 30 天 / 全部，null = 全部）；
// volume 板块沿用 token_usage 瘦表的固定三窗口，与 Range 无关。

/** 缓存口径说明（板面只报数，不猜归因）：命中率 = token 加权 Σcached/Σinput，
 *  与 shared/agent-session/cache-hit-rate.ts（ContextRing 同款）一致。
 *  数据源是 messages.cached_tokens 而非 token_usage.cached_tokens——写库路径
 *  对后者用 `|| 0`，「供应商未上报」与「真 0 命中」合并成一态；messages 侧
 *  `?? null` 保留 NULL 语义，未上报的请求不进分母。供应商检查点滞后会让
 *  某些天的读数偏低（cached 常等于更早请求的前缀），属供应商侧行为。 */
export interface UsageAnalytics {
  volume: TokenStats
  cache: UsageCacheAnalytics
  performance: UsagePerformanceAnalytics
  script: UsageScriptRoi
  tools: UsageToolStats
}

/** 模型输出性能（2027-01-02）：数据源 messages.ttft_ms / request_ms /
 *  output_tokens，按本地会话钉住的模型分组（conversations.profile_id）。
 *  只统计带计时的新请求；旧行（两列 NULL）不进分母也不计数。 */
export interface UsagePerformanceStats {
  /** 带 request_ms 的请求数（窗口内）。 */
  requests: number
  /** Σ output_tokens（供应商上报口径，可能含推理 token）。 */
  outputTokens: number
  /** 平均首字延迟（ms）；无 ttft 样本时 null。 */
  avgTtftMs: number | null
  /** 平均单请求耗时（ms）；无样本时 null。 */
  avgDurationMs: number | null
  /** 生成阶段速度（tok/s）= Σoutput_tokens / Σ(request_ms - ttft_ms)；
   *  无有效生成区间样本时 null。 */
  tokensPerSecond: number | null
}

export interface UsagePerformanceAnalytics {
  overall: UsagePerformanceStats
  /** 按模型分组（会话 profile_id；name 缺席 → 渲染端「未知模型」）。 */
  byProfile: Array<UsagePerformanceStats & { profileId: string | null; name: string }>
}

export interface CacheWindowTotals {
  inputTokens: number
  cachedTokens: number
  /** 窗口内有缓存数据的请求数（cached_tokens 非空且 input_tokens > 0）。 */
  samples: number
}

export interface UsageCacheAnalytics {
  /** 窗口整体（无样本时 hitRate = null，板面显示「—」而非 0%）。 */
  overall: CacheWindowTotals & { hitRate: number | null }
  /** 按本地日分桶（SQL 'localtime' 口径，与 token 趋势同源）。 */
  daily: Array<CacheWindowTotals & { date: string; hitRate: number | null }>
  /** 按会话钉住的模型分组（conversations.profile_id → settingsStore 物化
   *  profiles 取显示名；name 缺席 = 渲染端回退 i18n「未知模型」）。 */
  byProfile: Array<CacheWindowTotals & { profileId: string | null; name: string; hitRate: number | null }>
}

/** script 批处理 ROI（12-13 手工回检的产品化）：数据源是 tool_results 尾部的
 *  ROI 脚注（kernel.ts roiFooter，写死中文、locale 稳定）。ops=0 / 错误路径
 *  无脚注 = 不可知调用，不计入 knownCalls（诚实边界：总调用数由渲染端从
 *  tools 板块的 script 行派生，两者相减即不可知数）。 */
export interface UsageScriptRoi {
  /** 尾部可解析出 ops 的调用数。 */
  knownCalls: number
  /** 其中 ops === 1（单操作——脚注本身在教「单步用原子工具更省」）。 */
  singleOpCalls: number
  /** 其中 ops ≥ 2。 */
  batchedCalls: number
  /** 已知调用打包的操作总数 Σops。 */
  opsPacked: number
  /** 省下的独立工具往返 Σ(ops-1)（仅 ops ≥ 2 计；单操作是反向教学，不省）。 */
  roundTripsSaved: number
  /** 按本地日分桶的已知调用（calls = 已知调用数，ops = Σops）。 */
  daily: Array<{ date: string; calls: number; ops: number }>
}

/** 工具使用榜（2026-12-16 性能刀后）：数据源是 tool_results 行自带的
 *  tool_name（落库写入 + 启动回填），SQL 直接 GROUP BY——曾用 json_each
 *  逐块解析 messages.content_blocks，42K 行过 IPC 是统计页卡死的主因之一。
 *  失败分类（拒绝 vs 执行失败）仍锚 tool_results.is_error 行的结果文本。 */
export interface UsageToolStats {
  totalCalls: number
  /** 执行失败（不含拒绝——拒绝是「没让跑」，不是「跑了没成」）。 */
  totalErrors: number
  /** 审批拒绝 + 沙箱拦截（结果文本锚点分类，见 analytics-report）。 */
  totalRejected: number
  /** 按调用数降序。errors / rejected 互斥（同一调用只落一侧）。 */
  top: Array<{ name: string; calls: number; errors: number; rejected: number }>
}
