// ── Hover info card skin ──
// The rich Tooltip bodies (sidebar conversation / project panels, the turn-stats
// card) are cards, not speech bubbles: they carry a grid of facts and can sit on
// screen for minutes. antd's default tooltip ground is `colorBgSpotlight`, which
// is a near-black bubble in BOTH themes (rgba(0,0,0,.85) in light, #303030 in
// dark) — so a panel meant to feel like part of the app stayed dark in light mode
// and read as a generic hint in dark mode. 2026-12-04 user: 「所有悬停面板也要
// 分深色和浅色模式」.
//
// 2026-12-18 user: 「风格学习下会话右侧功能按钮展开的那个菜单」——all rich
// hover panels now borrow the conversation-row ⋯ Dropdown menu surface:
//   --pm-menu-bg      opaque menu ground (light #fff / dark #1f1f1f =
//                     antd `colorBgElevated`)
//   --pm-menu-shadow  antd `boxShadowSecondary` (three-layer floating shadow)
//   --pm-text         card ink
//   radius 12 / no border / 4px outer padding (content adds 5px 12px).
// Both callers also pass `arrow={false}` (antd 6's prop name is `arrow`; the
// older `showArrow` is overridden by antd) so no speech-bubble arrow is drawn.
import type React from 'react'
import type { TooltipProps } from 'antd'

/** 所有富文本悬停面板（侧栏会话/项目头、「本轮信息」）的统一皮肤：
 *  会话行「⋯」菜单的浮层样式——不透明菜单地色、12px 圆角、无描边、
 *  `boxShadowSecondary` 三层阴影、4px 外衬（内容区补 5px 12px）。无箭头由
 *  调用方传 `arrow={false}`（antd 6 的 prop 名是 `arrow`）。 */
export function hoverCardStyles(maxWidth: number): TooltipProps['styles'] {
  return {
    root: { maxWidth } as React.CSSProperties,
    container: {
      background: 'var(--pm-menu-bg)',
      color: 'var(--pm-text)',
      border: 'none',
      borderRadius: 12,
      boxShadow: 'var(--pm-menu-shadow)',
      padding: 4
    }
  }
}

/** Shift (px) that moves a `placement="right"` tooltip's left edge from the
 *  trigger's right edge to the left sidebar's outer edge. Measured on open so
 *  the (resizable) Sider width never has to be hard-coded; absent Sider
 *  falls back to the placement's own 4px gap. */
export function sidebarEdgeOffset(anchor: Element | null): number | null {
  if (!anchor) return null
  const sider = anchor.closest('.ant-layout-sider')
  if (!sider) return null
  const edge = sider.getBoundingClientRect().right
  const anchorRight = anchor.getBoundingClientRect().right
  return Math.max(0, Math.round(edge - anchorRight))
}
