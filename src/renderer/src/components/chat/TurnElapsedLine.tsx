// ── 「执行中，已运行 X」行（2026-12-07，user）──
// ChatBody 徽章的宿主无关版：plan 节点的子对话下钻、以及任何没有 composer
// 秒表的转写宿主，运行中都要有同一行（user「执行中，已运行 xxx 这一行」）。
// 形态与主对话逐项一致：34px 行、TurnStopwatchIcon、13px/22px muted 文本、
// max-width 1000 居中 + 宿主 inset。计时起点由宿主给（当前回合的起点——
// 与回合统计同一条规则：最后一条普通 user 消息的 createdAt）；被按住
// （paused，冻结树）时冻结读数、换「已暂停」口径——主对话徽章的同一语义。
import React, { useEffect, useState } from 'react'
import { useTranslation } from '../../i18n/useTranslation'
import { formatDurationHms } from '../../../../shared/ui/message-stats'
import { MESSAGE_COLUMN_INSET } from './SegmentView'
import { TurnStopwatchIcon } from './TurnStopwatchIcon'
import { MESSAGE_COLUMN_MAX_WIDTH } from '../../../../shared/ui/layout-widths'

export function TurnElapsedLine({
  startedAt,
  paused = false,
  tight = false,
  contentInset = MESSAGE_COLUMN_INSET,
}: {
  startedAt?: string
  paused?: boolean
  /** 上一段是执行段时的主对话同款紧贴：执行段根自带 8px 下外边距，负 margin
   *  抵掉 + 顶 padding 归零（ChatBody 徽章的 prevIsExecutionSegment 分支）。
   *  非执行段（文本气泡等）保持 10px 呼吸位。 */
  tight?: boolean
  contentInset?: number
}): React.ReactElement | null {
  const { t, locale } = useTranslation()
  // 每秒 tick 一次，Date.now() 只在 tick 回调里取（render 期取当前时间是
  // react-hooks 判定的不纯渲染）。暂停 = 拆掉 interval——lastTick 不再前进，
  // 读数自然冻住，文案换「已暂停」；恢复运行 interval 重新武装。主对话徽章
  // 的冻结口径同一形状（引擎侧停表，这里拆表）。
  const [lastTick, setLastTick] = useState<number | null>(null)
  useEffect(() => {
    if (paused || !startedAt) return
    const tick = () => setLastTick(Date.now())
    // 首拍立即对表：挂载（进下钻/切子会话）时 lastTick 还是 null，读数按 0 秒
    // 画——等 interval 的第一个 1s 才跳到真值，进视图的第一秒看起来像「重新
    // 计时」（2026-12-09，与主对话徽章的激活重播同病同修）。setState 在回调
    // 里（effect 体同步 setState 是 react-hooks 红牌），0ms 定时器下一帧前落定。
    const first = window.setTimeout(tick, 0)
    const timer = window.setInterval(tick, 1000)
    return () => { window.clearTimeout(first); window.clearInterval(timer) }
  }, [paused, startedAt])
  const startMs = startedAt ? Date.parse(startedAt) : NaN
  if (!Number.isFinite(startMs)) return null
  const elapsed = Math.max(0, (lastTick ?? startMs) - startMs)
  return (
    <div
      data-pm-turn-status
      style={{
        maxWidth: MESSAGE_COLUMN_MAX_WIDTH,
        margin: tight ? '-8px auto 0' : '0 auto',
        padding: tight ? `0 ${contentInset}px 4px` : `10px ${contentInset}px 4px`,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', height: 34, padding: '0 10px', overflow: 'hidden' }}>
        <TurnStopwatchIcon running={!paused} />
        <span
          data-pm-turn-elapsed
          style={{ fontSize: 13, lineHeight: '22px', color: 'var(--pm-text-muted)', animation: 'pulsemind-fade-in 0.25s ease-out' }}
        >
          {t(paused ? 'chatView.turnElapsedPaused' : 'chatView.turnElapsed', { time: formatDurationHms(elapsed, locale) })}
        </span>
      </div>
    </div>
  )
}
