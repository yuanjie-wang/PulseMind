// ── Task-start file baseline (2026-12-22) ──
// The preview's agent-change review diff compares the current disk text
// against the file's state BEFORE the task first touched it. `text` carries
// that pre-change snapshot; `missing` records that the file did not exist yet
// (a newly created file renders as a whole-file addition against '').
export type TaskBaseline =
  | { kind: 'text'; content: string }
  | { kind: 'missing' }

/** Schema version stamped into each persisted baseline JSON. */
export const TASK_BASELINE_SCHEMA_VERSION = 1

/** Text the merge view compares against: `missing` renders as an empty
 *  original (the file is a whole-file addition); null = no baseline. */
export function taskBaselineText(baseline: TaskBaseline | null | undefined): string | null {
  if (baseline == null) return null
  return baseline.kind === 'text' ? baseline.content : ''
}
