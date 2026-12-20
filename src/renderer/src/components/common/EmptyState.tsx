// ── Empty state ──
// The ONE "there is nothing here yet" block, for page- and section-level
// empties (a center with no connectors, a task list with no tasks, a search
// with no hits). It grew out of the capability center's CapabilityEmpty, which
// the three capability panels already shared while other surfaces rendered the
// same message as a bare grey line of text.
//
// Two rules keep it from sprawling:
//  - a one-line *hint* inside a strip or a tree (「当前会话暂无工作目录」) is not
//    an empty state — it stays a muted line where it is. This block carries an
//    illustration and vertical space; dropping it into a 24px row would be
//    louder than the content around it.
//  - the hint is readable ink (`--pm-text-muted`), not the faintest rung: it is
//    the sentence that tells the user what to do next.
//  - an empty state renders only once the data has SETTLED. `[]` before the
//    first load is a loading state — show a <Skeleton>, or the page flashes
//    「还没有…」on every entry (the task center did, until 2026-12-07).

import React from 'react'
import { Empty } from 'antd'

export interface EmptyStateProps {
  title: React.ReactNode
  /** The next-step sentence under the title. */
  hint?: React.ReactNode
  /** Usually one button (create / import / retry). */
  action?: React.ReactNode
  /** Replaces the default illustration (an icon for surfaces that already
   *  name their content). */
  icon?: React.ReactNode
  /** Tighter footprint for a pane inside a dock or a three-pane workspace. */
  compact?: boolean
  style?: React.CSSProperties
}

export function EmptyState({ title, hint, action, icon, compact = false, style }: EmptyStateProps): React.ReactElement {
  return (
    <Empty
      image={icon ?? Empty.PRESENTED_IMAGE_SIMPLE}
      imageStyle={compact || icon ? { height: compact ? 32 : 40, marginBottom: compact ? 8 : 12 } : undefined}
      style={{ marginBlock: compact ? 12 : 32, ...style }}
      description={
        <span style={{ fontSize: 13, color: 'var(--pm-text-secondary)', textWrap: 'pretty' }}>
          {title}
          {hint && <span style={{ display: 'block', fontSize: 12, color: 'var(--pm-text-muted)', marginTop: 4, textWrap: 'pretty' }}>{hint}</span>}
        </span>
      }
    >
      {action}
    </Empty>
  )
}
