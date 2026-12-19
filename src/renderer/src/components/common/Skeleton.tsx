// ── Skeleton ──
// The ONE loading placeholder. Until 2026-12-07 the app waited on data in four
// unrelated looks: a bare <Spin /> parked at a panel's top-left, three
// hand-rolled skeleton components each carrying its own bar() helper, a static
// 「…」 in the preview panes painted in the faintest ink, and lists that
// rendered their EMPTY state for the length of the IPC round-trip (the task
// center flashed「还没有任务」on every entry). Anything that waits on data now
// composes this module.
//
// Recipe: `--pm-skeleton` bars at RADIUS.xs. Motion (user 2026-12-16
// 「骨架屏需要有动效」，推翻 2026-12-07 手感批次 C 的「无循环动画」裁定):
// bars breathe with a gentle opacity pulse — the same opacity-only language as
// the conversation dot's blink, deliberately NOT a shimmer sweep (扫光把「等
// 待」演成「进行中」，而这里的等待没有任何可汇报的进度). A placeholder is
// shaped like the content it stands in for, so nothing jumps when the data
// lands. The four built-in shapes (text / rows / grid / cards) cover the
// surfaces; a bespoke one (a card with its own chrome, a page) is composed
// from SkeletonBar / SkeletonCircle inside <Skeleton> — never a second bar
// recipe.
//
// Accessibility: the wrapper is a single role="status" live region whose only
// content is the spoken label; the bars are aria-hidden. A screen reader hears
// 「加载中」once per placeholder, not one region per bar.

import React from 'react'
import { RADIUS } from '../../theme/tokens'

/** Class the pulse hangs on; the keyframes live in the injected sheet below
 *  (press.ts recipe: once per document at import time, `typeof document`
 *  guard keeps vitest's node env a no-op, prefers-reduced-motion collapses). */
const SKELETON_BAR_CLASS = 'pm-skeleton-bar'

const SKELETON_MOTION_CSS = `
.${SKELETON_BAR_CLASS} { animation: pm-skeleton-pulse 1.8s ease-in-out infinite; }
@keyframes pm-skeleton-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}
@media (prefers-reduced-motion: reduce) {
  .${SKELETON_BAR_CLASS} { animation: none !important; }
}
`

let motionInjected = false
if (typeof document !== 'undefined' && !motionInjected) {
  const el = document.createElement('style')
  el.textContent = SKELETON_MOTION_CSS
  document.head.appendChild(el)
  motionInjected = true
}

const VISUALLY_HIDDEN: React.CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0,
}

/** One placeholder bar. Bare — it carries no status role of its own, so it
 *  belongs inside a <Skeleton>. */
export function SkeletonBar({
  width = '100%',
  height = 12,
  radius = RADIUS.xs,
  style,
}: {
  width?: number | string
  height?: number
  radius?: number | string
  style?: React.CSSProperties
}): React.ReactElement {
  return (
    <span
      aria-hidden="true"
      className={SKELETON_BAR_CLASS}
      style={{ display: 'block', flexShrink: 0, width, height, borderRadius: radius, background: 'var(--pm-skeleton)', ...style }}
    />
  )
}

/** One placeholder dot / avatar tile (round unless `radius` says square). */
export function SkeletonCircle({ size = 8, radius = '50%', style }: { size?: number; radius?: number | string; style?: React.CSSProperties }): React.ReactElement {
  return <SkeletonBar width={size} height={size} radius={radius} style={style} />
}

/** Line-width rhythm for the text shape — paragraph-like, never a tidy block. */
const LINE_WIDTHS = ['100%', '96%', '88%', '72%', '58%']

/** One card of the `cards` shape: icon tile + name, two lines, an action row. */
function SkeletonCardBody(): React.ReactElement {
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <SkeletonCircle size={22} radius={RADIUS.sm} />
        <SkeletonBar width={96} height={14} />
      </div>
      <SkeletonBar width="85%" height={12} style={{ marginBottom: 6 }} />
      <SkeletonBar width="55%" height={12} style={{ marginBottom: 12 }} />
      <div style={{ display: 'flex', gap: 8, paddingTop: 10, borderTop: '1px solid var(--pm-border-faint)' }}>
        <span style={{ flex: 1 }} />
        {[0, 1, 2].map((i) => (
          <SkeletonBar key={i} width={24} height={18} />
        ))}
      </div>
    </>
  )
}

export interface SkeletonProps {
  /** Spoken to assistive tech; never painted. */
  label?: string
  /** text  = paragraph lines (a document, a pane's body)
   *  rows  = a list row (dot + name bar + trailing count)
   *  grid  = a table
   *  cards = a card grid (the wrapper IS the grid container)
   *  Children replace the shape with a bespoke composition. */
  variant?: 'text' | 'rows' | 'grid' | 'cards'
  lines?: number
  rows?: number
  cols?: number
  /** `cards` only: how many placeholders. */
  count?: number
  /** `cards` only: the card's own chrome — pass the real card's border /
   *  padding / radius so the grid does not jump when the data lands. */
  cardStyle?: React.CSSProperties
  style?: React.CSSProperties
  children?: React.ReactNode
}

/** The loading placeholder. Pick a `variant`, or compose bars as `children`. */
export function Skeleton({
  label = '加载中',
  variant = 'text',
  lines = 3,
  rows = 4,
  cols = 4,
  count = 3,
  cardStyle,
  style,
  children,
}: SkeletonProps): React.ReactElement {
  let shape: React.ReactNode
  let own: React.CSSProperties = {}
  if (children) {
    shape = children
  } else if (variant === 'rows') {
    shape = (
      <>
        {Array.from({ length: rows }, (_, r) => (
          <div key={r} aria-hidden="true" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 8px' }}>
            <SkeletonCircle size={8} />
            <SkeletonBar width={`${70 - (r % 3) * 12}%`} height={12} style={{ flexShrink: 1 }} />
            <SkeletonBar width={28} height={10} style={{ marginInlineStart: 'auto' }} />
          </div>
        ))}
      </>
    )
  } else if (variant === 'grid') {
    shape = (
      <div aria-hidden="true" style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gap: '14px 18px', alignItems: 'center' }}>
        {Array.from({ length: rows * cols }, (_, i) => (
          <SkeletonBar key={i} width={`${100 - ((i * 7) % 5) * 11}%`} height={i < cols ? 11 : 12} />
        ))}
      </div>
    )
  } else if (variant === 'cards') {
    own = { display: 'grid', gridTemplateColumns: `repeat(auto-fill, minmax(260px, 1fr))`, gap: 12 }
    shape = (
      <>
        {Array.from({ length: count }, (_, i) => (
          <div
            key={i}
            aria-hidden="true"
            style={{ padding: 16, border: '1px solid var(--pm-border-veil)', borderRadius: RADIUS.lg, ...cardStyle }}
          >
            <SkeletonCardBody />
          </div>
        ))}
      </>
    )
  } else {
    shape = (
      <div aria-hidden="true" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {Array.from({ length: lines }, (_, i) => (
          <SkeletonBar key={i} width={i === lines - 1 ? LINE_WIDTHS[LINE_WIDTHS.length - 1] : LINE_WIDTHS[i % LINE_WIDTHS.length]} height={12} />
        ))}
      </div>
    )
  }
  return (
    <div role="status" aria-busy="true" style={{ position: 'relative', ...own, ...style }}>
      <span style={VISUALLY_HIDDEN}>{label}</span>
      {shape}
    </div>
  )
}
