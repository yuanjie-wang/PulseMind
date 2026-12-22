/**
 * 「定位我的消息」的悬浮按钮组（PLAN-message-navigator，2026-10-04；
 * 交互第二轮用户裁定：第一轮的搜索浮层否决）。
 *
 * 两个悬浮件都只在**对话区离开底部**时出现（用户裁定：滑动之后才出现），
 * 由宿主 ChatView 传 visible：
 *  - 回到底部：向下箭头圆钮，消息输入区水平居中的上方，点击平滑滚回底部；
 *  - 上/下一条用户消息：右侧玻璃药丸里的一对步进钮。到头置灰（用户裁定：
 *    已处于第一条时前一条置灰；下一条到最后一条对称处理），可用性由组件
 *    自挂在视口实测上实时重算（捕获式滚动监听 + rAF 节流，翻面才 setState）。
 *
 * 步进的目标测算（measureStepTarget，住在 message-navigator 纯逻辑层）在
 * **点击与渲染共用同一份**：以视口为参照、不维护光标，手滚之后也不会跳
 * 错。跳转本身上抛给宿主的统一跳转 effect（扩窗 + 平滑滚动机制，无高亮
 * 脉冲）。
 *
 * 渲染位置：InputArea 的 topSlot——与 Composer 同容器锚定，autosize 增高时
 * 随卡片上移，永不被遮挡。
 */
import React, { useEffect, useState } from 'react'
import { Tooltip } from 'antd'
import { ArrowDownOutlined, ArrowUpOutlined, CaretDownFilled } from '@ant-design/icons'
import { measureStepTarget, type UserPromptAnchor } from './message-navigator'
import { ENTER_ANIM } from './motion'
import { PRESS_CLASS, PRESS_ROW_CLASS } from '../common/press'
import { COMPOSER_MAX_WIDTH } from './Composer'
import { useTranslation } from '../../i18n/useTranslation'

const ICON_BTN: React.CSSProperties = {
  border: 'none',
  background: 'transparent',
  color: 'var(--pm-text-secondary)',
  cursor: 'pointer',
  padding: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
}

/** Hover wash + the transition that keeps the press classes eased, in a tiny
 *  injected sheet — inline styles can't express :hover (the BrowserPaneChrome
 *  precedent). The transition carries transform/filter: it lands later in the
 *  head than press.ts's own at the same specificity, so carrying the same
 *  items keeps the squash eased instead of overriding it to instant.
 *  :not(:disabled) keeps the greyed-out steppers grey on hover; reduced motion
 *  collapses to instant. */
const NAV_BUTTON_CSS = `
.pm-nav-btn { transition: background 0.12s ease, color 0.12s ease, transform 0.09s ease, filter 0.09s ease; }
.pm-nav-btn:not(:disabled):hover { background: var(--pm-hover); color: var(--pm-ink); }
@media (prefers-reduced-motion: reduce) {
  .pm-nav-btn { transition: none !important; }
}
`

let navButtonCssInjected = false
if (typeof document !== 'undefined' && !navButtonCssInjected) {
  const el = document.createElement('style')
  el.textContent = NAV_BUTTON_CSS
  document.head.appendChild(el)
  navButtonCssInjected = true
}

export interface MessageNavControlsProps {
  /** 对话区是否已离开底部（唯一显隐开关）。 */
  visible: boolean
  /** 有序用户消息锚点（listUserPrompts 的产物）。 */
  prompts: UserPromptAnchor[]
  onJumpToBottom: () => void
  /** 步进命中一条用户消息时上抛；到头（置灰方向）不会调用。 */
  onJumpPrompt: (msgId: string) => void
  /** 离开底部期间新到达的段数（2026-12-22）：>0 时圆钮带计数徽标——用户在
   *  上方读历史，后台仍在产出，「下面有新的」要有一个量，而不只是一个箭头。 */
  newCount?: number
}

/** 「回到底部」圆钮的显示上限：更大的数没有信息量，徽标也放不下。 */
export const NEW_COUNT_CAP = 99

/** 计数徽标的文字：0 → 不显示；超过上限显示「99+」。 */
export function newCountLabel(count: number | undefined): string | null {
  if (!count || count <= 0) return null
  return count > NEW_COUNT_CAP ? `${NEW_COUNT_CAP}+` : String(count)
}

/**
 * 「回到底部」圆钮（2026-12-22 抽出）：主对话的悬浮导航组与 TranscriptView
 * 的各复用宿主（例程运行记录、子代理、工具工作室、表单助手、工作流运行页）
 * 共用同一个钮——此前只有主对话有它，其余转写区一旦滚上去就没有回去的路。
 */
export const JumpToBottomButton = React.memo(function JumpToBottomButton({
  onClick,
  newCount,
  label,
  style,
}: {
  onClick: () => void
  newCount?: number
  /** Tooltip 与 aria-label 的文字。 */
  label: string
  style?: React.CSSProperties
}): React.ReactElement {
  const badge = newCountLabel(newCount)
  return (
    <Tooltip title={label}>
      <button
        type="button"
        data-jump-to-bottom=""
        // Row-style press: the squash's scale() would lose to the inline
        // translateX(-50%) centering anyway; the darken reads just as well.
        className={`pm-nav-btn ${PRESS_ROW_CLASS}`}
        aria-label={label}
        onClick={onClick}
        style={{
          // ICON_BTN 必须先展开：它自带 background: transparent（步进钮
          // 需要透出药丸底色），放在后面会把这里的 elevated 底色覆盖掉。
          ...ICON_BTN,
          position: 'absolute',
          left: '50%',
          transform: 'translateX(-50%)',
          bottom: 0,
          width: 36,
          height: 36,
          borderRadius: '50%',
          fontSize: 14,
          background: 'var(--pm-elevated)',
          border: '1px solid var(--pm-border-veil)',
          boxShadow: 'var(--pm-shadow-pop)',
          pointerEvents: 'auto',
          ...style,
        }}
      >
        {/* 实心三角：与步进对的空心长箭头区分（那也是 ↓），字形干净不歧义 */}
        <CaretDownFilled />
        {badge && (
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              top: -6,
              right: -10,
              minWidth: 18,
              height: 18,
              padding: '0 5px',
              borderRadius: 999,
              background: 'var(--pm-ink)',
              color: 'var(--pm-ink-contrast)',
              fontSize: 11,
              lineHeight: '18px',
              textAlign: 'center',
              fontWeight: 600,
              fontVariantNumeric: 'tabular-nums',
              boxSizing: 'border-box',
            }}
          >
            {badge}
          </span>
        )}
      </button>
    </Tooltip>
  )
})

export const MessageNavControls = React.memo(function MessageNavControls({
  visible,
  prompts,
  onJumpToBottom,
  onJumpPrompt,
  newCount,
}: MessageNavControlsProps): React.ReactElement | null {
  const { t } = useTranslation()
  // ↑/↓ 可用性：与点击共用 measureStepTarget，滚动时实时重算（容器在宿主
  // 手里，capture 监听收得到任何内层滚动，跳转的平滑滚动事件也不例外——
  // 落点之后置灰态自然刷新）。rAF 节流 + 翻面才 setState：滚动洪流里只有
  // 跨过提示边界的那几帧会 re-render 这个小组件。
  const [canStep, setCanStep] = useState({ up: false, down: false })
  useEffect(() => {
    if (!visible) return
    let raf = 0
    const update = () => {
      raf = 0
      const up = measureStepTarget(prompts, -1) >= 0
      const down = measureStepTarget(prompts, 1) >= 0
      setCanStep((prev) => (prev.up === up && prev.down === down ? prev : { up, down }))
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update)
    }
    update()
    document.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('scroll', onScroll, true)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [visible, prompts])

  if (!visible) return null

  const stepBtnStyle = (ok: boolean): React.CSSProperties => ({
    ...ICON_BTN,
    width: 32,
    height: 30,
    fontSize: 12,
    color: ok ? 'var(--pm-text-secondary)' : 'var(--pm-text-disabled)',
    cursor: ok ? 'pointer' : 'default',
  })

  // 与 .ant-sender 同宽同心的「卡框」：卡片在 1000px 列内 max-width 952 +
  // margin auto 居中，距列缘的内缩量 = (列宽-952)/2，随窗宽变化——静态
  // right 值对不齐卡片右缘，必须用同一套定位数学。根框只做对齐（透明于
  // 指针），两簇按钮各自恢复可点。
  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        margin: '0 auto',
        maxWidth: COMPOSER_MAX_WIDTH,
        pointerEvents: 'none',
        // The group mounts only when the transcript leaves the bottom, so the
        // shared one-shot entrance plays on appearance and never on scroll ticks.
        animation: ENTER_ANIM,
      }}
    >
      <JumpToBottomButton
        onClick={onJumpToBottom}
        newCount={newCount}
        label={
          newCount && newCount > 0
            ? t('chatView.navigator.toBottomNew', { count: newCountLabel(newCount) ?? String(newCount) })
            : t('chatView.navigator.toBottom')
        }
      />

      {prompts.length > 0 && (
        <div
          style={{
            position: 'absolute',
            right: 0,
            bottom: 0,
            height: 32,
            display: 'flex',
            alignItems: 'center',
            borderRadius: 999,
            background: 'var(--pm-elevated)',
            border: '1px solid var(--pm-border-veil)',
            boxShadow: 'var(--pm-shadow-pop)',
            overflow: 'hidden',
            pointerEvents: 'auto',
          }}
        >
          <Tooltip title={t('chatView.navigator.prev')}>
            <button
              type="button"
              className={`pm-nav-btn ${PRESS_CLASS}`}
              aria-label={t('chatView.navigator.prev')}
              disabled={!canStep.up}
              onClick={() => {
                const idx = measureStepTarget(prompts, -1)
                if (idx >= 0) onJumpPrompt(prompts[idx].id)
              }}
              style={stepBtnStyle(canStep.up)}
            >
              <ArrowUpOutlined />
            </button>
          </Tooltip>
          <div style={{ width: 1, height: 16, background: 'var(--pm-border-veil)' }} />
          <Tooltip title={t('chatView.navigator.next')}>
            <button
              type="button"
              className={`pm-nav-btn ${PRESS_CLASS}`}
              aria-label={t('chatView.navigator.next')}
              disabled={!canStep.down}
              onClick={() => {
                const idx = measureStepTarget(prompts, 1)
                if (idx >= 0) onJumpPrompt(prompts[idx].id)
              }}
              style={stepBtnStyle(canStep.down)}
            >
              <ArrowDownOutlined />
            </button>
          </Tooltip>
        </div>
      )}
    </div>
  )
})
