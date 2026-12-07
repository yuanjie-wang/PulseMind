// ── antd motion alignment: the one curve tokens cannot reach ──
// tokens.ts feeds antd's motion tokens the app's duration ladder and curve, so
// every component animation keeps one tempo. What a token cannot change is the
// SHAPE of the Modal's zoom: antd's `zoom` keyframes start at `scale(0.2)`, so a
// dialog (and every `modal.confirm`) still grew from a fifth of its size — the
// bouncy default the app's own lightbox never used (`scale(0.96)`, motion.tsx).
//
// The keyframes themselves cannot be overridden by name: cssinjs emits them as
// `@keyframes <hash>-antZoomIn`, hash-prefixed per style registration. The
// motion CLASS on the element is stable, though — `.ant-zoom-enter-active` is
// what carries `animation-name` — so the enter and leave animations are pointed
// at the app's own keyframes there. `:root` is prepended for specificity: antd
// writes the rule as `:where(.css-hash).ant-zoom-appear.ant-zoom-appear-active`
// (0,2,0); this is (0,3,0) and wins regardless of style-tag order. Duration and
// easing stay on antd's own rule (they read the motion tokens) — only the
// origin moves.
//
// Injected once per document next to the theme variable sheet, before React
// mounts; a no-op outside a browser. `zoom-big` (Dropdown, Popover) and
// `zoom-big-fast` (Tooltip) already start at 0.8 and are left alone: a popup
// growing out of its anchor is a different gesture from a dialog settling.
export const MODAL_ZOOM_FROM = 0.96

const MOTION_SHEET_ID = 'pm-antd-motion'

const MOTION_CSS = `
@keyframes pm-ant-zoom-in {
  from { transform: scale(${MODAL_ZOOM_FROM}); opacity: 0; }
  to { transform: scale(1); opacity: 1; }
}
@keyframes pm-ant-zoom-out {
  from { transform: scale(1); opacity: 1; }
  to { transform: scale(${MODAL_ZOOM_FROM}); opacity: 0; }
}
:root .ant-zoom-appear.ant-zoom-appear-active,
:root .ant-zoom-enter.ant-zoom-enter-active {
  animation-name: pm-ant-zoom-in;
}
:root .ant-zoom-leave.ant-zoom-leave-active {
  animation-name: pm-ant-zoom-out;
}
`

export function buildMotionCss(): string {
  return MOTION_CSS
}

export function installMotionSheet(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(MOTION_SHEET_ID)) return
  const el = document.createElement('style')
  el.id = MOTION_SHEET_ID
  el.textContent = MOTION_CSS
  document.head.appendChild(el)
}
