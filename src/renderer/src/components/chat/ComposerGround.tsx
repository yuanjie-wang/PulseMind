import React from 'react'

// ── The floating composer's ground (2026-12-07) ──
// A sticky strip at the transcript scrollport's bottom that fades the content
// out before it reaches the composer card. Without it the card floats over live
// text: lines scrolled under it stayed legible through the root's transparent
// 24px bottom padding (a stray line below the card) and blurred behind the glass
// over the placeholder.
//
// The strip rides INSIDE the scroller on purpose — it ends at the content box,
// so the scrollbar lane is never painted over (the 2026-10-05 「滚动条拖不动」
// lesson for this very band). It is NOT the turn badge and does not replace it:
// the badge is scroll content by ruling (tests/turn-duration.test.ts); this is
// the one deliberate exception to "nothing in the transcript pins to the
// viewport", which is why it lives in its own module.
//
// Geometry is driven by the host: `height` is the composer band the reserve
// stands on plus the tail gap. The gradient spans the WHOLE strip — transparent
// at the strip's top edge (right above the composer card) and opaque at its
// bottom (user ruling 2026-12-07「期望直接渐变到输入区的上方」: the first cut
// kept the ramp to the last 8px and read as a hard shelf). At rest the newest
// message still ends at the strip's top edge — nothing readable sits under the
// gradient until the user scrolls it into it. The negative margin cancels the
// strip's own height, so scroll geometry and the reserve probes
// (`data-pm-composer-spacer`) are untouched.
//
// Ground = `--pm-bg`: ChatView paints it on its root and on the card form, and
// the scroller is transparent over it — the only host of this transcript. Below
// the composer root's zIndex 10, above the transcript's own raised layers.
const COMPOSER_GROUND_Z = 5

export function ComposerGround({ height }: { height: number }): React.ReactElement {
  return (
    <div
      aria-hidden
      data-pm-composer-fade=""
      style={{
        position: 'sticky',
        bottom: 0,
        height,
        marginTop: -height,
        zIndex: COMPOSER_GROUND_Z,
        pointerEvents: 'none',
        background: 'linear-gradient(to bottom, transparent, var(--pm-bg))',
      }}
    />
  )
}
