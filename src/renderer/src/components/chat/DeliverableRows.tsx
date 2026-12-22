/**
 * The deliverable row list, shared by both surfaces that show one (2026-09-19):
 * the per-turn inline card in the chat (capped height, scrolls inside) and the
 * workbench 产物 tab's aggregate panel (fills its pane). Extracted verbatim
 * from the retired chat-tail DeliverablesCard — row click still opens the file
 * through the REAL previewPaneStore.openFile, which brings the workbench up on
 * the 工作区 tab (where the preview renders beside the tree) itself. Pure
 * presentation: the caller owns the derivation.
 */
import React from 'react'
import type { Deliverable, DeliverableRow } from './deliverables'
import { verbCounts } from './deliverables'
import { baseName, detectFileKind, resolvePreviewPath } from '../../../../shared/preview/file-kind'
import { usePreviewPaneStore } from '../../stores/previewPaneStore'
import { useTranslation } from '../../i18n/useTranslation'
import { notifyFailure } from '../../utils/notify'

/** Rows visible before the list scrolls — a summary, not a transcript. */
export const VISIBLE_ROWS = 8
export const ROW_HEIGHT = 28

/** Row hover actions (预览 / 打开) look like inline links, not buttons. */
const ROW_ACTION_STYLE: React.CSSProperties = {
  background: 'none',
  border: 'none',
  padding: 0,
  margin: 0,
  font: 'inherit',
  fontSize: 11,
  lineHeight: 1,
  color: 'var(--pm-link-preview)',
  cursor: 'pointer'
}

export const KIND_GLYPH: Record<string, string> = {
  markdown: 'M↓',
  text: 'TXT',
  csv: 'CSV',
  image: 'IMG',
  html: 'WEB',
  office: 'DOC',
  binary: 'BIN'
}

/** 产物行首徽标：优先该文件的真实扩展名（`report.ts` → TS、`数据.xlsx` →
 *  XLSX），无扩展名或扩展名过长时才回落到种类字形。此前全按种类画
 *  M↓/TXT/DOC，`.ts` 与 `.json` 都显示 `TXT`、`.png` 与 `.jpg` 都是 `IMG`，
 *  用户得读文件名才知道是什么文件。 */
export const MAX_EXT_GLYPH_LENGTH = 4
export function deliverableGlyph(path: string): string {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toUpperCase().replace(/[^A-Z0-9]/g, '') : ''
  if (ext.length > 0) return ext.slice(0, MAX_EXT_GLYPH_LENGTH)
  return KIND_GLYPH[detectFileKind(path)] ?? 'BIN'
}

/** docx/xlsx rows carry the office badge the preview pane's own renderer
 *  names them by (OfficePreview's conversions); other kinds are covered by the
 *  kind glyph and get none. */
export function officeBadge(path: string): string | null {
  const ext = baseName(path).split('.').pop()?.toLowerCase()
  if (ext === 'docx' || ext === 'doc') return 'Word'
  if (ext === 'xlsx' || ext === 'xls') return 'Excel'
  return null
}

/** The display path: workspace-relative when inside the workspace, the bare
 *  name when outside it (an absolute path the workspace doesn't own reads as a
 *  foreign absolute path); a relative tool input passes through. The tooltip
 *  always carries the resolved absolute — locating the file beats pretty. */
export function displayPath(row: DeliverableRow, workspaceDir: string | undefined): { display: string; absolute: string } {
  const absolute = resolvePreviewPath(row.path, workspaceDir ?? null)
  const root = (workspaceDir ?? '').replace(/[\\/]+$/, '')
  if (root !== '' && absolute.startsWith(root + '/')) {
    return { display: absolute.slice(root.length + 1), absolute }
  }
  if (/^([A-Za-z]:[\\/]|\/|~)/.test(row.path)) {
    return { display: baseName(absolute), absolute }
  }
  return { display: row.path, absolute }
}

export function DeliverableRows({
  deliverable,
  conversationId,
  workspaceDir,
  rowTestid = 'deliverables-row',
  visibleRows = VISIBLE_ROWS,
  fill = false
}: {
  deliverable: Deliverable
  conversationId?: string
  workspaceDir?: string
  /** Row probe hook: the two surfaces scope their queries per card, so the
   *  turn card names its own. */
  rowTestid?: string
  visibleRows?: number
  /** Workbench mode: fill the pane (flex) instead of capping at a row count. */
  fill?: boolean
}): React.ReactElement {
  const { t } = useTranslation()
  const openRow = (row: DeliverableRow): void => {
    usePreviewPaneStore
      .getState()
      .openFile(conversationId ?? null, resolvePreviewPath(row.path, workspaceDir ?? null))
  }
  const openInOs = (absolute: string): void => {
    void window.electronAPI.openFolder(absolute).catch((err: unknown) => {
      notifyFailure('deliverables.open', err, t('previewPane.openInOsFailed'))
    })
  }
  const titleByConv = new Map(deliverable.sources.map((s) => [s.convId, s.title]))

  return (
    <div
      data-testid="deliverables-rows"
      style={{
        ...(fill ? { flex: 1, minHeight: 0 } : { maxHeight: ROW_HEIGHT * visibleRows }),
        overflowY: 'auto',
        padding: '0 6px 4px',
        borderTop: '1px solid var(--pm-tile-soft)'
      }}
    >
      {deliverable.rows.map((row) => {
        const { display, absolute } = displayPath(row, workspaceDir)
        const counts = verbCounts(row.ops)
        const badge = officeBadge(row.path)
        const fromChild = row.fromConvIds.length > 0
        return (
          <div
            key={row.path}
            data-testid={rowTestid}
            data-dl-path={row.path}
            title={absolute}
            onClick={() => openRow(row)}
            className="pm-dl-row"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              height: ROW_HEIGHT - 4,
              padding: '0 8px',
              borderRadius: 6,
              cursor: 'pointer',
              fontSize: 12,
              color: 'var(--pm-row-ink)'
            }}
          >
            <span
              style={{
                flexShrink: 0,
                width: 30,
                height: 16,
                borderRadius: 4,
                background: 'var(--pm-tile-soft)',
                color: 'var(--pm-text-dim)',
                fontSize: 11,
                fontWeight: 600,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                letterSpacing: 0.2
              }}
            >
              {deliverableGlyph(row.path)}
            </span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{display}</span>
            {badge && (
              <span
                style={{
                  flexShrink: 0,
                  padding: '1px 6px',
                  borderRadius: 4,
                  background: 'var(--pm-tag-success-bg)',
                  color: 'var(--pm-tag-success-ink)',
                  fontSize: 11,
                  fontWeight: 600
                }}
              >
                {badge}
              </span>
            )}
            <span style={{ flexShrink: 0, color: 'var(--pm-text-muted)', fontSize: 11, display: 'inline-flex', gap: 6 }}>
              {counts.map(({ verb, count }) => (
                <span key={verb}>
                  {t(verb === 'create' ? 'deliverables.opCreate' : 'deliverables.opEdit')} ×{count}
                </span>
              ))}
            </span>
            <span style={{ flex: 1 }} />
            {fromChild && (
              <span style={{ flexShrink: 0, color: 'var(--pm-text-muted)', fontSize: 11 }}>
                {t('deliverables.from', {
                  name: titleByConv.get(row.fromConvIds[0]) ?? row.fromConvIds[0]
                })}
              </span>
            )}
            <span className="pm-dl-actions" style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 10, visibility: 'hidden' }}>
              <button
                type="button"
                className="pm-dl-action pm-dl-preview"
                style={{ ...ROW_ACTION_STYLE }}
                onClick={(e) => {
                  e.stopPropagation()
                  openRow(row)
                }}
              >
                {t('deliverables.preview')}
              </button>
              <button
                type="button"
                className="pm-dl-action pm-dl-open"
                style={{ ...ROW_ACTION_STYLE }}
                title={t('previewPane.openInOs')}
                onClick={(e) => {
                  e.stopPropagation()
                  openInOs(absolute)
                }}
              >
                {t('deliverables.open')}
              </button>
            </span>
          </div>
        )
      })}
      <style>{`
        .pm-dl-row:hover { background: var(--pm-tile-hover); }
        .pm-dl-row:hover .pm-dl-actions { visibility: visible !important; }
      `}</style>
    </div>
  )
}
