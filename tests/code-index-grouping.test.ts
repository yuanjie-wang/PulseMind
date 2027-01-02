import { describe, expect, it } from 'vitest'
import { foldGroupBuckets, GRAPH_GROUP_MAX_BUCKETS } from '../src/main/code-index/grouping'
import type { CodeGraphGroup } from '../src/shared/types/code-graph'

function group(i: number): CodeGraphGroup {
  return {
    key: `bucket-${i}`,
    count: 100 - i,
    files: 1,
    unresolved: i % 2,
    sample: `src/b${i}/file.ts:${i + 1}`,
  }
}

describe('code-index group folding (2027-01-02 Netty feedback)', () => {
  it('leaves <= 10 buckets untouched', () => {
    const input = Array.from({ length: 10 }, (_, i) => group(i))
    const { groups, folded } = foldGroupBuckets(input)
    expect(groups).toEqual(input)
    expect(folded).toBe(0)
    expect(GRAPH_GROUP_MAX_BUCKETS).toBe(10)
  })

  it('folds buckets past top 10 into one summed remainder row', () => {
    const input = Array.from({ length: 29 }, (_, i) => group(i))
    const { groups, folded } = foldGroupBuckets(input)
    expect(folded).toBe(19)
    expect(groups).toHaveLength(11)
    expect(groups.slice(0, 10)).toEqual(input.slice(0, 10))
    const merged = groups[10]
    expect(merged.key).toBe('(other 19 buckets)')
    expect(merged.count).toBe(input.slice(10).reduce((n, g) => n + g.count, 0))
    expect(merged.files).toBe(19)
    expect(merged.unresolved).toBe(input.slice(10).reduce((n, g) => n + g.unresolved, 0))
    expect(merged.sample).toBe('src/b10/file.ts:11')
    expect(groups.reduce((n, g) => n + g.count, 0)).toBe(input.reduce((n, g) => n + g.count, 0))
  })

  it('uses singular wording for one folded bucket', () => {
    const input = Array.from({ length: 11 }, (_, i) => group(i))
    const { groups, folded } = foldGroupBuckets(input)
    expect(folded).toBe(1)
    expect(groups).toHaveLength(11)
    expect(groups[10].key).toBe('(other 1 bucket)')
  })
})
