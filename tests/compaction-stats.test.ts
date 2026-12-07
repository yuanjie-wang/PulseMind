/** 压缩统计的累计口径（2026-12-05）。
 *
 *  环形浮窗的「压缩策略」行从「本次压缩了多少条」改成「会话级执行次数 +
 *  累计释放量」，并把累计值挂在 CompactionEvent 上随 last_compaction 落库。
 *  这里钉住纯计算：累计、refill_breaker 不计次、旧事件的诚实回落。
 */
import { describe, expect, it } from 'vitest'
import {
  compactionStatsOf,
  cumulativeCompactionStats,
  freedTokensOf,
} from '../src/shared/agent-session/compaction-stats'
import type { CompactionEvent } from '../src/shared/agent-protocol/payloads'

const event = (over: Partial<CompactionEvent> = {}): CompactionEvent => ({
  ts: 1_000,
  source: 'request',
  strategies: ['nano', 'light'],
  droppedMessages: 12,
  replayedUserMessages: 2,
  tokensBefore: 80_000,
  tokensAfter: 30_000,
  ...over,
})

describe('freedTokensOf', () => {
  it('取前后差值，负增长按 0 计', () => {
    expect(freedTokensOf(event())).toBe(50_000)
    expect(freedTokensOf(event({ tokensBefore: 30_000, tokensAfter: 40_000 }))).toBe(0)
  })
})

describe('cumulativeCompactionStats — 引擎发射漏斗的累计口径', () => {
  it('首个事件：1 次，释放量为本次差值', () => {
    expect(cumulativeCompactionStats(null, event())).toEqual({ passCount: 1, totalFreedTokens: 50_000 })
  })

  it('后续事件在上一次之上累加', () => {
    const prev = event({ passCount: 1, totalFreedTokens: 50_000 })
    const next = event({ tokensBefore: 45_000, tokensAfter: 25_000 })
    expect(cumulativeCompactionStats(prev, next)).toEqual({ passCount: 2, totalFreedTokens: 70_000 })
  })

  it('旧版落库事件没有累计字段：当作已执行 1 次，释放量用其自身差值兜底', () => {
    // 升级前的事件确实是压缩事实的载体，只是发射器没记数——不能从 0 重新数。
    const legacy = event({ tokensBefore: 60_000, tokensAfter: 20_000 })
    expect(legacy.passCount).toBeUndefined()
    expect(cumulativeCompactionStats(legacy, event())).toEqual({ passCount: 2, totalFreedTokens: 90_000 })
  })

  it('refill_breaker 是通知不是压缩：计数与释放量原样继承', () => {
    const prev = event({ passCount: 4, totalFreedTokens: 120_000 })
    const breaker = event({ strategies: ['refill_breaker'], droppedMessages: 0, tokensBefore: 9_000, tokensAfter: 9_000 })
    expect(cumulativeCompactionStats(prev, breaker)).toEqual({ passCount: 4, totalFreedTokens: 120_000 })
  })

  it('没有前置事件的 breaker 也不产生计数', () => {
    const breaker = event({ strategies: ['refill_breaker'], tokensBefore: 9_000, tokensAfter: 9_000 })
    expect(cumulativeCompactionStats(null, breaker)).toEqual({ passCount: 0, totalFreedTokens: 0 })
  })

  it('损坏的累计字段（NaN / 负数）按缺失处理', () => {
    const prev = event({ passCount: Number.NaN, totalFreedTokens: -1 })
    expect(cumulativeCompactionStats(prev, event())).toEqual({ passCount: 2, totalFreedTokens: 100_000 })
  })
})

describe('compactionStatsOf — 浮窗侧读法', () => {
  it('带累计字段的事件原样读出', () => {
    expect(compactionStatsOf(event({ passCount: 3, totalFreedTokens: 123_456 }))).toEqual({
      count: 3,
      freedTokens: 123_456,
    })
  })

  it('旧版事件回落为「至少这一次」：1 次 + 本次差值，绝不显示 0 次', () => {
    expect(compactionStatsOf(event())).toEqual({ count: 1, freedTokens: 50_000 })
  })

  it('损坏的字段同样回落，不把 NaN 交给浮窗；显式 0 是合法值', () => {
    expect(compactionStatsOf(event({ passCount: Number.NaN, totalFreedTokens: Number.NaN }))).toEqual({
      count: 1,
      freedTokens: 50_000,
    })
    // 只发生过 refill_breaker 通知的会话：0 次是事实，不能凑成 1。
    expect(compactionStatsOf(event({ passCount: 0, totalFreedTokens: 0 }))).toEqual({
      count: 0,
      freedTokens: 0,
    })
    // 负数不是合法计数，按缺失回落。
    expect(compactionStatsOf(event({ passCount: -1, totalFreedTokens: -5 }))).toEqual({
      count: 1,
      freedTokens: 50_000,
    })
  })
})
