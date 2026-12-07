// ── Hover info card skin ──
// The rich Tooltip bodies (sidebar conversation / project panels, the turn-stats
// card) are cards, not speech bubbles: they carry a grid of facts and can sit on
// screen for minutes. antd's default tooltip ground is `colorBgSpotlight`, which
// is a near-black bubble in BOTH themes (rgba(0,0,0,.85) in light, #303030 in
// dark) — so a panel meant to feel like part of the app stayed dark in light mode
// and read as a generic hint in dark mode. 2026-12-04 user: 「所有悬停面板也要
// 分深色和浅色模式」.
//
// The skin rides the palette, so it flips with html[data-theme] without any
// component knowing the mode:
//   --pm-tooltip-bg    hover-card ground (white / #303030, both at .95 alpha)
//   --pm-text          card ink
//   --pm-border-veil   hairline over an elevated surface
//   --pm-shadow-pop    floating-surface shadow (deepened in dark)
//
// The arrow needs its own override. antd paints the arrow's `::before` square
// from `--ant-tooltip-arrow-background-color`, a custom property declared on the
// popup root; `styles.arrow` only styles the arrow wrapper and cannot reach the
// pseudo-element. Overriding the property on `styles.root` is therefore the only
// supported route to keep the arrow the same colour as the recoloured container
// (the name is pinned to this antd version by tests/hover-card-theme.test.ts).
import type React from 'react'
import type { TooltipProps } from 'antd'

export function hoverCardStyles(maxWidth: number): TooltipProps['styles'] {
  return {
    root: {
      maxWidth,
      '--ant-tooltip-arrow-background-color': 'var(--pm-tooltip-bg)'
    } as React.CSSProperties,
    container: {
      background: 'var(--pm-tooltip-bg)',
      color: 'var(--pm-text)',
      border: '1px solid var(--pm-border-veil)',
      boxShadow: 'var(--pm-shadow-pop)'
    }
  }
}
