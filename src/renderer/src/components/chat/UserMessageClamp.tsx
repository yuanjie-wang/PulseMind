import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DownOutlined, UpOutlined } from '@ant-design/icons'
import { Tooltip } from 'antd'
import { useTranslation } from '../../i18n/useTranslation'

/** 用户消息气泡折叠阈值（2026-12-17 user 需求「超长后折叠，但可以展开」）：
 *  超过该高度先折叠，底部渐隐 + 「展开/收起」钮。320px ≈ 14 行 14px/1.6 正文，
 *  短消息完全不进入折叠分支（不 clamp、不出钮）。 */
export const USER_MESSAGE_COLLAPSED_HEIGHT = 320

const MEASURE_EPSILON = 1

/** 纯判据：测量到自然高度是否超过阈值（单独导出供单测钉住边界）。 */
export function shouldCollapseUserMessage(contentHeight: number, maxHeight = USER_MESSAGE_COLLAPSED_HEIGHT): boolean {
  return contentHeight > maxHeight + MEASURE_EPSILON
}

/** SSR/Node 渲染里 useLayoutEffect 会告警：无 window 时退到 useEffect。 */
const useFrameLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

/**
 * 用户消息气泡的超长折叠壳。只对用户气泡（enabled=true）生效；非用户消息
 * 透传 children，不测量、不包额外盒。内容保持在未 clamp 的内层里量自然高度
 * （外层视口 clamped），所以宽度变化/图片懒加载/KaTeX 异步渲染后 ResizeObserver
 * 仍能重新判定是否超长——把 maxHeight 挂在被观察的同一元素上会让高度停在
 * 阈值、后续增长收不到通知。
 */
export function UserMessageClamp({ enabled, children }: { enabled: boolean; children: React.ReactNode }): React.ReactElement {
  const { t } = useTranslation()
  const contentRef = useRef<HTMLDivElement>(null)
  const [overflows, setOverflows] = useState(false)
  const [expanded, setExpanded] = useState(false)

  useFrameLayoutEffect(() => {
    if (!enabled) return
    const el = contentRef.current
    if (!el) return
    const measure = (): void => {
      setOverflows(shouldCollapseUserMessage(el.scrollHeight))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [enabled])

  if (!enabled) return <>{children}</>

  const collapsed = overflows && !expanded

  return (
    <>
      <div
        data-pm-user-msg-clamp={collapsed ? 'collapsed' : expanded ? 'expanded' : 'none'}
        style={{
          position: 'relative',
          maxHeight: collapsed ? USER_MESSAGE_COLLAPSED_HEIGHT : undefined,
          overflow: collapsed ? 'hidden' : undefined,
        }}
      >
        <div ref={contentRef}>{children}</div>
        {collapsed && (
          <div
            aria-hidden
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              height: 48,
              pointerEvents: 'none',
              background: 'linear-gradient(to bottom, transparent, var(--pm-sunk))',
            }}
          />
        )}
      </div>
      {overflows && (
        <div style={{ display: 'flex', justifyContent: 'center', marginTop: 4 }}>
          <Tooltip title={expanded ? t('chatView.collapseLongMessage') : t('chatView.expandLongMessage')}>
            <button
              type="button"
              data-pm-user-msg-toggle=""
              aria-label={expanded ? t('chatView.collapseLongMessage') : t('chatView.expandLongMessage')}
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              style={{
                background: 'transparent',
                border: 'none',
                padding: '4px 8px',
                borderRadius: 8,
                cursor: 'pointer',
                color: 'var(--pm-text-quiet)',
                fontSize: 16,
                lineHeight: 1,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = 'var(--pm-hover)'
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = 'transparent'
              }}
            >
              {expanded ? <UpOutlined /> : <DownOutlined />}
            </button>
          </Tooltip>
        </div>
      )}
    </>
  )
}
