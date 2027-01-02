// ── Sidebar hover info panel ──
// The floating card behind the sidebar's conversation rows and project headers
// (2026-12-04). One layout for both surfaces: a two-column label/value grid
// rendered as an antd Tooltip body. It deliberately only explains facts the
// list already holds (title / project / light / message count / last update) —
// no per-hover IPC, no clock beyond the one the caller already ticks.

import React from 'react'
import { shortenPathForDisplay } from '../../../../shared/workspace-path'
import { useTranslation } from '../../i18n/useTranslation'
import type { ConversationLight } from '../../hooks/useConversationEngine'

export interface InfoRow {
  label: string
  value: React.ReactNode
  /** Opt-in wrapping for values that are short but may break in two; long
   *  workspace paths are shortened by the caller instead (a wrapped absolute
   *  path stretched the project card wide and tall, 2026-12-04). */
  wrap?: boolean
}

const LABEL_STYLE: React.CSSProperties = { opacity: 0.72, whiteSpace: 'nowrap' }

const valueStyle = (wrap: boolean | undefined): React.CSSProperties => ({
  textAlign: 'right',
  fontVariantNumeric: 'tabular-nums',
  maxWidth: 260,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: wrap ? 'normal' : 'nowrap',
  wordBreak: wrap ? 'break-all' : undefined
})

/** The shared card. `title` is the conversation title / project name. */
export function SidebarInfoPanel({ title, rows }: { title: React.ReactNode; rows: InfoRow[] }): React.ReactElement {
  return (
    <div
      data-pm-sidebar-info-panel
      style={{
        display: 'grid',
        gridTemplateColumns: 'auto auto',
        columnGap: 20,
        rowGap: 3,
        fontSize: 12,
        lineHeight: 1.6,
        minWidth: 200,
        padding: '5px 12px'
      }}
    >
      <div style={{ gridColumn: '1 / -1', fontWeight: 600, marginBottom: 2, maxWidth: 300, whiteSpace: 'normal' }}>
        {title}
      </div>
      {rows.map((row, i) => (
        <React.Fragment key={i}>
          <span style={LABEL_STYLE}>{row.label}</span>
          <span style={valueStyle(row.wrap)}>{row.value}</span>
        </React.Fragment>
      ))}
    </div>
  )
}

/** A conversation row's card: the selected 精简版 fields only. */
export function ConversationInfoPanel({
  label,
  projectName,
  light,
  messageCount,
  firstActiveText,
  lastActiveText
}: {
  label: string
  projectName?: string
  light?: ConversationLight | null
  messageCount?: number
  /** Relative first-activity text (creation) — same fuzzy wording as the
   *  last-active row: 刚 / N分钟前 / N小时前 / N天前, older falls back to a date. */
  firstActiveText?: string | null
  lastActiveText?: string | null
}): React.ReactElement {
  const { t } = useTranslation()
  return (
    <SidebarInfoPanel
      title={label}
      rows={[
        {
          label: t('conversationSidebar.infoProject'),
          value: projectName ?? t('conversationSidebar.noProject')
        },
        {
          label: t('conversationSidebar.infoStatus'),
          value: t(`conversationSidebar.light.${light ?? 'idle'}`)
        },
        {
          label: t('conversationSidebar.infoMessages'),
          value: messageCount != null ? t('conversationSidebar.messageCount', { count: messageCount }) : '—'
        },
        {
          label: t('conversationSidebar.infoFirstActive'),
          value: firstActiveText ?? '—'
        },
        {
          label: t('conversationSidebar.infoLastActive'),
          value: lastActiveText ?? '—'
        }
      ]}
    />
  )
}

/** A project header's card: the same conversation facts rolled up. */
export function ProjectInfoPanel({
  name,
  workspaceDir,
  extraWorkspaceDirs,
  conversationCount,
  messageCount,
  firstActiveText,
  lastActiveText,
  statusText
}: {
  name: string
  workspaceDir: string
  /** Additional workspaces of the project — rendered as extra rows under the
   *  primary workspace when present. */
  extraWorkspaceDirs?: string[]
  conversationCount: number
  messageCount: number
  /** Oldest conversation's creation stamp; the group's first activity. */
  firstActiveText?: string | null
  lastActiveText?: string | null
  /** 「1 运行中 · 1 待确认」 — already localized by the caller; empty = idle. */
  statusText?: string | null
}): React.ReactElement {
  const { t } = useTranslation()
  const extras = (extraWorkspaceDirs ?? []).filter((dir) => typeof dir === 'string' && dir.trim())
  const rows: InfoRow[] = [
    // Shortened to its tail so a deep absolute path cannot widen the card;
    // it stays single-line (ellipsis is the last-resort safety net).
    { label: t('conversationSidebar.infoWorkspace'), value: shortenPathForDisplay(workspaceDir) },
    ...(extras.length > 0
      ? [{
          label: t('conversationSidebar.infoExtraWorkspaces'),
          value: (
            <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 1 }}>
              {extras.map((dir) => (
                <span key={dir}>{shortenPathForDisplay(dir)}</span>
              ))}
            </span>
          ),
        }]
      : []),
    {
      label: t('conversationSidebar.infoConversations'),
      value: t('conversationSidebar.conversationCount', { count: conversationCount })
    },
    {
      label: t('conversationSidebar.infoMessages'),
      value: messageCount > 0 ? t('conversationSidebar.messageCount', { count: messageCount }) : '—'
    },
    { label: t('conversationSidebar.infoFirstActive'), value: firstActiveText ?? '—' },
    { label: t('conversationSidebar.infoLastActive'), value: lastActiveText ?? '—' }
  ]
  if (statusText) rows.push({ label: t('conversationSidebar.infoStatus'), value: statusText })
  return <SidebarInfoPanel title={name} rows={rows} />
}
