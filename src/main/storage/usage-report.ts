// ── Usage-analytics report assembly + cache (2026-12-16 性能刀) ──
// 统计页的聚合报表在此组装并缓存。缓存是本刀的主刀之一：查询虽已 sargable
// （stats.db.ts），「全部」窗口仍是全表聚合，而页面每次进视图/切 Range 都会
// 重拉——低频查看页配 60s TTL + 写失效足够新鲜，重复访问从此零查询。
//
// 失效面：conversation.db.ts 的四条 tool_results/token_usage 写路径
// （persistToolResults / saveConversationInner / appendConversationMessages /
// forkConversation）显式调 invalidateUsageReport；删除/重命名模型等长尾变更
// 由 TTL 兜底（统计页是历史视图，60s 陈旧无感）。本模块不 import
// conversation.db.ts——失效方单向依赖这里，环不存在。

import { buildUsageAnalytics } from './analytics-report'
import {
  getCacheByProfile,
  getCacheDailyStats,
  getDailyTokenStats,
  getHourlyTokenStats,
  getMonthlyTokenStats,
  getPerformanceByProfile,
  getScriptRoiRows,
  getToolCallCounts,
  getToolErrorRows,
} from './stats.db'
import { settingsStore } from './settings-store'
import type { TokenStats, UsageAnalytics } from '../../shared/types/conversation'

// ── Slot-filling（自 conversation.handler.ts 迁入：报表组装的唯一归属地）──

export function fillHourlySlots(
  rows: Array<{ label: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>
): TokenStats['hourly'] {
  const now = new Date()
  const map = new Map<string, { time: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>()
  for (const r of rows) {
    if (r.label) map.set(r.label.slice(0, 13), { time: r.label, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cachedTokens: r.cachedTokens })
  }
  const slots: TokenStats['hourly'] = []
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 60 * 60 * 1000)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}`
    const label = key + ':00'
    const existing = map.get(key)
    slots.push(existing || { time: label, inputTokens: 0, outputTokens: 0 })
  }
  return slots
}

export function fillDailySlots(
  rows: Array<{ label: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>
): TokenStats['daily'] {
  const now = new Date()
  const map = new Map<string, { date: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>()
  for (const r of rows) {
    if (r.label) map.set(r.label, { date: r.label, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cachedTokens: r.cachedTokens })
  }
  const slots: TokenStats['daily'] = []
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const existing = map.get(key)
    slots.push(existing || { date: key, inputTokens: 0, outputTokens: 0 })
  }
  return slots
}

export function fillMonthlySlots(
  rows: Array<{ label: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>
): TokenStats['monthly'] {
  const now = new Date()
  const map = new Map<string, { month: string; inputTokens: number; outputTokens: number; cachedTokens?: number }>()
  for (const r of rows) {
    if (r.label) map.set(r.label, { month: r.label, inputTokens: r.inputTokens, outputTokens: r.outputTokens, cachedTokens: r.cachedTokens })
  }
  const slots: TokenStats['monthly'] = []
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    const existing = map.get(key)
    slots.push(existing || { month: key, inputTokens: 0, outputTokens: 0 })
  }
  return slots
}

const TTL_MS = 60_000

interface ReportCache {
  windowDays: number | null
  builtAt: number
  report: UsageAnalytics
}

let cache: ReportCache | null = null

/** 统计相关的用量数据落库后调用（tool_results / token_usage 写路径）。 */
export function invalidateUsageReport(): void {
  cache = null
}

/** 让出一次宏任务切片：每条聚合查询虽然已走覆盖索引（毫秒级），但冷磁盘/大
 *  库时仍有几十毫秒的同步读，逐条 yield 让主进程事件循环有机会处理窗口消息，
 *  避免多条查询叠成一次可感知的窗口无响应。 */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

export async function getUsageAnalyticsReport(windowDays: number | null): Promise<UsageAnalytics> {
  // handler 之外也拦一道（null/其它值 = 全部），与 handler 的旧口径一致。
  const days = windowDays === 7 || windowDays === 30 ? windowDays : null
  if (cache && cache.windowDays === days && Date.now() - cache.builtAt < TTL_MS) {
    return cache.report
  }
  const settings = await settingsStore.get().catch(() => null)
  const profileNames = new Map((settings?.profiles ?? []).map((p) => [p.id, p.name]))
  // 逐条查询之间让出事件循环（2026-12-22 性能刀）：查询已覆盖索引化，但保持
  // 分片执行，主进程不会因为一次统计请求连续同步读库而卡住窗口。
  const hourly = fillHourlySlots(getHourlyTokenStats())
  await yieldToEventLoop()
  const daily = fillDailySlots(getDailyTokenStats())
  await yieldToEventLoop()
  const monthly = fillMonthlySlots(getMonthlyTokenStats())
  await yieldToEventLoop()
  const cacheRows = getCacheDailyStats(days)
  await yieldToEventLoop()
  const profileRows = getCacheByProfile(days)
  await yieldToEventLoop()
  const scriptRows = getScriptRoiRows(days)
  await yieldToEventLoop()
  const toolCallRows = getToolCallCounts(days)
  await yieldToEventLoop()
  // 失败行与调用数同一窗口（2026-12-16 修复）：分子此前恒全时间，30 天视图
  // 曾把 2026-08 的 157 条历史事故算进 write 的分母（19.7% vs 真实 0.9%）。
  const toolErrorRows = getToolErrorRows(days)
  await yieldToEventLoop()
  const performanceRows = getPerformanceByProfile(days)
  await yieldToEventLoop()
  const report = buildUsageAnalytics({
    volume: { hourly, daily, monthly },
    cacheRows,
    profileRows,
    performanceRows,
    scriptRows,
    toolCallRows,
    toolErrorRows,
    profileNameOf: (profileId) => (profileId ? profileNames.get(profileId) : undefined),
  })
  cache = { windowDays: days, builtAt: Date.now(), report }
  return report
}
