// ── Load-failure state ──
// The one block for "this list could not be loaded" (2026-12-22). Five
// surfaces (MCP connectors, routines, experts, the tool list, statistics)
// used to swallow the load failure and then render their ORDINARY empty state
// — 「暂无连接器」 over a list that exists but never arrived — or, where the
// catch only logged, spin the skeleton forever. An empty state promises
// "there is nothing here"; a load failure promises nothing of the sort. This
// block says what happened (the raw reason, as the EmptyState hint) and
// offers the retry, so the user can tell "nothing" apart from "not yet".
//
// It is an EmptyState on purpose — the shared empty-state rules apply (readable
// hint ink, settled-only rendering); only the title and the action differ.

import React from 'react'
import { Button } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import { EmptyState } from './EmptyState'
import { PRESS_CLASS } from './press'
import { rawFailureText } from '../../utils/notify-core'
import { useTranslation } from '../../i18n/useTranslation'

export function LoadErrorState({
  error,
  onRetry,
  style,
  compact = false,
}: {
  /** The thrown value from the failed load. Its text becomes the hint. */
  error: unknown
  /** Re-run the load. Omit only where a retry genuinely does not exist. */
  onRetry?: () => void
  style?: React.CSSProperties
  compact?: boolean
}): React.ReactElement {
  const { t } = useTranslation()
  const detail = rawFailureText(error)
  return (
    <EmptyState
      title={t('notify.loadFailed')}
      hint={detail ? t('notify.loadFailedDetail', { detail }) : t('notify.loadFailedHint')}
      action={
        onRetry ? (
          <Button size="small" className={PRESS_CLASS} data-load-retry="" icon={<ReloadOutlined />} onClick={onRetry}>
            {t('common.retry')}
          </Button>
        ) : undefined
      }
      style={style}
      compact={compact}
    />
  )
}
