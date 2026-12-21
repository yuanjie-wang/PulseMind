import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { LruCandidate } from '../src/shared/experience/lru'
import {
  EXPERIENCE_EVICTION_HALF_LIFE_DAYS,
  EXPERIENCE_EVICTION_USE_CAP,
  MAX_EXPERIENCE_PAGES,
  compareExperienceEviction,
  experienceRetentionScore,
} from '../src/shared/experience/lru'

/** 经验池 30 条上限（2026-11-12 用户裁定；2026-12-21 改为「频次 × 衰减」保留分）。
 *
 *  排序是纯逻辑，已抽到 `src/shared/experience/lru.ts`，这里**真断言**；
 *  接线在 `memory-pages-store.ts`（顶部拉 better-sqlite3，Node 侧加载不了），
 *  只能按项目惯例钉源码文本。 */

const store = readFileSync(new URL('../src/main/storage/memory-pages-store.ts', import.meta.url), 'utf8')

const NOW = Date.parse('2026-12-21T00:00:00.000Z')
const daysAgo = (days: number): string => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString()
const c = (
  id: string,
  useCount: number,
  lastUsedAt: string | null,
  updatedAt: string = lastUsedAt ?? daysAgo(0),
): LruCandidate => ({ id, useCount, lastUsedAt, updatedAt })
const order = (xs: LruCandidate[]): string[] =>
  [...xs].sort((a, b) => compareExperienceEviction(a, b, NOW)).map((x) => x.id)

describe('上限与参数', () => {
  it('30 条，且 store 复用它而不是另写一个魔数', () => {
    expect(MAX_EXPERIENCE_PAGES).toBe(30)
    expect(store).toContain("from '../../shared/experience/lru'")
    expect(store).toContain('live.length - MAX_EXPERIENCE_PAGES')
  })

  it('半衰期 14 天、频次帽 8 次（高频有加成但不无限放大历史计数）', () => {
    expect(EXPERIENCE_EVICTION_HALF_LIFE_DAYS).toBe(14)
    expect(EXPERIENCE_EVICTION_USE_CAP).toBe(8)
  })
})

describe('保留分：频次 × 指数衰减', () => {
  it('同活动时间下，用得多的保留分更高（用得最少的先淘汰）', () => {
    const same = daysAgo(2)
    expect(order([c('b', 5, same), c('a', 0, same), c('c', 2, same)])).toEqual(['a', 'c', 'b'])
  })

  it('同频次下，最后活动时间早的先淘汰', () => {
    expect(order([c('new', 3, daysAgo(1)), c('old', 3, daysAgo(30))])).toEqual(['old', 'new'])
  })

  it('高频但休眠的经验比新近冷页更耐淘汰——不会一刀切只看时间', () => {
    const highDormant = c('high', 8, daysAgo(30))
    const coldRecent = c('cold', 0, daysAgo(1))
    expect(experienceRetentionScore(highDormant, NOW)).toBeGreaterThan(experienceRetentionScore(coldRecent, NOW))
    expect(order([highDormant, coldRecent])).toEqual(['cold', 'high'])
  })

  it('但高频页也会衰减：长期无活动终被新近冷页超过（池子会轮换）', () => {
    const highStale = c('high', 8, daysAgo(120))
    const coldRecent = c('cold', 0, daysAgo(1))
    expect(experienceRetentionScore(highStale, NOW)).toBeLessThan(experienceRetentionScore(coldRecent, NOW))
    expect(order([highStale, coldRecent])).toEqual(['high', 'cold'])
  })

  it('频次饱和：超过帽的旧计数不再互相放大（17 次与 56 次同分）', () => {
    const same = daysAgo(3)
    expect(experienceRetentionScore(c('a', 17, same), NOW)).toBe(experienceRetentionScore(c('b', 56, same), NOW))
    expect(experienceRetentionScore(c('a', 8, same), NOW)).toBe(experienceRetentionScore(c('b', 9, same), NOW))
    expect(experienceRetentionScore(c('a', 1, same), NOW)).toBeLessThan(experienceRetentionScore(c('b', 2, same), NOW))
  })

  it('最后活动时间取 max(lastUsedAt, updatedAt)：从未用过但刚修订/重现的页不算死页', () => {
    const neverUsedFresh = c('fresh', 0, null, daysAgo(1))
    const usedLongAgo = c('stale', 5, daysAgo(365), daysAgo(365))
    expect(order([usedLongAgo, neverUsedFresh])).toEqual(['stale', 'fresh'])
  })

  it('时间戳解析失败按 0 处理（最旧），且无活动时间时保留分为 0', () => {
    expect(experienceRetentionScore({ id: 'bad', useCount: 5, lastUsedAt: 'not-a-date', updatedAt: '' }, NOW)).toBe(0)
    expect(order([c('ok', 0, daysAgo(10)), { id: 'bad', useCount: 5, lastUsedAt: 'oops', updatedAt: 'oops' }])).toEqual([
      'bad',
      'ok',
    ])
  })

  it('全平局按最后活动时间、updated_at、id 定序：同一份数据每次算出的名单必须一致', () => {
    const a = c('b', 1, daysAgo(5), daysAgo(5))
    const b = c('a', 1, daysAgo(5), daysAgo(6))
    expect(order([a, b])).toEqual(['a', 'b'])
    expect(order([c('b', 1, daysAgo(5), daysAgo(5)), c('a', 1, daysAgo(5), daysAgo(5))])).toEqual(['a', 'b'])
  })
})

describe('接线', () => {
  it('只有活页参与淘汰：退役与被取代的都排除', () => {
    expect(store).toContain('return !rec.retiredAt && !rec.supersededBy')
  })

  it('未超上限时一条都不动', () => {
    expect(store).toContain('if (overflow <= 0) return []')
  })

  it('淘汰按保留分排序（传入统一 nowMs），不是旧的 compareExperienceLRU', () => {
    expect(store).toContain('compareExperienceEviction')
    expect(store).toContain('const nowMs = Date.now()')
    expect(store).toContain('candidates.sort((a, b) => compareExperienceEviction(a, b, nowMs))')
    expect(store).not.toContain('compareExperienceLRU')
  })

  it('淘汰是硬删除：磁盘目录与流水一起物理删除，不软退役（2026-11-12 用户裁定）', () => {
    expect(store).toContain('experienceStore.removeSync(v.id)')
    expect(store).toContain('deleteExperienceUses(v.id)')
    expect(store).not.toContain('setExperienceRetired')
  })

  it('create 与 supersede 之后都压池，且刚写入的那条不参与本轮淘汰', () => {
    expect(store).toContain('enforceExperienceCap(id)')
    expect(store).toContain('enforceExperienceCap(newId)')
    expect(store).toContain('const candidates = live.filter((r) => r.id !== keepId)')
  })
})

describe('停用不被复活（review 2026-11-12 实锤后修复）：ensure 的 ON CONFLICT 不覆写 enabled', () => {
  const uses = readFileSync(new URL('../src/main/storage/experience-uses.ts', import.meta.url), 'utf8')

  it('ensureExperienceUses 的冲突分支只认显式传入（COALESCE 兜底既有行）', () => {
    expect(uses).toContain('enabled                = COALESCE(?, experience_uses.enabled),')
    expect(uses).toContain('opts.enabled === undefined ? null : opts.enabled ? 1 : 0')
  })

  it('记忆页写路径所有 ensure 调用方都不传 enabled（缺省值不得参与冲突覆写）', () => {
    const calls = [...store.matchAll(/ensureExperienceUses\(([^)]*)\)/g)].map((m) => m[1])
    expect(calls.length).toBeGreaterThan(0)
    for (const args of calls) expect(args).not.toMatch(/enabled\s*:/)
  })
})
