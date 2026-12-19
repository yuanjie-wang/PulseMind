// ── Preview pane body (PLAN-preview-pane §设计3; PLAN-workbench W1;
//    PLAN-preview-edit T2/T3) ──
// The preview area of the merged 工作区 view: the active file's per-kind
// content, or the empty hint. The file's tab strip lives one level up in
// WorkspacePane (2026-10-30, 用户裁定: 页签条跨整面板宽) and its path + 编辑/
// 保存/刷新 ride the WorkspaceAddressBar directly above this component (both
// drive the same store fields this component reads) — so this body stays a
// bare content box, as it has been since 2026-10-25 (用户裁定「去掉预览区的
// 顶部文件页签」, superseded 2026-10-30 for the strip's POSITION, not its home).
// Editing state (drafts / edit modes / dirty dots) lives in previewPaneStore;
// the save path is owned HERE so ⌘S inside the editor and the bar's menu item
// share one write+refresh sequence (they meet at the `pulsemind-preview-save`
// event).

import React, { useEffect, useRef, useState } from 'react'
import { message } from 'antd'
import { FileTextOutlined } from '@ant-design/icons'
import { EmptyState } from '../common/EmptyState'
import { FONT_SIZE } from '../../theme/tokens'
import { usePreviewPaneStore, DRAFT_CONVERSATION_KEY } from '../../stores/previewPaneStore'
import { useHtmlEditStore } from '../../stores/htmlEditStore'
import { effectivePreviewMode, isDirty, serializeDraft } from '../../stores/preview-edit'
import { detectFileKind } from '../../../../shared/preview/file-kind'
import { PreviewContent } from './PreviewContent'
import { EditorStatusBar } from './EditorStatusBar'

/** How quickly the user must click again for the switches to count as a BURST
 *  (2026-10-31, user: 快速连续点击多个文件会卡顿，和文件大小无关). Each preview
 *  swap mounts the new file's render — measured ~74ms for a 20KB highlighted
 *  file, ~580ms at 150K — all inside the click dispatch, so a burst queues one
 *  long task per click. The pane body follows the ACTIVE path immediately on a
 *  quiet click (leading, unchanged single-click feel) and only when clicks
 *  come faster than this window does it coalesce: intermediate files never
 *  render, the last one renders once after the burst goes quiet. Reading
 *  through intermediate files mid-burst is not a thing the eye can do anyway. */
const BURST_QUIET_MS = 150

/** The pane body's path trails the active path through bursts. Edit/element
 *  intent bypasses the debounce entirely — an explicit 编辑 right after a
 *  click must never show a stale file's editor. */
function useDeferredPreviewPath(path: string | null, editIntent: boolean): string | null {
  const [display, setDisplay] = useState<string | null>(path)
  const lastSwapRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const latestRef = useRef(path)
  latestRef.current = path
  useEffect(() => {
    if (path === null) {
      // A closed tab empties the body at once — never debounce the empty state.
      if (timerRef.current != null) window.clearTimeout(timerRef.current)
      timerRef.current = null
      lastSwapRef.current = Date.now()
      setDisplay(null)
      return
    }
    if (path === display) return
    const since = Date.now() - lastSwapRef.current
    if (editIntent || since >= BURST_QUIET_MS) {
      if (timerRef.current != null) window.clearTimeout(timerRef.current)
      timerRef.current = null
      lastSwapRef.current = Date.now()
      setDisplay(path)
    } else if (timerRef.current == null) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        lastSwapRef.current = Date.now()
        setDisplay(latestRef.current)
      }, BURST_QUIET_MS - since)
    }
  }, [path, display, editIntent])
  useEffect(() => () => {
    if (timerRef.current != null) window.clearTimeout(timerRef.current)
  }, [])
  return display
}

interface Props {
  conversationId: string | undefined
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
  const key = conversationId ?? DRAFT_CONVERSATION_KEY
  return (store.tabsByConversation[key] ?? [])
    .map((tab) => tab.path)
    .filter((path) => {
      const entry = store.drafts[path]
      return !!entry && isDirty(entry)
    })
}

/** The one save path (D5): draft → serialize (EOL/BOM restored) → writeFile →
 *  adopt as new baseline → bumpReload. The html iframe's key={reloadTick}
 *  remounts it, so no special-casing there. A source-mode save also drops any
 *  element-edit session — the session's file text no longer matches the disk,
 *  and it would re-initialize from the new text on the next entry. Exported so
 *  the close guard and shortcut layer share the exact same write sequence. */
export async function savePreviewDraft(path: string): Promise<boolean> {
  const store = usePreviewPaneStore.getState()
  const entry = store.drafts[path]
  if (!entry) return true
  store.setSaveState(path, 'saving')
  try {
    // expectContent = the disk text EXACTLY as the draft last saw it — the
    // normalized `baseline` never equals a CRLF/BOM disk file, which used to
    // refuse every save of such files with "文件已被外部修改" (H8). The
    // serialized content below restores EOL/BOM, so the written bytes and
    // this gate compare against the same shape. If the disk moved under the
    // draft, the main side refuses the overwrite and bumpReload re-reads.
    const serialized = serializeDraft(entry)
    const res = await window.electronAPI.writeFile({
      filePath: path,
      content: serialized,
      expectContent: entry.diskText ?? entry.baseline,
    })
    if (res && res.success === false) {
      store.setSaveState(path, 'error')
      void message.error(res.error || 'Save failed')
      store.bumpReload(path)
      return false
    }
    store.setDraft(path, { ...entry, baseline: entry.content, diskText: serialized })
    store.clearExternalChange(path)
    // The user's own text just replaced the disk — any staged/resolved
    // agent review diff is stale against it (2026-11-01).
    store.clearAgentDiffBase(path)
    store.clearAgentDiffCapture(path)
    useHtmlEditStore.getState().forgetFile(path)
    store.setSaveState(path, 'saved')
    store.bumpReload(path)
    return true
  } catch (err) {
    store.setSaveState(path, 'error')
    void message.error(err instanceof Error ? err.message : 'Save failed')
    return false
  }
}

/** Save every dirty draft matched by the scope. Resolves true only when no
 *  dirty drafts remain in that scope (a conflict/refusal leaves the modal or
 *  status bar honest instead of closing). */
export async function saveAllPreviewDrafts(conversationId?: string | null, all = false): Promise<boolean> {
  const paths = dirtyDraftPaths(conversationId, all)
  if (paths.length === 0) return true
  const results = await Promise.all(paths.map((path) => savePreviewDraft(path)))
  return results.every(Boolean) && dirtyDraftPaths(conversationId, all).length === 0
}

export function PreviewPane({ conversationId }: Props): React.ReactElement {
  const key = conversationId ?? DRAFT_CONVERSATION_KEY
  const activePath = usePreviewPaneStore((s) => s.activeByConversation[key] ?? null)
  const reloadTicks = usePreviewPaneStore((s) => s.reloadTicks)
  const previewModes = usePreviewPaneStore((s) => s.previewModes)
  const immersiveDefaultEdit = usePreviewPaneStore((s) => s.immersiveDefaultEdit)
  // Edit/element intent on the ACTIVE path skips the burst debounce (see
  // useDeferredPreviewPath) — the body must never trail into an editor.
  const activeMode = activePath
    ? effectivePreviewMode(previewModes[activePath], detectFileKind(activePath), immersiveDefaultEdit)
    : 'view'
  const displayPath = useDeferredPreviewPath(activePath, activeMode !== 'view')
  const displayMode = displayPath
    ? effectivePreviewMode(previewModes[displayPath], detectFileKind(displayPath), immersiveDefaultEdit)
    : 'view'

  useEffect(() => {
    const onSaveRequest = (e: Event) => {
      const path = (e as CustomEvent<string>).detail
      void savePreviewDraft(path)
    }
    const onSaveAllRequest = (e: Event) => {
      const detail = (e as CustomEvent<{ conversationId?: string | null; all?: boolean; resolve?: (ok?: boolean) => void }>).detail ?? {}
      const all = detail.all === true
      const targetConv = detail.conversationId === undefined ? key : detail.conversationId
      void saveAllPreviewDrafts(all ? undefined : targetConv, all)
        .then((ok) => detail.resolve?.(ok))
        .catch(() => detail.resolve?.(false))
    }
    window.addEventListener('pulsemind-preview-save', onSaveRequest)
    window.addEventListener('pulsemind-preview-save-all', onSaveAllRequest)
    return () => {
      window.removeEventListener('pulsemind-preview-save', onSaveRequest)
      window.removeEventListener('pulsemind-preview-save-all', onSaveAllRequest)
    }
  }, [key])

  if (!activePath) {
    return (
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
        }}
      >
        {/* The illustration wears --pm-border: the same light grey it always
            had, now the theme's own rung instead of a literal that ignored dark. */}
        <EmptyState
          icon={<FileTextOutlined style={{ fontSize: FONT_SIZE.display, color: 'var(--pm-border)' }} />}
          title="在左侧目录树中点击文件预览"
          hint="AI 写入的文件也会在这里实时打开"
        />
      </div>
    )
  }

  // The editor and the html iframe need a non-scrolling shell (they scroll
  // internally); every view kind wants the page scroll back. The body's
  // geometry follows the DISPLAYED path — during a burst it may still be the
  // previous file while the address bar already names the new one.
  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--pm-bg)' }}>
      <div style={{ flex: 1, minHeight: 0, overflow: displayMode === 'view' ? 'auto' : 'hidden' }}>
        {displayPath ? <PreviewContent key={displayPath} path={displayPath} reloadTick={reloadTicks[displayPath] ?? 0} /> : null}
      </div>
      <EditorStatusBar conversationId={conversationId} />
    </div>
  )
}
