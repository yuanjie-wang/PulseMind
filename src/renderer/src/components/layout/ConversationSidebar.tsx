// ── Sidebar conversation list ──
// The sidebar's history area for the 对话 tab (loose conversations only — the
// project tab has its own list): grouped 置顶 / 今天 / 昨天 / 更早 by the LOCAL
// calendar day of each conversation's last update. Rows come from the shared
// ConversationRows with `groupByDate` on.

import React from 'react'
import { useTranslation } from '../../i18n/useTranslation'
import ConversationRows from './ConversationRows'
import type { ConversationLight } from '../../hooks/useConversationEngine'
import type { ConversationListItem } from '../../types/conversation'

interface ConversationSidebarProps {
  conversations: ConversationListItem[]
  activeKey: string | undefined
  onSelect: (key: string) => void
  onDelete: (key: string) => void
  onRename: (key: string, newLabel: string) => void
  onTogglePin: (key: string, pinned: boolean) => void
  /** Pop out into its own window (PLAN-conversation-popout); absent hides the
   *  menu item. */
  onPopout?: (key: string, label: string) => void
  convLights?: Record<string, ConversationLight>
  /** 每会话后台运行中任务数（PLAN-background-tasks B）——灯槽小标记。 */
  bgRunningCounts?: Record<string, number>
}

function ConversationSidebar({
  conversations,
  activeKey,
  onSelect,
  onDelete,
  onRename,
  onTogglePin,
  onPopout,
  convLights,
  bgRunningCounts
}: ConversationSidebarProps): React.ReactElement {
  const { t } = useTranslation()

  if (conversations.length === 0) {
    return (
      <div style={{ padding: '16px 0', color: 'var(--pm-text-muted)', fontSize: 12, textAlign: 'center' }}>
        {t('appLayout.noConversations')}
      </div>
    )
  }

  return (
    <div style={{ padding: '2px 8px 8px' }}>
      <ConversationRows
        conversations={conversations}
        activeKey={activeKey}
        lights={convLights}
        backgroundCounts={bgRunningCounts}
        groupByDate
        onSelect={onSelect}
        onDelete={onDelete}
        onRename={onRename}
        onTogglePin={onTogglePin}
        onPopout={onPopout}
      />
    </div>
  )
}

export default React.memo(ConversationSidebar)
