/**
 * The deliverable row list, shared by both surfaces that show one (2026-09-19):
 * the per-turn inline card in the chat (capped height, scrolls inside) and the
 * workbench 产物 tab's aggregate panel (fills its pane). Extracted verbatim
 * from the retired chat-tail DeliverablesCard — row click still opens the file
 * through the REAL previewPaneStore.openFile, which brings the workbench up on
 * the 工作区 tab (where the preview renders beside the tree) itself. Pure
 * presentation: the caller owns the derivation.
 *
 * 2026-12-27 回合改动报告 (user ruling「不关心编辑了几次，关心增删了多少行」):
 * the per-row verb counts (新增 ×2 编辑 ×1) are gone; each row now carries a
 * ±line badge (rowLineDelta — the ledger's own counting semantics, lazily
 * diffed and cached on the tool_use input identity), a first-op shape badge
 * (新建/写入/追加/导出/脚本), and — for write/edit rows — a 看改动 chevron that
 * expands the turn's per-call diffs inline (the EditDiffView the tool cards
 * use, fed by the same buildEditDiffModel; write ops render as all-add models
 * mirroring the ledger's writeSegment). Uncountable rows (whole-file
 * overwrites, office exports, script writes) show no ± at all — a fabricated
 * number lies, the badge word doesn't.
 */
import React, { useEffect, useMemo, useState } from 'react'
import { DownOutlined, RightOutlined } from '@ant-design/icons'
import type { Deliverable, DeliverableRow, DeliverableShape } from './deliverables'
import { rowLineDelta } from './deliverables'
import { baseName, detectFileKind, resolvePreviewPath } from '../../../../shared/preview/file-kind'
import { buildEditDiffModel, type EditDiffLine, type EditDiffModel } from '../../../../shared/tool-display/edit-diff'
import { EditDiffView } from '../terminal/CommandCard'
import { usePreviewPaneStore } from '../../stores/previewPaneStore'
import { useTranslation } from '../../i18n/useTranslation'
import { notifyFailure } from '../../utils/notify'

/** 展开面板的 0fr↔1fr 过渡时长（ms）——短到不拖泥、长到看清展开。 */
export const PANEL_ANIM_MS = 180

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

const SHAPE_KEY: Record<DeliverableShape, string> = {
  created: 'deliverables.shapeCreated',
  appended: 'deliverables.shapeAppended',
  written: 'deliverables.shapeWritten',
  docEdited: 'deliverables.shapeDocEdited',
  exported: 'deliverables.shapeExported',
  script: 'deliverables.shapeScript'
}

const SHAPE_TIP: Partial<Record<DeliverableShape, string>> = {
  written: 'deliverables.shapeWrittenTip',
  docEdited: 'deliverables.shapeDocEditedTip'
}

const SHAPE_STYLE: React.CSSProperties = {
  flexShrink: 0,
  padding: '1px 6px',
  borderRadius: 4,
  background: 'var(--pm-tile-soft)',
  color: 'var(--pm-text-body)',
  fontSize: 11,
  fontWeight: 600
}

/** write 的行级展开模型：全加行，行号与尾换行口径与台账的 writeSegment 同一
 *  套（尾换行不开新行）。空内容无行——EditDiffView 对空模型不出卡片。 */
function writeDiffModel(input: Record<string, unknown>): EditDiffModel {
  const content = String(input.content ?? '')
  const lines: EditDiffLine[] = []
  if (content !== '') {
    const raw = content.split('\n')
    if (raw[raw.length - 1] === '') raw.pop()
    raw.forEach((text, i) => lines.push({ type: 'add', text, newNo: i + 1 }))
  }
  return { lines }
}

/** One row's expandable per-call diff models — write/edit ops only, in the
 *  row's completion order. Computed ONLY when expanded (the unified diff of a
 *  big edit is not free; the header ± rides the WeakMap cache instead). */
function expandedDiffModels(row: DeliverableRow): Array<{ key: string; model: EditDiffModel }> {
  const out: Array<{ key: string; model: EditDiffModel }> = []
  for (const op of row.ops) {
    if (!op.input) continue
    if (op.tool === 'edit') {
      const model = buildEditDiffModel(op.input as { file_path?: unknown; diff?: unknown; old_str?: unknown; new_str?: unknown })
      if (model.lines.length > 0) out.push({ key: op.at + op.tool, model })
    } else if (op.tool === 'write') {
      const model = writeDiffModel(op.input)
      if (model.lines.length > 0) out.push({ key: op.at + op.tool, model })
    }
  }
  return out
}

/** +N −M badge: zero sides dropped (a pure-add row shows just +N), an
 *  all-zero delta shows nothing (an edit whose sides are identical). */
export function LineDeltaBadge({ delta }: { delta: { added: number; removed: number } }): React.ReactElement | null {
  if (delta.added <= 0 && delta.removed <= 0) return null
  return (
    <span style={{ flexShrink: 0, display: 'inline-flex', gap: 6, fontSize: 11, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
      {delta.added > 0 && <span style={{ color: 'var(--pm-success)' }}>+{delta.added}</span>}
      {delta.removed > 0 && <span style={{ color: 'var(--pm-error)' }}>−{delta.removed}</span>}
    </span>
  )
}

function DeliverableRowItem({
  row,
  workspaceDir,
  conversationId,
  titleByConv,
  rowTestid
}: {
  row: DeliverableRow
  workspaceDir: string | undefined
  conversationId?: string
  titleByConv: Map<string, string | undefined>
  rowTestid: string
}): React.ReactElement {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  // 展开动画（user 2026-12-27「展开要带有动画」）：grid 0fr→1fr 行高过渡，内容
  // 高度自适应不用量。收起时面板**延迟卸载**——先播 0fr 收拢再摘除，models 跟
  // panelMounted 而非 expanded 走，退出动画里内容不会先空掉。展开挂载在 render
  // 阶段同步（不进 effect，避开 set-state-in-effect 线）。
  const [panelMounted, setPanelMounted] = useState(false)
  const [prevExpanded, setPrevExpanded] = useState(expanded)
  if (expanded !== prevExpanded) {
    setPrevExpanded(expanded)
    if (expanded) setPanelMounted(true)
  }
  useEffect(() => {
    if (expanded || !panelMounted) return
    const timer = setTimeout(() => setPanelMounted(false), PANEL_ANIM_MS + 40)
    return () => clearTimeout(timer)
  }, [expanded, panelMounted])
  const delta = useMemo(() => rowLineDelta(row), [row])
  const models = useMemo(() => (panelMounted ? expandedDiffModels(row) : []), [panelMounted, row])
  const expandable = row.ops.some((op) => op.input && (op.tool === 'write' || op.tool === 'edit'))
  const { display, absolute } = displayPath(row, workspaceDir)
  const badge = officeBadge(row.path)
  const fromChild = row.fromConvIds.length > 0
  const openRow = (): void => {
    usePreviewPaneStore
      .getState()
      .openFile(conversationId ?? null, resolvePreviewPath(row.path, workspaceDir ?? null))
  }
  return (
    <div>
      <div
        data-testid={rowTestid}
        data-dl-path={row.path}
        title={delta ? absolute : `${absolute} · ${t('deliverables.uncountableRowTip')}`}
        onClick={() => openRow()}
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
        {row.shape && (
          <span
            style={SHAPE_STYLE}
            title={SHAPE_TIP[row.shape] ? t(SHAPE_TIP[row.shape]!) : undefined}
          >
            {t(SHAPE_KEY[row.shape])}
          </span>
        )}
        {delta && <LineDeltaBadge delta={delta} />}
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
              openRow()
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
              void window.electronAPI.openFolder(absolute).catch((err: unknown) => {
                notifyFailure('deliverables.open', err, t('previewPane.openInOsFailed'))
              })
            }}
          >
            {t('deliverables.open')}
          </button>
        </span>
        {expandable && (
          <span
            data-testid={rowTestid === 'turn-deliverables-row' ? 'turn-deliverables-expand' : 'deliverables-expand'}
            onClick={(e) => {
              e.stopPropagation()
              setExpanded((v) => !v)
            }}
            title={expanded ? t('deliverables.hideChanges') : t('deliverables.showChanges')}
            style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center', cursor: 'pointer', color: 'var(--pm-text-muted)', fontSize: 11, padding: '0 2px' }}
          >
            {expanded ? <DownOutlined /> : <RightOutlined />}
          </span>
        )}
      </div>
      {panelMounted && (
        // The wrapper swallows clicks: a click inside the diff must not open
        // the preview pane and steal the scroll the user was reading.
        // grid 0fr↔1fr 行高 + 透明度双过渡；内层 overflow hidden 把内容裁进
        // 动画行。与行盒同宽（左右各 8px，不额外缩进到文件名列——user
        // 2026-12-27「展开后不需要左侧留出的这个缩进」）；底部 0——末个
        // EditDiffView 自带 8px 下边距，不叠出 12px 的松散底。
        <div
          aria-hidden={!expanded}
          onClick={(e) => e.stopPropagation()}
          style={{
            display: 'grid',
            gridTemplateRows: expanded ? '1fr' : '0fr',
            opacity: expanded ? 1 : 0,
            transition: `grid-template-rows ${PANEL_ANIM_MS}ms ease, opacity ${PANEL_ANIM_MS}ms ease`,
          }}
        >
          <div style={{ overflow: 'hidden', minHeight: 0 }}>
            <div
              className="pm-selectable"
              style={{ margin: '2px 8px 6px', padding: '4px 8px 0', background: 'var(--pm-tile-soft)', borderRadius: 6 }}
            >
              {models.map(({ key, model }) => (
                <EditDiffView key={key} model={model} />
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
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
  const titleByConv = new Map(deliverable.sources.map((s) => [s.convId, s.title]))

  return (
    <div
      data-testid="deliverables-rows"
      style={{
        ...(fill ? { flex: 1, minHeight: 0 } : { maxHeight: ROW_HEIGHT * visibleRows }),
        overflowY: 'auto',
        // 顶距 3px：分隔线与首行之间原来只有行内自带的 4px 空气，比行距（4+4）
        // 还挤半档（user 2026-12-27「hello.html 那一行的上边距不足，缺一点点」）。
        padding: '3px 6px 4px',
        borderTop: '1px solid var(--pm-tile-soft)'
      }}
    >
      {deliverable.rows.map((row) => (
        <DeliverableRowItem
          key={row.path}
          row={row}
          workspaceDir={workspaceDir}
          conversationId={conversationId}
          titleByConv={titleByConv}
          rowTestid={rowTestid}
        />
      ))}
      <style>{`
        .pm-dl-row:hover { background: var(--pm-tile-hover); }
        .pm-dl-row:hover .pm-dl-actions { visibility: visible !important; }
      `}</style>
    </div>
  )
}
