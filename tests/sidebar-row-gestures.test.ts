// ── Sidebar row gestures + search-center keys (2026-12-04) ──
// 手感补齐的第二轮：会话行此前只有 onClick，键盘用户必须 Tab 到每一个
// 20×20 的 ⋯ 再展开菜单，改名要先 Cmd+A，删除一点就走。本文件钉的是
// 接线与语义（不测像素）：
//   - 行是 roving tabindex（整表一个 Tab 站）+ ↑/↓ 跨分组移动、Enter 打开、
//     F2 / 双击标题进重命名；
//   - 右键唤出与 ⋯ 同一份菜单；
//   - 删除走 modal.confirm（不可撤销的破坏性操作先问一次）；
//   - 重命名弹窗聚焦即全选；
//   - 切换会话后 active 行滚进可视区；
//   - 搜索中心 ↑/↓ 选中、Enter 打开、Esc 清空，光标与 hover 同一套高亮。

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(process.cwd(), 'src')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

const rows = read('renderer/src/components/layout/ConversationRows.tsx')
const search = read('renderer/src/components/search/SearchView.tsx')
const zh = read('renderer/src/i18n/locales/zh.ts')
const en = read('renderer/src/i18n/locales/en.ts')

describe('conversation row: keyboard + pointer gestures', () => {
  it('rows are a roving tab stop with Enter/Space select and F2 rename', () => {
    expect(rows).toContain('tabIndex={tabStop ? 0 : -1}')
    expect(rows).toContain('onKeyDown={onKeyDown}')
    expect(rows).toContain('onFocus={onFocus}')
    // Row-level keys: Enter/Space select, F2 renames.
    expect(rows).toContain("if (e.key === 'Enter' || e.key === ' ')")
    expect(rows).toContain("} else if (e.key === 'F2') {")
    // List-level arrows walk rendered rows in DOM order (across day groups).
    expect(rows).toContain("if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return")
    expect(rows).toContain("querySelectorAll<HTMLElement>('[data-conv-row]')")
    expect(rows).toContain('rows[next].focus()')
  })

  it('exactly one row owns Tab: active row, else the last focused, else the first', () => {
    expect(rows).toContain('const [focusKey, setFocusKey] = useState<string | null>(null)')
    expect(rows).toContain('focusKey && presentKeys.has(focusKey)')
    expect(rows).toContain('activeKey && presentKeys.has(activeKey)')
    expect(rows).toContain('sorted[0]?.key ?? null')
    expect(rows).toContain('tabStop={conv.key === tabStopKey}')
  })

  it('double-click on the title opens rename; right-click opens the same menu', () => {
    expect(rows).toContain('onDoubleClick={(e) => {')
    expect(rows).toContain('onStartRename()')
    // The row root is wrapped in a context-menu Dropdown using the row menu.
    expect(rows).toContain("<Dropdown menu={menu} trigger={['contextMenu']}>")
  })

  it('delete asks first — modal.confirm, not a bare onDelete from the menu item', () => {
    expect(rows).toContain('const { modal } = AntdApp.useApp()')
    expect(rows).toContain('modal.confirm({')
    // 2026-12-05 手感批次 D: confirm still gates the delete, but the row first
    // plays its 220ms collapse — the real onDelete lands when the animation ends.
    expect(rows).toContain('setRemovingKeys((prev) => new Set(prev).add(conv.key))')
    expect(rows).toContain('window.setTimeout(() => onDelete(conv.key), 220)')
    expect(rows).toContain("cancelText: t('common.cancel')")
    expect(rows).toContain("okButtonProps: { danger: true }")
    // The old direct call must be gone from the menu item.
    expect(rows).not.toContain('onClick: () => { setOpenMenuKey(null); onDelete(conv.key) }')
    // Both locales carry the dialog copy.
    expect(zh).toContain("deleteTitle: '删除会话？'")
    expect(zh).toContain('deleteContent:')
    expect(en).toContain("deleteTitle: 'Delete conversation?'")
    expect(en).toContain('deleteContent:')
  })

  it('rename input selects the current name on focus', () => {
    expect(rows).toContain('onFocus={(e) => e.currentTarget.select()}')
  })

  it('the active row is scrolled into view after a switch', () => {
    expect(rows).toContain("row.dataset.convRow === activeKey")
    expect(rows).toContain("scrollIntoView({ block: 'nearest' })")
    expect(rows).toContain('}, [activeKey])')
  })
})

describe('search center: keyboard navigation', () => {
  it('the query box owns ↑/↓/Enter/Escape', () => {
    expect(search).toContain('onKeyDown={onSearchKeyDown}')
    expect(search).toContain("if (e.key === 'Escape') {")
    expect(search).toContain("if (e.key === 'ArrowDown') {")
    expect(search).toContain("} else if (e.key === 'ArrowUp') {")
    expect(search).toContain("} else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {")
    expect(search).toContain('flatRows[activeIdx]?.run()')
  })

  it('the flat list follows render order: conversations → messages → memories → knowledge', () => {
    const first = search.indexOf('flatRows.push({ key: `c:')
    const second = search.indexOf('flatRows.push({ key: `m:')
    const third = search.indexOf('flatRows.push({ key: `mem:')
    const fourth = search.indexOf('flatRows.push({ key: `k:')
    expect(first).toBeGreaterThan(-1)
    expect(second).toBeGreaterThan(first)
    expect(third).toBeGreaterThan(second)
    expect(fourth).toBeGreaterThan(third)
  })

  it('rows carry their flat index, highlight on hover AND keyboard, and scroll into view', () => {
    expect(search).toContain('data-search-idx={index}')
    expect(search).toContain('data-active={active || undefined}')
    expect(search).toContain('onMouseEnter={() => setActiveIdx(index)}')
    expect(search).toContain('.search-row[data-active] { background: var(--pm-row-hover); }')
    expect(search).toContain('[data-search-idx="${activeIdx}"]')
    expect(search).toContain("scrollIntoView({ block: 'nearest' })")
  })

  it('a newly settled keyword resets the cursor without an effect', () => {
    // Render-phase adjust (CommandPalette's documented pattern), not an effect:
    // an effect would paint one frame with the old cursor.
    expect(search).toContain('if (settled?.keyword !== prevKeyword) {')
    expect(search).toContain('setActiveIdx(0)')
    expect(search).not.toContain('setActiveIdx(0)\n  }, [settled?.keyword])')
  })
})
