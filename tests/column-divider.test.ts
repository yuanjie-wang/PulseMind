// 左右侧边栏分隔条（2026-12-20，user：拖拽点放在侧边窗口与主交互区之间，
// 悬停出现蓝色辅助线 #66C1EE）。两侧手柄改为骑在接缝上并居中于面板与主卡片之间的
// 可见缝隙（不是面板边界线本身），共用同一套 hover/拖拽蓝色引导线样式。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  COLUMN_DIVIDER_CLASS,
  COLUMN_DIVIDER_GUIDE_WIDTH,
  COLUMN_DIVIDER_GUIDE_COLOR,
  COLUMN_DIVIDER_Z_INDEX,
  columnDividerSeamOffset,
} from '../src/renderer/src/components/common/column-divider'

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

describe('column divider skin', () => {
  it('blue guide line sits between the webview host (5) and pane popups (40/1000)', () => {
    expect(COLUMN_DIVIDER_CLASS).toBe('pm-column-divider')
    expect(COLUMN_DIVIDER_GUIDE_WIDTH).toBe(2)
    expect(COLUMN_DIVIDER_GUIDE_COLOR).toBe('#66C1EE')
    expect(COLUMN_DIVIDER_Z_INDEX).toBeGreaterThan(5)
    expect(COLUMN_DIVIDER_Z_INDEX).toBeLessThan(40)
  })

  it('seam offset centers the handle in the visible gutter outside the panel border', () => {
    // 6px handle + 1px border + half of the 5px card gutter = 6.5px past the
    // padding box → handle spans the whole 5px gap and 0.5px of the border.
    expect(columnDividerSeamOffset(6, 5)).toBe(6.5)
    // Touching (non-card) layout: center on the seam boundary itself.
    expect(columnDividerSeamOffset(6, 0)).toBe(4)
  })

  it('shared CSS: 2px inline blue line hidden at rest, shown on hover and while dragging', () => {
    const src = read('src/renderer/src/components/common/column-divider.ts')
    expect(src).toContain('.${COLUMN_DIVIDER_CLASS}::after')
    expect(src).toContain("width: ${COLUMN_DIVIDER_GUIDE_WIDTH}px")
    expect(src).toContain('left: 50%')
    expect(src).toContain('background: ${COLUMN_DIVIDER_GUIDE_COLOR}')
    expect(src).not.toContain('#1677ff')
    expect(src).toContain('opacity: 0')
    expect(src).toContain(".${COLUMN_DIVIDER_CLASS}:hover::after")
    expect(src).toContain(".${COLUMN_DIVIDER_CLASS}[data-dragging='true']::after")
    expect(src).toContain('opacity: 1')
    expect(src).toContain('pointer-events: none')
    expect(src).toContain('@media (prefers-reduced-motion: reduce)')
  })

  it('AppLayout sidebar handle is centered in the Sider/main gutter and wired to drag state', () => {
    const src = read('src/renderer/src/components/layout/AppLayout.tsx')
    expect(src).toContain('className={COLUMN_DIVIDER_CLASS}')
    expect(src).toContain("data-dragging={sidebarDragging ? 'true' : undefined}")
    expect(src).toContain('right: -columnDividerSeamOffset(COLUMN_DRAG_HANDLE_WIDTH, WORKBENCH_CARD_MARGIN)')
    expect(src).toContain('zIndex: COLUMN_DIVIDER_Z_INDEX')
    // The old edge-aligned position (wholly inside the Sider) is retired.
    expect(src).not.toMatch(/data-pm-sidebar-drag-handle[\s\S]{0,300}right: 0,/)
  })

  it('WorkbenchPane handle is centered in the pane/main gutter, above the webview host', () => {
    const src = read('src/renderer/src/components/workbench/WorkbenchPane.tsx')
    expect(src).toContain('className={COLUMN_DIVIDER_CLASS}')
    expect(src).toContain("data-dragging={paneDragging ? 'true' : undefined}")
    expect(src).toContain('left: -columnDividerSeamOffset(PANE_DRAG_HANDLE_WIDTH, card ? WORKBENCH_CARD_MARGIN : 0)')
    expect(src).toContain('zIndex: COLUMN_DIVIDER_Z_INDEX')
    // Card rounded clip moved to the content wrapper; root stays
    // overflow-visible so the seam-straddling handle is not clipped.
    expect(src).toContain("overflow: card ? 'hidden' : undefined")
    expect(src).not.toMatch(/data-pm-pane-drag-handle[\s\S]{0,300}left: 0,/)
  })

  it('immersive project window dividers share the same hover/drag blue guide line', () => {
    const tree = read('src/renderer/src/components/workbench/WorkspacePane.tsx')
    expect(tree).toContain("import { COLUMN_DIVIDER_CLASS, COLUMN_DIVIDER_Z_INDEX } from '../common/column-divider'")
    expect(tree).toContain('className={COLUMN_DIVIDER_CLASS}')
    expect(tree).toContain("data-dragging={drag.dragging ? 'true' : undefined}")
    expect(tree).toContain('zIndex: COLUMN_DIVIDER_Z_INDEX')
    // The guide line rides the handle's center; the handle itself must stay
    // centered on the card gutter seam.
    expect(tree).toContain('effTreeWidth + (immersive ? IMMERSIVE_CARD_GAP / 2 : 0) - COLUMN_DRAG_HANDLE_WIDTH / 2')

    const explorer = read('src/renderer/src/popout/ProjectExplorer.tsx')
    expect(explorer).toContain("import { COLUMN_DIVIDER_CLASS, COLUMN_DIVIDER_Z_INDEX } from '../components/common/column-divider'")
    expect(explorer).toContain('className={COLUMN_DIVIDER_CLASS}')
    expect(explorer).toContain("data-dragging={drag.dragging ? 'true' : undefined}")
    expect(explorer).toContain('zIndex: COLUMN_DIVIDER_Z_INDEX')
    expect(explorer).toContain('effExplorerWidth +')
    expect(explorer).toContain('IMMERSIVE_CARD_GAP / 2 -')
  })
})
