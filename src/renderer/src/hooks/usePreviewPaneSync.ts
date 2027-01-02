// ── Preview pane ↔ agent-session sync (PLAN-preview-pane §设计4) ──
// Watches the agent-session event stream of the conversation on screen and
// drives the pane: a successful `write` auto-opens the file (D3, previewable
// kinds only — and since PLAN-ide-linkage 1b, so does a successful `edit`,
// because a reveal nobody can see is worth nothing), any successful write/edit
// bumps the matching tab's reload tick so it re-reads from disk. A completed
// edit additionally carries a reveal target (edit-reveal.ts): the preview
// scrolls to where the change landed. Tool inputs may be workspace-relative,
// so paths resolve the same way the executor resolves them main-side.
//
// Completion detection rides `tool_status` (in-place diffs emitted only for
// live transitions), while the write's input (file path, reveal) is remembered
// from the messages / tool_start events that carry it — restoring a finished
// conversation therefore never auto-opens anything.
//
// The reveal is derived AT INGEST time and only its small result (a line
// number or a ≤120-char anchor) is retained — never the raw old_str/new_str
// (write.content may reach 500K).

import { useEffect } from 'react'
import type { AgentEventData } from '../../../shared/agent-protocol/payloads'
import { resolvePreviewPath, shouldAutoOpen } from '../../../shared/preview/file-kind'
import { deriveEditReveal, deriveEditTargets, type EditRevealTarget } from '../../../shared/tool-display/edit-reveal'
import type { TaskBaseline } from '../../../shared/preview/task-baseline'
import { usePreviewPaneStore } from '../stores/previewPaneStore'
import { isDirty } from '../stores/preview-edit'

export interface PaneFileEvent {
  toolUseId: string
  tool: 'write' | 'edit' | 'office_export' | 'export_document'
  path: string
  /** office_export forces the pane open (D9): the moment a deliverable is
   *  born is when the user wants to see it — office kinds would otherwise
   *  fail shouldAutoOpen, which is write's own heuristic, not a law. */
  force?: boolean
  /** Where the preview should land (edit only; write/export open from top). */
  reveal?: EditRevealTarget | null
  /** Multi-file diff: the remaining target files — reload bumps only. */
  extraPaths?: string[]
}

type KnownToolMeta = {
  name: string
  path: string
  reveal?: EditRevealTarget | null
  extraPaths?: string[]
  /** edit-only search/replace inputs (2026-11-01): lets the review diff
   *  rebuild the pre-change text when the pane did NOT hold the file
   *  (multiAll = replace every occurrence). Legacy diff inputs have no such
   *  reconstruction — those show a review only if the pane held them. */
  reconstruct?: { mode: 'reconstruct'; oldStr: string; newStr: string; multiAll: boolean }
}

/** Input → tracked meta, shared by the tool_start and message-item ingest
 *  arms. Legacy no-file_path diff blocks can still name their target: the
 *  first section is the reveal file, the rest ride extraPaths. */
function metaFromInput(name: string, input: Record<string, unknown> | null | undefined): KnownToolMeta | null {
  const reconstructOf = (): KnownToolMeta['reconstruct'] => {
    if (name !== 'edit') return undefined
    const oldStr = input?.old_str
    const newStr = input?.new_str
    // Empty new_str is a pure-deletion edit (review_20261103 中3): the old
    // guard let it through and `after.replace('', oldStr)` spliced the whole
    // document at the head — a document-scale fake diff. Reconstruct requires
    // both halves; reconstructPreChangeText re-guards defensively anyway.
    if (typeof oldStr !== 'string' || oldStr.length === 0 || typeof newStr !== 'string' || newStr.length === 0) return undefined
    return { mode: 'reconstruct' as const, oldStr, newStr, multiAll: input?.multi === true }
  }
  const filePath = input?.file_path
  if (typeof filePath === 'string' && filePath.trim().length > 0) {
    return { name, path: filePath, reveal: name === 'edit' ? deriveEditReveal(input) : undefined, reconstruct: reconstructOf() }
  }
  if (name === 'edit') {
    const targets = deriveEditTargets(input)
    if (targets) return { name, path: targets.path, reveal: targets.reveal, extraPaths: targets.extraPaths }
  }
  return null
}

/** Fold one agent event into `known` and return the file events it completes.
 *  Pure apart from the map it is handed — unit-tested. */
export function ingestAgentEvent(known: Map<string, KnownToolMeta>, data: AgentEventData): PaneFileEvent[] {
  if (data.type === 'messages' || data.type === 'messages_append') {
    const items = data.type === 'messages' ? data.messages : data.items
    for (const item of items as unknown[]) ingestMessageItem(known, item)
    return []
  }
  if (data.type === 'tool_start') {
    if (data.name === 'write' || data.name === 'edit' || data.name === 'office_export' || data.name === 'export_document') {
      const meta = metaFromInput(data.name, data.input as Record<string, unknown> | null | undefined)
      if (meta) known.set(data.toolUseId, meta)
    }
    return []
  }
  if (data.type === 'tool_status') {
    const fired: PaneFileEvent[] = []
    for (const u of data.updates) {
      if (u.status !== 'completed') continue
      if (u.exitCode !== undefined && u.exitCode !== 0) continue
      const meta = known.get(u.toolUseId)
      if (meta && (meta.name === 'write' || meta.name === 'edit' || meta.name === 'office_export' || meta.name === 'export_document')) {
        fired.push({
          toolUseId: u.toolUseId,
          tool: meta.name,
          path: meta.path,
          force: meta.name === 'office_export' || meta.name === 'export_document',
          reveal: meta.reveal,
          extraPaths: meta.extraPaths,
        })
      }
    }
    return fired
  }
  return []
}

function ingestMessageItem(known: Map<string, KnownToolMeta>, item: unknown): void {
  const blocks = (item as { contentBlocks?: unknown[] } | null)?.contentBlocks
  if (!Array.isArray(blocks)) return
  for (const raw of blocks) {
    const b = raw as { type?: string; id?: string; name?: string; input?: Record<string, unknown> }
    if (b?.type !== 'tool_use' || !b.id) continue
    if (b.name !== 'write' && b.name !== 'edit' && b.name !== 'office_export' && b.name !== 'export_document') continue
    const meta = metaFromInput(b.name, b.input)
    if (meta) known.set(b.id, meta)
  }
}

/** ChatView-level effect: keep the pane reacting to the conversation on
 *  screen. Re-subscribes on conversation / workspace change. */
export function usePreviewPaneSync(conversationId: string | undefined, workspaceDir: string | undefined): void {
  useEffect(() => {
    const known = new Map<string, KnownToolMeta>()
    const fired = new Set<string>()
    let disposed = false

    const finishFileEvent = async (sessionId: string, ev: PaneFileEvent, workspaceDir: string | undefined): Promise<void> => {
      const abs = resolvePreviewPath(ev.path, workspaceDir)
      const meta = known.get(ev.toolUseId)
      const store = usePreviewPaneStore.getState()
      // Epoch guard: a new user turn resets this conversation's cached bases
      // while a baseline IPC may be in flight. Capture it before awaiting so a
      // stale reply can never resurrect the previous turn's baseline.
      const epochBefore = store.agentDiffEpochs[sessionId] ?? 0
      // Capture the pane's last disk text BEFORE the await below — the reload
      // that follows must not overwrite the fallback pre-change snapshot.
      const before = store.loadedTexts[sessionId]?.[abs]
      // 发射即弃（review_20261104 中5）：known 只活到发射这一拍，不把原始
      // old_str/new_str 留在会话生命周期内。
      known.delete(ev.toolUseId)

      // Current-turn baseline (2026-12-22): main snapshotted the file lazily
      // before this user turn's FIRST agent mutation (previous turns' snapshots
      // were cleared when this ask started). It wins over the pane-local
      // fallbacks and stays fixed across later edits in the same turn.
      let taskBaseline: TaskBaseline | null = null
      try {
        taskBaseline = await window.electronAPI.getTaskBaseline(sessionId, abs)
      } catch {
        taskBaseline = null
      }
      if (disposed) return
      const current = usePreviewPaneStore.getState()
      if ((current.agentDiffEpochs[sessionId] ?? 0) === epochBefore) {
        // 审阅/编辑解耦（2027-01-02）：用户有脏草稿时绝不自动切回完整 diff，
        // 保持编辑态（轻量标记），由冲突横幅提示新盘文已到。
        const draft = current.drafts[abs]
        const draftDirty = !!draft && isDirty(draft)
        const nextReviewMode = draftDirty ? 'edit' : 'diff'
        if (taskBaseline) {
          current.setAgentDiffBase(sessionId, abs, taskBaseline)
          current.clearAgentDiffCapture(sessionId, abs)
          if (!draftDirty) current.setDiffVisible(sessionId, abs, true)
          current.setReviewMode(sessionId, abs, nextReviewMode)
        } else if (before !== undefined) {
          // Legacy fallback (no main-side baseline, e.g. pre-feature write):
          // the pane held the file, so its last loaded text is the pre-change
          // text. Snapshot was taken before the reload's read overwrote it.
          current.setAgentDiffBase(sessionId, abs, { kind: 'text', content: before })
          current.clearAgentDiffCapture(sessionId, abs)
          if (!draftDirty) current.setDiffVisible(sessionId, abs, true)
          current.setReviewMode(sessionId, abs, nextReviewMode)
        } else if (meta?.reconstruct) {
          // Pane did not hold the file: stage the edit tool's old_str/new_str
          // reconstruction, which PreviewContent resolves once the post-change
          // read lands (before bumpReload — that read is what the reconstruct
          // pairs against).
          current.setAgentDiffCapture(sessionId, abs, meta.reconstruct)
          if (!draftDirty) current.setDiffVisible(sessionId, abs, true)
          current.setReviewMode(sessionId, abs, nextReviewMode)
        }
      }
      // D3's previewable-kind gate now serves edits too: the reveal is the
      // review moment, and it must not open a pane on a binary blob.
      if (ev.force || shouldAutoOpen(abs)) {
        current.openFile(sessionId, abs)
        // An already-open tab must re-read from disk too.
        current.bumpReload(abs)
      } else current.bumpReload(abs)
      for (const extra of ev.extraPaths ?? []) {
        current.bumpReload(resolvePreviewPath(extra, workspaceDir))
      }
      if (ev.reveal) current.requestReveal(abs, ev.reveal)
    }

    const off = window.electronAPI.onAgentSessionEvent(({ sessionId, data }) => {
      if (sessionId !== conversationId) return
      for (const ev of ingestAgentEvent(known, data as AgentEventData)) {
        if (fired.has(ev.toolUseId)) continue
        fired.add(ev.toolUseId)
        void finishFileEvent(sessionId, ev, workspaceDir)
      }
    })
    return () => {
      disposed = true
      off()
    }
  }, [conversationId, workspaceDir])
}
