// ── Editor status bar (P0-3) ──
// Bottom strip of the preview pane: cursor line/column, selection, language,
// EOL+BOM, effective view/edit mode and dirty/save state. Cursor facts come
// from the zero-import preview-cm-seam (the lazy CodeMirror chunk writes a
// plain snapshot there); draft/path facts come from previewPaneStore.

import React, { useSyncExternalStore } from 'react'
import { DRAFT_CONVERSATION_KEY, usePreviewPaneStore } from '../../stores/previewPaneStore'
import { detectEol, effectivePreviewMode, isDirty } from '../../stores/preview-edit'
import { extensionOf, resolveFileKind } from '../../../../shared/preview/file-kind'
import { resolveCodeLang } from '../../../../shared/preview/code-lang'
import { getPreviewCmStatus, subscribePreviewCmStatus } from './preview-cm-seam'
import { useTranslation } from '../../i18n/useTranslation'

interface Props {
  conversationId: string | undefined
}

export function EditorStatusBar({ conversationId }: Props): React.ReactElement | null {
  const { t } = useTranslation()
  const key = conversationId ?? DRAFT_CONVERSATION_KEY
  const activePath = usePreviewPaneStore((s) => s.activeByConversation[key] ?? null)
  const drafts = usePreviewPaneStore((s) => s.drafts)
  const loadedTexts = usePreviewPaneStore((s) => s.loadedTexts[key])
  const previewModes = usePreviewPaneStore((s) => s.previewModes)
  const immersiveDefaultEdit = usePreviewPaneStore((s) => s.immersiveDefaultEdit)
  const saveStates = usePreviewPaneStore((s) => s.saveStates)
  const cmStatus = useSyncExternalStore(subscribePreviewCmStatus, getPreviewCmStatus, getPreviewCmStatus)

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

  const modeLabel =
    mode === 'source'
      ? t('previewPane.statusEditing')
      : mode === 'element'
        ? t('previewPane.statusElementEditing')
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

  return (
    <div
      data-pm-editor-statusbar
      style={{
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
      <span style={itemStyle}>{langId ?? extensionOf(activePath)?.toUpperCase() ?? t('previewPane.statusPlainText')}</span>
      <span style={itemStyle}>
        {eol === '\r\n' ? 'CRLF' : 'LF'}
        {bom ? ' · BOM' : ''}
      </span>
      <span style={itemStyle}>{modeLabel}</span>
      {saveLabel && (
        <span
          data-pm-editor-savestate={saveState ?? (dirty ? 'dirty' : 'idle')}
          style={{
            ...itemStyle,
            marginLeft: 'auto',
            color: saveState === 'error' ? 'var(--pm-error)' : dirty ? '#fa8c16' : 'var(--pm-text-faint)',
          }}
        >
          {saveLabel}
        </span>
      )}
    </div>
  )
}
