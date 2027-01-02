// ── Project domain types (PLAN-0.4.0 M3, revised: sandbox policy removed) ──
// A project is a container of conversations bound to one fixed workspace
// directory. Invariants:
//   - workspaceDir is chosen explicitly at creation and never changes;
//   - names are unique (trim + case-insensitive; 「默认项目」 is reserved);
//   - colorHue is assigned once at creation and never recomputed, so renaming
//     a project does not move its color.
// The former per-project sandbox policy (fs / network / hard isolation) is
// gone: writes are always jailed to the conversation's resolved workspace,
// and tool approval is a per-conversation choice (`conversations.approval_mode`).

export interface Project {
  id: string
  name: string
  /** Primary workspace directory — a conversation bound to the project defaults
   *  its working directory to this. Additional workspaces ride
   *  `extraWorkspaceDirs` (see `projectWorkspaceDirs` for the ordered full list). */
  workspaceDir: string
  /** Additional workspaces bound to the same project, in display order. The
   *  project's conversations still resolve their active workspace against one
   *  directory at a time (default: primary), while the agent's write jail, the
   *  workbench tree and code search cover EVERY workspace in this list. */
  extraWorkspaceDirs?: string[]
  /** ≤50 字的项目概述。可空：创建时允许留空，编辑时也可清空。落在会话提示词的
   *  `## Project` 小节（leading `<session-context>` message，会话期稳定值，
   *  不进系统提示词）——没有它整个小节就不出现。 */
  overview?: string
  icon?: string
  /** Identity hue (0–360) of the project's color, stored on the row rather than
   *  derived per render: the welcome card's wash and the composer's send button
   *  both read it (`projectStore.projectHue`), and because it is frozen at
   *  creation a rename no longer re-rolls which color the project wears.
   *  Undefined only where there is no row to read it from — the synthesized
   *  default project, and rows read before the startup backfill filled it in;
   *  `projectHue` falls back to hashing the name so those still get a color. */
  colorHue?: number
  /** Manual position from the sidebar's drag-to-reorder (0-based). Undefined
   *  until the first drag — a project created after the last drag has none and
   *  sorts by created_at among the other unordered rows. */
  sortOrder?: number
  createdAt: string
  updatedAt: string
}

/** The synthesized project that owns every pre-0.4.0 conversation. Not stored
 *  in the projects table — its workspace follows the global `workspaceDir`
 *  setting so existing setups keep behaving exactly as before. */
export const DEFAULT_PROJECT_ID = 'default'

/** How the sidebar's 项目 list orders its groups. Persisted globally as
 *  `settings.projectSortMode` — the order is a preference about the user, not
 *  about one view, so it survives restarts like the theme does.
 *  - 'created': newest project first (the historical order).
 *  - 'name': by project name, zh-aware (`localeCompare` — pinyin for Chinese
 *    names, alphabetical for Latin ones).
 *  - 'activity': by the group's newest conversation, an idle project sinking
 *    to the bottom of that ordering.
 *  - 'manual': the drag-to-reorder order (`projects.sort_order`). Dropping a
 *    drag switches to this mode, so the arrangement the user just made is the
 *    one that sticks. */
export type ProjectSortMode = 'created' | 'name' | 'activity' | 'manual'

export interface ProjectCreateInput {
  name: string
  workspaceDir: string
  extraWorkspaceDirs?: string[]
  overview?: string
  icon?: string
}

/** name/icon/overview are editable; workspaceDir is deliberately excluded — it
 *  is fixed at creation, so a patch can never retarget a project's jail root
 *  behind conversations that already resolved (and persisted) the old dir. */
export interface ProjectUpdateInput {
  name?: string
  overview?: string
  icon?: string
  /** Replace the project's additional workspace list. Absent = untouched;
   *  an empty array clears them. The primary `workspaceDir` stays fixed. */
  extraWorkspaceDirs?: string[]
}

/** Cap of the project overview, counted in JS `.length` (one CJK char = 1).
 *  The UI enforces it with `maxLength`; this normalizer is the same rule for
 *  every writer behind it (store create/update, LLM auto-summarize output). */
export const PROJECT_OVERVIEW_MAX_LENGTH = 50

/** One normalization rule for every overview write: trim, cap at 50 chars,
 *  and collapse empties to `undefined` so a cleared field is a cleared field —
 *  not an empty string riding along forever. */
export function normalizeProjectOverview(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, PROJECT_OVERVIEW_MAX_LENGTH)
}

/** The full ordered workspace list of a project: primary first, then the
 *  additional workspaces, de-duplicated. Every consumer that means "all
 *  workspaces of this project" goes through this helper instead of reading
 *  the two fields by hand. */
export function projectWorkspaceDirs(project: Pick<Project, 'workspaceDir' | 'extraWorkspaceDirs'>): string[] {
  const out: string[] = []
  const push = (raw: string | undefined): void => {
    const dir = typeof raw === 'string' ? raw.trim() : ''
    if (!dir || out.includes(dir)) return
    out.push(dir)
  }
  push(project.workspaceDir)
  for (const dir of project.extraWorkspaceDirs ?? []) push(dir)
  return out
}

/** Normalize an extra-workspace list: trim, drop blanks/duplicates and drop
 *  any entry equal to the primary. Shared by store create/update and the
 *  project modal so both sides agree on what a valid list is. */
export function normalizeExtraWorkspaceDirs(primary: string, raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const primaryTrimmed = typeof primary === 'string' ? primary.trim() : ''
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const dir = item.trim()
    if (!dir || dir === primaryTrimmed || out.includes(dir)) continue
    out.push(dir)
  }
  return out
}
