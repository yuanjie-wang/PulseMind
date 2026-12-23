// ── 沉浸窗口左右侧边栏开合平移（2026-12-22，user「沉浸模式下，关闭打开左右
// 侧边栏需要平移过渡动画」）──
// 左卡（WorkspacePane 的树/搜索卡）：margin-left 整卡平移到 explorer 左缘外
// （0 ↔ -(width + gap)），预览列随 margin 一起回填；手柄 left 同频跟随。
// 右卡（ProjectExplorer 的对话/浏览器/工作计划卡）：absolute 定位于右侧，
// transform 整块滑出窗口右缘；explorer 宽度在翻转那一拍挂 tween 类同步让位。
// 两侧节奏对齐主窗 dock/左栏（MOTION.base ease），reduced-motion 收掉，拖拽/
// resize 不受过渡拖累（宽度/让位只在翻转窗口有 transition）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const explorer = read('src/renderer/src/popout/ProjectExplorer.tsx')
const pane = read('src/renderer/src/components/workbench/WorkspacePane.tsx')

describe('immersive sidebar open/close slide motion', () => {
  it('left card translates out via margin-left at the shared tempo, handle follows', () => {
    expect(pane).toContain("const TREE_SLIDE_CLASS = 'pm-immersive-tree-slide'")
    expect(pane).toContain('.${TREE_SLIDE_CLASS} [data-pm-tree-column] { transition: margin-left ${MOTION.base} ease; }')
    expect(pane).toContain('.${TREE_SLIDE_CLASS} [data-pm-tree-drag-handle] { transition: left ${MOTION.base} ease; }')
    // 沉浸形态保持整卡宽度，折叠时由负 margin 平移出去（工作台形态仍是旧收合）
    expect(pane).toContain('width: immersive ? effTreeWidth : treeCollapsed ? 0 : effTreeWidth')
    expect(pane).toContain('marginLeft: treeCollapsed ? -(effTreeWidth + IMMERSIVE_CARD_GAP) : 0')
    expect(pane).toContain("pointerEvents: treeCollapsed ? 'none' : undefined")
    expect(pane).toContain("display: immersive ? 'flex' : treeCollapsed ? 'none' : 'flex'")
    expect(pane).toContain('className={immersive ? TREE_SLIDE_CLASS : undefined}')
    // reduced-motion 两侧都收掉
    expect(pane).toContain('@media (prefers-reduced-motion: reduce) {')
    expect(pane).toContain('.${TREE_SLIDE_CLASS} [data-pm-tree-column],')
  })

  it('right card slides out by transform, kept mounted and inert while collapsed', () => {
    expect(explorer).toContain("const CHAT_SLIDE_CLASS = 'pm-immersive-chat-slide'")
    expect(explorer).toContain('.${CHAT_SLIDE_CLASS} { transition: transform ${MOTION.base} ease; }')
    expect(explorer).toContain("position: 'absolute'")
    expect(explorer).toContain('left: IMMERSIVE_CARD_GAP * 2 + effExplorerWidth')
    expect(explorer).toContain('right: IMMERSIVE_CARD_GAP')
    expect(explorer).toContain('transform: rightCollapsed')
    expect(explorer).toContain('`translateX(calc(100% + ${IMMERSIVE_CARD_GAP}px))`')
    // 打开态不写 transform（避免 fixed 后代被劫持到卡片内）
    expect(explorer).toContain('transform: rightCollapsed ? `translateX(calc(100% + ${IMMERSIVE_CARD_GAP}px))` : undefined')
    // 保活：不卸载、不 display:none（过渡才能在两边都播）；折叠态 inert 拦交互
    expect(explorer).not.toContain("display: rightCollapsed ? 'none' : 'flex'")
    expect(explorer).toContain("el.setAttribute('inert', '')")
    expect(explorer).toContain("el.removeAttribute('inert')")
  })

  it('explorer width reserve tweens only across the flip, same tempo', () => {
    expect(explorer).toContain("const EXPLORER_WIDTH_TWEEN_CLASS = 'pm-explorer-width-tween'")
    expect(explorer).toContain('.${EXPLORER_WIDTH_TWEEN_CLASS} { transition: width ${MOTION.base} ease; }')
    // 翻转那一拍挂类、到点摘类（渲染期调整 + effect 计时器）
    expect(explorer).toContain('if (rightCollapsed !== tweenCollapsed) {')
    expect(explorer).toContain('setRightTween((n) => n + 1)')
    expect(explorer).toContain('className={rightTween > 0 ? EXPLORER_WIDTH_TWEEN_CLASS : undefined}')
    // 拖拽/resize 不挂类 → 宽度 1:1 跟手
    expect(explorer).not.toMatch(/transition:\s*'width/)
    expect(explorer).toContain("const IMMERSIVE_SIDEBAR_EXIT_MS = Number.parseFloat(MOTION.base) * 1000 + 60")
    // reduced-motion
    expect(explorer).toContain('@media (prefers-reduced-motion: reduce) {')
    expect(explorer).toContain('.${CHAT_SLIDE_CLASS} { transition: none; }')
  })
})
