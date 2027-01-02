import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  clampSidebarWidth,
  clampTreeWidth,
  clampWizardAssistWidth,
  MESSAGE_COLUMN_MAX_WIDTH,
  MESSAGE_CARD_INSET_X,
  MESSAGE_PROSE_MAX_WIDTH,
  PREVIEW_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  TREE_MIN_WIDTH,
  WIZARD_ASSIST_MIN_WIDTH,
  WIZARD_CONFIG_MIN_WIDTH,
} from '../src/shared/ui/layout-widths'

// ── Draggable column widths (2026-10-26) ────────────────────────────────────
// Two dividers took a drag handle: the nav sidebar (antd Sider, was a fixed
// 280) and the 工作区 tree↔preview split (was a fixed 40% share). The pure
// clamp math lives in shared/ui/layout-widths; the component wiring is pinned
// by source scan, the same discipline as cached-tokens-persistence (the
// geometry itself is real-browser territory — probe-sidebar-drag.mjs and
// probe-workspace-tree.mjs §16 drive the handles with a real mouse).

describe('clampSidebarWidth', () => {
  it('keeps the drag inside [220, 45% of the window]', () => {
    expect(clampSidebarWidth(100, 1200)).toBe(SIDEBAR_MIN_WIDTH)
    expect(clampSidebarWidth(5000, 1200)).toBe(Math.floor(1200 * 0.45))
    expect(clampSidebarWidth(333.6, 1200)).toBe(334)
  })
  it('never clamps below the minimum even on a tiny window', () => {
    // 400 * 0.45 = 180 < 220 — the chat column may not reclaim the sidebar's
    // whole floor by shrinking the window.
    expect(clampSidebarWidth(100, 400)).toBe(SIDEBAR_MIN_WIDTH)
  })
  it('leaves in-range values (the default) alone', () => {
    expect(clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH, 1200)).toBe(SIDEBAR_DEFAULT_WIDTH)
  })
})

describe('clampTreeWidth', () => {
  it('keeps the drag inside [150, row − 240]', () => {
    expect(clampTreeWidth(100, 540)).toBe(TREE_MIN_WIDTH)
    expect(clampTreeWidth(5000, 540)).toBe(540 - PREVIEW_MIN_WIDTH)
    expect(clampTreeWidth(200, 540)).toBe(200)
  })
  it('on a pane too narrow for both floors, the tree minimum wins (preview flexes)', () => {
    // 320-wide pane: 320 − 240 = 80 < 150 — max falls back to the tree's own floor.
    expect(clampTreeWidth(200, 320)).toBe(TREE_MIN_WIDTH)
  })
  it('with no row measurement yet, floors only', () => {
    expect(clampTreeWidth(5000, 0)).toBe(5000)
    expect(clampTreeWidth(100, 0)).toBe(TREE_MIN_WIDTH)
  })
})

describe('clampWizardAssistWidth', () => {
  it('keeps the drag inside [300, available − 360]', () => {
    expect(clampWizardAssistWidth(100, 1200)).toBe(WIZARD_ASSIST_MIN_WIDTH)
    expect(clampWizardAssistWidth(5000, 1200)).toBe(1200 - WIZARD_CONFIG_MIN_WIDTH)
    expect(clampWizardAssistWidth(520, 1200)).toBe(520)
  })
  it('on a row too narrow for both floors, the assistant floor wins (config squeezes)', () => {
    // 600 − 360 = 240 < 300 — the assistant never collapses below its own floor
    // just because the window got narrow; the step card is the flexible one.
    expect(clampWizardAssistWidth(400, 600)).toBe(WIZARD_ASSIST_MIN_WIDTH)
  })
  it('with no row measurement yet, floors only', () => {
    expect(clampWizardAssistWidth(5000, 0)).toBe(5000)
    expect(clampWizardAssistWidth(100, 0)).toBe(WIZARD_ASSIST_MIN_WIDTH)
  })
})

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

describe('layout width wiring', () => {
  it('AppLayout: sidebar drag handle wired to the hook, clamp and store', () => {
    const src = read('src/renderer/src/components/layout/AppLayout.tsx')
    expect(src).toContain('data-pm-sidebar-drag-handle')
    expect(src).toContain('useColumnDrag')
    expect(src).toContain('clampSidebarWidth')
    expect(src).toContain('useSidebarStore')
    // The Sider's collapse tween must not fight the drag (inline none only
    // while dragging — undefined otherwise, so antd's rule applies again).
    expect(src).toMatch(/transition: sidebarDragging \? 'none' : undefined/)
    // antd consumes `width` — the clamped value, never the raw stored one.
    expect(src).toMatch(/width=\{effSidebarWidth\}/)
    // The handle is the drag region opt-out: the full-height column crosses
    // the title row's app-drag region.
    expect(src).toMatch(/WebkitAppRegion: 'no-drag'/)
  })

  it('sidebarStore persists the width under its own localStorage key', () => {
    const src = read('src/renderer/src/stores/sidebarStore.ts')
    expect(src).toContain("name: 'pulsemind-sidebar'")
    expect(src).toMatch(/partialize: \(s\) => \(\{ width: s\.width \}\)/)
  })

  it('WorkspacePane: tree↔preview divider wired, the fixed share is gone', () => {
    const src = read('src/renderer/src/components/workbench/WorkspacePane.tsx')
    expect(src).toContain('data-pm-tree-drag-handle')
    expect(src).toContain('clampTreeWidth')
    expect(src).toContain('setTreeWidth')
    expect(src).toContain('ResizeObserver')
    // The old percentage shape must not survive next to the px store.
    expect(src).not.toContain('TREE_SHARE')
    expect(src).not.toMatch(/width: `\$\{/)
    // Direction invariant (the first cut shipped this backwards): both new
    // columns are LEFT-aligned with the handle on their right edge, so the
    // border must follow the pointer — rightward travel widens. The mirrored
    // -1 belongs to right-docked panes (WorkbenchPane's own inline drag).
    expect(src).toMatch(/direction: 1,/)
  })

  it('AppLayout: the sidebar drag is border-follows-pointer too', () => {
    const src = read('src/renderer/src/components/layout/AppLayout.tsx')
    expect(src).toMatch(/direction: 1,/)
  })

  it('workbenchStore persists treeWidth with the per-conversation pane widths', () => {
    const src = read('src/renderer/src/stores/workbenchStore.ts')
    expect(src).toContain('WORKBENCH_DEFAULT_TREE_WIDTH')
    // 2026-11-12：宽度是每会话一份标量（widthByConversation）——同日二次裁定
    // 「切 tab 不改宽」把 2026-11-06 的按 tab 维度退役，落盘形状随之收敛。
    expect(src).toContain('partialize: workbenchPersistShape')
    // 2026-11-21：落盘形状再加 primaryByConversation + openByConversation
    // （重启恢复视图模式），宽度与 treeWidth 的口径不变。
    expect(src).toContain('return {\n    widthByConversation: s.widthByConversation,\n    treeWidth: s.treeWidth,\n    primaryByConversation: s.primaryByConversation,\n    openByConversation: s.openByConversation,\n  } as WorkbenchState')
  })

  it('both drags share the pointer guards the workbench handle paid for', () => {
    const src = read('src/renderer/src/hooks/useColumnDrag.ts')
    expect(src).toContain('setPointerCapture')
    // pointercancel fires no pointerup — a hover must not keep resizing.
    expect(src).toMatch(/e\.buttons === 0/)
    // Only the pointer that started the drag may end it.
    expect(src).toMatch(/e\.pointerId !== d\.pointerId/)
  })

  it('transcript prose width is single-source and only caps prose blocks (audit #2)', () => {
    expect(MESSAGE_COLUMN_MAX_WIDTH).toBe(1000)
    expect(MESSAGE_PROSE_MAX_WIDTH).toBe(820)
    expect(MESSAGE_PROSE_MAX_WIDTH).toBeLessThan(MESSAGE_COLUMN_MAX_WIDTH)
    // The six hosts that used to repeat the 1000 literal now import the constant.
    for (const rel of [
      'src/renderer/src/components/chat/ChatBody.tsx',
      'src/renderer/src/components/chat/SegmentView.tsx',
      'src/renderer/src/components/chat/TranscriptView.tsx',
      'src/renderer/src/components/chat/TurnElapsedLine.tsx',
      'src/renderer/src/components/chat/Composer.tsx',
      'src/renderer/src/components/browser/BrowserTaskStarter.tsx',
    ]) {
      const src = read(rel)
      expect(src, rel).toContain('MESSAGE_COLUMN_MAX_WIDTH')
      expect(src, rel).not.toContain('maxWidth: 1000')
    }
    const group = read('src/renderer/src/components/chat/MessageGroup.tsx')
    expect(group).toContain("className={`${mdClass} pm-chat-prose`}")
    expect(group).toContain("'--pm-chat-prose-width': `${MESSAGE_PROSE_MAX_WIDTH}px`")
    const css = read('src/renderer/src/theme/markdown-tables.css')
    expect(css).toContain('.pm-chat-prose .x-markdown > p')
    expect(css).toContain('max-width: var(--pm-chat-prose-width, 820px)')
    // Code blocks and tables keep the full column width.
    const proseRule = css.slice(css.indexOf('.pm-chat-prose .x-markdown > p'))
    expect(proseRule).not.toMatch(/> (pre|table)\b/)
  })

  it('equal-width message cards share MESSAGE_CARD_INSET_X and the inset lands on ONE layer', () => {
    // 2026-12-31 user「ask user、ui卡片、html卡片，三者要等宽，都要居中」：
    // ask 卡 / 工具块 ui 卡 / 正文围栏卡（```ui 与 ```html）对消息列内收同一档。
    expect(MESSAGE_CARD_INSET_X).toBe(12)
    const group = read('src/renderer/src/components/chat/MessageGroup.tsx')
    // 正文容器：围栏卡（```ui / ```html）唯一的一层内收。
    expect(group).toContain('padding: `0 ${MESSAGE_CARD_INSET_X}px`')
    // 工具块 ui 卡：宿主包裹层吃同一常量（SurfaceCard 本体不带边距——围栏路径
    // 复用同一张卡，卡上再加就叠两层）。
    expect(group).toContain('margin: `0 ${MESSAGE_CARD_INSET_X}px`')
    // ask 卡：同一常量（2026-12-30 的裸 12 起家，等宽裁定后单源）。
    const ask = read('src/renderer/src/components/terminal/CommandCard.tsx')
    expect(ask).toContain('marginLeft: MESSAGE_CARD_INSET_X')
    expect(ask).toContain('marginRight: MESSAGE_CARD_INSET_X')
    // html 卡贴宽变窄时居中（满宽时 auto 是 no-op）。
    const htmlCard = read('src/renderer/src/components/chat/HtmlArtifactCard.tsx')
    expect(htmlCard).toContain("margin: '8px auto'")
    // 纪律：内收只落一层——围栏通道（CodeBlock）负扫 marginInline（此钉的
    // 镜像面在 ui-surface-wiring 的围栏通道组）。
    for (const rel of [
      'src/renderer/src/components/chat/CodeBlock.tsx',
    ]) {
      const src = read(rel)
      expect(src, rel).not.toContain('marginInline')
      expect(src, rel).not.toContain('FENCE_CARD_MARGIN_X')
    }
  })

  it('TaskWizardPage: the wizard divider clamps BOTH drag and render with one ruler', () => {
    const src = read('src/renderer/src/components/routine/TaskWizardPage.tsx')
    // The assistant is right-docked (handle on its left edge), so leftward
    // travel widens — the mirrored direction of the two left-aligned columns.
    expect(src).toMatch(/direction: -1,/)
    expect(src).toContain('clampWizardAssistWidth')
    // The row width arrives from a ResizeObserver, and the drag-time clamp reads
    // the LIVE rect so the drag never starts from a stale measurement.
    expect(src).toContain('ResizeObserver')
    expect(src).toMatch(/rowRef\.current\?\.getBoundingClientRect\(\)\.width \?\? rowWidth/)
    // The available width deducts the gap, because the handle rides in it.
    expect(src).toMatch(/- WIZARD_ROW_GAP/)
    // Render side: the same clamp produces what the shell paints.
    expect(src).toMatch(/const effAssistWidth = clampWizardAssistWidth\(assistWidth, rowWidth - WIZARD_ROW_GAP\)/)
  })
})
