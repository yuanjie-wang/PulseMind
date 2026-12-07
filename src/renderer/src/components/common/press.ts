/**
 * Press & focus micro-feedback skin — the app-wide counterpart of chat's
 * motion.tsx. Two injected classes give every hand-rolled clickable the two
 * signals it was missing:
 *
 *  - PRESS_CLASS       buttons / icon buttons: a slight squash + darken while
 *                      held, springing back on release — the physical "key"
 *                      reading a flat cursor change never had.
 *  - PRESS_ROW_CLASS   row-sized clickables (conversation rows, menu items): a
 *                      whole-row scale would wobble; rows only darken.
 *  - ICON_BTN_CLASS    small icon <button>s: UA resets + the hover wash, with
 *                      a transition that carries transform/filter so the press
 *                      squash stays eased (this sheet lands after .pm-press's).
 *  - both              a :focus-visible ring for keyboard navigation (mouse
 *                      clicks never paint it). A <span> without tabIndex can
 *                      never receive focus, so the ring silently only applies
 *                      where keyboard reach already exists.
 *
 * The <style> element is injected once per document, guarded on
 * `typeof document` exactly like motion.tsx — logic-level imports and vitest's
 * node env are no-ops. Under prefers-reduced-motion the press transition
 * collapses to instant (the state change itself remains, which is the point).
 *
 * Known interplay: an inline `transition` (usually background/color) overrides
 * this class's transition, so on those elements the press lands instantly
 * instead of eased — still a signal. High-traffic buttons that want the eased
 * squash append `transform/filter` items to their inline transition.
 */

/** Squash-and-darken press for buttons and icon buttons. */
export const PRESS_CLASS = 'pm-press'
/** Darken-only press for row-sized clickables. */
export const PRESS_ROW_CLASS = 'pm-press-row'
/** UA resets + a hover wash for small icon <button>s (tool strips, zoom bars) —
 *  the pieces a bare inline-styled button can't express (:hover) plus the
 *  background/border/padding resets it needs to look like its old div self. */
export const ICON_BTN_CLASS = 'pm-icon-btn'

const PRESS_CSS = `
.pm-press { transition: transform 0.09s ease, filter 0.09s ease; -webkit-tap-highlight-color: transparent; }
.pm-press:active { transform: scale(0.96); filter: brightness(0.9); }
.pm-press-row { transition: filter 0.09s ease, opacity 0.09s ease; -webkit-tap-highlight-color: transparent; }
.pm-press-row:active { filter: brightness(0.92); opacity: 0.8; }
.pm-icon-btn { background: transparent; border: none; padding: 0; transition: background 0.12s ease, transform 0.09s ease, filter 0.09s ease; }
.pm-icon-btn:hover { background: var(--pm-hover); }
.pm-press:focus-visible,
.pm-press-row:focus-visible { outline: 2px solid var(--pm-link); outline-offset: 1px; }
@media (prefers-reduced-motion: reduce) {
  .pm-press, .pm-press-row, .pm-icon-btn { transition: none !important; }
}
`

let pressInjected = false
if (typeof document !== 'undefined' && !pressInjected) {
  const el = document.createElement('style')
  el.textContent = PRESS_CSS
  document.head.appendChild(el)
  pressInjected = true
}
