// ── Usage-analytics report assembly (pure) ──
// 回检面板（2026-12-16 统计页升级）的报表组装：SQL 查询给的原始行在这里折叠成
// UsageAnalytics payload。刻意不 import database.ts / better-sqlite3——本模块
// 必须能进 vitest（tests/usage-analytics.test.ts）；真库链路由
// scripts/probe-usage-analytics-db.mjs 覆盖。
//
// 两个口径决策（见 shared/types/conversation.ts 的同款注释）：
// 1. 命中率 = token 加权 Σcached/Σinput，与 shared/agent-session/cache-hit-rate.ts
//    同口径；数据源 messages.cached_tokens 的 NULL = 未上报，不进分母。
// 2. script ROI 解析 tool_results 尾部的 roiFooter（kernel.ts，写死中文）。
//    折叠文本的布局是 Result（含脚注）在前、Console/Writes 可能跟在后，
//    所以在脚注窗口内取「最后一个」匹配，解析不到 = 不可知调用。

import type {
  UsageAnalytics,
  UsageCacheAnalytics,
  UsagePerformanceAnalytics,
  UsagePerformanceStats,
  UsageScriptRoi,
  UsageToolStats,
} from '../../shared/types/conversation'

/** ROI 脚注窗口（字符）：脚注本身 ~90 字符，Console 最多 20 行跟在后面——
 *  窗口给足余量；超出窗口的极端长 console 输出让该条落「不可知」，诚实降级。 */
export const ROI_TAIL_WINDOW = 3000

/** 非全局正则（exec 无 lastIndex 状态）。 */
const ROI_BATCH_RE = /\[script\] 1 次调用完成 (\d+) 个操作/
const ROI_SINGLE_RE = /\[script\] 本次只执行了 1 个操作/

/** 从工具结果尾部解析 ROI 脚注 → ops 数；解析不到返回 null（不可知）。
 *  取「第一个」匹配：折叠布局里真实脚注在 Result 段（最先出现），Console/
 *  Writes 跟在后面——用户脚本往 console 打印脚注形状的伪造文本时，真实
 *  脚注的位置更靠前。 */
export function parseScriptRoiTail(tail: string): number | null {
  const batch = ROI_BATCH_RE.exec(tail)
  if (batch) {
    const ops = Number(batch[1])
    return Number.isFinite(ops) && ops >= 2 ? ops : null
  }
  return ROI_SINGLE_RE.exec(tail) ? 1 : null
}

/** ISO → 本地日 YYYY-MM-DD（与 SQL 'localtime' 分桶同口径）。 */
export function localDayOf(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

// ── Cache section ──

export interface CacheBucketRow {
  date: string
  inputTokens: number
  cachedTokens: number
  samples: number
}

/** SQL 已按本地日分桶好的行 → overall 汇总 + 带命中率的 daily。 */
export function summarizeCacheBuckets(rows: CacheBucketRow[]): { overall: UsageCacheAnalytics['overall']; daily: UsageCacheAnalytics['daily'] } {
  const daily = rows.map((r) => ({
    date: r.date,
    inputTokens: r.inputTokens,
    cachedTokens: r.cachedTokens,
    samples: r.samples,
    hitRate: hitRateOf(r.inputTokens, r.cachedTokens),
  }))
  const totals = daily.reduce(
    (acc, d) => ({
      inputTokens: acc.inputTokens + d.inputTokens,
      cachedTokens: acc.cachedTokens + d.cachedTokens,
      samples: acc.samples + d.samples,
    }),
    { inputTokens: 0, cachedTokens: 0, samples: 0 },
  )
  const overall = { ...totals, hitRate: hitRateOf(totals.inputTokens, totals.cachedTokens) }
  return { overall, daily }
}

export interface ProfileCacheRow {
  profileId: string | null
  inputTokens: number
  cachedTokens: number
  samples: number
}

/** 按模型的原始分组行 → 显示名解析 + 命中率，按用量降序。nameOf 未命中返回
 *  undefined → name 置空字符串，渲染端回退 i18n「未知模型」（主进程保持
 *  语言中立，不写死任何 locale 文案）。 */
export function foldProfileCache(rows: ProfileCacheRow[], nameOf: (profileId: string | null) => string | undefined): UsageCacheAnalytics['byProfile'] {
  return rows
    .map((r) => ({
      profileId: r.profileId,
      name: nameOf(r.profileId) ?? '',
      inputTokens: r.inputTokens,
      cachedTokens: r.cachedTokens,
      samples: r.samples,
      hitRate: hitRateOf(r.inputTokens, r.cachedTokens),
    }))
    .sort((a, b) => b.inputTokens - a.inputTokens)
}

function hitRateOf(inputTokens: number, cachedTokens: number): number | null {
  if (!(inputTokens > 0)) return null
  // cachedTokens 由 SQL SUM 来，恒 ≥ 0；越界钳到 [0,1] 只是防御。
  return Math.min(Math.max(cachedTokens / inputTokens, 0), 1)
}

// ── Script ROI section ──

export interface ScriptScanRow {
  /** 所属消息的 created_at（ISO）。 */
  createdAt: string
  /** substr(content, -ROI_TAIL_WINDOW) 的尾部片段。 */
  tail: string
}

export function foldScriptRoi(rows: ScriptScanRow[]): UsageScriptRoi {
  const byDay = new Map<string, { calls: number; ops: number }>()
  const roi: UsageScriptRoi = { knownCalls: 0, singleOpCalls: 0, batchedCalls: 0, opsPacked: 0, roundTripsSaved: 0, daily: [] }
  for (const row of rows) {
    const ops = parseScriptRoiTail(row.tail)
    if (ops === null) continue
    roi.knownCalls += 1
    roi.opsPacked += ops
    if (ops === 1) roi.singleOpCalls += 1
    else {
      roi.batchedCalls += 1
      roi.roundTripsSaved += ops - 1
    }
    const day = localDayOf(row.createdAt)
    if (!day) continue
    const bucket = byDay.get(day) ?? { calls: 0, ops: 0 }
    bucket.calls += 1
    bucket.ops += ops
    byDay.set(day, bucket)
  }
  roi.daily = [...byDay.entries()]
    .map(([date, v]) => ({ date, calls: v.calls, ops: v.ops }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  return roi
}

// ── Tool usage section ──

/** SQL 已按工具名聚合好的调用数（stats.db.getToolCallCounts，一行一工具）。 */
export interface ToolCallCountRow {
  name: string
  calls: number
}

/** is_error 行的投影（stats.db.getToolErrorRows，一行一失败）：行上已带落库
 *  的工具名，head（content 前 200 字符）用于把「拒绝/拦截」从「执行失败」里
 *  拆出来。 */
export interface ToolErrorRow {
  name: string
  head: string
}

/** 拒绝/拦截的结果文本锚点（引擎常量，前缀锚定；两条都在渲染端引擎里：
 *  command-builder.ts 的 shellFileWriteRejection（沙箱 jail 拦截写文件）、
 *  execution-flow.ts 审批梯的用户拒绝）。ToolUseBlock.status 不落盘
 *  （2026-12-16 真库实锤：42,511 缺席 / 仅 11 条 rejected），status 不可作
 *  分类依据——只能锚结果文本。新增拒绝路径时把文本前缀登记进来。 */
const TOOL_REJECTION_PREFIXES = ['Error: command rejected — ', 'Command execution was rejected by the user.']

export function isToolRejectionHead(head: string): boolean {
  return TOOL_REJECTION_PREFIXES.some((p) => head.startsWith(p))
}

/** 按名字归组（2026-12-16 性能刀）：SQL 已把调用聚成每工具一行，这里只把
 *  失败行按名字贴回去。分类（拒绝 vs 执行失败）留在纯侧——前缀锚是引擎
 *  文案常量，复制进 SQL 的 CASE 必然漂移。无名行（tool_name '' 的回填前
 *  孤儿）照旧不计：旧 json_each 口径同样跳过无名块。 */
export function foldToolUsage(callRows: ToolCallCountRow[], errorRows: ToolErrorRow[]): UsageToolStats {
  const rejectedBy = new Map<string, number>()
  const errorsBy = new Map<string, number>()
  let totalErrors = 0
  let totalRejected = 0
  for (const row of errorRows) {
    if (isToolRejectionHead(row.head)) {
      rejectedBy.set(row.name, (rejectedBy.get(row.name) ?? 0) + 1)
      totalRejected += 1
    } else {
      errorsBy.set(row.name, (errorsBy.get(row.name) ?? 0) + 1)
      totalErrors += 1
    }
  }
  const top = callRows
    .filter((r) => !!r.name)
    .map((r) => ({ name: r.name, calls: r.calls, errors: errorsBy.get(r.name) ?? 0, rejected: rejectedBy.get(r.name) ?? 0 }))
    .sort((a, b) => (b.calls - a.calls) || (b.errors - a.errors) || (a.name < b.name ? -1 : 1))
  const totalCalls = top.reduce((s, r) => s + r.calls, 0)
  return { totalCalls, totalErrors, totalRejected, top }
}

// ── Output performance section (2027-01-02) ──

export interface PerformanceProfileRow {
  profileId: string | null
  requests: number
  outputTokens: number
  ttftSamples: number
  ttftTotalMs: number
  durationSamples: number
  durationTotalMs: number
  speedTokens: number
  generationMs: number
}

/** 聚合计数 → 对外统计形态。速度用总输出 token / 总有效生成秒（加权），
 *  不逐请求平均（短请求噪声大）；无样本的维度保持 null（渲染端显示「—」）。 */
function performanceStatsOf(totals: Omit<PerformanceProfileRow, 'profileId'>): UsagePerformanceStats {
  return {
    requests: totals.requests,
    outputTokens: totals.outputTokens,
    avgTtftMs: totals.ttftSamples > 0 ? Math.round(totals.ttftTotalMs / totals.ttftSamples) : null,
    avgDurationMs: totals.durationSamples > 0 ? Math.round(totals.durationTotalMs / totals.durationSamples) : null,
    tokensPerSecond: totals.generationMs > 0 ? Math.round((totals.speedTokens / (totals.generationMs / 1000)) * 10) / 10 : null,
  }
}

/** 按模型性能行 → overall + byProfile。nameOf 未命中返回 undefined → name 置空
 *  字符串（沿用 foldProfileCache 的「主进程不写死 locale 文案」约定）。 */
export function foldPerformance(rows: PerformanceProfileRow[], nameOf: (profileId: string | null) => string | undefined): UsagePerformanceAnalytics {
  const totals = {
    requests: 0,
    outputTokens: 0,
    ttftSamples: 0,
    ttftTotalMs: 0,
    durationSamples: 0,
    durationTotalMs: 0,
    speedTokens: 0,
    generationMs: 0,
  }
  for (const r of rows) {
    totals.requests += r.requests
    totals.outputTokens += r.outputTokens
    totals.ttftSamples += r.ttftSamples
    totals.ttftTotalMs += r.ttftTotalMs
    totals.durationSamples += r.durationSamples
    totals.durationTotalMs += r.durationTotalMs
    totals.speedTokens += r.speedTokens
    totals.generationMs += r.generationMs
  }
  return {
    overall: performanceStatsOf(totals),
    byProfile: rows
      .map((r) => ({
        profileId: r.profileId,
        name: nameOf(r.profileId) ?? '',
        ...performanceStatsOf(r),
      }))
      .sort((a, b) => b.outputTokens - a.outputTokens || b.requests - a.requests),
  }
}

/** 全量报表组装（usage-report.ts 的唯一折叠入口）。 */
export function buildUsageAnalytics(input: {
  volume: UsageAnalytics['volume']
  cacheRows: CacheBucketRow[]
  profileRows: ProfileCacheRow[]
  performanceRows: PerformanceProfileRow[]
  scriptRows: ScriptScanRow[]
  toolCallRows: ToolCallCountRow[]
  toolErrorRows: ToolErrorRow[]
  profileNameOf: (profileId: string | null) => string | undefined
}): UsageAnalytics {
  const cache = summarizeCacheBuckets(input.cacheRows)
  return {
    volume: input.volume,
    cache: {
      overall: cache.overall,
      daily: cache.daily,
      byProfile: foldProfileCache(input.profileRows, input.profileNameOf),
    },
    performance: foldPerformance(input.performanceRows, input.profileNameOf),
    script: foldScriptRoi(input.scriptRows),
    tools: foldToolUsage(input.toolCallRows, input.toolErrorRows),
  }
}
