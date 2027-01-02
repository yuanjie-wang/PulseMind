/**
 * The deliverables summary (PLAN-deliverables): what files a turn actually
 * delivered, derived as a PURE function of the mirror's messages. Same
 * position in the codebase as `tool-summary.ts` — no React, no IPC — so the
 * card, the hook that aggregates sub-conversations, and the tests all read the
 * one derivation.
 *
 * The completion criterion is the load-bearing part: a write/edit counts as
 * delivered only when a `tool_result` block pairs with the `tool_use` id AND
 * that result is not an error. NEVER `block.status` — the sanitizer strips
 * status before persistence (`utils/message-utils.ts`), so a derivation keyed
 * on status works live and dies after a restart. Pairing is the one truth both
 * the live mirror and the hydrated DB rows share.
 */

import type { AgentMessage, ToolResultBlock, ToolUseBlock } from '../../types/agent'
import type { Segment } from './message-segments'
import { resolvePreviewPath } from '../../../../shared/preview/file-kind'
import { normalizeChangePath } from '../../../../shared/agent-session/file-changes'
import { buildEditDiffModel, countChangedLines } from '../../../../shared/tool-display/edit-diff'

/** Tools whose success writes/edits a file at an input path we can name.
 *  Deliberately NOT `exec` — shell redirections and scripts leave no
 *  recoverable target path, and a summary that guesses lies. When
 *  PLAN-office-export's office_export lands, it joins here (one line).
 *  docx_edit/xlsx_edit/pptx_edit are the RETIRED office tool names — they
 *  stay because persisted transcripts carry them forever and hydration must
 *  keep counting; office_edit is their merged successor (2026-10-04). */
export const FILE_WRITER_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'docx_edit',
  'xlsx_edit',
  'pptx_edit',
  'office_edit',
  'office_export',
  'export_document', // retired name — hydrated transcripts
])

/** One completed operation on a file. `ok` is true by construction — failed
 *  ops never enter the list (is_error exclusion) — kept so the shape states
 *  the contract the collection enforces. `input` is a REFERENCE to the
 *  tool_use's own input object (no copy): the ± derivation (`opLineDelta`)
 *  lazily diffs it, and the WeakMap cache keys on this identity — the mirror
 *  reuses the block objects across derivations, so one diff per call per
 *  session, not per render. Export ops carry none; script ops carry only a
 *  `delta` parsed from newer `Writes` manifests (old transcripts stay
 *  unknowable — the ledger treats them as uncountable for the same reason).
 *
 *  `createdLines` — minted at derivation time for a non-append write the
 *  transcript PROVES is a creation: no successful read of the path ever
 *  preceded it, and the read-before-write gate makes a successful overwrite
 *  impossible without one (conv_20261227214847: the card used to report
 *  「另 1 个未计行数」 for a brand-new hello.js while the ledger counted it
 *  precisely — the renderer was MORE conservative than the ledger for no
 *  reason). +N for a create is exact and the ledger counts it too. */
export interface DeliverableOp {
  tool: string
  at: string
  ok: boolean
  input?: Record<string, unknown>
  createdLines?: number
  /** Script ops only: the ± carried by a newer `Writes` manifest line (the
   *  facade measured the write/edit). Absent on older transcripts or
   *  uncountable script shapes (whole-file overwrite) → sticky unknown. */
  delta?: DeliverableLineDelta
}

/** What the row's FIRST op of this turn did to the file — the badge word.
 *  `created` = non-append write with no successful read of the path before it
 *  (the read-before-write gate makes this exact for engine writes: an
 *  overwrite cannot succeed unless the model read the file first). `written` =
 *  non-append write on a previously-read path (重写; deletions unknowable).
 *  `docEdited` = an office_edit-family call (in-place document edit — not a
 *  rewrite, but still no line counts). `appended` / `exported` / `script`
 *  likewise carry no − number. An edit-only row has no shape — its ± badge IS
 *  the story. */
export type DeliverableShape = 'created' | 'appended' | 'written' | 'docEdited' | 'exported' | 'script'

export interface DeliverableRow {
  /** The path as the model named it, canonicalized: a workspace-relative
   *  input resolves against `opts.workspaceDir` when the caller knows it, so
   *  one file written as 「导出时的绝对路径」+「编辑时的相对路径」 is ONE row
   *  (conv_20260925211304: the same docx showed twice). Unknown workspace →
   *  the raw string, exactly as before. */
  path: string
  ops: DeliverableOp[]
  lastAt: string
  /** Conversations whose calls landed on this path, main session first.
   *  Empty = this session wrote it (no attribution shown). */
  fromConvIds: string[]
  /** This turn's first-op shape badge (see DeliverableShape). Absent for
   *  edit-only rows and when the caller did not supply conversation-wide
   *  read facts (standalone child derivations compute their own). */
  shape?: DeliverableShape
}

export interface Deliverable {
  rows: DeliverableRow[]
  /** Child conversations that produced rows (main session is implicit and
   *  never listed). Titles are attached by the aggregating hook. */
  sources: Array<{ convId: string; title?: string }>
}

/** The engine's own line-count rule (tool-executors `countTextLines`): a
 *  trailing newline does not open a new line. Kept in lockstep so the card's
 *  ± for a write equals what the ledger recorded for the same call. */
function countContentLines(text: string): number {
  if (text === '') return 0
  const n = text.split('\n').length
  return text.endsWith('\n') ? n - 1 : n
}

export interface DeliverableLineDelta {
  added: number
  removed: number
}

/** Per-op ± cache keyed on the tool_use input object identity (see
 *  DeliverableOp.input). Value null = this op's line count is unknowable. */
const opDeltaCache = new WeakMap<object, DeliverableLineDelta | null>()

/** One op's line delta, by the ledger's own counting semantics: write append
 *  = all-add; edit (old_str/new_str, or a LEGACY diff input) = unified diff
 *  counts via the card's own model builder; script ops use the manifest's
 *  carried delta when present; everything else — non-append whole-file
 *  writes, office edits/exports, delta-less script writes — is uncountable
 *  (payloads.ts SessionFileChange's ruling: a fabricated +N is worse than
 *  saying nothing). */
export function opLineDelta(op: DeliverableOp): DeliverableLineDelta | null {
  if (op.tool === 'script') return op.delta ?? null
  const input = op.input
  if (!input) return null
  const cached = opDeltaCache.get(input)
  if (cached !== undefined) return cached
  let delta: DeliverableLineDelta | null = null
  if (op.tool === 'write') {
    if (input.append === true) delta = { added: countContentLines(String(input.content ?? '')), removed: 0 }
    // 整文件写：仅当派生层证明了「新建」（createdLines 在场，见 DeliverableOp）
    // 才计 +N——与台账对 create 的计数一致；真覆盖（此前有过成功 read）依旧
    // 不可计，旧行数无处可查。
    else if (typeof op.createdLines === 'number') delta = { added: op.createdLines, removed: 0 }
  } else if (op.tool === 'edit') {
    const model = buildEditDiffModel(input as { file_path?: unknown; diff?: unknown; old_str?: unknown; new_str?: unknown })
    delta = model.error ? null : countChangedLines(model.lines)
  }
  opDeltaCache.set(input, delta)
  return delta
}

/** One row's turn total: the ops' deltas summed IN THE LEDGER'S OWN ORDER.
 *  Null when ANY op is uncountable — the sticky rule (one unknowable write
 *  poisons the row's total, payloads.ts SessionFileChange) so the card and
 *  the tree never disagree about the same file. */
export function rowLineDelta(row: DeliverableRow): DeliverableLineDelta | null {
  let added = 0
  let removed = 0
  for (const op of row.ops) {
    const delta = opLineDelta(op)
    if (!delta) return null
    added += delta.added
    removed += delta.removed
  }
  return { added, removed }
}

export interface ReadEvidence {
  /** Normalized path → EARLIEST successful read's result time. Positional:
   *  a read that lands after a write must not retroactively turn that write
   *  into a 「重写」 (create in turn 1, read + rewrite in turn 3 keeps turn 1's
   *  row 新建/+N). */
  firstReadAt: Map<string, string>
}

/** Earliest successful `read` per path across the transcript — the
 *  `created` vs `written` shape evidence AND the create-write counting
 *  evidence (see DeliverableOp.createdLines). */
function firstSuccessfulReadAt(messages: AgentMessage[]): ReadEvidence {
  const firstReadAt = new Map<string, string>()
  const resultMap = new Map<string, ToolResultBlock>()
  for (const message of messages) {
    for (const block of message.contentBlocks ?? []) {
      if (block.type === 'tool_result') resultMap.set(block.tool_use_id, block)
    }
  }
  for (const message of messages) {
    for (const block of message.contentBlocks ?? []) {
      if (block.type !== 'tool_use') continue
      const use = block as ToolUseBlock
      if (use.name !== 'read') continue
      const paired = resultMap.get(use.id)
      if (!paired || paired.is_error) continue
      const filePath = typeof use.input?.file_path === 'string' ? use.input.file_path.trim() : ''
      if (!filePath) continue
      const key = normalizeChangePath(filePath)
      const prev = firstReadAt.get(key)
      if (prev === undefined || message.createdAt < prev) firstReadAt.set(key, message.createdAt)
    }
  }
  return { firstReadAt }
}

function extractFilePath(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const filePath = (input as Record<string, unknown>).file_path
  return typeof filePath === 'string' && filePath.trim() !== '' ? filePath : null
}

/** export_document's REAL output path rides the tool result text
 *  (`Exported <path> (N KB)` — the executor's summary). file_path is optional
 *  for the tool (a default name is minted), and a collision silently gains a
 *  `-2` suffix — in both cases the input string names a file that does not
 *  exist, so the result, not the input, is what a clickable row must carry
 *  (M18). */
function extractExportedPath(result: ToolResultBlock): string | null {
  const content = Array.isArray(result.content)
    ? result.content.map((c) => (typeof c === 'string' ? c : '')).join('\n')
    : typeof result.content === 'string'
      ? result.content
      : ''
  const m = /Exported (.+) \(\d+ KB\)/m.exec(content)
  return m ? m[1] : null
}

/** script result text → its batch writes (the executor's `Writes (N):` head,
 *  one `- [kind] path (+a −r)?` line per write). Newer manifests carry the
 *  facade-measured ± for created/appended writes and edits; older transcripts
 *  (and whole-file overwrites) have none and stay uncountable. */
function extractScriptWrites(result: ToolResultBlock): Array<{ path: string; delta?: DeliverableLineDelta }> {
  // content 的静态类型是 string，但运行时可能带数组形态（extractExportedPath
  // 的同一处理）；走 unknown 中转，别让收窄把这条分支标成 never。
  const raw = result.content as unknown
  const text =
    typeof raw === 'string'
      ? raw
      : Array.isArray(raw)
        ? raw.map((c) => (typeof c === 'string' ? c : '')).join('\n')
        : ''
  const section = /Writes \(\d+\):\n((?:- \[[^\]\n]+\] [^\n]+\n?)+)/.exec(text)
  if (!section) return []
  const out: Array<{ path: string; delta?: DeliverableLineDelta }> = []
  for (const m of section[1].matchAll(/^- \[[^\]]+\] (.+?)(?: \(\+(\d+) −(\d+)\))?$/gm)) {
    const path = m[1].trim()
    if (!path) continue
    const delta = m[2] !== undefined && m[3] !== undefined
      ? { added: Number(m[2]), removed: Number(m[3]) }
      : undefined
    out.push(delta ? { path, delta } : { path })
  }
  return out
}

/** The row's badge word: its FIRST op of the turn decides (ops are in completion
 *  order) — an edit-first row that later appends still reads 追加, a
 *  write-first row that later edits keeps its write shape. Edit-only rows get
 *  no badge (the ± IS the story). The created/written split is POSITIONAL: a
 *  read counts only when it landed at-or-before this write's completion. */
function shapeOfRow(ops: DeliverableOp[], readEvidence: ReadEvidence): DeliverableShape | undefined {
  for (const op of ops) {
    if (op.tool === 'office_export' || op.tool === 'export_document') return 'exported'
    if (op.tool === 'script') return 'script'
    if (op.tool === 'write') {
      if (op.input?.append === true) return 'appended'
      const key = typeof op.input?.file_path === 'string' ? normalizeChangePath(op.input.file_path) : ''
      const readAt = readEvidence.firstReadAt.get(key)
      return readAt !== undefined && readAt <= op.at ? 'written' : 'created'
    }
    if (op.tool === 'office_edit' || op.tool === 'docx_edit' || op.tool === 'xlsx_edit' || op.tool === 'pptx_edit') return 'docEdited'
  }
  return undefined
}

/** Walk the messages once, pairing every writer tool_use with its tool_result
 *  regardless of which message carries the result (the engine folds a whole
 *  round's results into ONE later user message, and hydration replays the
 *  same shape). The op's time is the RESULT message's — the moment the write
 *  actually completed, not when the call was minted.
 *
 *  `opts.workspaceDir` canonicalizes the dedup key: the executor resolves
 *  relative file inputs main-side (resolvePreviewPath's own contract), so the
 *  collector resolves them the same way — otherwise export_document's row
 *  (keyed on the result's ABSOLUTE path) and docx_edit's row (keyed on the
 *  RELATIVE input) are two spellings of one file and the card shows it twice.
 *
 *  `opts.readPaths` — the WHOLE conversation's successful reads — feeds the
 *  新建/写入 shape evidence. Callers slicing a transcript MUST pass it (a
 *  slice cannot see earlier turns' reads); a standalone full-transcript call
 *  (child conversations) omits it and lets the collector derive it. */
export function collectDeliverables(
  messages: AgentMessage[],
  opts?: { convId?: string; workspaceDir?: string; readEvidence?: ReadEvidence }
): Deliverable {
  const resultMap = new Map<string, { result: ToolResultBlock; at: string }>()
  for (const message of messages) {
    for (const block of message.contentBlocks ?? []) {
      if (block.type === 'tool_result') resultMap.set(block.tool_use_id, { result: block, at: message.createdAt })
    }
  }
  const readEvidence = opts?.readEvidence ?? firstSuccessfulReadAt(messages)

  const byPath = new Map<string, DeliverableRow>()
  const record = (path: string, op: DeliverableOp): void => {
    const existing = byPath.get(path)
    if (existing) {
      existing.ops.push(op)
      existing.ops.sort((a, b) => a.at.localeCompare(b.at))
      existing.lastAt = existing.ops[existing.ops.length - 1].at
    } else {
      byPath.set(path, {
        path,
        ops: [op],
        lastAt: op.at,
        fromConvIds: opts?.convId ? [opts.convId] : []
      })
    }
  }
  for (const message of messages) {
    for (const block of message.contentBlocks ?? []) {
      if (block.type !== 'tool_use') continue
      const use = block as ToolUseBlock
      const paired = resultMap.get(use.id)
      if (!paired || paired.result.is_error) continue
      // script: the batch writes live in the RESULT TEXT, one row per named
      // path — the ledger records them uncountable, so the card does too.
      if (use.name === 'script') {
        for (const w of extractScriptWrites(paired.result)) {
          record(resolvePreviewPath(w.path, opts?.workspaceDir), {
            tool: 'script',
            at: paired.at,
            ok: true,
            ...(w.delta ? { delta: w.delta } : {}),
          })
        }
        continue
      }
      if (!FILE_WRITER_TOOLS.has(use.name)) continue
      let path = extractFilePath(use.input)
      // export_document: the result names where the bytes actually are —
      // the default name when file_path was omitted, and the suffixed name
      // after a D6 collision (M18).
      if (use.name === 'office_export' || use.name === 'export_document') {
        path = extractExportedPath(paired.result) ?? path
      }
      if (!path) continue
      path = resolvePreviewPath(path, opts?.workspaceDir)
      // write/edit carry their input by reference — the ± derivation diffs it
      // lazily, cached on this object's identity (see opLineDelta).
      const measurable = use.name === 'write' || use.name === 'edit'
      // 整文件写的「新建」证明（与 shapeOfRow 同一条位置化判据）：此前无成功
      // read ⇒ 门保证文件不存在 ⇒ +N 精确。op.at 是完成时刻，早于它的 read
      // 才算「此前」。
      let createdLines: number | undefined
      if (use.name === 'write' && use.input?.append !== true) {
        const key = normalizeChangePath(String(use.input?.file_path ?? ''))
        const readAt = readEvidence.firstReadAt.get(key)
        if (readAt === undefined || readAt > paired.at) {
          createdLines = countContentLines(String(use.input?.content ?? ''))
        }
      }
      record(path, {
        tool: use.name,
        at: paired.at,
        ok: true,
        ...(measurable ? { input: use.input } : {}),
        ...(createdLines !== undefined ? { createdLines } : {})
      })
    }
  }

  const rows = [...byPath.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  for (const row of rows) row.shape = shapeOfRow(row.ops, readEvidence)
  const sources = opts?.convId ? [{ convId: opts.convId }] : []
  return { rows, sources }
}

/** Fold per-conversation derivations (main + hydrated children) into one.
 *  Rows merge by exact path — the same file written by the parent and a child
 *  is one row with combined ops; attribution unions, main first. */
export function mergeDeliverables(parts: Deliverable[]): Deliverable {
  const byPath = new Map<string, DeliverableRow>()
  const sources: Deliverable['sources'] = []
  const seenSources = new Set<string>()

  for (const part of parts) {
    for (const source of part.sources) {
      if (!seenSources.has(source.convId)) {
        seenSources.add(source.convId)
        sources.push(source)
      }
    }
    for (const row of part.rows) {
      const existing = byPath.get(row.path)
      if (!existing) {
        byPath.set(row.path, {
          path: row.path,
          ops: [...row.ops],
          lastAt: row.lastAt,
          fromConvIds: [...row.fromConvIds],
          ...(row.shape ? { shape: row.shape } : {})
        })
        continue
      }
      existing.ops = [...existing.ops, ...row.ops].sort((a, b) => a.at.localeCompare(b.at))
      existing.lastAt = existing.ops[existing.ops.length - 1].at
      existing.shape = existing.shape ?? row.shape
      for (const convId of row.fromConvIds) {
        if (!existing.fromConvIds.includes(convId)) existing.fromConvIds.push(convId)
      }
    }
  }

  return {
    rows: [...byPath.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt)),
    sources
  }
}

// ── Turn scoping (每轮产物, 2026-09-19) ──
// The chat shows a per-turn sub-summary after each turn's last segment, while
// the whole-conversation aggregate moved to the workbench's 产物 tab. A turn
// starts at a user message that carries NO tool_result — the engine folds a
// whole round's results into user messages that DO carry them, and those stay
// in-turn, so a slice boundary can never split a tool_use/tool_result pair and
// the per-turn pairing derivation stays exact. The same rule over the SEGMENT
// list places the card: groupMessages always promotes such a message to a
// 'single' segment, so the boundary sequences — and therefore the turn
// indices — agree between the two derivations even though groupMessages skips
// messages that render as nothing (the per-turn derivation slices the RAW
// messages, which is also why it loses nothing to those skips).

/** Every spawn block's subConvId in one message list. Shared by the hook's BFS
 *  (whole spawn tree) and the per-turn attribution (which turns launched
 *  which children) — one definition so the two cannot drift. */
export function spawnTargets(messages: AgentMessage[]): string[] {
  const ids: string[] = []
  for (const message of messages) {
    for (const block of message.contentBlocks ?? []) {
      if (block.type !== 'tool_use') continue
      if (block.name !== 'spawn_agent') continue
      const subConvId = (block as { subConvId?: unknown }).subConvId
      if (typeof subConvId === 'string' && subConvId.trim() !== '') ids.push(subConvId)
    }
  }
  return ids
}

const isTurnStart = (message: AgentMessage): boolean =>
  message.role === 'user' && !(message.contentBlocks ?? []).some((b) => b.type === 'tool_result')

/** 工作区 scratch 命名空间判定（2026-12-31 user ruling「工作区的 .pulsemind
 *  目录下的都是临时文件，因此不用进【本轮改动】卡片」）：`<workspace>/.pulsemind/`
 *  是应用自己的命名空间（plans / workflows / commands / tmp——提示词就在教
 *  模型把抛弃型文件写进 `.pulsemind/tmp`），写进那里的是过程不是交付物。
 *  判定只认工作区根的这一段：有 workspaceDir 时先走收集器同一条
 *  resolvePreviewPath 解析再判包含（相对与绝对两种拼写一把抓）；没有
 *  workspaceDir 时只对**相对**路径认首段——绝对路径在没有工作区锚点时不可
 *  判（缺省会话工作区本身就住在 `~/.pulsemind/workspace/` 下，对绝对路径做
 *  段匹配会把真交付物整批误杀）。只认根级：`src/.pulsemind/`、`.pulsemind-x/`
 *  是用户内容，不滤。Exported for the tests. */
export function isWorkspaceScratchPath(path: string, workspaceDir?: string): boolean {
  const root = (workspaceDir ?? '').replace(/[\\/]+$/, '')
  if (root !== '') {
    const abs = resolvePreviewPath(path, root).replace(/\\/g, '/')
    const scratch = `${root.replace(/\\/g, '/')}/.pulsemind`
    return abs === scratch || abs.startsWith(`${scratch}/`)
  }
  const raw = path.trim()
  if (/^([A-Za-z]:[\\/]|\/|~)/.test(raw)) return false
  return raw.replace(/^[\\/]+/, '').split(/[\\/]/)[0] === '.pulsemind'
}

/** Rows per turn, indexed by turn number (turn 0 = everything before the first
 *  user message). Each turn's rows are its own main-session writes MERGED with
 *  the settled child conversations its spawns launched — the caller supplies
 *  those as `childParts` (the hydration hook's per-child map). Only ids this
 *  turn actually spawned are looked up, so a grandchild's rows land in the
 *  workbench aggregate only, never on a user-facing turn card.
 *
 *  Runs on every message append — keyed on `messages` identity, NOT the
 *  streaming segment list, so it is not re-paid per streamed token. */
export function collectTurnDeliverables(
  messages: AgentMessage[],
  childParts?: ReadonlyMap<string, Deliverable>,
  opts?: { workspaceDir?: string }
): Deliverable[] {
  const slices: AgentMessage[][] = []
  for (const message of messages) {
    if (slices.length === 0 || isTurnStart(message)) slices.push([message])
    else slices[slices.length - 1].push(message)
  }
  // Conversation-wide read evidence, computed ONCE: the 新建/写入 shape and
  // the create-write counting need every successful read BEFORE it, including
  // ones in earlier turns (the read-before-write gate spans the whole engine
  // session, not the turn). Positional: op.at vs the read's result time.
  const readEvidence = firstSuccessfulReadAt(messages)
  return slices.map((slice) => {
    const parts: Deliverable[] = [collectDeliverables(slice, { workspaceDir: opts?.workspaceDir, readEvidence })]
    const seen = new Set<string>()
    for (const subConvId of spawnTargets(slice)) {
      if (seen.has(subConvId)) continue
      seen.add(subConvId)
      const part = childParts?.get(subConvId)
      if (part) parts.push(part)
    }
    // 工作区 .pulsemind/ scratch 不进卡（isWorkspaceScratchPath）。滤在合并
    // 之后、这张卡的唯一派生点上：主会话行与子会话行都必须过这道门——子派生
    // （useDeliverables）没有 workspaceDir，其 scratch 行只有这里能按工作区
    // 作用域认出来。
    const merged = mergeDeliverables(parts)
    return { ...merged, rows: merged.rows.filter((row) => !isWorkspaceScratchPath(row.path, opts?.workspaceDir)) }
  })
}

/** Segment-index placement for the turn cards: which turn each segment belongs
 *  to, and the absolute segment index each turn's card renders after. Cheap —
 *  no deliverable work, safe to re-run per streamed token. Turn numbering
 *  matches `collectTurnDeliverables` by construction (same boundary rule). */
export function segmentTurnPlacement(segments: Segment[]): {
  turnOf: number[]
  lastSegmentOfTurn: number[]
} {
  const turnOf: number[] = []
  const lastSegmentOfTurn: number[] = []
  let current = -1
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    const boundary = seg.type === 'single' && isTurnStart(seg.msg)
    if (current < 0) current = 0
    else if (boundary) current++
    turnOf[i] = current
    lastSegmentOfTurn[current] = i
  }
  return { turnOf, lastSegmentOfTurn }
}
