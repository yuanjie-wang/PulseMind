// ── Main → renderer navigation request (2026-12-22) ──
// A desktop notification raised by the main process can say where its click
// should land. The payload mirrors the renderer's AppView fields for the one
// kind that is requested today (the task center's run-history workspace) —
// kept as its own small type so shared code never imports the renderer's
// navigation model.

export interface AppNavigatePayload {
  kind: 'routines'
  /** Open the run-history workspace of this task. */
  runHistoryOf: string
}
