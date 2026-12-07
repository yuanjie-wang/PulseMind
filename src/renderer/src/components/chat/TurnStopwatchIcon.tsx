// 「执行中，已运行 X」行的秒表图标（2026-12-07 从 ChatBody 抬出——下钻视图
// 的同名行要与主对话同形，图标不能留在一个宿主手里）。running=false 时秒针
// 停摆（被按住/已暂停的冻结口径，ChatBody 徽章同一语义）。
import React from 'react'

export function TurnStopwatchIcon({ running }: { running: boolean }): React.ReactElement {
  const ticks = [0, 90, 180, 270].map((deg) => {
    const a = (deg * Math.PI) / 180
    return (
      <line
        key={deg}
        x1={50 + 34 * Math.sin(a)}
        y1={55 - 34 * Math.cos(a)}
        x2={50 + 40 * Math.sin(a)}
        y2={55 - 40 * Math.cos(a)}
        stroke="var(--pm-text-muted)"
        strokeWidth={5}
        strokeLinecap="round"
      />
    )
  })
  return (
    <svg width={14} height={14} viewBox="0 0 100 100" aria-hidden data-pm-turn-stopwatch style={{ flexShrink: 0, marginRight: 6 }}>
      {/* 表冠（秒表的身份特征） */}
      <rect x={43} y={2} width={14} height={11} rx={3} fill="var(--pm-text-muted)" />
      {/* 表盘 */}
      <circle cx={50} cy={55} r={42} fill="none" stroke="var(--pm-text-muted)" strokeWidth={8} />
      {ticks}
      {/* 旋转指针（强调色，参考件的秒针着色）+ 中心铆钉 */}
      <g style={{ transformOrigin: '50px 55px', animation: running ? 'pulsemind-spin 10s linear infinite' : undefined, willChange: 'transform' }}>
        <line x1={50} y1={55} x2={50} y2={19} stroke="var(--pm-text-muted)" strokeWidth={8} strokeLinecap="round" />
      </g>
      <circle cx={50} cy={55} r={7} fill="var(--pm-text-muted)" />
    </svg>
  )
}
