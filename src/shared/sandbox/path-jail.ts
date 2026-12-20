// ── Path jail (PLAN-0.4.0 M3.4) ──
// Pure decision function for every file path an agent session touches.
// No IO, no Electron — the caller (main-process services) resolves symlinks
// and supplies the deny-root list; this module only decides.
//
// MAIN-PROCESS ONLY despite living in shared/: it imports `node:path` and
// reads `process.platform`, neither of which exists in the sandboxed
// renderer. If renderer-side reuse is ever needed, this file must be
// rewritten self-contained (pure string path logic) — and re-tested, since
// these are security decisions. Renderer path filtering goes through
// main's file-ops instead.
//
// Semantics:
//   read   — allowed everywhere except DENY_ROOTS (agent may look around, not
//            into secrets or PulseMind's own data)
//   write  — additionally jailed to workspaceDir
//   extraWritableRoots — roots OUTSIDE the workspace that are writable anyway
//   extraReadableRoots — roots OUTSIDE the workspace that are READABLE anyway
//     (bypass deny, do NOT join the write jail): knowledge/ 是导入产物、agent 只读
//     （PLAN-capability-followups E8；write 仍走 workspace+extraWritable 白名单被拒）。
//            (2026-09-27: ~/.pulsemind/skills — the agent's sanctioned edit
//            surface for skill files; everything else under ~/.pulsemind —
//            settings, db, memory, logs, mcp, experiences — stays denied).
//            Targets inside one are exempt from the deny roots AND from the
//            workspace jail, reads and writes alike.
//   baseline (no workspaceDir) — deny-roots only; user-initiated renderer
//            utilities (knowledge import) run this way and must keep
//            writing into ~/.pulsemind, so the baseline list excludes it

import { isAbsolute, resolve, sep } from 'node:path'
import { normalizePathInput } from '../path-input'

export type PathOperation = 'read' | 'write'

export type PathDecision = {
  ok: true
  resolved: string
} | {
  ok: false
  /** English, agent-facing — this lands in a tool result verbatim. */
  reason: string
  resolved: string
}

export interface GuardPathInput {
  target: string
  operation: PathOperation
  denyRoots: string[]
  /** Present only for agent sessions. Absent = baseline (deny-roots only). */
  workspaceDir?: string
  /** Canonical spelling of `workspaceDir` when the caller resolved it.
   *  `realTarget` is always canonical, so judging it against a lexical
   *  workspace root would deny EVERY op inside a workspace whose ancestors
   *  include a symlink (`/tmp` → `/private/tmp`, a symlinked home). Each
   *  comparison runs in its own coordinate system: lexical against lexical,
   *  real against real. */
  workspaceReal?: string | null
  /** Realpath-resolved target when the caller could resolve it (symlinks,
   *  `/tmp` → `/private/tmp`). Checked in addition to the lexical resolution. */
  realTarget?: string | null
  /** Writable roots outside the workspace. A target inside one is exempt from
   *  the deny roots and from the workspace write jail — the agent's sanctioned
   *  edit surface for app-owned directories the model must be able to modify
   *  (skills). Two coordinates per root, same discipline as the workspace:
   *  both the lexical and the realpath spelling must sit inside, so a symlink
   *  that leads out does not count. */
  extraWritableRoots?: WritableRoot[]
  extraReadableRoots?: WritableRoot[]
  /** Lift the workspace write jail ('no-sandbox' approval level). Writes may
   *  land anywhere EXCEPT the deny roots — relative paths still resolve
   *  against the workspace, so a bare name keeps its old meaning. Reads are
   *  unaffected either way. */
  allowWritesOutsideWorkspace?: boolean
}

/** A writable root outside the session workspace. `dir` is the lexical
 *  spelling; `real` its realpath when the caller resolved it (null when the
 *  root does not exist yet — the lexical judgment then stands alone, mirroring
 *  how `workspaceReal` may be null). */
export interface WritableRoot {
  dir: string
  real?: string | null
}

export function buildDenyRoots(home: string, platform: string): string[] {
  const roots = [
    `${home}/.ssh`,
    `${home}/.aws`,
    `${home}/.gnupg`,
    `${home}/.pulsemind`,
  ]
  if (platform === 'darwin') roots.push(`${home}/Library/Keychains`)
  return roots
}

/** Deny roots for callers WITHOUT a session (user-initiated utilities).
 *  Everything the app itself must write into stays writable. */
export function buildBaselineDenyRoots(home: string, platform: string): string[] {
  const roots = [
    `${home}/.ssh`,
    `${home}/.aws`,
    `${home}/.gnupg`,
    // The app's own executable/config surface (full_20261011 M8-F2): a
    // renderer-side UTIL write used to reach these — hooks/*.js is require()d
    // inside the main process (at startup and per LLM request), and
    // settings.json / mcp-servers.json carry credentials and spawn commands.
    // One renderer write = arbitrary code in the NEXT main process. The
    // agent-side session jail denies all of ~/.pulsemind already; these four
    // close the renderer-utility door. The app's other data surfaces
    // (knowledge/, tmp/, workspace/, canvas/, db backups) stay writable.
    `${home}/.pulsemind/hooks`,
    `${home}/.pulsemind/settings.json`,
    `${home}/.pulsemind/mcp/mcp-servers.json`,
    `${home}/.pulsemind/db`,
  ]
  if (platform === 'darwin') roots.push(`${home}/Library/Keychains`)
  return roots
}

function normalize(p: string): string {
  const r = resolve(p)
  // macOS/Windows are case-insensitive filesystems.
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r
}

/** True when `target` is `root` itself or lives underneath it (case-folded on
 *  darwin/win32). Shared by the guard and by the terminal's cwd materialization. */
export function isSubpath(root: string, target: string): boolean {
  const r = normalize(root)
  const t = normalize(target)
  if (r === t) return true
  const prefixed = r.endsWith(sep) ? r : r + sep
  return t.startsWith(prefixed)
}

/** Resolve `target` the way the agent means it: relative paths hang off the
 *  workspace. Without a workspace, absolute targets stand alone.
 *
 *  A `file:` / `local-file:` URI is an ABSOLUTE path, not a relative name —
 *  without this strip the join below produces `<workspace>/file:/home/…`,
 *  a spelling that cannot exist (2026-11-10 UOS attachment ENOENT). The
 *  grammar lives in shared/path-input so the guard and file-ops' own
 *  resolution agree; `~` is expanded before this point (sandbox/guard). */
export function resolveTarget(workspaceDir: string | undefined, target: string): string {
  const input = normalizePathInput(target)
  if (isAbsolute(input)) return resolve(input)
  if (workspaceDir) return resolve(workspaceDir, input)
  return resolve(input)
}

/** The one carve-out from a deny root: the session workspace lives INSIDE that
 *  root (the default workspace sits under ~/.pulsemind). It must be strictly
 *  nested in the lexical coordinate — a workspace at $HOME is an ANCESTOR of
 *  ~/.ssh / ~/.pulsemind and must never throw those open merely because every
 *  target under $HOME is "in workspace". (Realpath escape is already blocked
 *  by `inWorkspace`'s two-coordinate membership.) */
function workspaceCarvesRoot(workspaceDir: string | undefined, root: string): boolean {
  if (!workspaceDir) return false
  if (normalize(workspaceDir) === normalize(root)) return false
  return isSubpath(root, workspaceDir)
}

export function guardPath(input: GuardPathInput): PathDecision {
  const resolved = resolveTarget(input.workspaceDir, input.target)

  // The session's own workspace is exempt from deny roots it is nested under
  // (default workspace lives under the protected ~/.pulsemind root — PLAN-0.4.0
  // M8.1); a workspace that merely CONTAINS a deny root does not exempt it.
  // Writes stay jailed to the workspace below. The exemption needs BOTH the
  // lexical target and the realpath (when known) inside the workspace — a
  // symlink that leads out does not count, keeping deny roots effective for
  // link escapes.
  const lexicalInside = !!input.workspaceDir && isSubpath(input.workspaceDir, resolved)
  const realInside = input.workspaceDir && input.realTarget != null
    ? isSubpath(input.workspaceReal ?? input.workspaceDir, input.realTarget)
    : null
  const inWorkspace = lexicalInside && realInside !== false

  // The same two-coordinate membership for the extra writable roots
  // (~/.pulsemind/skills): lexical AND realpath must both sit inside, or the
  // root grants nothing — a symlink inside skills pointing at ~/.ssh is judged
  // by where it lands, not by where it is spelled.
  const inExtraRoot = (root: WritableRoot): boolean => {
    const lexical = isSubpath(root.dir, resolved)
    const real = input.realTarget != null ? isSubpath(root.real ?? root.dir, input.realTarget) : null
    return lexical && real !== false
  }
  const inExtra = (input.extraWritableRoots ?? []).some(inExtraRoot)
  // Read-exempt roots share the two-coordinate membership (lexical AND realpath)
  // but only lift the DENY — they never join the write jail below.
  const inReadable = (input.extraReadableRoots ?? []).some(inExtraRoot)

  const hitsDenyRoot = (root: string): boolean =>
    isSubpath(root, resolved) || (input.realTarget ? isSubpath(root, input.realTarget) : false)
  const blockedByDenyRoot = input.denyRoots.some(
    (root) => hitsDenyRoot(root) && !(inWorkspace && workspaceCarvesRoot(input.workspaceDir, root)),
  )
  if (!inExtra && !inReadable && blockedByDenyRoot) {
    return { ok: false, resolved, reason: `Path is protected: ${resolved}` }
  }

  if (!input.workspaceDir) {
    // Baseline: user-initiated, no agent jail beyond deny roots.
    return { ok: true, resolved }
  }

  if (input.operation === 'read') return { ok: true, resolved }

  // The deny-root check above already ran, so lifting the jail here means
  // "write anywhere a secret/config root is not". No extra membership math:
  // the workspace and the sanctioned roots are simply no longer required.
  if (input.allowWritesOutsideWorkspace) return { ok: true, resolved }

  // Writes are jailed to the workspace plus any extra writable roots. Both
  // spellings of every root are writable: `realTarget` judges against the
  // canonical spelling (the default — a link inside the workspace pointing
  // outside must not pass), while a caller with no `realTarget` resolves
  // lexically and judges lexically.
  const writableRoots: string[] = [input.workspaceDir]
  if (input.workspaceReal) writableRoots.push(input.workspaceReal)
  for (const root of input.extraWritableRoots ?? []) {
    writableRoots.push(root.dir)
    if (root.real) writableRoots.push(root.real)
  }
  const judgeTarget = input.realTarget ?? resolved
  const inside = writableRoots.some((root) => isSubpath(root, judgeTarget))
  if (!inside) {
    return {
      ok: false,
      resolved,
      reason: `Write blocked by sandbox: ${resolved} is outside the workspace (${input.workspaceDir})`,
    }
  }
  return { ok: true, resolved }
}
