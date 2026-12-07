/**
 * 压缩统计的累计口径（2026-12-05）。
 *
 * `CompactionEvent` 描述的是**一次**压缩 pass，而上下文环的「压缩策略」行要
 * 回答的是会话级问题：这个会话一共执行了几次压缩、累计释放了多少 token。
 * 累计值由引擎唯一的发射漏斗（AgentEngine.emitCompaction）写在事件上，并随
 * `conversations.last_compaction` 落库——冷打开会话时 hydrateConversation
 * 把它带回来，统计行因此不会在重启后归零。
 *
 * 两条口径要点：
 *  - `refill_breaker` 事件是「摘要吸收暂停」的通知，不是一次压缩：计数与
 *    释放量原样继承上一个事件，不递增。
 *  - 升级前落库的事件没有累计字段：把上一个事件当作 1 次已执行压缩、其释放
 *    量当作 `tokensBefore - tokensAfter`。更早的历史无法恢复，只能从已知的
 *    这一笔如实算起，不能凭空补数。
 */
import type { CompactionEvent } from '../agent-protocol/payloads'

/** 一次 pass 释放的 copy token（负数按 0 计——压缩后变大不是「释放」）。 */
export function freedTokensOf(event: CompactionEvent): number {
  return Math.max(0, event.tokensBefore - event.tokensAfter)
}

/** 事件是否为一次真正的压缩 pass（refill_breaker 只是通知，不计次）。 */
export function isCompactionPass(event: CompactionEvent): boolean {
  return !(event.strategies.length === 1 && event.strategies[0] === 'refill_breaker')
}

export interface CumulativeCompactionStats {
  /** 本会话累计执行的压缩次数（含本次，refill_breaker 不计）。 */
  passCount: number
  /** 本会话累计释放的 token（每次 pass 的 `freedTokensOf` 之和）。 */
  totalFreedTokens: number
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** 在已发射的上一个事件（= 引擎的 lastCompaction，冷启动时从库读回）之上
 *  累计本次事件。返回新值；调用方负责写回事件与 lastCompaction。 */
export function cumulativeCompactionStats(prev: CompactionEvent | null, event: CompactionEvent): CumulativeCompactionStats {
  // 旧版事件缺累计字段时，把它当作「已经跑过 1 次」——它确实是一次压缩的
  // 事实载体，只是升级前的发射器没记数。缺失的释放量用它自己的差值兜底。
  const prevCount = prev ? (validCount(prev.passCount) ? prev.passCount : 1) : 0
  const prevFreed = prev
    ? (validCount(prev.totalFreedTokens) ? prev.totalFreedTokens : freedTokensOf(prev))
    : 0
  if (!isCompactionPass(event)) return { passCount: prevCount, totalFreedTokens: prevFreed }
  return {
    passCount: prevCount + 1,
    totalFreedTokens: prevFreed + freedTokensOf(event),
  }
}

/** 浮窗侧的读法：一个事件上带的累计值缺失/损坏时，回落到「至少这一次」
 *  的诚实读数（次数 1、释放量用本次差）；显式的 0 是合法值（只发生过
 *  refill_breaker 通知的会话），原样读出，不凭空凑成 1。 */
export function compactionStatsOf(event: CompactionEvent): { count: number; freedTokens: number } {
  const count = validCount(event.passCount) ? Math.round(event.passCount) : 1
  const freedTokens = validCount(event.totalFreedTokens) ? event.totalFreedTokens : freedTokensOf(event)
  return { count, freedTokens }
}
