// ── Trace artifact paths (browser tool, 2026-12-05, second cut) ──
// `trace.stop()` writes a Playwright trace zip. It lands in the CONVERSATION'S
// workspace (never a user folder, never the app data dir) — the same jail the
// file tools and downloads use, so the model can hand the path to a bug report.
// Pure path logic so the test can pin the stamp shape without a browser.

import { join } from 'node:path'

export const TRACE_DIR = 'traces'

/** `<workspace>/traces/pulsemind-trace-<ISO with :/. → ->.zip` — filesystem-
 *  safe on every platform (no colons on Windows, no dots in the stamp). */
export function buildTracePath(workspaceDir: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  return join(workspaceDir, TRACE_DIR, `pulsemind-trace-${stamp}.zip`)
}
