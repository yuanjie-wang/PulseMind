import React from 'react'
import { isImageUnsupportedError } from '../../../../shared/image-errors'
import { useTranslation } from '../../i18n/useTranslation'

export function ErrorDisplay({
  message,
  onDismiss,
  onRetry
}: {
  message: string
  onDismiss: () => void
  onRetry?: () => void
}): React.ReactElement {
  const { t } = useTranslation()
  // 拒图引导（PLAN-0.5.3 二）：vision 缺席 = 乐观发送，真支持与否只有供应商
  // 说了算；命中「图片 + 拒绝」特征时补一条可操作的出路，原始错误原样保留。
  const imageUnsupported = isImageUnsupportedError(message)
  return (
    <div
      style={{
        margin: '16px 0',
        padding: 12,
        background: 'var(--pm-error-bg)',
        border: '1px solid var(--pm-error-border)',
        borderRadius: 6,
        color: 'var(--pm-error)',
        fontSize: 13
      }}
    >
      <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('chatView.errorDisplay.title')}</div>
      <div>{message}</div>
      {imageUnsupported && (
        <div style={{ marginTop: 6, lineHeight: 1.6 }}>{t('chatView.errorDisplay.imageUnsupportedHint')}</div>
      )}
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button
          onClick={onDismiss}
          style={{
            padding: '4px 12px',
            background: 'var(--pm-error)',
            color: 'var(--pm-ink-contrast)',
            border: 'none',
            borderRadius: 4,
            cursor: 'pointer',
            fontSize: 12
          }}
        >
          {t('chatView.errorDisplay.dismiss')}
        </button>
        {onRetry && (
          <button
            onClick={onRetry}
            style={{
              padding: '4px 12px',
              background: 'var(--pm-elevated)',
              color: 'var(--pm-error)',
              border: '1px solid var(--pm-error)',
              borderRadius: 4,
              cursor: 'pointer',
              fontSize: 12
            }}
          >
            {t('chatView.errorDisplay.retry')}
          </button>
        )}
      </div>
    </div>
  )
}
