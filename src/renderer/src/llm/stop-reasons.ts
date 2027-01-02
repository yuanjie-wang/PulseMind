// ── Tool-call finalization allowlist (2026-12-31, OpenCode 2.7 PR #75446 同款) ──
// A round's tool calls may only be finalized and dispatched when the stream
// ended with a CONFIRMED clean completion reason. Every other reason —
// content_filter, refusal/pause_turn, null, or an unknown string a provider
// invented — means the calls in flight were never confirmed: their arguments
// may be half-written, the model never got to finish, and executing them can
// hit a live tool with truncated parameters. Allowlist, not denylist: a brand
// new stop reason defaults to SAFE (no dispatch) instead of silently
// dispatching unconfirmed calls (the old denylist spelled `length` and
// `content-filter` out by name and let everything else through).
//
// Values are the NORMALIZED stop reasons the adapters emit:
//   end_turn       — OpenAI `stop` / Anthropic `end_turn`
//   tool_use       — OpenAI `tool_calls` / Anthropic `tool_use`
//   stop_sequence  — Anthropic clean stop on a configured sequence
// (`stop` / `tool_calls` raw spellings never reach here: the OpenAI adapter's
// FINISH_REASON_MAP normalizes them before onStreamComplete.)
//
// max_tokens is deliberately NOT finalizable, but the engine still keeps the
// tool_use blocks for it and answers each with a synthetic "truncated"
// result (execution-flow addTruncatedResults) — a shipped, tested design that
// tells the model exactly what happened so it can retry with smaller
// parameters. Every OTHER non-finalizable reason discards the tool_use blocks
// outright (stream-runner): there is no honest partial answer to fuel a
// retry, and leaving phantom calls in the message would only make the next
// request fabricate "interrupted" placeholders for calls nobody ever ran.

const FINALIZABLE_STOP_REASONS = new Set(['end_turn', 'tool_use', 'stop_sequence'])

/** True only for a confirmed clean completion reason (see header). */
export function canFinalizeTools(stopReason: string | null | undefined): boolean {
  return typeof stopReason === 'string' && FINALIZABLE_STOP_REASONS.has(stopReason)
}
