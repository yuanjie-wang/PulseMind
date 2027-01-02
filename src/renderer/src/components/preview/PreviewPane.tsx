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
import { FileTextOutlined } from '@ant-design/icons'
import { EmptyState } from '../common/EmptyState'
import { FONT_SIZE } from '../../theme/tokens'
import { previewTabKey, usePreviewPaneStore, DRAFT_CONVERSATION_KEY } from '../../stores/previewPaneStore'
import { effectivePreviewMode } from '../../stores/preview-edit'
import { resolveFileKind } from '../../../../shared/preview/file-kind'
import { PreviewContent } from './PreviewContent'
import { EditorStatusBar } from './EditorStatusBar'
import {
  dirtyDraftPaths as dirtyDraftPathsImpl,
  ensurePreviewAutosaveScheduler,
  saveAllPreviewDrafts as saveAllPreviewDraftsImpl,
  savePreviewDraft as savePreviewDraftImpl,
} from './preview-save'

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

/** Thin re-exports keep the historical PreviewPane API (shortcuts and the
 *  close guard import these from here); the implementation lives in
 *  preview-save.ts so the autosave scheduler outlives this component. */
export function dirtyDraftPaths(conversationId?: string | null, all = false): string[] {
  return dirtyDraftPathsImpl(conversationId, all)
}

export async function savePreviewDraft(path: string, conversationId?: string | null): Promise<boolean> {
  return savePreviewDraftImpl(path, conversationId)
}

export async function saveAllPreviewDrafts(conversationId?: string | null, all = false): Promise<boolean> {
  return saveAllPreviewDraftsImpl(conversationId, all)
}

export function PreviewPane({ conversationId }: Props): React.ReactElement {
  // 页签/活动文件走页签作用域（沉浸项目窗口里与会话解绑）；loadedTexts 等
  // 审阅态仍按会话取——沉浸窗口换会话时 PreviewContent 会按新会话回填盘文。
  const key = previewTabKey(conversationId)
  const convArg = conversationId ?? null
  const activePath = usePreviewPaneStore((s) => s.activeByConversation[key] ?? null)
  const reloadTicks = usePreviewPaneStore((s) => s.reloadTicks)
  const previewModes = usePreviewPaneStore((s) => s.previewModes)
  const loadedTexts = usePreviewPaneStore((s) => s.loadedTexts[conversationId ?? DRAFT_CONVERSATION_KEY])
  const immersiveDefaultEdit = usePreviewPaneStore((s) => s.immersiveDefaultEdit)
  // Edit/element intent on the ACTIVE path skips the burst debounce (see
  // useDeferredPreviewPath) — the body must never trail into an editor.
  const activeMode = activePath
    ? effectivePreviewMode(previewModes[activePath], resolveFileKind(activePath, loadedTexts?.[activePath]), immersiveDefaultEdit)
    : 'view'
  const displayPath = useDeferredPreviewPath(activePath, activeMode !== 'view')
  const displayMode = displayPath
    ? effectivePreviewMode(previewModes[displayPath], resolveFileKind(displayPath, loadedTexts?.[displayPath]), immersiveDefaultEdit)
    : 'view'

  // Autosave starts on the first editor change (PreviewContent's updateDraft);
  // calling ensure here too covers a pane mounted with dirty drafts already in
  // the store (e.g. after switching back to the workbench tab).
  useEffect(() => {
    ensurePreviewAutosaveScheduler()
  }, [])

  useEffect(() => {
    const onSaveRequest = (e: Event) => {
      const path = (e as CustomEvent<string>).detail
      void savePreviewDraft(path, convArg)
    }
    const onSaveAllRequest = (e: Event) => {
      const detail = (e as CustomEvent<{ conversationId?: string | null; all?: boolean; resolve?: (ok?: boolean) => void }>).detail ?? {}
      const all = detail.all === true
      const targetConv = detail.conversationId === undefined ? convArg : detail.conversationId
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
  }, [key, convArg])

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
        {displayPath ? <PreviewContent key={displayPath} path={displayPath} reloadTick={reloadTicks[displayPath] ?? 0} conversationId={conversationId ?? null} /> : null}
      </div>
      <EditorStatusBar conversationId={conversationId} />
    </div>
  )
}
