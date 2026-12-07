import React from 'react'
import { Button } from 'antd'
import { isImageUnsupportedError } from '../../../../shared/image-errors'
import { parseQuotaError } from '../../../../shared/quota-errors'
import { useTranslation } from '../../i18n/useTranslation'
import { FONT_SIZE, FONT_WEIGHT, RADIUS } from '../../theme/tokens'

/** The transcript's error card. The user's most stressful moment wore the
 *  app's crudest buttons (bare <button>s, radius 4, no hover/press, the whole
 *  body painted red) until 2026-12-07: the shell is still the error ramp, but
 *  the MESSAGE reads in normal ink — red is the headline, not the paragraph —
 *  and the actions are real antd Buttons (hover/press/focus for free), retry
 *  as the primary.
 *
 *  Terminal quota exhaustion (2026-12-07) gets its own face: code 1308 /
 *  insufficient_quota / 「使用上限」 are not retryable hiccups — the reset
 *  clock is the provider's. The card says so, drops the retry button (it
 *  would only hit the same wall), and keeps the provider's own message (which
 *  carries the reset time). Detection is shared with the proxy's retry gate
 *  (shared/quota-errors), so "no retry" and "this card" can never disagree. */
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
  const quota = parseQuotaError(message)
  return (
    <div
      role="alert"
      style={{
        margin: '16px 0',
        padding: 12,
        background: 'var(--pm-error-bg)',
        border: '1px solid var(--pm-error-border)',
        borderRadius: RADIUS.sm,
        fontSize: FONT_SIZE.md
      }}
    >
      <div style={{ color: 'var(--pm-error)', fontWeight: FONT_WEIGHT.semibold, marginBottom: 4 }}>
        {quota ? t('chatView.errorDisplay.quotaTitle') : t('chatView.errorDisplay.title')}
      </div>
      <div style={{ color: 'var(--pm-text)', wordBreak: 'break-word', whiteSpace: 'pre-wrap' }}>
        {quota?.providerMessage ?? message}
      </div>
      {quota && (
        <div style={{ marginTop: 6, lineHeight: 1.6, color: 'var(--pm-text-secondary)' }}>
          {t('chatView.errorDisplay.quotaHint')}
        </div>
      )}
      {imageUnsupported && (
        <div style={{ marginTop: 6, lineHeight: 1.6, color: 'var(--pm-text-secondary)' }}>
          {t('chatView.errorDisplay.imageUnsupportedHint')}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        {onRetry && !quota && (
          <Button type="primary" size="small" onClick={onRetry}>
            {t('chatView.errorDisplay.retry')}
          </Button>
        )}
        <Button size="small" onClick={onDismiss}>
          {t('chatView.errorDisplay.dismiss')}
        </Button>
      </div>
    </div>
  )
}
