// ── View enter motion ──
// The one class a freshly revealed view wears (ViewHost). The switch used to be
// a hard cut: the outgoing view unmounted, the content area went empty for the
// chunk to load, and the new view popped in. Now the outgoing view stays until
// the incoming one has revealed, and the new one fades up from the ground.
//
// Opacity only, no fill mode — the animation ends on the element's natural
// style, so nothing lingers to become a containing block for fixed-position
// descendants (the chat motion module's rule). Geometry probes are unaffected:
// an opacity animation moves no box, and under prefers-reduced-motion the class
// is inert.
import { EASE, MOTION } from '../../theme/tokens'

/** Applied to the slot div when it becomes the visible view. */
export const VIEW_ENTER_CLASS = 'pm-view-enter'
export const VIEW_ENTER_ANIM = `pm-view-in ${MOTION.base} ${EASE}`

/** How long ViewHost keeps the outgoing content painted UNDER the entering
 *  view: the fade's own duration plus a frame of slack. Shorter and the old
 *  view would vanish mid-fade (a flash of bare background — measured, 1–2
 *  frames, before this hold existed); under prefers-reduced-motion the fade
 *  is off and the hold merely leaves a covered view mounted a moment longer. */
export const VIEW_ENTER_HOLD_MS = 220

const VIEW_MOTION_CSS = `
@keyframes pm-view-in { from { opacity: 0; } }
.${VIEW_ENTER_CLASS} { animation: ${VIEW_ENTER_ANIM}; }
@media (prefers-reduced-motion: reduce) {
  .${VIEW_ENTER_CLASS} { animation: none; }
}
`

let viewMotionInjected = false
if (typeof document !== 'undefined' && !viewMotionInjected) {
  const el = document.createElement('style')
  el.textContent = VIEW_MOTION_CSS
  document.head.appendChild(el)
  viewMotionInjected = true
}
