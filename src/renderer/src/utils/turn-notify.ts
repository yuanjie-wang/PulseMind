// ── Ordinary turn-completion OS notification gate (pure) ──
// A plain chat turn finishing is worth an OS notification only when the user
// is not looking at its outcome. The decision lives here (DOM-free) so vitest
// pins the matrix; the caller reads the live facts (document focus, popout
// registry, active conversation) and passes them in.
//
// Rules:
//   - A background-notice delivery turn stays silent: the process-exit
//     notification already told the user, and this turn is just the report.
//   - A popped-out conversation is owned by its popout window; the main window
//     defers so the two windows never double-notify.
//   - A secondary window (popout / project window, savesEnabled=false) only
//     notifies for ITS active conversation — it never reports the main
//     window's conversations.
//   - Watching the turn finish in a focused, visible window stays silent: the
//     transcript itself is the surface. Blurred/minimized/hidden windows and
//     non-active conversations notify.

export interface TurnNotifyContext {
  /** This window's active conversation is the one that finished. */
  watching: boolean
  /** Another window (popout) currently hosts the conversation (main-only fact). */
  poppedOut: boolean
  /** document.hasFocus() && document.visibilityState === 'visible' at event time. */
  windowAttentive: boolean
  /** savesEnabled === false: popout / project window rather than the main window. */
  secondaryWindow: boolean
  /** The finished turn was the synthetic background-notice report turn. */
  fromBackgroundNotice: boolean
}

export function shouldNotifyTurnComplete(ctx: TurnNotifyContext): boolean {
  if (ctx.fromBackgroundNotice) return false
  if (!ctx.secondaryWindow && ctx.poppedOut) return false
  if (ctx.secondaryWindow && !ctx.watching) return false
  if (ctx.watching && ctx.windowAttentive) return false
  return true
}
