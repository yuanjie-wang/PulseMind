// ── Column divider handle (2026-12-20) ──
// The left sidebar and the right workbench resize handles sit in the gutter
// between the side panel and the main area — centered on the visible gap
// between the panel's border and the main card, instead of wholly inside the
// side panel. Hovering (or holding a drag, marked by data-dragging) paints a
// 2px blue guide line down the seam. Shared so both ends stay the same
// gesture and the same skin.
//
// z-index tiers: above the root-level WebviewTabHost (5) so the seam stays
// grabbable over the browser guest, below the pane's own dropdown (40) and
// menu (1000) layers. Never wraps the pane in a stacking context — the pane
// root stays z-index auto (see WorkbenchPane root note).
export const COLUMN_DIVIDER_CLASS = 'pm-column-divider'
export const COLUMN_DIVIDER_Z_INDEX = 20
export const COLUMN_DIVIDER_GUIDE_WIDTH = 2
export const COLUMN_DIVIDER_GUIDE_COLOR = '#66C1EE'

/**
 * How far a handle must extend past the side panel's own padding box on the
 * seam side so its center lands in the middle of the gutter between the
 * panel's border box and the main-area card. Apply as `left: -offset` on a
 * left-edge seam (workbench pane) or `right: -offset` on a right-edge seam
 * (sidebar). The containing block is the panel's padding box, hence the
 * borderWidth term; `gutter` is the visible gap outside the border box
 * (WORKBENCH_CARD_MARGIN for the card layout, 0 when the panel touches the
 * main area).
 */
export function columnDividerSeamOffset(handleWidth: number, gutter: number, borderWidth = 1): number {
  return handleWidth / 2 + borderWidth + gutter / 2
}

const COLUMN_DIVIDER_CSS = `
.${COLUMN_DIVIDER_CLASS}::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: ${COLUMN_DIVIDER_GUIDE_WIDTH}px;
  transform: translateX(-50%);
  border-radius: 2px;
  background: ${COLUMN_DIVIDER_GUIDE_COLOR};
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.12s ease;
}
.${COLUMN_DIVIDER_CLASS}:hover::after,
.${COLUMN_DIVIDER_CLASS}[data-dragging='true']::after {
  opacity: 1;
}
@media (prefers-reduced-motion: reduce) {
  .${COLUMN_DIVIDER_CLASS}::after { transition: none; }
}
`

let dividerCssInjected = false
if (typeof document !== 'undefined' && !dividerCssInjected) {
  const el = document.createElement('style')
  el.textContent = COLUMN_DIVIDER_CSS
  document.head.appendChild(el)
  dividerCssInjected = true
}
