import { describe, it, expect } from 'vitest'
import {
  makeTab,
  openTabInList,
  closeTabInList,
  closeManyInList,
  reorderTabsInList,
  MAX_OPEN_TABS,
  type PreviewTab,
} from '../src/renderer/src/stores/preview-tabs'

const tab = (path: string): PreviewTab => ({ path, kind: 'text', title: path })

describe('openTabInList', () => {
  it('appends new tabs, keeps order for existing ones', () => {
    let tabs = openTabInList([], '/a.md')
    tabs = openTabInList(tabs, '/b.md')
    expect(tabs.map((t) => t.path)).toEqual(['/a.md', '/b.md'])
    expect(openTabInList(tabs, '/a.md')).toBe(tabs) // no-op, same reference
  })

  it('evicts the oldest tab beyond the cap', () => {
    let tabs: PreviewTab[] = []
    for (let i = 0; i < MAX_OPEN_TABS + 3; i++) tabs = openTabInList(tabs, `/f${i}.txt`)
    expect(tabs).toHaveLength(MAX_OPEN_TABS)
    expect(tabs[0].path).toBe('/f3.txt')
    expect(tabs[MAX_OPEN_TABS - 1].path).toBe(`/f${MAX_OPEN_TABS + 2}.txt`)
  })

  it('makeTab derives kind and title from the path', () => {
    expect(makeTab('/x/报告.md')).toEqual({ path: '/x/报告.md', kind: 'markdown', title: '报告.md' })
  })
})

describe('closeTabInList', () => {
  const tabs = [tab('/a.md'), tab('/b.md'), tab('/c.md')]

  it('keeps activation when a background tab closes', () => {
    const r = closeTabInList(tabs, '/b.md', '/a.md')
    expect(r.tabs.map((t) => t.path)).toEqual(['/a.md', '/c.md'])
    expect(r.nextActive).toBeUndefined()
  })

  it('activates the successor when the active tab closes', () => {
    const r = closeTabInList(tabs, '/b.md', '/b.md')
    expect(r.tabs.map((t) => t.path)).toEqual(['/a.md', '/c.md'])
    expect(r.nextActive).toBe('/c.md')
  })

  it('activates the previous tab when closing the last one', () => {
    const r = closeTabInList(tabs, '/c.md', '/c.md')
    expect(r.nextActive).toBe('/b.md')
  })

  it('reports null when the strip empties', () => {
    const r = closeTabInList([tab('/only.md')], '/only.md', '/only.md')
    expect(r.tabs).toEqual([])
    expect(r.nextActive).toBeNull()
  })

  it('ignores unknown paths', () => {
    expect(closeTabInList(tabs, '/ghost.md', '/a.md').tabs).toBe(tabs)
  })

  it('single close delegates to closeManyInList（后继规则一式一份）', () => {
    const tabs4 = [tab('/a.md'), tab('/b.md'), tab('/c.md'), tab('/d.md')]
    // 关中间激活页签 → 同位后继；关末位 → 前一枚；关非激活 → 激活不动。
    expect(closeTabInList(tabs4, '/b.md', '/b.md')).toEqual({ tabs: [tab('/a.md'), tab('/c.md'), tab('/d.md')], nextActive: '/c.md' })
    expect(closeTabInList(tabs4, '/d.md', '/d.md')).toEqual({ tabs: [tab('/a.md'), tab('/b.md'), tab('/c.md')], nextActive: '/c.md' })
    expect(closeTabInList(tabs4, '/a.md', '/c.md')).toEqual({ tabs: [tab('/b.md'), tab('/c.md'), tab('/d.md')], nextActive: undefined })
  })
})

describe('closeManyInList（页签右键菜单的关闭家族 2026-12-08）', () => {
  const tabs = [tab('/a.md'), tab('/b.md'), tab('/c.md'), tab('/d.md')]

  it('closed 只收真的在列表里的路径，按列表序', () => {
    const r = closeManyInList(tabs, ['/d.md', '/ghost.md', '/a.md'], '/c.md')
    expect(r.closed).toEqual(['/a.md', '/d.md'])
    expect(r.tabs.map((t) => t.path)).toEqual(['/b.md', '/c.md'])
    // 激活页签 /c.md 活下来了 → nextActive undefined（激活不动）。
    expect(r.nextActive).toBeUndefined()
  })

  it('关闭其它：留下的就是被右键的那枚，且接管激活', () => {
    // 激活在 /a.md，右键 /c.md → 其余全关，/c.md 接管（编辑器肌肉记忆）。
    const r = closeManyInList(tabs, ['/a.md', '/b.md', '/d.md'], '/a.md')
    expect(r.closed).toEqual(['/a.md', '/b.md', '/d.md'])
    expect(r.tabs.map((t) => t.path)).toEqual(['/c.md'])
    expect(r.nextActive).toBe('/c.md')
    // 右键的本来就是激活页签 → undefined（激活不动，留下的正是它）。
    expect(closeManyInList(tabs, ['/a.md', '/c.md', '/d.md'], '/b.md').nextActive).toBeUndefined()
  })

  it('关闭左侧 / 关闭右侧：激活不在被关集合里，激活不动', () => {
    const left = closeManyInList(tabs, ['/a.md', '/b.md'], '/c.md')
    expect(left.tabs.map((t) => t.path)).toEqual(['/c.md', '/d.md'])
    expect(left.nextActive).toBeUndefined()
    const right = closeManyInList(tabs, ['/c.md', '/d.md'], '/b.md')
    expect(right.tabs.map((t) => t.path)).toEqual(['/a.md', '/b.md'])
    expect(right.nextActive).toBeUndefined()
  })

  it('被关的激活页签 → 后继取原位次起第一枚幸存者', () => {
    // 关 [a, c]（激活 a）：b 在原位次 1 ≥ 0 → b 接位。
    expect(closeManyInList(tabs, ['/a.md', '/c.md'], '/a.md').nextActive).toBe('/b.md')
    // 关 [c, d]（激活 c）：原位次 2 起无幸存者 → 末枚幸存 b。
    expect(closeManyInList(tabs, ['/c.md', '/d.md'], '/c.md').nextActive).toBe('/b.md')
  })

  it('全关 → 空列表 + nextActive null（页签条回空态）', () => {
    const r = closeManyInList(tabs, ['/a.md', '/b.md', '/c.md', '/d.md'], '/b.md')
    expect(r.tabs).toEqual([])
    expect(r.closed).toHaveLength(4)
    expect(r.nextActive).toBeNull()
  })

  it('全不命中 → 原列表引用原样返回（no-op）', () => {
    const r = closeManyInList(tabs, ['/ghost.md'], '/a.md')
    expect(r.tabs).toBe(tabs)
    expect(r.closed).toEqual([])
    expect(r.nextActive).toBeUndefined()
  })
})

describe('reorderTabsInList（页签拖拽排序 2026-12-08）', () => {
  const tabs = [tab('/a.md'), tab('/b.md'), tab('/c.md'), tab('/d.md')]

  it('后移：toIndex 是摘除后列表里的落位', () => {
    // a 拖到「c 之后」→ edge 3 → 摘除后落位 2。
    expect(reorderTabsInList(tabs, '/a.md', 2).map((t) => t.path)).toEqual(['/b.md', '/c.md', '/a.md', '/d.md'])
  })

  it('前移：d 拖到 b 前面（edge 1 → 落位 1）', () => {
    expect(reorderTabsInList(tabs, '/d.md', 1).map((t) => t.path)).toEqual(['/a.md', '/d.md', '/b.md', '/c.md'])
  })

  it('越界钳到合法区间（移到头/尾是合法落位）；同位/未知路径是 no-op（原引用返回）', () => {
    expect(reorderTabsInList(tabs, '/b.md', 1)).toBe(tabs)
    // 99 → 钳到末位。
    expect(reorderTabsInList(tabs, '/a.md', 99).map((t) => t.path)).toEqual(['/b.md', '/c.md', '/d.md', '/a.md'])
    // -3 → 钳到 0（b 挪到最前）。
    expect(reorderTabsInList(tabs, '/b.md', -3).map((t) => t.path)).toEqual(['/b.md', '/a.md', '/c.md', '/d.md'])
    expect(reorderTabsInList(tabs, '/ghost.md', 0)).toBe(tabs)
  })
})
