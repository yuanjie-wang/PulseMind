import { describe, expect, it } from 'vitest'
import { percentileNearestRank, summarizeCodeIndexUsage, type CodeIndexQuerySample } from '../src/main/code-index/usage-summary'

const base = (over: Partial<CodeIndexQuerySample>): CodeIndexQuerySample => ({
  ts: 1000,
  projectRoot: '/repo',
  action: 'callers',
  indexState: 'ready',
  total: 2,
  unresolved: 0,
  truncated: false,
  error: null,
  durationMs: 4,
  ...over,
})

describe('code_index usage summary (gap ⑥ telemetry)', () => {
  it('percentile uses nearest-rank and never interpolates', () => {
    expect(percentileNearestRank([], 0.5)).toBe(0)
    expect(percentileNearestRank([7], 0.95)).toBe(7)
    expect(percentileNearestRank([1, 2, 3, 4], 0.5)).toBe(2)
    expect(percentileNearestRank([4, 1, 3, 2], 0.95)).toBe(4)
    expect(percentileNearestRank([10, 20, 30, 40, 50], 0.5)).toBe(30)
    expect(percentileNearestRank([1, 2, 3], 0)).toBe(1)
    expect(percentileNearestRank([1, 2, 3], 1)).toBe(3)
  })

  it('aggregates calls, errors, empty, scanning, truncated and latency', () => {
    const summary = summarizeCodeIndexUsage([
      base({ ts: 100, action: 'callers', total: 2, unresolved: 1, durationMs: 4 }),
      base({ ts: 200, action: 'callers', total: 0, durationMs: 10, error: null }),
      base({ ts: 300, action: 'callers', total: 0, durationMs: 6, error: 'boom' }),
      base({ ts: 400, action: 'explore', total: 0, durationMs: 20, indexState: 'scanning' }),
      base({ ts: 500, action: 'references', total: 9, unresolved: 4, truncated: true, durationMs: 30 }),
    ])
    expect(summary.calls).toBe(5)
    expect(summary.errors).toBe(1)
    // 无错误且 total=0 的有 callers 空结果 + scanning 的 explore 两行
    expect(summary.empty).toBe(2)
    expect(summary.scanning).toBe(1)
    expect(summary.truncated).toBe(1)
    expect(summary.unresolvedTotal).toBe(5)
    expect(summary.totalRows).toBe(11)
    expect(summary.avgMs).toBe(14)
    expect(summary.p50Ms).toBe(10)
    expect(summary.p95Ms).toBe(30)
    expect(summary.lastAt).toBe(500)
    expect(summary.byAction.map((a) => a.action)).toEqual(['callers', 'explore', 'references'])
    const callers = summary.byAction[0]
    expect(callers.calls).toBe(3)
    expect(callers.errors).toBe(1)
    expect(callers.empty).toBe(1)
    expect(callers.avgRows).toBeCloseTo(2 / 3)
    expect(callers.unresolvedTotal).toBe(1)
    expect(callers.p50Ms).toBe(6)
    expect(callers.p95Ms).toBe(10)
  })

  it('empty summary has stable zeros instead of NaN', () => {
    const s = summarizeCodeIndexUsage([])
    expect(s).toMatchObject({ calls: 0, errors: 0, empty: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, lastAt: null, byAction: [] })
    expect(Number.isNaN(s.avgMs)).toBe(false)
  })
})
