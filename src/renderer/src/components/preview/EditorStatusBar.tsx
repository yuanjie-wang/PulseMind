// ── Editor status bar (P0-3) ──
// Bottom strip of the preview pane: cursor line/column, selection, language,
// EOL+BOM, effective view/edit mode and dirty/save state. Cursor facts come
// from the zero-import preview-cm-seam (the lazy CodeMirror chunk writes a
// plain snapshot there); draft/path facts come from previewPaneStore.

import React, { useMemo, useState, useSyncExternalStore } from 'react'
import {
  DRAFT_CONVERSATION_KEY,
  openInPreviewPane,
  previewTabKey,
  usePreviewPaneStore,
} from '../../stores/previewPaneStore'
import { detectEol, effectivePreviewMode, isDirty } from '../../stores/preview-edit'
import { extensionOf, resolveFileKind } from '../../../../shared/preview/file-kind'
import { resolveCodeLang } from '../../../../shared/preview/code-lang'
import { countMarkdownWords } from '../../utils/markdown-count'
import {
  getPreviewCmDiagnostics,
  getPreviewCmStatus,
  subscribePreviewCmDiagnostics,
  subscribePreviewCmStatus,
} from './preview-cm-seam'
import { useTranslation } from '../../i18n/useTranslation'

const PROBLEMS_CSS = `
.pm-problems-btn { display: inline-flex; align-items: center; gap: 4px; border: none; background: transparent;
  cursor: pointer; padding: 1px 4px; border-radius: 4px; font: inherit; color: inherit; }
.pm-problems-btn:hover { background: var(--pm-hover); }
.pm-problems-row { display: flex; align-items: baseline; gap: 8px; width: 100%; text-align: left;
  border: none; background: transparent; cursor: pointer; padding: 4px 10px; font: inherit;
  font-size: 11px; color: var(--pm-text); }
.pm-problems-row:hover { background: var(--pm-hover); }
.pm-problems-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; margin-top: 1px; }
.pm-problems-msg { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-problems-loc { flex: none; color: var(--pm-text-faint); font-family: Menlo, Consolas, monospace; }
`

interface Props {
  conversationId: string | undefined
}

export function EditorStatusBar({ conversationId }: Props): React.ReactElement | null {
  const { t } = useTranslation()
  const key = previewTabKey(conversationId)
  const activePath = usePreviewPaneStore((s) => s.activeByConversation[key] ?? null)
  const drafts = usePreviewPaneStore((s) => s.drafts)
  const loadedTexts = usePreviewPaneStore((s) => s.loadedTexts[conversationId ?? DRAFT_CONVERSATION_KEY])
  const previewModes = usePreviewPaneStore((s) => s.previewModes)
  const immersiveDefaultEdit = usePreviewPaneStore((s) => s.immersiveDefaultEdit)
  const saveStates = usePreviewPaneStore((s) => s.saveStates)
  const oversized = usePreviewPaneStore((s) => s.oversized)
  const cmStatus = useSyncExternalStore(subscribePreviewCmStatus, getPreviewCmStatus, getPreviewCmStatus)
  const diagnostics = useSyncExternalStore(subscribePreviewCmDiagnostics, getPreviewCmDiagnostics, getPreviewCmDiagnostics)
  // 问题面板的开关按路径记忆（换文件自然收起，不用 effect 清态）。
  const [problemsOpenFor, setProblemsOpenFor] = useState<string | null>(null)

  // markdown 字数（快赢包）：来源优先草稿（WYSIWYG 实时编辑）再盘文。hook 必须
  // 在早退之前调用（rules-of-hooks：activePath 切换时 hook 数稳定）。
  const wordSource = activePath ? (drafts[activePath]?.content ?? loadedTexts?.[activePath] ?? '') : ''
  const markdownWords = useMemo(() => countMarkdownWords(wordSource), [wordSource])

  if (!activePath) return null

  const entry = drafts[activePath]
  const raw = loadedTexts?.[activePath]
  const kind = resolveFileKind(activePath, raw)
  const eol = entry ? entry.eol : raw ? detectEol(raw) : '\n'
  const bom = entry ? entry.bom : raw ? raw.charCodeAt(0) === 0xfeff : false
  const mode = effectivePreviewMode(previewModes[activePath], kind, immersiveDefaultEdit)
  const dirty = !!entry && isDirty(entry)
  const saveState = saveStates[activePath]
  const langId = resolveCodeLang(extensionOf(activePath))
  const totalLines = cmStatus?.totalLines ?? (entry?.content ?? raw ?? '').split('\n').length

  // markdown 的 view 态是所见即所得编辑器（2026-12-31 预览即编辑）；超大或
  // 全空白文件回落只读渲染时按真话报「查看」。（/\S/.test 同 PreviewContent
  // 的门：避免每次状态栏重渲染对整段盘文做 trim 拷贝。）
  const wysiwygView = mode === 'view' && kind === 'markdown' && !oversized[activePath] && !!raw && /\S/.test(raw)
  // 预览即编辑（2027-01-01）：text 的 view 态也直接可编辑（仅截断/超大回落
  // 只读 CM），状态栏对可编辑的 text view 报「编辑中」而不是「查看」。
  const textDirectEdit = mode === 'view' && kind === 'text' && !oversized[activePath]

  const modeLabel =
    mode === 'source'
      ? t('previewPane.statusEditing')
      : mode === 'element'
        ? t('previewPane.statusElementEditing')
        : wysiwygView
          ? t('previewPane.statusWysiwyg')
          : textDirectEdit
            ? t('previewPane.statusEditing')
            : t('previewPane.statusViewing')
  const saveLabel =
    saveState === 'saving'
      ? t('previewPane.statusSaving')
      : saveState === 'error'
        ? t('previewPane.statusSaveError')
        : dirty
          ? t('previewPane.statusDirty')
          : saveState === 'saved'
            ? t('previewPane.statusSaved')
            : null

  const itemStyle: React.CSSProperties = { whiteSpace: 'nowrap' }

  // 问题条（2027-01-02 刀一）：只认当前活动文件的诊断（换 tab 后旧快照不冒充）。
  const diagItems = diagnostics.path === activePath ? diagnostics.items : []
  const errorCount = diagItems.filter((d) => d.severity === 'error').length
  const warningCount = diagItems.filter((d) => d.severity === 'warning').length
  const showProblems = diagItems.length > 0
  const problemsOpen = problemsOpenFor === activePath && showProblems

  return (
    <div
      data-pm-editor-statusbar
      style={{
        position: 'relative',
        height: 22,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '0 10px',
        borderTop: '1px solid var(--pm-separator-faint)',
        background: 'var(--pm-bg)',
        color: 'var(--pm-text-faint)',
        fontSize: 11,
        overflow: 'hidden',
      }}
    >
      <style>{PROBLEMS_CSS}</style>
      {problemsOpen && (
        <div
          data-pm-editor-problems-panel
          role="listbox"
          aria-label={t('previewPane.problemsTitle')}
          style={{
            position: 'absolute',
            bottom: '100%',
            left: 0,
            right: 0,
            zIndex: 40,
            maxHeight: 220,
            overflow: 'auto',
            background: 'var(--pm-bg)',
            borderTop: '1px solid var(--pm-border-hairline)',
            boxShadow: 'var(--pm-shadow-pop, 0 -6px 18px rgba(0,0,0,.12))',
            padding: '4px 0',
          }}
        >
          {diagItems.map((d, i) => (
            <button
              key={`${d.line}:${d.col}:${d.severity}:${i}`}
              type="button"
              role="option"
              aria-selected={false}
              className="pm-problems-row"
              onClick={() => {
                setProblemsOpenFor(null)
                openInPreviewPane(activePath, { mode: 'line', line: d.line })
              }}
            >
              <span
                className="pm-problems-dot"
                aria-hidden="true"
                style={{
                  background:
                    d.severity === 'error'
                      ? 'var(--pm-error)'
                      : d.severity === 'warning'
                        ? 'var(--pm-warn)'
                        : 'var(--pm-text-muted)',
                }}
              />
              <span className="pm-problems-msg">
                {d.message}
                {d.code ? ` (ts${d.code})` : ''}
              </span>
              <span className="pm-problems-loc">
                {d.line}:{d.col + 1}
              </span>
            </button>
          ))}
        </div>
      )}
      {cmStatus ? (
        <span style={itemStyle}>
          {cmStatus.selectedChars > 0
            ? t('previewPane.statusPositionSelection', {
                line: cmStatus.line,
                column: cmStatus.column,
                count: cmStatus.selectedChars,
              })
            : t('previewPane.statusPosition', { line: cmStatus.line, column: cmStatus.column })}
        </span>
      ) : (
        <span style={itemStyle}>{t('previewPane.statusLines', { count: totalLines })}</span>
      )}
      {cmStatus && <span style={itemStyle}>{t('previewPane.statusLines', { count: totalLines })}</span>}
      {kind === 'markdown' && wordSource.trim() !== '' && (
        <span style={itemStyle} data-pm-word-count>
          {t('previewPane.statusWords', { count: markdownWords })}
        </span>
      )}
      <span style={itemStyle}>{langId ?? extensionOf(activePath)?.toUpperCase() ?? t('previewPane.statusPlainText')}</span>
      <span style={itemStyle}>
        {eol === '\r\n' ? 'CRLF' : 'LF'}
        {bom ? ' · BOM' : ''}
      </span>
      <span style={itemStyle}>{modeLabel}</span>
      <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 12 }}>
        {showProblems && (
          <button
            type="button"
            className="pm-problems-btn"
            data-pm-editor-problems
            aria-haspopup="listbox"
            aria-expanded={problemsOpen}
            title={t('previewPane.problemsTitle')}
            onClick={() => setProblemsOpenFor(problemsOpen ? null : activePath)}
            style={{
              color: errorCount > 0 ? 'var(--pm-error)' : 'var(--pm-text-faint)',
            }}
          >
            {errorCount > 0 && t('previewPane.statusProblemsErrors', { count: errorCount })}
            {errorCount > 0 && warningCount > 0 ? ' · ' : ''}
            {warningCount > 0 && t('previewPane.statusProblemsWarnings', { count: warningCount })}
          </button>
        )}
        {saveLabel && (
          <span
            data-pm-editor-savestate={saveState ?? (dirty ? 'dirty' : 'idle')}
            style={{
              ...itemStyle,
              color: saveState === 'error' ? 'var(--pm-error)' : dirty ? '#fa8c16' : 'var(--pm-text-faint)',
            }}
          >
            {saveLabel}
          </span>
        )}
      </div>
    </div>
  )
}
