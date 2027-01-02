// ── SurfaceCard: the transcript's native declarative-card shell ────────
// (PLAN-ui-surfaces; v2 组合层后本组件只负责壳与卡片级状态——校验、标题、
// 唯一 table 的筛选/排序/选中状态、回传动作通道；节点渲染递归委派给
// SurfaceBlocks.SurfaceNodeView。)
//
// Invalid/unknown descriptors render null so the host falls back to the plain
// output view; nothing here throws on model output. Local actions (filter/
// sort/row-click→preview) are host functions and never produce messages; the
// ONE agent action (ask_about_selection) composes a compact quote through
// i18n and hands it to the host's single send contract — absent handler
// (prose fence, nested transcripts) hides the button entirely.

import React, { useMemo, useState } from 'react'
import { useTranslation } from '../../../i18n/useTranslation'
import { validateSurfaceDescriptor } from '../../../../../shared/ui-surface/validate'
import type { SurfaceDescriptor } from '../../../../../shared/ui-surface/types'
import { collectTables } from './surface-model'
import { SurfaceNodeView, type SurfaceActionPayload, type SurfaceRenderContext } from './SurfaceBlocks'

export type { SurfaceActionPayload }

export const SurfaceCard = React.memo(function SurfaceCard({
  descriptor,
  onSurfaceAction,
}: {
  descriptor: SurfaceDescriptor
  /** Absent host (prose fence, nested transcripts) ⇒ agent-action buttons
   *  render nothing — a card without a send channel stays read-only. */
  onSurfaceAction?: (payload: SurfaceActionPayload) => void
}): React.ReactElement | null {
  const { t } = useTranslation()

  // Defensive re-validation: the gate at CollapsibleToolBlock / the fence
  // bridge already checked, but SurfaceCard is exported and must stand alone
  // (never throw on model output). Hooks run unconditionally before the
  // fallback return.
  const validation = useMemo(() => validateSurfaceDescriptor(descriptor), [descriptor])
  const tables = useMemo(
    () => (validation.ok ? collectTables(validation.descriptor) : []),
    [validation],
  )
  // v2 多 table：选中按 `${tableKey}:${rowIndex}` 复合键记账，回传动作合并全卡。
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  // New data → stale selection. Identity contract: a ui update REPLACES the
  // descriptor object, so identity is the change signal. Adjusted during
  // render (the React-documented props-change reset) instead of an effect —
  // same result, no cascading-effect pass.
  const [lastDescriptor, setLastDescriptor] = useState(descriptor)
  if (lastDescriptor !== descriptor) {
    setLastDescriptor(descriptor)
    setSelected(new Set())
  }

  if (!validation.ok) return null
  const d = validation.descriptor

  const toggleRow = (tableKey: string, rowIndex: number) => {
    const entry = `${tableKey}:${rowIndex}`
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(entry)) next.delete(entry)
      else next.add(entry)
      return next
    })
  }

  const ctx: SurfaceRenderContext = {
    tables,
    selected,
    onToggleRow: toggleRow,
    hasActionChannel: !!onSurfaceAction,
    onSurfaceAction,
  }

  return (
    <div
      data-testid="surface-card"
      data-surface-build="20261230-v2.3"
      style={{
        border: '1px solid var(--pm-tile-border)',
        background: 'var(--pm-tile-bg)',
        borderRadius: 10,
        overflow: 'hidden',
        margin: '2px 0',
        fontSize: 12,
      }}
    >
      {d.title && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '7px 12px',
            borderBottom: '1px solid var(--pm-border-hairline)',
            background: 'var(--pm-bg)',
          }}
        >
          <span style={{ fontWeight: 600, color: 'var(--pm-text-strong)', fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {d.title}
          </span>
          {tables.length === 1 && (
            <span style={{ fontSize: 11, padding: '2px 7px', borderRadius: 999, background: 'var(--pm-fill)', color: 'var(--pm-text-muted)', whiteSpace: 'nowrap' }}>
              {t('uiSurface.rowCount', { count: tables[0].table.rows.length })}
            </span>
          )}
        </div>
      )}
      <div style={{ padding: '10px 14px 12px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        {d.blocks.map((block, bi) => <SurfaceNodeView key={bi} block={block} ctx={ctx} nodeKey={`${bi}`} />)}
      </div>
    </div>
  )
})
