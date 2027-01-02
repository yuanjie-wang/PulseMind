// ── Preview draft save path + autosave wiring ──
// One write sequence for every save trigger: ⌘S / toolbar Save (via the
// `pulsemind-preview-save` event in PreviewPane), Save All / window close
// guard, and the debounced autosave scheduler. Keeping the save helpers out
// of the React component lets the scheduler subscription outlive a
// WorkbenchPane tab switch (PreviewPane unmounts there) while PreviewPane
// re-exports the historical API unchanged.

import { message } from 'antd'
import { previewTabKey, usePreviewPaneStore, workspaceRootForPath } from '../../stores/previewPaneStore'
import { useHtmlEditStore } from '../../stores/htmlEditStore'
import { adoptSavedDraft, isDirty, serializeDraft } from '../../stores/preview-edit'
import { getEditorSettings } from '../../stores/editorSettingsStore'
import { resolveCodeLang } from '../../../../shared/preview/code-lang'
import { resolveEditorSettings } from '../../../../shared/preview/editor-settings'
import { applyTextEditsToText } from '../../../../shared/code-index/text-edits'
import {
  createPreviewAutosaveScheduler,
  type PreviewAutosaveScheduler,
} from './preview-autosave'

/** 保存时格式化（2027-01-02 刀三）：仅在设置开启且 TS/TSX/JS 时跑一次 TS
 *  LS 格式化，把格式化结果当作这次要写的正文；失败/无引擎原样返回。 */
async function formatContentForSave(path: string, content: string): Promise<string> {
  if (getEditorSettings()?.formatOnSave !== true) return content
  const lang = resolveCodeLang(path)
  if (lang !== 'typescript' && lang !== 'tsx' && lang !== 'javascript') return content
  const workspaceDir = workspaceRootForPath(path) ?? usePreviewPaneStore.getState().workspaceDir
  if (!workspaceDir || typeof window.electronAPI?.codeIndexFormat !== 'function') return content
  const resolved = resolveEditorSettings(getEditorSettings(), lang)
  try {
    const res = await window.electronAPI.codeIndexFormat(workspaceDir, path, content, {
      tabSize: resolved.tabSize,
      insertSpaces: resolved.insertSpaces,
    })
    if (!res || res.source !== 'semantic' || !Array.isArray(res.files) || res.files.length === 0) return content
    const file = res.files.find((f) => f.path === path) ?? res.files[0]
    if (!file || !Array.isArray(file.edits) || file.edits.length === 0) return content
    return applyTextEditsToText(content, file.edits)
  } catch {
    return content
  }
}

/** Dirty draft paths in the store. `all=true` walks every draft (window close
 *  guard + Save All); otherwise only tabs open in the conversation. */
export function dirtyDraftPaths(conversationId?: string | null, all = false): string[] {
  const store = usePreviewPaneStore.getState()
  if (all || conversationId === undefined) {
    return Object.keys(store.drafts).filter((path) => {
      const entry = store.drafts[path]
      return !!entry && isDirty(entry)
    })
  }
  const key = previewTabKey(conversationId)
  return (store.tabsByConversation[key] ?? [])
    .map((tab) => tab.path)
    .filter((path) => {
      const entry = store.drafts[path]
      return !!entry && isDirty(entry)
    })
}

// Serialize writes per path: autosave and ⌘S (or Save All) can land in the
// same tick. The queue makes the second caller wait for the first write and
// then re-read the latest draft, so it cannot write stale bytes over it.
const saveQueues = new Map<string, Promise<boolean>>()

async function performSavePreviewDraft(path: string, conversationId?: string | null): Promise<boolean> {
  const store = usePreviewPaneStore.getState()
  const entry = store.drafts[path]
  if (!entry) return true
  // A queued duplicate (autosave racing a manual save) can reach here after
  // the previous write already advanced the baseline: don't write again.
  if (!isDirty(entry)) return true
  store.setSaveState(path, 'saving')
  try {
    // expectContent = the disk text EXACTLY as the draft last saw it — the
    // normalized `baseline` never equals a CRLF/BOM disk file, which used to
    // refuse every save of such files with "文件已被外部修改" (H8). The
    // serialized content below restores EOL/BOM, so the written bytes and
    // this gate compare against the same shape. If the disk moved under the
    // draft, the main side refuses the overwrite and bumpReload re-reads.
    // Only await when format-on-save is actually on: the save sequence must
    // stay synchronous-start otherwise (callers assert writeFile began in
    // this tick).
    const writtenContent =
      getEditorSettings()?.formatOnSave === true
        ? await formatContentForSave(path, entry.content)
        : entry.content
    const serialized = serializeDraft(writtenContent === entry.content ? entry : { ...entry, content: writtenContent })
    const res = await window.electronAPI.writeFile({
      filePath: path,
      content: serialized,
      expectContent: entry.diskText ?? entry.baseline,
    })
    if (res && res.success === false) {
      usePreviewPaneStore.getState().setSaveState(path, 'error')
      void message.error(res.error || 'Save failed')
      usePreviewPaneStore.getState().bumpReload(path)
      return false
    }
    const current = usePreviewPaneStore.getState()
    const latest = current.drafts[path] ?? entry
    // Preserve typing that landed while writeFile was in flight: only the
    // baseline/diskText advance to the bytes actually written.
    const latestWithWritten =
      writtenContent !== entry.content && latest.content === entry.content ? { ...latest, content: writtenContent } : latest
    current.setDraft(path, adoptSavedDraft(latestWithWritten, writtenContent, serialized))
    current.clearExternalChange(path)
    // Fixed task-start baselines survive a user save: the task-started state
    // is still what the review diff compares against across the conversation.
    // Any pending legacy reconstruction capture, however, is stale against
    // the text the user just wrote.
    current.clearAgentDiffCapture(conversationId, path)
    useHtmlEditStore.getState().forgetFile(path)
    const after = usePreviewPaneStore.getState()
    const stillDirty = !!after.drafts[path] && isDirty(after.drafts[path])
    after.setSaveState(path, stillDirty ? null : 'saved')
    after.bumpReload(path)
    return true
  } catch (err) {
    usePreviewPaneStore.getState().setSaveState(path, 'error')
    void message.error(err instanceof Error ? err.message : 'Save failed')
    return false
  }
}

/** The one save path (D5): draft → serialize (EOL/BOM restored) → writeFile →
 *  adopt as new baseline → bumpReload. The html iframe's key={reloadTick}
 *  remounts it, so no special-casing there. A source-mode save also drops any
 *  element-edit session — the session's file text no longer matches the disk,
 *  and it would re-initialize from the new text on the next entry. Exported so
 *  the close guard and shortcut layer share the exact same write sequence. */
export function savePreviewDraft(path: string, conversationId?: string | null): Promise<boolean> {
  const previous = saveQueues.get(path)
  // First call starts the write synchronously (status flips to 保存中… in the
  // same tick); only a contending save for the same path waits in line.
  const run = previous
    ? previous.catch(() => false).then(() => performSavePreviewDraft(path, conversationId))
    : performSavePreviewDraft(path, conversationId)
  saveQueues.set(path, run)
  run.then(
    () => {
      if (saveQueues.get(path) === run) saveQueues.delete(path)
    },
    () => {
      if (saveQueues.get(path) === run) saveQueues.delete(path)
    },
  )
  return run
}

/** Save every dirty draft matched by the scope. Resolves true only when no
 *  dirty drafts remain in that scope (a conflict/refusal leaves the modal or
 *  status bar honest instead of closing). */
export async function saveAllPreviewDrafts(conversationId?: string | null, all = false): Promise<boolean> {
  const paths = dirtyDraftPaths(conversationId, all)
  if (paths.length === 0) return true
  const results = await Promise.all(paths.map((path) => savePreviewDraft(path, conversationId)))
  return results.every(Boolean) && dirtyDraftPaths(conversationId, all).length === 0
}

// ── Autosave singleton ──
// Starts on the first editor change (PreviewContent's updateDraft) and stays
// alive for the app's lifetime: switching WorkbenchPane tabs unmounts
// PreviewPane but pending edits must still land. The store subscription only
// watches drafts/externalChanges so save-state/reload churn never resets the
// debounce timers.
let autosaveScheduler: PreviewAutosaveScheduler | null = null
let autosaveUnsubscribe: (() => void) | null = null

export function ensurePreviewAutosaveScheduler(): PreviewAutosaveScheduler {
  if (autosaveScheduler) return autosaveScheduler
  const scheduler = createPreviewAutosaveScheduler({
    getState: () => usePreviewPaneStore.getState(),
    // No conversation scope knows which task owns the file (drafts are
    // per-path): undefined lets clearAgentDiffCapture drop every scope's
    // stale reconstruction capture for the saved path.
    save: (path) => savePreviewDraft(path),
  })
  autosaveScheduler = scheduler
  autosaveUnsubscribe = usePreviewPaneStore.subscribe((state, prev) => {
    if (state.drafts === prev.drafts && state.externalChanges === prev.externalChanges) return
    scheduler.sync(state)
  })
  scheduler.sync(usePreviewPaneStore.getState())
  return scheduler
}

/** Test-only teardown (vitest can import the module across cases). */
export function resetPreviewAutosaveForTests(): void {
  autosaveUnsubscribe?.()
  autosaveUnsubscribe = null
  autosaveScheduler?.dispose()
  autosaveScheduler = null
}
