// ── Session file-change ledger (2026-10-28 工作区树会话改动着色) ──
// What the conversation's own tools did to the workspace, kept so the 工作区
// tree can paint the rows: created files one colour, rewritten files another,
// their folders following. Pure and DOM-free — ToolExecutor records into it
// from the main process, the tree reads the derived marks in the renderer, and
// vitest pins both halves without either host.

import type { SessionFileChange, SessionFileChangeKind } from '../agent-protocol'

/** What one write contributed to the file's line count (0.5.3 阶段 C 半刀).
 *  Only callers that can MEASURE the change pass one; see `note`. */
export interface SessionFileChangeDelta {
  added: number
  removed: number
}

/** Persisted wire shape of a whole ledger (2026-12-22): the renderer tree used
 *  to lose every session change mark on restart because the ledger only lived
 *  in the main-hosted engine's memory, while the preview diff survived through
 *  its own on-disk baselines. The main side writes this snapshot per
 *  conversation and hydrates a freshly created engine from it.
 *
 *  v2 (2026-12-27 回合分桶) adds `turnStart` — the entry list as of the last
 *  REAL user turn's start. `hydrate` tolerates v1 files (field absent → the
 *  turn baseline initializes to the restored entries, so 「只看本轮」 shows
 *  nothing until the next turn begins instead of inventing a delta). */
export const SESSION_FILE_CHANGES_SCHEMA_VERSION = 2
export interface SessionFileChangesSnapshot {
  version: number
  entries: SessionFileChange[]
  /** Exact keys marked sticky-uncountable in the ledger (caller spelling). */
  uncountable: string[]
  /** Normalized path → unified-diff segments, in touch order. */
  segments: Array<[string, string[]]>
  /** Entries as of the last real user turn's start (v2). The 「只看本轮」
   *  delta is `entries − turnStart`; absent (v1) = initialize to `entries`. */
  turnStart?: SessionFileChange[]
}

/**
 * Path → kind at FIRST touch, plus a running line delta when the write shape
 * made it measurable.
 *
 * `kind` keeps the 2026-10-28 semantics exactly: fixed at the first touch, a
 * later touch never revises it, and a touch that moves NOTHING (known path, no
 * delta) stays silent. What the counts add is a second, independent axis: a
 * known path touched again with a delta accumulates, and `onChange` fires
 * because the header the consumer draws actually moved.
 *
 * **Unknown is sticky, on purpose.** One uncountable write — a whole-file
 * overwrite (the old bytes were never read), an office export, a script-side
 * write — and the file can never again report an exact total: a later edit's
 * delta is real but PARTIAL, and adding it to a fresh 0 would print a precise
 * number that is a lie. So the counts are dropped and the path is remembered as
 * uncountable; the panel reports those files separately instead of summing
 * them in. `clear` is the conversation reset's hook and the only way an entry
 * leaves (it resets this set too).
 */
export class SessionFileLedger {
  private readonly entries = new Map<string, SessionFileChange>()
  /** Paths whose line counts cannot be trusted again — see "unknown is sticky". */
  private readonly uncountable = new Set<string>()
  /** Per-file unified-diff segments (0.5.3 阶段 C 另一半): recorded only when
   *  the caller passes a diff text — exactly the shapes that can also count
   *  (patch both forms, edit old/new, write fresh/append). Engine memory only:
   *  list() and the `file_changes` event / snapshot stay counts-only
   *  (SessionFileChange's protocol ruling), so the 改动 tree pulls ONE file's
   *  diff on demand via engineCall `getFileDiff`. Keys are normalizeChangePath
   *  spellings — the tree's row keys — while entries keep the caller's. */
  private readonly segments = new Map<string, string[]>()
  /** Entries as of the last real user turn's start (2026-12-27 回合分桶).
   *  Marked by the ROOT engine's prepareTurn only — sub-engines share this
   *  instance and their own turns are not the user's turns. Null until the
   *  first mark (fresh engine) / initialized to the restored entries by
   *  hydrate (restart). The 「只看本轮」 delta derives from it. */
  private turnStartEntries: SessionFileChange[] | null = null
  /** Fires after the ledger ACTUALLY changed, with the full list (small, and
   *  the consumer wants the set). Owned by the engine that hosts the session;
   *  sub-engines share the instance and never set their own. */
  onChange?: (changes: SessionFileChange[]) => void

  note(path: string, kind: SessionFileChangeKind, delta?: SessionFileChangeDelta, diff?: string): boolean {
    if (!path) return false
    const prev = this.entries.get(path)
    if (!prev) {
      if (delta) {
        this.entries.set(path, { path, kind, added: delta.added, removed: delta.removed })
        this.pushSegment(path, diff)
      } else {
        this.entries.set(path, { path, kind })
        this.uncountable.add(path)
      }
      this.onChange?.(this.list())
      return true
    }
    if (this.uncountable.has(path)) return false
    if (!delta) {
      // First uncountable write on a counted file: the running total stops
      // describing the file, so it goes away rather than lying. Reaching here
      // with no counts is impossible — a path that never had a delta went into
      // `uncountable` at birth and returned above — so there is always
      // something to drop.
      this.uncountable.add(path)
      this.entries.set(path, { path: prev.path, kind: prev.kind })
      this.onChange?.(this.list())
      return true
    }
    this.entries.set(path, {
      path: prev.path,
      kind: prev.kind,
      added: (prev.added ?? 0) + delta.added,
      removed: (prev.removed ?? 0) + delta.removed,
    })
    this.pushSegment(path, diff)
    this.onChange?.(this.list())
    return true
  }

  /** The file's session diff: every recorded segment joined in touch order,
   *  null when nothing was recorded (uncountable shapes, unknown path). These
   *  are true statements about text the session wrote — NOT a git view — so
   *  they survive hand-edits and non-repo workspaces; a later uncountable
   *  write leaves old segments in place (its counts going unknown just hides
   *  the row's diff button). */
  diffFor(path: string): string | null {
    const segs = this.segments.get(normalizeChangePath(path))
    return segs && segs.length > 0 ? segs.join('\n') : null
  }

  private pushSegment(path: string, diff?: string): void {
    if (!diff) return
    const key = normalizeChangePath(path)
    const segs = this.segments.get(key)
    if (segs) segs.push(diff)
    else this.segments.set(key, [diff])
  }

  list(): SessionFileChange[] {
    return [...this.entries.values()]
  }

  /** Open a new review round: snapshot the current entries as this turn's
   *  baseline and return the copy. Called by the ROOT engine's prepareTurn
   *  (see the field comment for why sub-engines must not call it). */
  markTurnStart(): SessionFileChange[] {
    this.turnStartEntries = this.list()
    return this.turnStartEntries
  }

  /** The last turn-start baseline (or the restored/current entries when no
   *  mark has happened yet — the 「只看本轮」 delta is then honestly empty). */
  turnStart(): SessionFileChange[] {
    return this.turnStartEntries ?? this.list()
  }

  /** Deep copy of the whole ledger (entries + sticky set + diff segments) for
   *  restart persistence. `list()` stays counts-only by protocol ruling. */
  snapshot(): SessionFileChangesSnapshot {
    return {
      version: SESSION_FILE_CHANGES_SCHEMA_VERSION,
      entries: [...this.entries.values()].map((e) => ({ ...e })),
      uncountable: [...this.uncountable],
      segments: [...this.segments.entries()].map(([key, segs]) => [key, [...segs]]),
      turnStart: this.turnStart(),
    }
  }

  /** Replace the ledger with a persisted snapshot (restart hydration). Silent:
   *  no onChange — this is restoring state, not a new mutation. Defensive
   *  against malformed disk data so one corrupt file cannot break session
   *  creation. */
  hydrate(snapshot: SessionFileChangesSnapshot | null | undefined): void {
    this.entries.clear()
    this.uncountable.clear()
    this.segments.clear()
    this.turnStartEntries = null
    if (!snapshot) return
    const restored: SessionFileChange[] = []
    for (const raw of Array.isArray(snapshot.entries) ? snapshot.entries : []) {
      if (!raw || typeof raw.path !== 'string' || raw.path === '') continue
      if (raw.kind !== 'created' && raw.kind !== 'modified') continue
      const entry: SessionFileChange = { path: raw.path, kind: raw.kind }
      if (
        typeof raw.added === 'number' && Number.isFinite(raw.added) &&
        typeof raw.removed === 'number' && Number.isFinite(raw.removed)
      ) {
        entry.added = raw.added
        entry.removed = raw.removed
      }
      this.entries.set(raw.path, entry)
      restored.push(entry)
    }
    // v2 snapshots carry the turn baseline; a v1 file (or a malformed one)
    // initializes it to the restored entries — 「只看本轮」then shows nothing
    // until the next real turn starts, instead of inventing a whole-session
    // delta on restart.
    if (Array.isArray(snapshot.turnStart)) {
      const clean: SessionFileChange[] = []
      for (const raw of snapshot.turnStart) {
        if (!raw || typeof raw.path !== 'string' || raw.path === '') continue
        if (raw.kind !== 'created' && raw.kind !== 'modified') continue
        const entry: SessionFileChange = { path: raw.path, kind: raw.kind }
        if (
          typeof raw.added === 'number' && Number.isFinite(raw.added) &&
          typeof raw.removed === 'number' && Number.isFinite(raw.removed)
        ) {
          entry.added = raw.added
          entry.removed = raw.removed
        }
        clean.push(entry)
      }
      this.turnStartEntries = clean
    } else {
      this.turnStartEntries = restored
    }
    for (const path of Array.isArray(snapshot.uncountable) ? snapshot.uncountable : []) {
      if (typeof path === 'string' && path !== '') this.uncountable.add(path)
    }
    for (const pair of Array.isArray(snapshot.segments) ? snapshot.segments : []) {
      if (!Array.isArray(pair) || pair.length !== 2) continue
      const [rawKey, segs] = pair
      if (typeof rawKey !== 'string' || rawKey === '' || !Array.isArray(segs)) continue
      const clean = segs.filter((seg): seg is string => typeof seg === 'string')
      if (clean.length === 0) continue
      this.segments.set(normalizeChangePath(rawKey), clean)
    }
  }

  get size(): number {
    return this.entries.size
  }

  clear(): void {
    this.segments.clear()
    this.turnStartEntries = null
    if (this.entries.size === 0) return
    this.entries.clear()
    this.uncountable.clear()
    this.onChange?.([])
  }
}

/** Index of the last path separator — both spellings, since main's path.join
 *  builds the tree's keys with the OS separator while a relative tool path can
 *  bring the other one along (resolveToolFilePath joins with the workspace's
 *  separator and leaves the model's own segments alone). */
function lastSep(p: string): number {
  return Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
}

/** `.`/`..` segments and doubled separators folded away, separators kept as
 *  written — the tree's keys come from path.join, which normalizes exactly
 *  this much, so a ledger entry spelled `<ws>/./a//b.md` must still land on
 *  the row `<ws>/a/b.md`. */
export function normalizeChangePath(p: string): string {
  const sep = p.includes('\\') && !p.includes('/') ? '\\' : '/'
  const absolute = p.startsWith('/') || p.startsWith('\\')
  const out: string[] = []
  for (const seg of p.split(/[/\\]/)) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (!absolute) out.push('..')
      continue
    }
    out.push(seg)
  }
  return (absolute ? sep : '') + out.join(sep)
}

/**
 * The tree's paint map: every changed path under `workspaceDir` → its kind,
 * plus every folder strictly between the root and a changed file → the kind
 * of its subtree. A folder with only created files inside is `created` (a new
 * folder reads as new), one with any rewritten file is `modified` — the
 * VS Code decoration rule. Entries outside the workspace are not the tree's
 * to paint and are skipped; the root itself is never marked (it has no row).
 */
export function fileChangeMarks(
  changes: readonly SessionFileChange[],
  workspaceDir: string | null | undefined,
): Map<string, SessionFileChangeKind> {
  const marks = new Map<string, SessionFileChangeKind>()
  if (!workspaceDir || changes.length === 0) return marks
  const root = normalizeChangePath(workspaceDir)
  for (const change of changes) {
    const path = normalizeChangePath(change.path)
    if (!path.startsWith(`${root}/`) && !path.startsWith(`${root}\\`)) continue
    marks.set(path, change.kind)
    for (let dir = path.slice(0, lastSep(path)); dir.length > root.length; dir = dir.slice(0, lastSep(dir))) {
      const prev = marks.get(dir)
      if (prev === 'modified') continue
      if (prev === undefined || change.kind === 'modified') marks.set(dir, change.kind)
    }
  }
  return marks
}

/**
 * The 「只看本会话改动」 filter's synthetic tree (PLAN-ide-linkage 刀二, 2026-10-30).
 * Built from the ledger ALONE, deliberately not from the live tree: the tree is
 * lazy, so after a restart or tab switch a changed file's ancestors may not be
 * listed at all — a filter over loaded levels would silently miss them. The
 * synthetic tree is self-contained at any moment and its paths are real, so the
 * rows keep every live-tree affordance (selection, click to preview, hover
 * actions, the marks' ink — the keys here are the same normalizeChangePath
 * spellings the paint map uses).
 *
 * Directories sort before files, each alphabetically; a directory's kind
 * follows the paint map's subtree rule (any modified inside → modified, else
 * created); entries outside the workspace are not the tree's to show. All
 * directory paths come back in `expanded` — the view opens fully, it is by
 * definition small.
 */
export interface ChangedFileNode {
  name: string
  /** Normalized absolute path — row key, marks key, openFile argument. */
  path: string
  kind: SessionFileChangeKind
  children?: ChangedFileNode[]
}

/** 「只看本会话改动」顶部那条汇总的派生值（0.5.3 阶段 C 半刀）：工作区内的
 *  文件数、可计文件的 +/- 合计、以及计不了行数的文件数（整文件覆盖、文档
 *  导出、脚本写入）。**只算工作区内**——与 fileChangeMarks / 改动树同一过滤
 *  规则，否则合计里会混进树上看不见的路径。
 *  两个口径分开报：`unknown > 0` 时合计只是「已知部分」，面板必须标出来，
 *  不能让它读成全部。 */
export interface SessionChangeTotals {
  files: number
  added: number
  removed: number
  /** 有行数数字的文件数。 */
  counted: number
  /** 计不了行数的文件数。 */
  unknown: number
}

export function sessionChangeTotals(
  changes: readonly SessionFileChange[],
  workspaceDir: string | null | undefined,
): SessionChangeTotals {
  const totals: SessionChangeTotals = { files: 0, added: 0, removed: 0, counted: 0, unknown: 0 }
  if (!workspaceDir || changes.length === 0) return totals
  const root = normalizeChangePath(workspaceDir)
  for (const change of changes) {
    const path = normalizeChangePath(change.path)
    if (!path.startsWith(`${root}/`) && !path.startsWith(`${root}\\`)) continue
    totals.files++
    if (change.added === undefined && change.removed === undefined) {
      totals.unknown++
      continue
    }
    totals.counted++
    totals.added += change.added ?? 0
    totals.removed += change.removed ?? 0
  }
  return totals
}

export function buildChangedFilesTree(
  changes: readonly SessionFileChange[],
  workspaceDir: string | null | undefined,
): { nodes: ChangedFileNode[]; expanded: string[] } {
  if (!workspaceDir || changes.length === 0) return { nodes: [], expanded: [] }
  const root = normalizeChangePath(workspaceDir)
  interface Dir {
    path: string
    dirs: Map<string, Dir>
    files: ChangedFileNode[]
    kinds: Set<SessionFileChangeKind>
  }
  const top: Dir = { path: root, dirs: new Map(), files: [], kinds: new Set() }
  for (const change of changes) {
    const path = normalizeChangePath(change.path)
    if (!path.startsWith(`${root}/`) && !path.startsWith(`${root}\\`)) continue
    const sep = path.charAt(root.length)
    const segs = path.slice(root.length + 1).split(/[/\\]/)
    let dir = top
    for (let i = 0; i < segs.length - 1; i++) {
      let child = dir.dirs.get(segs[i])
      if (!child) {
        child = { path: `${dir.path}${sep}${segs[i]}`, dirs: new Map(), files: [], kinds: new Set() }
        dir.dirs.set(segs[i], child)
      }
      child.kinds.add(change.kind)
      dir = child
    }
    const name = segs[segs.length - 1]
    // Ledger keys are unique; the guard only keeps a malformed duplicate from
    // producing two rows with one antd key.
    if (!dir.files.some((f) => f.path === path)) dir.files.push({ name, path, kind: change.kind })
  }
  const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
  const expanded: string[] = []
  const convert = (dir: Dir): ChangedFileNode[] => {
    const nodes: ChangedFileNode[] = []
    for (const name of [...dir.dirs.keys()].sort(byName)) {
      const child = dir.dirs.get(name)!
      expanded.push(child.path)
      nodes.push({
        name,
        path: child.path,
        kind: child.kinds.has('modified') ? 'modified' : 'created',
        children: convert(child),
      })
    }
    for (const file of [...dir.files].sort((a, b) => byName(a.name, b.name))) nodes.push(file)
    return nodes
  }
  return { nodes: convert(top), expanded }
}

/**
 * 「只看本轮」的派生（2026-12-27 回合分桶）：`entries − turnStart`。每个路径
 * 的 ± 取当前累计减回合起点累计——与台账同一条「可计形态的逐次求和」口径；
 * 起点里没有的路径 = 本轮新出现（kind 原样保留）；起点有而当前计数消失 =
 * 本轮发生了不可计写（整文件覆盖/导出/脚本），行保留但如实不带数字。
 *
 * turnStart 缺席（引擎未打标 / 无活跃会话）返回空——宁可让「本轮」视图空着，
 * 也不把整个会话的累计谎报成本轮。
 */
export function turnChangeDelta(
  current: readonly SessionFileChange[],
  turnStart: readonly SessionFileChange[] | null | undefined,
): SessionFileChange[] {
  if (!turnStart) return []
  const base = new Map(turnStart.map((c) => [c.path, c]))
  const out: SessionFileChange[] = []
  for (const cur of current) {
    const start = base.get(cur.path)
    if (!start) {
      out.push({ ...cur })
      continue
    }
    if (cur.added === undefined || cur.removed === undefined || start.added === undefined || start.removed === undefined) {
      // 计数丢了 = 本轮落了一次不可计写（粘性语义把它从可计打成不可计）。
      if (start.added !== undefined && start.removed !== undefined) out.push({ path: cur.path, kind: 'modified' })
      continue
    }
    const added = cur.added - start.added
    const removed = cur.removed - start.removed
    if (added === 0 && removed === 0) continue
    out.push({ path: cur.path, kind: 'modified', added, removed })
  }
  return out
}
