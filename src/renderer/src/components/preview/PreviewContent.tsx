// ── Preview content dispatcher (PLAN-preview-pane §设计3; PLAN-preview-edit
// T2/T3) ── Loads the file (read guard applies main-side via UTIL_READ_FILE)
// and hands the text to the per-kind renderer — or, in edit mode, to the
// zero-dep FileEditor. Re-reads when the tab's reload tick is bumped (agent
// write/edit events) or the path changes; every re-read funnels through
// conflictDecision (stores/preview-edit.ts), which is also what keeps a
// dirty draft alive across tab switches (the component remounts, the draft
// lives in the store).

import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { Button, message } from 'antd'
import { ReloadOutlined, WarningOutlined } from '@ant-design/icons'
import { detectFileKind, isPreviewable, extensionOf, looksLikeText, resolveFileKind, type FileKind } from '../../../../shared/preview/file-kind'
import { capPreviewText, previewLimitLabel, MAX_TEXT_SNIFF_BYTES } from '../../../../shared/preview/view-cap'
import { reconstructPreChangeText } from '../../../../shared/diff/reconstruct-baseline'
import { taskBaselineText, type TaskBaseline } from '../../../../shared/preview/task-baseline'
import { MarkdownPreview } from './MarkdownPreview'
import { Skeleton } from '../common/Skeleton'
import { EmptyState } from '../common/EmptyState'
import { CsvPreview } from './CsvPreview'
import { HtmlPreview } from './HtmlPreview'
import { FileEditor } from './FileEditor'
import { ElementEditPanel } from './ElementEditPanel'
import { XlsxPreview } from './XlsxPreview'
import { PdfPreview } from './PdfPreview'
import { PptxPreview } from './PptxPreview'
import { FallbackCard } from './FallbackCard'
import { FileInfoBar } from './FileInfoBar'
import { ImagePreview } from './ImagePreview'
import { useTranslation } from '../../i18n/useTranslation'
import { DRAFT_CONVERSATION_KEY, usePreviewPaneStore, type PreviewReviewMode } from '../../stores/previewPaneStore'
import { useHtmlEditStore } from '../../stores/htmlEditStore'
import { ensurePreviewAutosaveScheduler } from './preview-save'
import {
  makeDraftFromDisk,
  makeRebasedDraft,
  conflictDecision,
  effectivePreviewMode,
  isDirty,
  isEditableSize,
  keepDraftOverExternalDisk,
  MAX_EDITABLE_BYTES,
} from '../../stores/preview-edit'

// The one preview whose engine is a STATIC import: DocxPreview pulls
// docx-preview at module scope, while the other three `await import()` theirs
// (pdfjs-dist / exceljs / fflate) inside the load effect. PreviewPane is
// mounted by the always-open workbench shell, so without this the engine rides
// the entry chunk of a launch that may never open a .docx.
const LazyDocxPreview = React.lazy(async () => ({ default: (await import('./DocxPreview')).DocxPreview }))

// 预览即编辑（2026-12-31）：markdown view 态的所见即所得编辑器（Milkdown
// chunk，ProseMirror + remark）——与 CodeMirror 同款 React.lazy 分包纪律。
const LazyMarkdownWysiwyg = React.lazy(async () => ({ default: (await import('./MarkdownWysiwyg')).default }))

/** How long the reveal flash stays before the target is consumed and the
 *  highlight drops (PLAN-ide-linkage 1b). */
const REVEAL_FLASH_MS = 1800

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; text: string; truncated: boolean }
  | { status: 'binary' }
  | { status: 'missing' }
  | { status: 'error' }

/** Kinds whose source text can be edited in place (D1): markdown / text(代码)
 *  / html(源码) / csv(文本方式). Image is read-only; office/binary keep the
 *  fallback card. */
function isEditableKind(kind: FileKind): boolean {
  return kind === 'markdown' || kind === 'text' || kind === 'csv' || kind === 'html'
}

/** Read a text file through the util bridge. Images skip the read — the
 *  <img> streams bytes straight from local-file://. Office kinds skip too:
 *  their rich renderers re-read the bytes themselves (readFileBinary), so a
 *  utf-8 read here was a guaranteed-mangled full copy nobody consumed (M11).
 *  The text is capped at MAX_PREVIEW_CHARS (view-cap.ts): the pane renders
 *  spans per line, so a multi-megabyte read was a renderer freeze — the cap
 *  and its honest notice apply to VIEW only; the editor keeps its own gate
 *  (MAX_EDITABLE_BYTES), and reveal still anchors against the capped text. */
function usePreviewFile(
  path: string,
  kind: FileKind,
  reloadTick: number,
  conversationId: string | null,
): { state: LoadState; reload: () => void } {
  const [state, setState] = useState<LoadState>({ status: 'loading' })

  const load = useCallback(() => {
    if (kind === 'image' || kind === 'office') {
      setState({ status: 'ready', text: '', truncated: false })
      return
    }
    // Keep an already-rendered file on screen while a reload read is in
    // flight (autosave and agent writes bump the tick often): swapping to the
    // skeleton unmounted the editor and flashed white on every save. Initial
    // loads (and retries from error/missing) still show the loading state.
    setState((prev) => (prev.status === 'ready' ? prev : { status: 'loading' }))
    const applyText = (text: string | null) => {
      if (text === null) {
        setState({ status: 'missing' })
        return
      }
      // Unknown-extension fallback: the file was read as UTF-8; reject it as
      // binary here, before the capped text is published or rendered.
      if (kind === 'binary' && !looksLikeText(text)) {
        setState({ status: 'binary' })
        return
      }
      // Deliberately NOT in a startTransition: the sync loading render
      // would commit first (default lane beats the transition lane), so
      // every reload visibly unmounted and remounted the editor (caught
      // by probe-preview-edit's NOT-remounted check). The ready render is
      // cheap since fast-code.ts — no transition needed.
      const capped = capPreviewText(text)
      // Publish for the agent-diff capture (2026-11-01): usePreviewPaneSync
      // snapshots this at the completion event as the PRE-change text. Scoped
      // per conversation so two tasks sharing a workspace never mix bases.
      // Imperative write — nobody subscribes, zero re-render cost.
      usePreviewPaneStore.getState().noteLoadedText(conversationId, path, capped.text)
      setState({ status: 'ready', text: capped.text, truncated: capped.truncated })
    }
    if (kind === 'binary') {
      // Content sniff for unknown extensions: stat first so a huge binary is
      // never pulled across IPC just to learn it is binary.
      window.electronAPI
        .getFileStat(path)
        .then((stat) => {
          if (!stat) {
            setState({ status: 'missing' })
            return
          }
          if (stat.isDirectory || stat.size > MAX_TEXT_SNIFF_BYTES) {
            setState({ status: 'binary' })
            return
          }
          return window.electronAPI.readFile(path).then(applyText)
        })
        .catch(() => setState({ status: 'error' }))
      return
    }
    window.electronAPI
      .readFile(path)
      .then(applyText)
      .catch(() => setState({ status: 'error' }))
  }, [path, kind, conversationId])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- load() marks the pane 'loading' before its await; that state belongs to the async load
    load()
  }, [load, reloadTick])

  return { state, reload: load }
}

function ErrorCard({ missing, onRetry }: { missing: boolean; onRetry: () => void }): React.ReactElement {
  const { t } = useTranslation()
  return (
    <EmptyState
      title={missing ? t('previewPane.notFound') : t('previewPane.loadError')}
      action={
        <Button size="small" icon={<ReloadOutlined style={{ fontSize: 12 }} />} onClick={onRetry}>
          {t('previewPane.retry')}
        </Button>
      }
    />
  )
}

/** The view-cap notice (view-cap.ts): the text was truncated at read time.
 *  Sticky so the reason a file is cut stays visible while scrolling the part
 *  that did render. The i18n key is static — the cap constant and the label
 *  derive from the same module. */
function TruncationNotice({ show, children }: { show: boolean; children: React.ReactNode }): React.ReactElement {
  const { t } = useTranslation()
  if (!show) return <>{children}</>
  return (
    <>
      <div
        data-pm-preview-truncated
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 2,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '5px 12px',
          background: 'var(--pm-warn-bg)',
          borderBottom: '1px solid var(--pm-warn-border)',
          fontSize: 11,
          color: 'var(--pm-warn)',
          flexShrink: 0,
        }}
      >
        <WarningOutlined style={{ fontSize: 12, flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 0 }}>{t('previewPane.viewTruncated', { limit: previewLimitLabel() })}</span>
      </div>
      {children}
    </>
  )
}

/** The D7 banner: shown only while an external change is waiting on the
 *  user's decision. 重新加载 discards the draft; 保留我的修改 clears the
 *  mark — the next save overwrites the external change. `diskText` is the
 *  freshly-read external text, adopted as the next expectContent gate. */
function ConflictBanner({ path, diskText }: { path: string; diskText: string }): React.ReactElement {
  const { t } = useTranslation()
  const store = usePreviewPaneStore.getState()
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '6px 12px',
        background: 'var(--pm-warn-bg)',
        borderBottom: '1px solid var(--pm-warn-border)',
        fontSize: 12,
        color: 'var(--pm-warn)',
        flexShrink: 0,
      }}
    >
      <WarningOutlined style={{ fontSize: 13, flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0 }}>{t('previewPane.conflictBanner')}</span>
      <Button
        size="small"
        onClick={() => {
          store.clearDraft(path)
          store.clearExternalChange(path)
          store.bumpReload(path)
        }}
      >
        {t('previewPane.conflictReload')}
      </Button>
      <Button
        size="small"
        type="primary"
        onClick={() => {
          const draft = store.drafts[path]
          if (draft) store.setDraft(path, keepDraftOverExternalDisk(draft, diskText))
          store.clearExternalChange(path)
        }}
      >
        {t('previewPane.conflictKeep')}
      </Button>
    </div>
  )
}

/** PLAN-office-editing T16: office documents render as read-only markdown via
 *  the same conversion the `read` tool uses (read-cache makes the mtime the
 *  only invalidation needed). A failed conversion falls back to the card.
 *  DOCX no longer lands here — see the dispatcher below. */
function OfficePreview({ path, kind }: { path: string; kind: FileKind }): React.ReactElement {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [markdown, setMarkdown] = useState('')
  useEffect(() => {
    let alive = true
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the async conversion loading mark, set before convertFileToMarkdown resolves
    setState('loading')
    window.electronAPI.convertFileToMarkdown(path)
      .then((result) => {
        if (!alive) return
        if (result && result.content) {
          setMarkdown(result.content)
          setState('ready')
        } else {
          setState('error')
        }
      })
      .catch(() => { if (alive) setState('error') })
    return () => { alive = false }
  }, [path])

  if (state === 'loading') return <Skeleton lines={8} label="正在加载" style={{ padding: 24 }} />
  if (state === 'error') return <FallbackCard path={path} kind={kind} />
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '12px 16px' }}>
        <pre style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13, lineHeight: 1.7, color: 'var(--pm-text-strong)', fontFamily: 'inherit' }}>{markdown}</pre>
      </div>
      <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', padding: '4px 12px', borderTop: '1px solid var(--pm-border-hairline)' }}>
        <FileInfoBar path={path} />
      </div>
    </div>
  )
}

/** 渲染/差异 双模式视图（markdown 2026-12-22 先例；2026-12-27 user「html 文件
 *  也需要和 md 文件一样，分【渲染】、【差异】」）：顶条「AI 改动」+ 右侧分段
 *  钮；差异半边复用只读 FileEditor + 审阅基线（viewDiffBase），渲染半边由
 *  各类型自带。仅在「有审阅基线且文件相对它有变化」时挂载。 */
function RenderedDiffPane({
  path,
  conversationId,
  diffOn,
  rendered,
  diff,
}: {
  path: string
  conversationId: string | null
  diffOn: boolean
  rendered: React.ReactElement
  diff: React.ReactElement
}): React.ReactElement {
  const { t } = useTranslation()
  const segmentStyle = (active: boolean): React.CSSProperties => ({
    border: 'none',
    cursor: 'pointer',
    height: 20,
    padding: '0 8px',
    borderRadius: 4,
    fontSize: 11,
    lineHeight: '20px',
    background: active ? 'var(--pm-bg)' : 'transparent',
    color: active ? 'var(--pm-text-strong)' : 'var(--pm-text-muted)',
  })
  return (
    <div data-pm-md-diff style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <div
        data-pm-md-diff-bar
        style={{
          height: 30,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '0 10px',
          borderBottom: '1px solid var(--pm-separator-faint)',
          background: 'var(--pm-bg)',
        }}
      >
        <span style={{ fontSize: 11, color: 'var(--pm-text-muted)' }}>{t('previewPane.mdDiffLabel')}</span>
        <div
          role="group"
          data-pm-md-diff-toggle
          style={{ marginLeft: 'auto', display: 'inline-flex', padding: 2, borderRadius: 6, background: 'var(--pm-code-bg)' }}
        >
          <button
            type="button"
            data-pm-md-diff-rendered
            aria-pressed={!diffOn}
            style={segmentStyle(!diffOn)}
            onClick={() => usePreviewPaneStore.getState().setDiffVisible(conversationId, path, false)}
          >
            {t('previewPane.mdDiffRendered')}
          </button>
          <button
            type="button"
            data-pm-md-diff-source
            aria-pressed={diffOn}
            style={segmentStyle(diffOn)}
            onClick={() => usePreviewPaneStore.getState().setDiffVisible(conversationId, path, true)}
          >
            {t('previewPane.mdDiffSource')}
          </button>
        </div>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>{diffOn ? diff : rendered}</div>
    </div>
  )
}

/** 审阅条（2027-01-02 审阅/编辑解耦）：AI 改动存在时展示当前呈现模式；
 *  'diff' = 完整 diff，'edit' = 正常编辑 + 轻量标记。按钮只切换呈现，不修改
 *  基线也不产生接受/拒绝动作。 */
function ReviewBar({
  path,
  conversationId,
  mode,
  canEdit,
}: {
  path: string
  conversationId: string | null
  mode: PreviewReviewMode
  canEdit: boolean
}): React.ReactElement {
  const { t } = useTranslation()
  return (
    <div
      data-pm-review-bar
      data-pm-review-mode={mode}
      style={{
        height: 28,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '0 10px',
        borderBottom: '1px solid var(--pm-separator-faint)',
        background: 'var(--pm-bg)',
      }}
    >
      <span style={{ fontSize: 11, color: 'var(--pm-text-muted)' }}>{t('previewPane.mdDiffLabel')}</span>
      {canEdit && (
        <button
          type="button"
          data-pm-review-action
          onClick={() =>
            usePreviewPaneStore.getState().setReviewMode(conversationId, path, mode === 'diff' ? 'edit' : 'diff')
          }
          style={{
            marginLeft: 'auto',
            border: '1px solid var(--pm-border-hairline)',
            background: 'var(--pm-bg)',
            color: 'var(--pm-text-strong)',
            borderRadius: 4,
            height: 20,
            padding: '0 8px',
            fontSize: 11,
            cursor: 'pointer',
          }}
        >
          {mode === 'diff' ? t('previewPane.edit') : t('previewPane.reviewCompare')}
        </button>
      )}
    </div>
  )
}

export function PreviewContent({
  path,
  reloadTick,
  conversationId = null,
}: {
  path: string
  reloadTick: number
  conversationId?: string | null
}): React.ReactElement {
  const { t } = useTranslation()
  const convKey = conversationId ?? DRAFT_CONVERSATION_KEY
  const detectedKind = detectFileKind(path)
  const { state, reload } = usePreviewFile(path, detectedKind, reloadTick, conversationId)
  // Unknown extension / extension-less file whose loaded content sniffed as
  // text: treat it as the ordinary text kind from here on (CM view + edit).
  const kind = resolveFileKind(path, state.status === 'ready' ? state.text : undefined)
  const explicitMode = usePreviewPaneStore((s) => s.previewModes[path])
  const immersiveDefaultEdit = usePreviewPaneStore((s) => s.immersiveDefaultEdit)
  const mode = effectivePreviewMode(explicitMode, kind, immersiveDefaultEdit)
  const editMode = mode === 'source'
  // 与 PreviewPane 的开关同一个闸（review 2026-09-18 M10）：模式残留 + 文件
  // 超限时回落到只读视图，而不是带着几 MB 文本进元素模式。
  const oversized = usePreviewPaneStore((s) => !!s.oversized[path])
  const elementMode = mode === 'element' && kind === 'html' && !oversized
  const draft = usePreviewPaneStore((s) => s.drafts[path])
  const externalChange = usePreviewPaneStore((s) => !!s.externalChanges[path])
  const reveal = usePreviewPaneStore((s) => s.revealTargets[path])
  const [revealLine, setRevealLine] = useState<number | null>(null)
  // Agent-change review diff (2026-11-01 pivot; 2027-01-02 审阅/编辑解耦):
  // full diff in review mode, light markers in edit mode; both compare against
  // the fixed task baseline and never draw accept/reject controls.
  const diffOn = usePreviewPaneStore((s) => s.diffVisible[convKey]?.[path] ?? true)
  const agentBaseline = usePreviewPaneStore((s) => s.agentDiffBases[convKey]?.[path])
  const agentBase = taskBaselineText(agentBaseline)
  // 审阅/编辑解耦（2027-01-02）：diff 不再由草稿是否干净决定，基线在整轮
  // 内固定；用户输入只切呈现模式（edit → 轻量标记），不撤掉 diff 信息。
  // 其余类型维持 !editMode 口径（差异半边本就是 RenderedDiffPane 的只读
  // FileEditor, 由显式 渲染/差异 切换驱动）。
  const storedReviewMode = usePreviewPaneStore((s) => s.reviewModes[convKey]?.[path])
  const draftDirty = !!draft && isDirty(draft)
  const textValue = draft?.content ?? (state.status === 'ready' ? state.text : '')
  const agentDiffAvailable =
    agentBase != null && (kind === 'text' ? textValue !== agentBase : state.status === 'ready' && state.text !== agentBase)
  const viewDiffBase = diffOn && agentDiffAvailable && (kind === 'text' || !editMode) ? agentBase : null
  // 未读 AI 改动首次打开默认完整 diff；脏草稿（正在编辑）默认 edit，避免把
  // 用户从编辑态抢走；用户显式切换写入 reviewModes 后跨标签页记住。
  const textReviewMode: PreviewReviewMode = !diffOn ? 'edit' : (storedReviewMode ?? (draftDirty ? 'edit' : 'diff'))

  // Restore the current user turn's persisted baseline when a file is opened
  // or reopened (or after an app restart): the completion event is not the
  // only moment a review can appear — the main-side snapshot outlives the
  // renderer store. A present store copy wins; sync owns new-change captures,
  // and the epoch guard drops a late IPC reply if a new user turn reset the
  // conversation meanwhile. Draft conversations → no baseline.
  useEffect(() => {
    if (!conversationId || !isEditableKind(detectedKind)) return
    let cancelled = false
    const epochBefore = usePreviewPaneStore.getState().agentDiffEpochs[convKey] ?? 0
    void (async () => {
      let baseline: TaskBaseline | null = null
      try {
        baseline = await window.electronAPI.getTaskBaseline(conversationId, path)
      } catch {
        return
      }
      if (cancelled || !baseline) return
      const st = usePreviewPaneStore.getState()
      if ((st.agentDiffEpochs[convKey] ?? 0) !== epochBefore) return
      if (st.agentDiffBases[convKey]?.[path]) return
      st.setAgentDiffBase(conversationId, path, baseline)
      st.clearAgentDiffCapture(conversationId, path)
    })()
    return () => {
      cancelled = true
    }
  }, [conversationId, convKey, path, detectedKind])

  // ── Reveal (PLAN-ide-linkage 1b): a completed edit (agent sync) or a tool
  // card click anchored this path — locate the target line in the fresh text
  // and hand it to the CM instance (the unified FileEditor), then consume the
  // target after the flash. The
  // tick guard keeps a second reveal from being cancelled by the first one's
  // expiry timer. Only the code view has a coordinate system to land on; every
  // other kind consumes-and-drops. A text anchor that no longer matches (the
  // disk moved on) is consumed immediately — no scroll is better than a wrong
  // scroll. ──
  useEffect(() => {
    if (!reveal) return
    if (state.status !== 'ready' || kind !== 'text') return
    const target = reveal.target
    let line: number | null = null
    if (target.mode === 'line') {
      line = target.line
    } else {
      const lines = state.text.split('\n')
      const idx = lines.findIndex((l) => l.trim().startsWith(target.text))
      if (idx >= 0) line = idx + 1
    }
    if (line == null) {
      usePreviewPaneStore.getState().consumeReveal(path)
      return
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- derived state of the loaded text, the same shape as the conflict decision above
    setRevealLine(line)
    const capturedTick = reveal.tick
    const timer = window.setTimeout(() => {
      const st = usePreviewPaneStore.getState()
      if (st.revealTargets[path]?.tick === capturedTick) {
        st.consumeReveal(path)
        setRevealLine(null)
      }
    }, REVEAL_FLASH_MS)
    return () => window.clearTimeout(timer)
  }, [reveal, state, kind, path])

  // Draft write-through, shared by the text branch's edit half and the
  // generic edit branch below — one draft shape, one setter. Only reachable
  // from the editor, which only renders on 'ready' (the narrowing is for the
  // type, not a runtime path).
  const updateDraft = useCallback(
    (next: string) => {
      ensurePreviewAutosaveScheduler()
      const st = usePreviewPaneStore.getState()
      // 用户输入进入编辑态并记住；远程采用（external value adoption）回传
      // 的 next 等于当前盘文，不应把刚落地的 AI 改动直接切回 edit。
      if (kind === 'text' && state.status === 'ready' && next !== state.text && st.reviewModes[convKey]?.[path] !== 'edit') {
        st.setReviewMode(conversationId, path, 'edit')
      }
      const disk = state.status === 'ready' ? state.text : ''
      const entry = st.drafts[path] ?? makeDraftFromDisk(disk)
      st.setDraft(path, { ...entry, content: next })
      if (st.saveStates[path]) st.setSaveState(path, null)
    },
    [path, state, kind, convKey, conversationId],
  )

  // ── 预览即编辑（2027-01-01）：text/代码文件 view 态直接可编辑，不再需要在
  // 「预览」「编辑」间切换。回落门与 WYSIWYG 同款：截断/超大保持只读（在截断
  // 文本上编辑再保存=丢数据）；字符数上界先做一道便宜的粗筛，精确字节门由
  // 上面的 effect 发布的 oversized 旗补齐。──
  const textEditable =
    state.status === 'ready' && !state.truncated && !oversized && state.text.length <= MAX_EDITABLE_BYTES
  // 截断/超大只读回落时始终用完整 diff（无法编辑就不进入轻量标记态）。
  const textReviewDisplay: PreviewReviewMode = textEditable ? textReviewMode : 'diff'
  const textReviewStyle: 'full' | 'markers' = textReviewDisplay === 'edit' ? 'markers' : 'full'

  // ── 预览即编辑（2026-12-31）：markdown view 态挂所见即所得编辑器。──
  // 回落门：截断（>2M 字符帽，编辑半截文本再保存=丢数据）或超 1MB
  // （MAX_EDITABLE_BYTES，oversized 旗已由下面的决策 effect 发布）不进
  // WYSIWYG，保持只读 MarkdownPreview；全空白文件也不进——remark 解析空串
  // 产出的空 doc 不满足 ProseMirror 的 block+ 内容约束，editor create 直接
  // 失败（空文件的编辑路径走 ⋯菜单的「源码」）。
  const wysiwygActive =
    // /\S/.test 而不是 trim()：门在每次渲染求值，trim 会整串拷贝（≤1MB），
    // 正则扫到首个非空白即停。
    !editMode && kind === 'markdown' && state.status === 'ready' && !state.truncated && !oversized && /\S/.test(state.text)

  // WYSIWYG 的 rebase 臂：编辑器对 remark 规整后的首帧序列化对账。脏草稿是
  // 用户的事实源，不碰；干净草稿/无草稿时把规整文本同时落成 content+baseline
  // （makeRebasedDraft）——打开文件不产生假脏、不触发写盘；序列化与盘上文
  // 本一致时连草稿都不建。
  const rebaseWysiwygText = useCallback(
    (serialized: string) => {
      if (state.status !== 'ready') return
      const st = usePreviewPaneStore.getState()
      const entry = st.drafts[path]
      if (entry && isDirty(entry)) return
      if (!entry && serialized === makeDraftFromDisk(state.text).baseline) return
      st.setDraft(path, makeRebasedDraft(state.text, serialized))
    },
    [path, state],
  )

  // WYSIWYG 的重置令牌：仅在外部采用/重读采用（clean-or-absent 草稿下的新
  // 盘上文本）时 bump——用户正在打字（脏）绝不重置文档。组件侧对等值跳过，
  // 干净保存自己的重读不搅动光标。
  const [wysiwygEpoch, setWysiwygEpoch] = useState(0)
  useEffect(() => {
    if (state.status !== 'ready') return
    const entry = usePreviewPaneStore.getState().drafts[path]
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 派生自新读盘文的重置令牌（同 conflictDecision/reveal 的 effect 形态）
    if (!entry || !isDirty(entry)) setWysiwygEpoch((e) => e + 1)
  }, [state, path])

  // 丢字修复（2026-12-31 三轮）：reset 撞上 listener 防抖窗口内的未落账击键
  // 时，编辑器把实时文档交回来——按「用户内容」落草稿并标外部改动弹冲突横
  // 幅（保留我的修改 = 以盘上新文为 expectContent 写回实时文档），绝不静默
  // 替换。复用 ConflictBanner 的两条出路，语义与源码态的外部改动一致。
  const keepLiveOverExternal = useCallback(
    (live: string) => {
      if (state.status !== 'ready') return
      const st = usePreviewPaneStore.getState()
      const entry = st.drafts[path] ?? makeDraftFromDisk(state.text)
      st.setDraft(path, { ...entry, content: live })
      st.markExternalChange(path)
    },
    [path, state],
  )

  // 快赢包（2026-12-31 增强）：WYSIWYG 内 ⌘/Ctrl+Click 链接交给系统浏览器
  // （与 WebChip 同一桥：openExternal）；普通点击仍是定位光标编辑链接文字。
  const openWysiwygLink = useCallback((href: string) => {
    if (/^(https?:|mailto:)/i.test(href)) {
      window.electronAPI.openExternal(href).catch(() => {})
    }
  }, [])

  // 粘贴图片落盘：原始字节经 savePasteImage 写 ~/.pulsemind/tmp/paste-image/
  // （不经 JPEG 重编码，截图文字不糊），回正斜杠路径供 ![](path) 引用与
  // rewriteImageSrc / LocalImage 的 local-file:// 改写。
  const pasteWysiwygImage = useCallback(async (file: File): Promise<string | null> => {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      let binary = ''
      const CHUNK = 0x8000
      for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
      }
      const base64 = btoa(binary)
      const ext = (file.type.split('/')[1] || 'png').toLowerCase().replace('jpeg', 'jpg')
      const res = await window.electronAPI.savePasteImage(base64, ext)
      if (!res?.success || !res.path) return null
      return res.path.replace(/\\/g, '/')
    } catch {
      return null
    }
  }, [])

  const wysiwygEl = wysiwygActive ? (
    <Suspense fallback={<Skeleton lines={10} label="正在加载编辑器" style={{ padding: 24 }} />}>
      <LazyMarkdownWysiwyg
        value={state.status === 'ready' ? draft?.content ?? state.text : ''}
        path={path}
        onChange={updateDraft}
        onInitText={rebaseWysiwygText}
        onSave={() => {
          // 与 CM 的 ⌘S 同一条缝：工具栏/菜单的保存钮拥有真正的写序列。
          window.dispatchEvent(new CustomEvent('pulsemind-preview-save', { detail: path }))
        }}
        resetToken={wysiwygEpoch}
        onLiveDrift={keepLiveOverExternal}
        onOpenLink={openWysiwygLink}
        onPasteImage={pasteWysiwygImage}
      />
    </Suspense>
  ) : null

  // Every freshly-read disk text funnels through the conflict decision
  // (PLAN-preview-edit T3/D7). The initial load has no decision to make
  // (no draft → nothing); a remount with a persisted dirty draft and an
  // unchanged disk lands on 'same' — the banner logic is exactly the same
  // code path as the agent-write case.
  useEffect(() => {
    if (state.status !== 'ready') return
    const st = usePreviewPaneStore.getState()
    // Publish the size gate (D8) — the toolbar's edit toggle reads it.
    const bytes = new TextEncoder().encode(state.text).length
    st.setOversized(path, isEditableKind(kind) && bytes > MAX_EDITABLE_BYTES)
    const existing = st.drafts[path]
    if (existing) {
      const decision = conflictDecision(isDirty(existing), state.text, existing.baseline)
      if (decision === 'conflict') {
        st.markExternalChange(path)
        return
      }
      st.clearExternalChange(path)
      if (decision === 'silent-refresh') {
        // Clean draft: adopt the new disk text as the new baseline.
        st.setDraft(path, makeDraftFromDisk(state.text))
      }
    }
    // Element-edit session: an agent write landed while we were not looking.
    // D8 of the element-edit plan: reload + CLEAR the undo stack + tell the
    // user. The re-read equals the session text when the tick came from our
    // own undo/AI write (they adopt first, bump after), so no spurious reload.
    if (elementMode) {
      const session = useHtmlEditStore.getState().sessions[path]
      if (session && session.fileText !== state.text) {
        useHtmlEditStore.getState().handleExternalChange(path, state.text)
        st.bumpReload(path)
        void message.info(t('htmlEdit.externalChange'))
      }
    }
    // state.text IS a dependency: the whole point is to re-decide on every
    // fresh read (a reload tick re-reads the same path, so `path`/`status`
    // alone never change).
  }, [state, path, kind, elementMode, t])

  // Resolve a pending agent-diff RECONSTRUCTION (2026-11-01) once the
  // post-change read has landed: the edit tool's old_str/new_str rebuilds the
  // pre-change text from the fresh disk text. `seen === state` means this
  // ready object is still the PRE-spec read (the reload the sync triggered
  // hasn't completed) — wait. A fresh mount resolves on its first ready (the
  // sync staged the spec before openFile, so the mount read IS post-change).
  // (When the pane held the file, the sync set the base directly — no spec.)
  const lastReadyRef = useRef<LoadState | null>(null)
  useEffect(() => {
    if (state.status !== 'ready') return
    const st = usePreviewPaneStore.getState()
    const spec = st.agentDiffCaptures[convKey]?.[path]
    const seen = lastReadyRef.current
    lastReadyRef.current = state
    if (!spec || seen === state) return
    const after = state.text
    // Shared with the unit tests (src/shared/diff/reconstruct-baseline.ts,
    // review_20261103 中5) — the inline version carried a `$`-pattern and a
    // CRLF defect the hand-copied test could never see.
    const before = reconstructPreChangeText(after, spec)
    st.setAgentDiffBase(conversationId, path, { kind: 'text', content: before })
    st.clearAgentDiffCapture(conversationId, path)
    // A new review auto-shows (auto-show ruling reused): an explicit earlier
    // 隐藏改动 must not swallow the NEXT agent change. 脏草稿仍在编辑态时
    // 保持编辑态（不把完整 diff/差异半边强行推到正在输入的文件上）。
    const liveDraft = st.drafts[path]
    const liveDirty = !!liveDraft && isDirty(liveDraft)
    if (!liveDirty) st.setDiffVisible(conversationId, path, true)
    st.setReviewMode(conversationId, path, liveDirty ? 'edit' : 'diff')
  }, [state, path, convKey, conversationId])

  if (kind === 'image') return <ImagePreview path={path} />
  if (kind === 'office') {
    // DOCX renders itself (layout / styles / images) via docx-preview, XLSX
    // renders its grid via the same exceljs build the edit engine uses, PDF
    // rasterises its pages via pdfjs-dist, and PPTX renders slide pages from
    // its own OOXML model (PLAN-pptx-preview); the remaining office formats
    // (doc / xls / ppt) keep the markitdown → raw-text path.
    const ext = extensionOf(path)
    if (ext === 'docx') {
      return (
        <Suspense fallback={null}>
          <LazyDocxPreview path={path} kind={kind} reloadTick={reloadTick} />
        </Suspense>
      )
    }
    if (ext === 'xlsx') return <XlsxPreview path={path} kind={kind} reloadTick={reloadTick} />
    if (ext === 'pdf') return <PdfPreview path={path} kind={kind} reloadTick={reloadTick} />
    if (ext === 'pptx') return <PptxPreview path={path} kind={kind} reloadTick={reloadTick} />
    return <OfficePreview path={path} kind={kind} />
  }
  // A binary-unknown file waits on the sniff read before deciding between the
  // text renderer and the fallback card — don't flash the card mid-flight.
  if (!isPreviewable(kind) && state.status === 'loading') {
    return <Skeleton lines={8} label="正在加载" style={{ padding: 24 }} />
  }
  if (!isPreviewable(kind)) return <FallbackCard path={path} kind={kind} />

  if (state.status === 'loading') {
    return <Skeleton lines={8} label="正在加载" style={{ padding: 24 }} />
  }
  if (state.status !== 'ready') {
    return <ErrorCard missing={state.status === 'missing'} onRetry={reload} />
  }

  // ── Element mode (PLAN-html-element-edit M3): the picker-filled iframe +
  // the bottom strip. The textarea size gate does not apply here — nothing
  // renders megabytes of text. ──
  if (elementMode) {
    return (
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <div style={{ flex: 1, minHeight: 0 }}>
          <HtmlPreview path={path} reloadTick={reloadTick} text={state.text} elementMode />
        </div>
        <ElementEditPanel path={path} />
      </div>
    )
  }

  // ── Edit mode size gate (D1/D3): markdown / csv / html edit their SOURCE
  // text. text 在 view 态已直接可编辑，超大/截断回落只读 CM（textEditable），
  // 不再走「编辑态 tooLarge」分支。 ──
  if (editMode && isEditableKind(kind) && kind !== 'text') {
    const bytes = new TextEncoder().encode(state.text).length
    if (!isEditableSize(bytes)) {
      return (
        <div style={{ padding: 24, textAlign: 'center', color: 'var(--pm-text-muted)', fontSize: 13 }}>
          {t('previewPane.tooLarge')}
        </div>
      )
    }
  }

  // ── text: the unified CM instance (PLAN-codemirror-view) — 预览即编辑
  // （2027-01-01）：view 态直接可编辑，不再有查看/编辑翻转。只有截断/超大
  // （textEditable=false）才以只读形态呈现。草稿接线常开（与 WYSIWYG 同款），
  // 草稿经 store 跨标签页保留；冲突横幅在可编辑态同样在场。 ──
  if (kind === 'text') {
    const body = (
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {textEditable && externalChange && <ConflictBanner path={path} diskText={state.text} />}
        {viewDiffBase != null && (
          <ReviewBar
            path={path}
            conversationId={conversationId}
            mode={textReviewDisplay}
            canEdit={textEditable}
          />
        )}
        <div style={{ flex: 1, minHeight: 0 }}>
          <FileEditor
            value={draft?.content ?? state.text}
            path={path}
            onChange={textEditable ? updateDraft : undefined}
            onSave={
              textEditable
                ? () => {
                    // The toolbar's save button owns the actual write; dispatch
                    // a custom event so ⌘S in the editor and the button share
                    // one path.
                    window.dispatchEvent(new CustomEvent('pulsemind-preview-save', { detail: path }))
                  }
                : undefined
            }
            readOnly={!textEditable}
            revealLine={revealLine}
            viewDiffBase={viewDiffBase}
            reviewDiffStyle={textReviewStyle}
          />
        </div>
      </div>
    )
    // 截断/超大（textEditable=false）时只读展示并挂上提示；可编辑态文本
    // ≤ MAX_EDITABLE_BYTES 远小于 2M 渲染帽，提示不出现。
    return <TruncationNotice show={state.truncated}>{body}</TruncationNotice>
  }

  // ── Edit mode (D1/D3): markdown / csv / html (text returned above).
  // Display text prefers the store draft (survives tab switches and agent
  // conflicts). ──
  if (editMode && isEditableKind(kind)) {
    const value = draft?.content ?? state.text
    return (
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {externalChange && <ConflictBanner path={path} diskText={state.text} />}
        <div style={{ flex: 1, minHeight: 0 }}>
          <FileEditor
            value={value}
            path={path}
            onChange={updateDraft}
            onSave={() => {
              // The toolbar's save button owns the actual write; dispatch a
              // custom event so ⌘S in the editor and the button share one path.
              window.dispatchEvent(new CustomEvent('pulsemind-preview-save', { detail: path }))
            }}
          />
        </div>
      </div>
    )
  }

  if (kind === 'markdown') {
    // Markdown view 态（2026-12-31 起即所见即所得编辑器）：agent 改动审阅仍走
    // 渲染/差异双模式（2026-12-22 先例）——差异半边不变（只读 merge），渲染
    // 半边换成同一台 WYSIWYG。回落门（截断/超大）保持只读 MarkdownPreview。
    // 冲突横幅在 WYSIWYG 可编辑的两条路径上都要在场（源码态分支已有）。
    const markdownDiffAvailable = !editMode && agentBase != null && state.status === 'ready' && state.text !== agentBase
    const renderedHalf = wysiwygEl ?? <TruncationNotice show={state.truncated}><MarkdownPreview text={state.text} /></TruncationNotice>
    const mdBody = markdownDiffAvailable ? (
      <RenderedDiffPane
        path={path}
        conversationId={conversationId}
        diffOn={diffOn}
        rendered={renderedHalf}
        diff={<FileEditor value={state.text} path={path} readOnly viewDiffBase={viewDiffBase} />}
      />
    ) : (
      renderedHalf
    )
    return (
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {wysiwygActive && externalChange && <ConflictBanner path={path} diskText={state.text} />}
        <div style={{ flex: 1, minHeight: 0 }}>{mdBody}</div>
      </div>
    )
  }
  if (kind === 'csv') return <TruncationNotice show={state.truncated}><CsvPreview text={state.text} path={path} /></TruncationNotice>
  if (kind === 'html') {
    // html 与 markdown 同款双模式（2026-12-27 user）：渲染半边保持沙箱 iframe
    // （现状不变），差异半边复用只读 FileEditor + 审阅基线——html 本就是
    // isEditableKind（文本加载 / loadedTexts 上报 / getTaskBaseline 恢复 /
    // agentDiffCaptures 解析四条审阅通路全部现成，只需把视图出口接进来）。
    const htmlDiffAvailable = !editMode && agentBase != null && state.status === 'ready' && state.text !== agentBase
    if (!htmlDiffAvailable) return <HtmlPreview path={path} reloadTick={reloadTick} />
    return (
      <RenderedDiffPane
        path={path}
        conversationId={conversationId}
        diffOn={diffOn}
        rendered={<HtmlPreview path={path} reloadTick={reloadTick} />}
        diff={<FileEditor value={state.text} path={path} readOnly viewDiffBase={viewDiffBase} />}
      />
    )
  }
  return <FallbackCard path={path} kind={kind} />
}
