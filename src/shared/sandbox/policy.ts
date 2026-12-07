// ── Approval vocabulary (PLAN-0.4.0) ──
// How much an agent may do unattended is a per-conversation choice
// (`conversations.approval_mode`); the engine's ladder and that column share
// this one vocabulary. The former project sandbox policy (fs/network/hard
// isolation) is gone: file writes are jailed to the conversation's workspace
// — the one exception is the 'no-sandbox' level below, which lifts that jail
// while keeping the deny roots.

export type SandboxApprovalMode = 'auto' | 'always-ask' | 'no-sandbox'

const APPROVAL_MODES: SandboxApprovalMode[] = ['always-ask', 'auto', 'no-sandbox']

/** Coerce an unknown value to an approval mode, or undefined when it isn't one.
 *  Callers layer their own fallback on top (session payloads, the DB column).
 *  The retired 'outside-ask' level lands here too (2026-12-04): rows written
 *  before it was removed read as "never chose" and fall through to the default
 *  — 全部确认, the strict end. Never widen a stored level by guessing. */
export function toSandboxApprovalMode(raw: unknown): SandboxApprovalMode | undefined {
  return typeof raw === 'string' && (APPROVAL_MODES as string[]).includes(raw) ? (raw as SandboxApprovalMode) : undefined
}

/** The level a conversation that never chose one runs at — 全部确认: every write
 *  and every command waits for a click. Reads run unattended at every level.
 *  `webfetch`/`browser` do NOT wait — they ride the trusted system group past
 *  the ladder (see the requiresApproval note below), so network egress runs
 *  unattended here too.
 *
 *  2026-12-04 (user ruling): the middle 'only commands ask' level was removed
 *  and the fallback moved from it to the strict end. A conversation that never
 *  chose (or stored the retired level) therefore starts safe; lowering the
 *  ladder is always an explicit per-conversation choice (自主模式 / 完全访问 are
 *  tinted amber / red in the UI for exactly that reason). */
export const DEFAULT_APPROVAL_MODE: SandboxApprovalMode = 'always-ask'

/** The first candidate that is actually set, most specific first — an explicit
 *  session override beats the conversation's stored choice, which beats
 *  DEFAULT_APPROVAL_MODE. One place so every resolver agrees on the precedence. */
export function pickApprovalMode(...candidates: Array<SandboxApprovalMode | undefined | null>): SandboxApprovalMode {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) return candidate
  }
  return DEFAULT_APPROVAL_MODE
}

/** What an approval mode holds back. 'read' covers everything that only looks
 *  (reads, memory/knowledge/system tools) — never gated at any level. */
export type SandboxToolTier = 'read' | 'write' | 'exec'

/** The approval ladder, as one decision the engine consults per tool:
 *  'always-ask' holds file writes and edits (and, being the superset, exec);
 *  'auto' (自主模式) runs everything; 'no-sandbox' is 'auto' plus one thing
 *  'auto' does not do: it LIFTS the workspace write jail (see
 *  shared/sandbox/path-jail.ts' allowWritesOutsideWorkspace), so
 *  write/edit/copy/move/delete may land anywhere. The deny
 *  roots still apply — ~/.ssh, ~/.aws, ~/.gnupg, ~/.pulsemind and the keychain
 *  stay protected, because those are not "outside the workspace", they are
 *  credentials and the app's own executable surface. The exec command scan
 *  (detectShellFileWrite) also stays: approval releases execution, it does not
 *  legitimize `cat > file`.
 *
 *  (The former 'outside-ask' middle rung — writes automatic, commands held —
 *  was removed 2026-12-04 by user ruling; stored rows fall back to
 *  DEFAULT_APPROVAL_MODE through toSandboxApprovalMode.)
 *
 *  DOCUMENTED EXEMPTION — do not "fix" the inconsistency silently (2026-10-10
 *  audit #2): `webfetch` and `browser` answer 'exec' here yet are NEVER held,
 *  because the engine dispatches them as trusted system groups
 *  (execution-flow's isSystemTool), not through this ladder — a pre-existing
 *  exemption, see tool-tiers.ts' header for the other half of the note.
 *  Network egress therefore runs unattended at every level including
 *  'always-ask'. Tightening that is a product decision, not a drive-by edit.
 *
 *  `allowlisted` short-circuits the ladder (PLAN-coding-contract #5): the
 *  command's stable prefix is in the session's 「本会话总是允许」 set, which the
 *  USER narrowed it with — the session-scoped exception beats the mode, never
 *  the other way around. The session set lives in the main process (not the DB,
 *  so a new session starts clean) and is matched by
 *  shared/sandbox/command-allowlist.ts. */
export function requiresApproval(mode: SandboxApprovalMode, tier: SandboxToolTier, allowlisted?: boolean): boolean {
  if (allowlisted) return false
  switch (mode) {
    case 'auto':
    case 'no-sandbox': return false
    case 'always-ask': return tier !== 'read'
  }
}
