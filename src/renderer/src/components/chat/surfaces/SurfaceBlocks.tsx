// ── SurfaceBlocks: the recursive node renderer for the surface catalog ──
// (PLAN-ui-surfaces v2 组合层：layout containers hold children; leaves render
// themselves. Flexibility comes from STRUCTURE — every pixel still comes from
// --pm-* tokens; the descriptor carries no styling by contract.)
//
// The render context carries the card-level table state: a card owns at most
// ONE table (validator-enforced), so filter/sort/selection live at the
// SurfaceCard level and flow down through containers to wherever the table
// and its actions block sit in the tree.

import React, { useMemo, useState } from 'react'
import { useTranslation } from '../../../i18n/useTranslation'
import { openInPreviewPane } from '../../../stores/previewPaneStore'
import { localFileUrl } from '../../../../../shared/preview/local-file-url'
import type {
  SurfaceAgentActionId,
  SurfaceBlock,
  SurfaceCalloutBlock,
  SurfaceStatBlock,
  SurfaceTableBlock,
} from '../../../../../shared/ui-surface/types'
import { PRESS_ROW_CLASS } from '../../common/press'
import {
  collectSelectionRefs,
  filterTableRowIndices,
  formatSelectionRefLines,
  previewTargetOfRow,
  sortTableRowIndices,
  splitHighlight,
  type SurfaceRowTarget,
  type SurfaceTableEntry,
} from './surface-model'

export interface SurfaceActionPayload {
  actionId: SurfaceAgentActionId
  /** The composed user-turn text (i18n template + selected refs). */
  text: string
}

export interface SurfaceRenderContext {
  /** All tables of the card with their stable tree-path keys (v2: multi-table
   *  allowed; each keeps its own selection under the composite key
   *  `${tableKey}:${rowIndex}`). */
  tables: SurfaceTableEntry[]
  selected: ReadonlySet<string>
  onToggleRow: (tableKey: string, rowIndex: number) => void
  /** Absent host (prose fence, nested transcripts) ⇒ agent actions hide. */
  hasActionChannel?: boolean
  onSurfaceAction?: (payload: SurfaceActionPayload) => void
}

const MONO = '"SFMono-Regular", ui-monospace, Menlo, Consolas, monospace'

/** 表格滚动区最大高度：长表在卡片内纵向滚动，不把聊天转写撑开。 */
const SURFACE_TABLE_MAX_HEIGHT = 400

// 横滚提示（窄列下表格右侧被裁时给一层渐隐边）：模块级注入一次（motion.tsx
// 的 CODE_CARD_CSS 同款模式），jsdom 下 document 不存在即跳过。
const SURFACE_SCROLL_CSS = `
.pm-surface-scroll-shell { position: relative; }
.pm-surface-scroll-shell.pm-surface-scroll-hint::after {
  content: ''; position: absolute; top: 0; bottom: 0; right: 0; width: 28px;
  background: linear-gradient(to left, var(--pm-border-hairline), transparent);
  pointer-events: none; z-index: 1;
}
`
let surfaceCssInjected = false
if (typeof document !== 'undefined' && !surfaceCssInjected) {
  const el = document.createElement('style')
  el.textContent = SURFACE_SCROLL_CSS
  document.head.appendChild(el)
  surfaceCssInjected = true
}

/** 容器内容是否横向溢出（决定渐隐提示是否显示）。ResizeObserver 在 jsdom
 *  缺席时守卫为仅挂载时检查一次。 */
function useScrollHint(deps: React.DependencyList): [React.RefObject<HTMLDivElement>, boolean] {
  const ref = React.useRef<HTMLDivElement>(null)
  const [scrollable, setScrollable] = React.useState(false)
  React.useEffect(() => {
    const el = ref.current
    if (!el) return
    const check = () => setScrollable(el.scrollWidth > el.clientWidth + 1)
    check()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(check)
      ro.observe(el)
      return () => ro.disconnect()
    }
    return undefined
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return [ref, scrollable]
}

const CALLOUT_TONE_COLOR: Record<string, string> = {
  info: 'var(--pm-link)',
  success: 'var(--pm-success)',
  warn: 'var(--pm-warn)',
  error: 'var(--pm-error)',
}

function Highlighted({ text, query }: { text: string; query?: string }) {
  const segments = useMemo(() => splitHighlight(text, query), [text, query])
  return (
    <>
      {segments.map((seg, i) =>
        seg.hit
          ? <span key={i} style={{ background: 'var(--pm-warn-bg)', borderRadius: 2 }}>{seg.text}</span>
          : <React.Fragment key={i}>{seg.text}</React.Fragment>
      )}
    </>
  )
}

// ── leaves ─────────────────────────────────────────────────────────────

function StatBlockView({ block }: { block: SurfaceStatBlock }) {
  // 无框排版（v2.1 视觉修）：值大字在上、标签小字在下，tile 不再自带盒子——
  // 卡壳已经是一层容器，盒里再画盒是「拼凑感」的主要来源。
  const scale = block.size === 'sm'
    ? { label: 11, value: 13 }
    : block.size === 'lg'
      ? { label: 12, value: 18 }
      : { label: 11, value: 15 }
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 28px', height: '100%', alignContent: 'center', alignItems: 'center' }}>
      {block.items.map((item, i) => (
        <div key={i}>
          <div style={{ fontSize: scale.value, fontWeight: 600, color: 'var(--pm-text-strong)', lineHeight: 1.35 }}>{item.value}</div>
          <div style={{ fontSize: scale.label, color: 'var(--pm-text-muted)', lineHeight: 1.3 }}>{item.label}</div>
        </div>
      ))}
    </div>
  )
}

function CalloutBlockView({ block }: { block: SurfaceCalloutBlock }) {
  const color = CALLOUT_TONE_COLOR[block.tone ?? 'info'] ?? CALLOUT_TONE_COLOR.info
  return (
    <div
      className="pm-selectable"
      style={{
        padding: '6px 10px',
        borderRadius: 4,
        borderLeft: `3px solid ${color}`,
        fontSize: 12,
        lineHeight: 1.55,
        color: 'var(--pm-text-secondary)',
        background: `color-mix(in srgb, ${color} 7%, transparent)`,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      }}
    >
      {block.text}
    </div>
  )
}

function TextBlockView({ block }: { block: { text: string; variant?: string } }) {
  const style: React.CSSProperties = block.variant === 'caption'
    ? { fontSize: 11, color: 'var(--pm-text-muted)' }
    : block.variant === 'strong'
      ? { fontSize: 13, fontWeight: 600, color: 'var(--pm-text-strong)' }
      : { fontSize: 12, color: 'var(--pm-text)' }
  return (
    <div className="pm-selectable" style={{ ...style, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
      {block.text}
    </div>
  )
}

function KvBlockView({ block }: { block: { items: Array<{ label: string; value: string }> } }) {
  return (
    <div>
      {block.items.map((item, i) => (
        <div
          key={i}
          style={{
            display: 'flex', alignItems: 'baseline', gap: 10,
            padding: '4px 0',
            borderBottom: i < block.items.length - 1 ? '1px solid var(--pm-border-hairline)' : undefined,
          }}
        >
          <span style={{ fontSize: 11, color: 'var(--pm-text-muted)', flexShrink: 0, minWidth: 72 }}>{item.label}</span>
          <span className="pm-selectable" style={{ fontSize: 12, color: 'var(--pm-text-strong)', wordBreak: 'break-word' }}>{item.value}</span>
        </div>
      ))}
    </div>
  )
}

function ListView({ block }: { block: { ordered?: boolean; items: string[] } }) {
  const Tag = block.ordered ? 'ol' : 'ul'
  return (
    <Tag
      className="pm-selectable"
      style={{
        margin: 0, paddingLeft: 20, fontSize: 12, lineHeight: 1.6,
        color: 'var(--pm-text-body)', display: 'flex', flexDirection: 'column', gap: 2,
      }}
    >
      {block.items.map((item, i) => <li key={i} style={{ wordBreak: 'break-word' }}>{item}</li>)}
    </Tag>
  )
}

function ImageView({ block }: { block: { src: string; alt?: string } }) {
  // localFileUrl is the sanctioned builder (bare path joins trip the serve
  // side's fail-closed traversal gate on %-paths).
  const url = block.src.startsWith('local-file://') ? block.src : localFileUrl(block.src)
  return (
    <img
      data-testid="surface-image"
      src={url}
      alt={block.alt ?? ''}
      style={{
        maxWidth: '100%',
        borderRadius: 8,
        border: '1px solid var(--pm-border-hairline)',
        display: 'block',
      }}
    />
  )
}

function ProgressView({ block }: { block: { value: number; label?: string } }) {
  const clamped = Math.max(0, Math.min(100, block.value))
  return (
    <div data-testid="surface-progress">
      {block.label && (
        <div style={{ fontSize: 11, color: 'var(--pm-text-muted)', marginBottom: 4 }}>
          {block.label} · {Math.round(clamped)}%
        </div>
      )}
      <div style={{ height: 6, maxWidth: 280, background: 'var(--pm-fill)', borderRadius: 999, overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${clamped}%`, background: 'var(--pm-link)', borderRadius: 999 }} />
      </div>
    </div>
  )
}

// ── table ──────────────────────────────────────────────────────────────

function TableBlockView({
  tableKey,
  table,
  selected,
  onToggleRow,
  onPreview,
}: {
  tableKey: string
  table: SurfaceTableBlock
  selected: ReadonlySet<string>
  onToggleRow: (tableKey: string, rowIndex: number) => void
  onPreview: (target: SurfaceRowTarget) => void
}) {
  const { t } = useTranslation()
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null)

  const filterable = table.filterable ?? table.rows.length > 8
  const kept = useMemo(() => filterTableRowIndices(table, filter), [table, filter])
  const visible = useMemo(
    () => (sort ? sortTableRowIndices(table, kept, sort.col, sort.dir) : kept),
    [table, kept, sort],
  )
  const clickable = table.columns.some((c) => c.kind === 'path')
  const compact = table.density === 'compact'

  const thBase: React.CSSProperties = {
    padding: compact ? '4px 6px' : '5px 8px',
    fontSize: 11,
    fontWeight: 600,
    color: 'var(--pm-text-muted)',
    borderBottom: '1px solid var(--pm-border-soft)',
    background: 'var(--pm-fill)',
    whiteSpace: 'nowrap',
    userSelect: 'none',
  }

  const [scrollRef, scrollHint] = useScrollHint([table, filter, visible.length])
  return (
    <div data-testid="surface-table-block" data-density={table.density ?? 'normal'} data-zebra={table.zebra ? 'true' : undefined}>
      {filterable && (
        <div style={{ marginBottom: 6 }}>
          <input
            data-testid="surface-filter-input"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('uiSurface.filterPlaceholder')}
            spellCheck={false}
            style={{
              width: '100%',
              maxWidth: 300,
              height: 26,
              boxSizing: 'border-box',
              padding: '0 8px',
              fontSize: 12,
              color: 'var(--pm-text)',
              background: 'var(--pm-bg)',
              border: '1px solid var(--pm-border)',
              borderRadius: 6,
            }}
          />
        </div>
      )}
      <div className={'pm-surface-scroll-shell' + (scrollHint ? ' pm-surface-scroll-hint' : '')}>
        <div
          ref={scrollRef}
          className="pm-surface-scroll-wrap"
          style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: SURFACE_TABLE_MAX_HEIGHT }}
        >
          <table data-testid="surface-table" style={{ display: 'table', width: '100%', margin: 0, borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>
                {table.selectable && <th style={{ ...thBase, width: 26 }} />}
                {table.columns.map((col, ci) => (
                  <th key={col.key || ci} style={{ ...thBase, textAlign: col.kind === 'line' ? 'right' : 'left' }}>
                    <button
                      type="button"
                      data-testid={`surface-sort-${ci}`}
                      title={t('uiSurface.sortHint')}
                      onClick={() => setSort((prev) => (prev && prev.col === ci ? { col: ci, dir: prev.dir === 1 ? -1 : 1 } : { col: ci, dir: 1 }))}
                      style={{
                        border: 'none', background: 'transparent', padding: 0, cursor: 'pointer',
                        font: 'inherit', color: 'inherit', display: 'inline-flex', alignItems: 'center', gap: 3,
                      }}
                    >
                      {col.label || col.key}
                      {sort?.col === ci && <span style={{ fontSize: 11 }}>{sort.dir === 1 ? '▲' : '▼'}</span>}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.length === 0 && (
                <tr>
                  <td
                    colSpan={table.columns.length + (table.selectable ? 1 : 0)}
                    style={{ padding: '14px 8px', textAlign: 'center', color: 'var(--pm-text-faint)', fontSize: 12 }}
                  >
                    {t('uiSurface.tableEmpty')}
                  </td>
                </tr>
              )}
              {visible.map((rowIdx, vi) => {
                const row = table.rows[rowIdx]
                const isSelected = selected.has(`${tableKey}:${rowIdx}`)
                const target = clickable ? previewTargetOfRow(table, rowIdx) : null
                const zebraBg = table.zebra && vi % 2 === 1 ? 'var(--pm-fill-ghost)' : undefined
                return (
                  <tr
                    key={rowIdx}
                    data-testid="surface-row"
                    data-row-index={rowIdx}
                    className={PRESS_ROW_CLASS}
                    onClick={target ? () => onPreview(target) : undefined}
                    onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--pm-fill-soft)' }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = isSelected ? 'var(--pm-link-bg)' : zebraBg ?? 'transparent' }}
                    style={{
                      cursor: target ? 'pointer' : 'default',
                      background: isSelected ? 'var(--pm-link-bg)' : zebraBg,
                    }}
                  >
                    {table.selectable && (
                      <td style={{ padding: compact ? '3px 2px 3px 8px' : '5px 2px 5px 8px', borderBottom: '1px solid var(--pm-border-hairline)' }}>
                        <input
                          type="checkbox"
                          data-testid="surface-row-check"
                          checked={isSelected}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => onToggleRow(tableKey, rowIdx)}
                          aria-label={t('uiSurface.rowSelectAria', { index: rowIdx + 1 })}
                          style={{ width: 13, height: 13, margin: 0, cursor: 'pointer', verticalAlign: 'middle' }}
                        />
                      </td>
                    )}
                    {table.columns.map((col, ci) => {
                      const monoish = col.kind === 'mono' || col.kind === 'path' || col.kind === 'line'
                      return (
                        <td
                          key={col.key || ci}
                          className={col.kind === 'mono' || col.kind === 'path' ? 'pm-selectable' : undefined}
                          style={{
                            padding: compact ? '3px 8px' : '5px 8px',
                            lineHeight: 1.5,
                            borderBottom: '1px solid var(--pm-border-hairline)',
                            color: col.kind === 'path' ? 'var(--pm-text-strong)' : 'var(--pm-text-body)',
                            fontFamily: monoish ? MONO : undefined,
                            fontSize: monoish ? 11 : undefined,
                            textAlign: col.kind === 'line' ? 'right' : undefined,
                            whiteSpace: col.kind === 'mono' || col.kind === 'path' || col.kind === 'line' ? 'nowrap' : undefined,
                            maxWidth: col.kind === 'mono' ? 360 : col.kind === 'path' ? 260 : undefined,
                            overflow: monoish ? 'hidden' : undefined,
                            textOverflow: monoish ? 'ellipsis' : undefined,
                          }}
                        >
                          {col.kind === 'mono'
                            ? <Highlighted text={String(row[ci] ?? '')} query={table.highlight} />
                            : String(row[ci] ?? '')}
                        </td>
                      )
                    })}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

// ── containers ─────────────────────────────────────────────────────────

function ChildrenStack({ children }: { children: React.ReactNode }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>{children}</div>
}

function TabsView({ block, ctx, nodeKey }: { block: { tabs: Array<{ title: string; children: SurfaceBlock[] }> }; ctx: SurfaceRenderContext; nodeKey: string }) {
  const [active, setActive] = useState(0)
  const idx = Math.min(active, block.tabs.length - 1)
  return (
    <div data-testid="surface-tabs">
      <div style={{ display: 'flex', gap: 2, borderBottom: '1px solid var(--pm-border-hairline)', marginBottom: 8 }}>
        {block.tabs.map((tab, ti) => {
          const isActive = ti === idx
          return (
            <button
              key={ti}
              type="button"
              data-testid="surface-tab-button"
              onClick={() => setActive(ti)}
              style={{
                border: 'none', background: 'transparent', cursor: 'pointer',
                fontSize: 12, padding: '4px 10px',
                color: isActive ? 'var(--pm-link)' : 'var(--pm-text-muted)',
                fontWeight: isActive ? 600 : 500,
                borderBottom: isActive ? '2px solid var(--pm-link)' : '2px solid transparent',
                marginBottom: -1,
                userSelect: 'none',
              }}
            >
              {tab.title}
            </button>
          )
        })}
      </div>
      <ChildrenStack>
        {block.tabs[idx]?.children.map((child, ci) => <SurfaceNodeView key={ci} block={child} ctx={ctx} nodeKey={`${nodeKey}.t${idx}.${ci}`} />)}
      </ChildrenStack>
    </div>
  )
}

// ── the recursive node dispatch ────────────────────────────────────────

export function SurfaceNodeView({ block, ctx, nodeKey }: { block: SurfaceBlock; ctx: SurfaceRenderContext; nodeKey: string }): React.ReactElement | null {
  const { t } = useTranslation()
  switch (block.type) {
    case 'table':
      return (
        <TableBlockView
          tableKey={nodeKey}
          table={block}
          selected={ctx.selected}
          onToggleRow={ctx.onToggleRow}
          onPreview={(target) => openInPreviewPane(target.path, target.line != null ? { mode: 'line', line: target.line } : undefined)}
        />
      )
    case 'stat':
      return <StatBlockView block={block} />
    case 'callout':
      return <CalloutBlockView block={block} />
    case 'text':
      return <TextBlockView block={block} />
    case 'kv':
      return <KvBlockView block={block} />
    case 'list':
      return <ListView block={block} />
    case 'image':
      return <ImageView block={block} />
    case 'progress':
      return <ProgressView block={block} />
    case 'divider':
      return <div style={{ height: 1, background: 'var(--pm-border-hairline)', margin: '2px 0' }} />
    case 'actions': {
      if (!ctx.hasActionChannel) return null
      // v2 多 table：合并全卡所有表的选中行（表序 → 行序）。
      const refs = collectSelectionRefs(ctx.tables, ctx.selected)
      return (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {block.actions.map((action, ai) => {
            if (action.id !== 'ask_about_selection') return null
            const enabled = refs.length > 0
            return (
              <button
                key={ai}
                type="button"
                data-testid="surface-ask-btn"
                disabled={!enabled}
                title={enabled ? undefined : t('uiSurface.askNeedsSelection')}
                onClick={() => {
                  if (!enabled) return
                  ctx.onSurfaceAction?.({
                    actionId: action.id,
                    text: t('uiSurface.askSelectionText', { refs: formatSelectionRefLines(refs) }),
                  })
                }}
                style={{
                  border: '1px solid var(--pm-border-hairline)',
                  background: 'var(--pm-tile-bg)',
                  color: enabled ? 'var(--pm-text-secondary)' : 'var(--pm-text-faint)',
                  fontSize: 12,
                  padding: '4px 10px',
                  borderRadius: 6,
                  cursor: enabled ? 'pointer' : 'default',
                }}
              >
                {action.label || t('uiSurface.askSelection')}
              </button>
            )
          })}
        </div>
      )
    }
    case 'section':
      return (
        <div data-testid="surface-section">
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--pm-text-strong)', marginBottom: 6 }}>{block.title}</div>
          <ChildrenStack>
            {block.children.map((child, ci) => <SurfaceNodeView key={ci} block={child} ctx={ctx} nodeKey={`${nodeKey}.${ci}`} />)}
          </ChildrenStack>
        </div>
      )
    case 'stack': {
      const horizontal = block.direction === 'horizontal'
      return (
        <div data-testid="surface-stack" style={{ display: 'flex', flexDirection: horizontal ? 'row' : 'column', gap: 10, alignItems: horizontal ? 'flex-start' : undefined }}>
          {block.children.map((child, ci) => (
            <div key={ci} style={horizontal ? { flex: 1, minWidth: 0 } : undefined}>
              <SurfaceNodeView block={child} ctx={ctx} nodeKey={`${nodeKey}.${ci}`} />
            </div>
          ))}
        </div>
      )
    }
    case 'grid': {
      // 末块自动跨满剩余列：模型凑不满一行时（如 [stat, callout, table] 两列）
      // 不留半行空洞——最后一格 gridColumn 跨到行尾。
      const cols = block.columns ?? 2
      const remainder = block.children.length % cols
      const spanLast = remainder !== 0 ? cols - remainder + 1 : 0
      return (
        <div data-testid="surface-grid" style={{ display: 'grid', gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gap: 10, alignItems: 'stretch' }}>
          {block.children.map((child, ci) => {
            const isLast = ci === block.children.length - 1
            const span = isLast && spanLast > 1 ? spanLast : 1
            return (
              <div key={ci} style={span > 1 ? { gridColumn: `span ${span}`, minWidth: 0 } : { minWidth: 0 }}>
                <SurfaceNodeView block={child} ctx={ctx} nodeKey={`${nodeKey}.${ci}`} />
              </div>
            )
          })}
        </div>
      )
    }
    case 'tabs':
      return <TabsView block={block} ctx={ctx} nodeKey={nodeKey} />
    default:
      return null
  }
}
