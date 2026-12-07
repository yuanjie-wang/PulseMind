import React from 'react'

// ── The floating composer's ground (2026-12-07) ──
// A sticky strip at the transcript scrollport's bottom that fades the content
// out before it reaches the composer card. Without it the card floats over live
// text: lines scrolled under it stayed legible through the root's transparent
// 24px bottom padding (a stray line below the card) and blurred behind the glass
// over the placeholder — seen in both themes in the 2026-12-06 audit shots.
//
// The strip rides INSIDE the scroller on purpose — it ends at the content box,
// so the scrollbar lane is never painted over (the 2026-10-05 「滚动条拖不动」
// lesson for this very band). It is NOT the turn badge and does not replace it:
// the badge is scroll content by ruling (tests/turn-duration.test.ts); this is
// the one deliberate exception to "nothing in the transcript pins to the
// viewport", which is why it lives in its own module.
//
// Geometry is driven by the host: `height` is the composer band the reserve
// stands on plus the fade, opaque from where the reserve begins; the fade itself
// is exactly the transcript tail gap — the air between the newest message and
// the composer. At the tail the last message therefore ends where the fade
// BEGINS: nothing readable is ever dimmed at rest, and a longer lead here would
// eat into the last line (it has that much air, not more). The negative margin
// cancels the strip's own height, so scroll geometry and the reserve probes
// (`data-pm-composer-spacer`) are untouched.
//
// Ground = `--pm-bg`: ChatView paints it on its root and on the card form, and
// the scroller is transparent over it — the only host of this transcript. Below
// the composer root's zIndex 10, above the transcript's own raised layers.
const COMPOSER_GROUND_Z = 5

export function ComposerGround({ height, fade }: { height: number; fade: number }): React.ReactElement {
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
        background: `linear-gradient(to bottom, transparent, var(--pm-bg) ${fade}px)`,
      }}
    />
  )
}
